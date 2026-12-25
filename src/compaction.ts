import type { Agent } from "./agent.ts";
import type {
  ChatThreadStore,
  CompactionCommit,
  CompactionEvent,
  CompactionPlan,
  StoredCompaction,
} from "./thread-store.ts";

export type ContextSummarizer = Pick<Agent, "summarize">;

export const DEFAULT_SOFT_COMPACTION_THRESHOLD_RATIO = 0.8;
export const DEFAULT_EMERGENCY_COMPACTION_THRESHOLD_RATIO = 2;

export interface CompactThreadOptions {
  maxChunkChars?: number | undefined;
  thresholdRatio?: number | undefined;
  upToSeq?: number | undefined;
}

export interface CompactThreadResult {
  compacted: boolean;
  reason: "within-budget" | "empty-summary" | "compacted" | "conflict";
  epoch?: number | undefined;
}

type SummaryInsert = CompactionCommit["insertSummaries"][number];

interface EventChunk {
  seqFrom: number;
  seqTo: number;
  content: string;
}

interface EpisodeCandidate {
  existingId: number | null;
  seqFrom: number;
  seqTo: number;
  content: string;
}

const TRUNCATED_SUFFIX = "... [truncated]";
const MAX_EPISODE_TARGET_CHARS = 6_000;
const MAX_ARCHIVE_TARGET_CHARS = 8_000;
const DEFAULT_MAX_CHUNK_CHARS = 80_000;

export async function compactThreadIfNeeded(
  store: ChatThreadStore,
  summarizer: ContextSummarizer,
  threadKey: string,
  options?: CompactThreadOptions,
): Promise<CompactThreadResult> {
  const planOptions =
    options?.thresholdRatio !== undefined || options?.upToSeq !== undefined
      ? {
          ...(options.thresholdRatio !== undefined
            ? { thresholdRatio: options.thresholdRatio }
            : {}),
          ...(options.upToSeq !== undefined
            ? { upToSeq: options.upToSeq }
            : {}),
        }
      : undefined;
  const plan = store.planCompaction(threadKey, planOptions);
  if (!plan) {
    return { compacted: false, reason: "within-budget" };
  }

  if (plan.budgets.maxSummaryChars === 0) {
    return commitAndBuildResult(store, {
      threadKey,
      expectedEpoch: plan.expectedEpoch,
      expectedStartSeq: plan.expectedStartSeq,
      nextStartSeq: plan.nextStartSeq,
      supersedeIds: collectAllSummaryIds(plan),
      insertSummaries: [],
    });
  }

  const maxChunkChars = Math.max(
    1,
    options?.maxChunkChars ??
      Math.min(
        DEFAULT_MAX_CHUNK_CHARS,
        Math.max(1, plan.budgets.maxContextChars),
      ),
  );

  // Step A: Summarize evicted raw events into immutable Tier 1 episodes.
  const newEpisodes: SummaryInsert[] = [];
  if (plan.evictedEvents.length > 0) {
    const chunks = chunkEventsForSummary(plan.evictedEvents, maxChunkChars);
    const episodeTargetChars = computeEpisodeTargetChars(plan.budgets);

    for (const chunk of chunks) {
      const summary = await summarizer.summarize({
        mode: "episode",
        threadKey,
        content: chunk.content,
        targetChars: episodeTargetChars,
      });
      if (!summary.trim()) {
        return { compacted: false, reason: "empty-summary" };
      }

      newEpisodes.push({
        tier: 1,
        seqFrom: chunk.seqFrom,
        seqTo: chunk.seqTo,
        content: clampSummary(summary, episodeTargetChars),
      });
    }
  }

  // Step B: Fold oldest Tier 1 episodes (+ any existing Tier 2 archive) into Tier 2 when over budget.
  const activeEpisodes: readonly StoredCompaction[] = plan.activeEpisodes;
  const allEpisodes: EpisodeCandidate[] = [
    ...activeEpisodes.map((episode) => ({
      existingId: episode.id,
      seqFrom: episode.seqFrom,
      seqTo: episode.seqTo,
      content: episode.content,
    })),
    ...newEpisodes.map((episode) => ({
      existingId: null,
      seqFrom: episode.seqFrom,
      seqTo: episode.seqTo,
      content: episode.content,
    })),
  ];

  const projectedSummaryChars =
    (plan.activeArchive?.content.length ?? 0) +
    allEpisodes.reduce((sum, episode) => sum + episode.content.length, 0);

  let supersedeIds: number[] = [];
  let insertSummaries: SummaryInsert[] = newEpisodes;

  if (
    allEpisodes.length > 0 &&
    (allEpisodes.length > plan.budgets.maxRecentSummaries ||
      projectedSummaryChars > plan.budgets.maxSummaryChars)
  ) {
    const { foldCount, archiveCap } = selectFoldSplit(
      allEpisodes,
      plan.budgets.maxSummaryChars,
      plan.budgets.maxRecentSummaries,
    );
    const foldedEpisodes = allEpisodes.slice(0, foldCount);
    const remainingEpisodes = allEpisodes.slice(foldCount);

    const foldedArchive = await foldArchiveInBatches(
      summarizer,
      threadKey,
      plan.activeArchive?.content ?? null,
      foldedEpisodes,
      archiveCap,
      maxChunkChars,
    );
    if (foldedArchive === null) {
      return { compacted: false, reason: "empty-summary" };
    }

    supersedeIds = [];
    if (plan.activeArchive) {
      supersedeIds.push(plan.activeArchive.id);
    }
    for (const episode of foldedEpisodes) {
      if (episode.existingId !== null) {
        supersedeIds.push(episode.existingId);
      }
    }

    const foldedSeqFrom = Math.min(
      plan.activeArchive?.seqFrom ?? Infinity,
      ...foldedEpisodes.map((episode) => episode.seqFrom),
    );
    const foldedSeqTo = Math.max(
      plan.activeArchive?.seqTo ?? -Infinity,
      ...foldedEpisodes.map((episode) => episode.seqTo),
    );

    insertSummaries = [
      {
        tier: 2,
        seqFrom: foldedSeqFrom,
        seqTo: foldedSeqTo,
        content: foldedArchive,
      },
      ...remainingEpisodes
        .filter((episode) => episode.existingId === null)
        .map((episode) => ({
          tier: 1 as const,
          seqFrom: episode.seqFrom,
          seqTo: episode.seqTo,
          content: episode.content,
        })),
    ];
  }

  // Step C: Atomically commit epoch, start_seq, superseded ids, and new summaries.
  return commitAndBuildResult(store, {
    threadKey,
    expectedEpoch: plan.expectedEpoch,
    expectedStartSeq: plan.expectedStartSeq,
    nextStartSeq: plan.nextStartSeq,
    supersedeIds,
    insertSummaries,
  });
}

