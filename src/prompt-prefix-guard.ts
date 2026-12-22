import { createHash } from "node:crypto";
import {
  type EasyInputMessage,
  isClientTool,
  isServerTool,
  type Tool,
} from "@openrouter/agent";
import { z } from "zod";
import type { Logger } from "./log.ts";

export type PromptPrefixGuardMode = "warn" | "throw";

export type PromptPrefixViolationSection =
  "instructions" | "tools" | "input_length" | "input_message";

export interface PromptPrefixViolation {
  threadKey: string;
  epoch: number | undefined;
  scopeKey: string;
  section: PromptPrefixViolationSection;
  messageIndex?: number | undefined;
  expectedHash?: string | undefined;
  actualHash?: string | undefined;
  previousMessageCount: number;
  currentMessageCount: number;
}

export interface PromptPrefixThreadSnapshot {
  readonly epoch: number | undefined;
  readonly scopeKey: string;
  readonly instructionsHash: string;
  readonly toolsHash: string;
  readonly messageHashes: readonly string[];
}

export interface PromptPrefixGuardOptions {
  mode?: PromptPrefixGuardMode | undefined;
  logger?: Logger | undefined;
  maxThreads?: number | undefined;
  onViolation?:
    ((violations: readonly PromptPrefixViolation[]) => void) | undefined;
}

interface CommittedThreadPrefix {
  epoch: number | undefined;
  scopeKey: string;
  instructionsHash: string;
  toolsHash: string;
  messageHashes: string[];
}

export interface CheckAndStagePromptPrefixParams {
  threadKey: string;
  epoch: number | undefined;
  scopeKey: string;
  instructions: string;
  tools?: readonly Tool[] | undefined;
  input: readonly EasyInputMessage[];
}

export interface StagedPromptPrefix {
  readonly violations: readonly PromptPrefixViolation[];
  commit(): void;
}

const DEFAULT_MAX_THREADS = 256;
const TELEGRAM_CACHE_KEY_PATTERN = /^tg:(.+):e(\d+)$/;

function formatViolationLabel(violation: PromptPrefixViolation): string {
  if (
    violation.section === "input_message" &&
    violation.messageIndex !== undefined
  ) {
    return `input_message[${violation.messageIndex}]`;
  }
  return violation.section;
}

export class PromptPrefixMutationError extends Error {
  readonly violations: readonly PromptPrefixViolation[];
  readonly threadKey: string;
  readonly epoch: number | undefined;
  readonly scopeKey: string;

  constructor(violations: readonly PromptPrefixViolation[]) {
    const first = violations[0];
    const threadKey = first?.threadKey ?? "unknown";
    const epoch = first?.epoch;
    const scopeKey = first?.scopeKey ?? "unknown";
    const scopeLabel =
      epoch !== undefined ? `epoch ${epoch}` : `scope ${scopeKey}`;
    const summary = violations.map(formatViolationLabel).join(", ");
    super(
      `Prompt prefix mutated for thread ${threadKey} (${scopeLabel}): ${summary}`,
    );
    this.name = "PromptPrefixMutationError";
    this.violations = violations;
    this.threadKey = threadKey;
    this.epoch = epoch;
    this.scopeKey = scopeKey;
  }
}

export function parsePromptScope(
  sessionId: string,
  promptCacheKey: string,
): { threadKey: string; epoch: number | undefined; scopeKey: string } {
  const match = TELEGRAM_CACHE_KEY_PATTERN.exec(promptCacheKey);
  if (match) {
    return {
      threadKey: match[1]!,
      epoch: Number(match[2]!),
      scopeKey: promptCacheKey,
    };
  }
  const fallbackThreadKey = sessionId.replace(/^tg:/, "") || promptCacheKey;
  return {
    threadKey: fallbackThreadKey,
    epoch: undefined,
    scopeKey: promptCacheKey,
  };
}

function serializeClientToolParameters(tool: Tool): unknown {
  if (!isClientTool(tool)) {
    return null;
  }
  const fn = tool.function as {
    inputSchema?: unknown;
    wireInputSchema?: unknown;
  };
  if (fn.wireInputSchema !== undefined) {
    return fn.wireInputSchema;
  }
  const inputSchema = fn.inputSchema;
  if (inputSchema === undefined || inputSchema === null) {
    return null;
  }
  if (
    typeof z.toJSONSchema === "function" &&
    typeof inputSchema === "object" &&
    "_zod" in inputSchema
  ) {
    try {
      return z.toJSONSchema(inputSchema as z.ZodType);
    } catch {
      return inputSchema;
    }
  }
  return inputSchema;
}

export function serializeToolsForHash(
  tools: readonly Tool[] | undefined,
): string {
  if (!tools || tools.length === 0) {
    return "[]";
  }

  // Preserve exact array order and object key insertion order without sorting
  // so ordering or key-order drift is detected as a prefix mutation.
  const serialized = tools.map((item) => {
    if (isServerTool(item)) {
      return {
        kind: "server",
        id: item.id,
        config: item.config,
      };
    }
    if (isClientTool(item)) {
      return {
        kind: "function",
        type: item.type,
        name: item.function.name,
        description: item.function.description ?? null,
        strict: (item.function as { strict?: boolean | null }).strict ?? null,
        parameters: serializeClientToolParameters(item),
      };
    }
    return item;
  });

  return JSON.stringify(serialized);
}