function commitAndBuildResult(
  store: ChatThreadStore,
  commit: CompactionCommit,
): CompactThreadResult {
  const result = store.commitCompaction(commit);
  return {
    compacted: result.committed,
    epoch: result.epoch,
    reason: result.committed ? "compacted" : "conflict",
  };
}

function collectAllSummaryIds(plan: CompactionPlan): number[] {
  const ids: number[] = [];
  if (plan.activeArchive) {
    ids.push(plan.activeArchive.id);
  }
  for (const episode of plan.activeEpisodes) {
    ids.push(episode.id);
  }
  return ids;
}

function computeEpisodeTargetChars(budgets: CompactionPlan["budgets"]): number {
  const divisor = Math.max(2, Math.min(budgets.maxRecentSummaries, 4));
  const raw = Math.floor(budgets.maxSummaryChars / divisor);
  return Math.max(
    1,
    Math.min(MAX_EPISODE_TARGET_CHARS, raw || budgets.maxSummaryChars),
  );
}

function formatEventForSummary(event: CompactionEvent): string {
  return event.role === "assistant"
    ? `Assistant: ${event.content}`
    : event.content;
}

function truncateForSummaryInput(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= TRUNCATED_SUFFIX.length) {
    return text.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
}

function chunkEventsForSummary(
  events: readonly CompactionEvent[],
  maxChunkChars: number,
): EventChunk[] {
  const chunks: EventChunk[] = [];
  let lines: string[] = [];
  let currentChars = 0;
  let seqFrom = 0;
  let seqTo = 0;

  for (const event of events) {
    const line = truncateForSummaryInput(
      formatEventForSummary(event),
      maxChunkChars,
    );

    if (lines.length === 0) {
      lines = [line];
      currentChars = line.length;
      seqFrom = event.seq;
      seqTo = event.seq;
      continue;
    }

    if (currentChars + 1 + line.length > maxChunkChars) {
      chunks.push({ seqFrom, seqTo, content: lines.join("\n") });
      lines = [line];
      currentChars = line.length;
      seqFrom = event.seq;
      seqTo = event.seq;
      continue;
    }

    lines.push(line);
    currentChars += 1 + line.length;
    seqTo = event.seq;
  }

  if (lines.length > 0) {
    chunks.push({ seqFrom, seqTo, content: lines.join("\n") });
  }

  return chunks;
}

function clampSummary(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  if (maxChars <= 1) {
    return trimmed.slice(0, maxChars);
  }

  const sliceLimit = maxChars - 1;
  const candidate = trimmed.slice(0, sliceLimit);
  const minBoundary = Math.floor(sliceLimit * 0.5);
  const boundary = Math.max(
    candidate.lastIndexOf("\n"),
    candidate.lastIndexOf(" "),
  );

  const cut =
    boundary >= minBoundary
      ? candidate.slice(0, boundary).trimEnd()
      : candidate.trimEnd();
  return cut.length > 0 ? `${cut}…` : `${candidate}…`;
}

function selectFoldSplit(
  allEpisodes: readonly EpisodeCandidate[],
  maxSummaryChars: number,
  maxRecentSummaries: number,
): { foldCount: number; archiveCap: number } {
  const archiveTargetBase = Math.max(
    1,
    Math.min(
      MAX_ARCHIVE_TARGET_CHARS,
      Math.floor(maxSummaryChars * 0.45) || maxSummaryChars,
    ),
  );

  let remainingChars = allEpisodes.reduce(
    (sum, episode) => sum + episode.content.length,
    0,
  );

  for (let foldCount = 1; foldCount < allEpisodes.length; foldCount += 1) {
    remainingChars -= allEpisodes[foldCount - 1]!.content.length;
    const remainingCount = allEpisodes.length - foldCount;
    if (
      remainingCount <= maxRecentSummaries &&
      archiveTargetBase + remainingChars <= maxSummaryChars
    ) {
      return { foldCount, archiveCap: archiveTargetBase };
    }
  }

  // If the full archiveTargetBase doesn't fit alongside multiple episodes, still try to keep
  // the newest single episode in Tier 1 if a non-trivial archive fits beside it.
  if (allEpisodes.length >= 2) {
    const newestEpisodeChars = allEpisodes.at(-1)!.content.length;
    const availableForArchive = maxSummaryChars - newestEpisodeChars;
    const minArchiveChars = Math.min(
      archiveTargetBase,
      Math.max(1, Math.floor(maxSummaryChars * 0.2)),
    );
    if (availableForArchive >= minArchiveChars) {
      return {
        foldCount: allEpisodes.length - 1,
        archiveCap: Math.min(archiveTargetBase, availableForArchive),
      };
    }
  }

  return {
    foldCount: allEpisodes.length,
    archiveCap: Math.min(archiveTargetBase, maxSummaryChars),
  };
}

async function foldArchiveInBatches(
  summarizer: ContextSummarizer,
  threadKey: string,
  initialArchiveContent: string | null,
  foldedEpisodes: readonly EpisodeCandidate[],
  archiveCap: number,
  maxChunkChars: number,
): Promise<string | null> {
  let rollingArchive = initialArchiveContent;
  let cursor = 0;

  while (cursor < foldedEpisodes.length) {
    const batch: EpisodeCandidate[] = [foldedEpisodes[cursor]!];
    cursor += 1;

    while (cursor < foldedEpisodes.length) {
      const candidate = foldedEpisodes[cursor]!;
      batch.push(candidate);
      if (
        formatArchiveFoldInput(rollingArchive, batch).length > maxChunkChars
      ) {
        batch.pop();
        break;
      }
      cursor += 1;
    }

    const foldInput = truncateForSummaryInput(
      formatArchiveFoldInput(rollingArchive, batch),
      maxChunkChars,
    );
    const archiveSummary = await summarizer.summarize({
      mode: "archive",
      threadKey,
      content: foldInput,
      targetChars: archiveCap,
    });
    if (!archiveSummary.trim()) {
      return null;
    }

    rollingArchive = clampSummary(archiveSummary, archiveCap);
  }

  return rollingArchive;
}

function formatArchiveFoldInput(
  existingArchiveContent: string | null,
  foldedEpisodes: readonly EpisodeCandidate[],
): string {
  const sections: string[] = [];
  if (existingArchiveContent !== null) {
    sections.push(`[Previous earlier background]\n${existingArchiveContent}`);
  }
  for (const [index, episode] of foldedEpisodes.entries()) {
    sections.push(`(Episode ${index + 1})\n${episode.content}`);
  }
  return sections.join("\n\n");
}