export function serializeInputMessageForHash(
  message: EasyInputMessage,
): string {
  return JSON.stringify(message);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class PromptPrefixGuard {
  private readonly mode: PromptPrefixGuardMode;
  private readonly logger: Logger | undefined;
  private readonly maxThreads: number;
  private readonly onViolation:
    ((violations: readonly PromptPrefixViolation[]) => void) | undefined;
  private readonly threads = new Map<string, CommittedThreadPrefix>();

  constructor(options: PromptPrefixGuardOptions = {}) {
    this.mode = options.mode ?? "warn";
    this.logger = options.logger;
    this.maxThreads =
      options.maxThreads !== undefined && Number.isFinite(options.maxThreads)
        ? Math.max(1, Math.floor(options.maxThreads))
        : DEFAULT_MAX_THREADS;
    this.onViolation = options.onViolation;
  }

  checkAndStage(params: CheckAndStagePromptPrefixParams): StagedPromptPrefix {
    const instructionsHash = sha256Hex(params.instructions);
    const toolsHash = sha256Hex(serializeToolsForHash(params.tools));
    const messageHashes = params.input.map((message) =>
      sha256Hex(serializeInputMessageForHash(message)),
    );

    const existing = this.threads.get(params.threadKey);
    const isSameEpoch =
      existing !== undefined &&
      (params.epoch !== undefined
        ? existing.epoch === params.epoch
        : existing.scopeKey === params.scopeKey);

    const violations: PromptPrefixViolation[] = [];

    if (isSameEpoch) {
      const previousMessageCount = existing.messageHashes.length;
      const currentMessageCount = messageHashes.length;

      if (instructionsHash !== existing.instructionsHash) {
        violations.push({
          threadKey: params.threadKey,
          epoch: params.epoch,
          scopeKey: params.scopeKey,
          section: "instructions",
          expectedHash: existing.instructionsHash,
          actualHash: instructionsHash,
          previousMessageCount,
          currentMessageCount,
        });
      }

      if (toolsHash !== existing.toolsHash) {
        violations.push({
          threadKey: params.threadKey,
          epoch: params.epoch,
          scopeKey: params.scopeKey,
          section: "tools",
          expectedHash: existing.toolsHash,
          actualHash: toolsHash,
          previousMessageCount,
          currentMessageCount,
        });
      }

      const requiredPrefixLen = Math.max(0, previousMessageCount - 1);
      if (currentMessageCount < requiredPrefixLen) {
        violations.push({
          threadKey: params.threadKey,
          epoch: params.epoch,
          scopeKey: params.scopeKey,
          section: "input_length",
          previousMessageCount,
          currentMessageCount,
        });
      }

      const compareLen = Math.min(requiredPrefixLen, currentMessageCount);
      for (let i = 0; i < compareLen; i += 1) {
        if (messageHashes[i] !== existing.messageHashes[i]) {
          violations.push({
            threadKey: params.threadKey,
            epoch: params.epoch,
            scopeKey: params.scopeKey,
            section: "input_message",
            messageIndex: i,
            expectedHash: existing.messageHashes[i],
            actualHash: messageHashes[i],
            previousMessageCount,
            currentMessageCount,
          });
        }
      }
    }

    if (violations.length > 0) {
      this.onViolation?.(violations);
      if (this.mode === "throw") {
        throw new PromptPrefixMutationError(violations);
      }

      const sections = Array.from(new Set(violations.map((v) => v.section)));
      const messageIndices = violations
        .filter((v) => v.messageIndex !== undefined)
        .map((v) => v.messageIndex!);
      const payload = {
        threadKey: params.threadKey,
        epoch: params.epoch,
        scopeKey: params.scopeKey,
        violationCount: violations.length,
        sections,
        messageIndices,
        violations,
      };
      if (this.logger) {
        this.logger.warn("prompt_prefix_mutated", payload);
      } else {
        console.warn("prompt_prefix_mutated", payload);
      }
    }

    return {
      violations,
      commit: () => {
        this.setThreadEntry(params.threadKey, {
          epoch: params.epoch,
          scopeKey: params.scopeKey,
          instructionsHash,
          toolsHash,
          messageHashes: [...messageHashes],
        });
      },
    };
  }

  snapshotThread(threadKey: string): PromptPrefixThreadSnapshot | undefined {
    const entry = this.threads.get(threadKey);
    if (!entry) {
      return undefined;
    }
    return {
      epoch: entry.epoch,
      scopeKey: entry.scopeKey,
      instructionsHash: entry.instructionsHash,
      toolsHash: entry.toolsHash,
      messageHashes: [...entry.messageHashes],
    };
  }

  restoreThread(
    threadKey: string,
    snapshot: PromptPrefixThreadSnapshot | undefined,
  ): void {
    if (snapshot === undefined) {
      this.threads.delete(threadKey);
      return;
    }
    this.setThreadEntry(threadKey, {
      epoch: snapshot.epoch,
      scopeKey: snapshot.scopeKey,
      instructionsHash: snapshot.instructionsHash,
      toolsHash: snapshot.toolsHash,
      messageHashes: [...snapshot.messageHashes],
    });
  }

  clearThread(threadKey: string): void {
    this.threads.delete(threadKey);
  }

  private setThreadEntry(
    threadKey: string,
    entry: CommittedThreadPrefix,
  ): void {
    this.threads.delete(threadKey);
    this.threads.set(threadKey, entry);
    while (this.threads.size > this.maxThreads) {
      const oldestKey = this.threads.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.threads.delete(oldestKey);
    }
  }
}
