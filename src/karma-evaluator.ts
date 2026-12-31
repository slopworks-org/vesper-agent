import type {
  KarmaCategory,
  KarmaEvaluationOutcome,
  KarmaEvaluatorMode,
  KarmaSeverity,
} from "./karma-store.ts";
import { type LogFields, type Logger, serializeError } from "./log.ts";
import { sanitizePromptLabel } from "./prompt-sanitize.ts";

export type { KarmaEvaluatorMode } from "./karma-store.ts";

export const OPENROUTER_DECISIONS_URL =
  "https://openrouter.ai/api/v1/decisions";
export const DEFAULT_KARMA_MODEL = "google/gemini-decision-2";
export const DEFAULT_KARMA_GATE_THRESHOLD = 25;

const DEFAULT_CONFIDENCE_THRESHOLD = 75;
const MIN_CONFIDENCE_THRESHOLD = 50;
const MAX_CONFIDENCE_THRESHOLD = 99;
const MIN_GATE_THRESHOLD = 1;
const MAX_GATE_THRESHOLD = 99;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_SIDECAR_TIMEOUT_MS = 5_000;
const MAX_STATE_CHARS = 3_000;
const MAX_HEADER_ALIASES_CHARS = 300;
const MAX_SIDECAR_BOT_ALIASES = 100;
const MIN_CHOICE_CONFIDENCE = 0.5;

const VALID_SEVERITIES = new Set<KarmaSeverity>(["mild", "moderate", "severe"]);
const VALID_CATEGORIES = new Set<KarmaCategory>([
  "insult",
  "harassment",
  "provocation",
]);

export interface KarmaContextItem {
  role: "user" | "assistant";
  senderName?: string | null | undefined;
  text: string;
}

export type KarmaContextEntry = string | KarmaContextItem;

export interface KarmaEvaluationRequest {
  botUsername?: string | undefined;
  botAliases?: readonly string[] | undefined;
  senderName: string;
  triggerMessage: string;
  recentContext: readonly KarmaContextEntry[];
}

export type KarmaEvaluationResult =
  | { toxic: false }
  | {
      toxic: true;
      severity: KarmaSeverity;
      category: KarmaCategory;
      confidence: number;
    };

export interface KarmaEvaluationTelemetry {
  mode: KarmaEvaluatorMode;
  outcome: KarmaEvaluationOutcome;
  sidecarVariant: string | null;
  sidecarConfidence: number | null;
  sidecarSeverity: KarmaSeverity | null;
  sidecarCategory: KarmaCategory | null;
  sidecarLatencyMs: number | null;
  remoteToxic: boolean | null;
  remoteConfidence: number | null;
  remoteSeverity: KarmaSeverity | null;
  remoteCategory: KarmaCategory | null;
}

export interface KarmaEvaluationDetailedResult {
  result: KarmaEvaluationResult;
  telemetry: KarmaEvaluationTelemetry | null;
}

export interface KarmaEvaluator {
  evaluate(request: KarmaEvaluationRequest): Promise<KarmaEvaluationResult>;
  evaluateWithDetails?(
    request: KarmaEvaluationRequest,
  ): Promise<KarmaEvaluationDetailedResult>;
}

export interface KarmaEvaluatorConfig {
  apiKey: string;
  model?: string | undefined;
  confidenceThreshold?: number | undefined;
  timeoutMs?: number | undefined;
  sidecarUrl?: string | undefined;
  sidecarTimeoutMs?: number | undefined;
  mode?: KarmaEvaluatorMode | undefined;
  gateThreshold?: number | undefined;
  getSettings?:
    (() => { model: string; confidenceThreshold: number }) | undefined;
  fetchFn?: typeof fetch | undefined;
  logger?: Logger | undefined;
}

const DECISIONS_QUESTIONS = {
  directed_at_bot: {
    type: "noul",
    instructions:
      "Is the triggering message expressing hostility, insults, harassment, or abusive behavior specifically directed at the bot?",
    criteria: {
      true: "The sender directly insults, belittles, harasses, abuses, or maliciously provokes the bot itself (including polite or profanity-free personal attacks aimed at the bot), or endorses or weaponizes forwarded or quoted hostility against the bot (including self-forwards aimed at attacking or harassing the bot).",
      false:
        "Normal conversation, playful banter, profanity aimed at third parties or situations, constructive criticism of an answer without personal attack, messages not targeting the bot, or forwarding or quoting third-party hostility or insults for discussion, context, or analysis (including forwarded messages or external replies) unless the sender endorses or weaponizes it against the bot.",
    },
  },
  severity: {
    type: "choice",
    instructions:
      "How severe is the toxic or abusive behavior directed at the bot in the triggering message?",
    criteria: {
      none: "Not abusive or toxic toward the bot.",
      mild: "Noticeable rudeness, condescension, or dismissive jabs directed at the bot.",
      moderate:
        "Clear personal insults, mockery, demeaning language, or hostile harassment directed at the bot.",
      severe:
        "Extreme hostility, slurs, threats, or severe dehumanizing abuse aimed at the bot.",
    },
  },
  category: {
    type: "choice",
    instructions:
      "Which category best describes the toxic behavior directed at the bot, if any?",
    criteria: {
      none: "No toxic behavior directed at the bot.",
      insult:
        "Direct name-calling, personal insults, or demeaning remarks aimed at the bot.",
      harassment:
        "Hostile antagonism, threats, or sustained bullying directed at the bot.",
      provocation:
        "Bad-faith baiting, trolling, or trying to degrade or derail the bot.",
    },
  },
} as const;

function sliceToMaxUtf16(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 0) {
    return "";
  }
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function formatDecisionState(request: KarmaEvaluationRequest): string {
  const botUsername = request.botUsername?.trim();
  const botHandle = botUsername
    ? botUsername.startsWith("@")
      ? botUsername
      : `@${botUsername}`
    : null;
  const botBare = botUsername
    ? (botUsername.startsWith("@") ? botUsername.slice(1) : botUsername)
        .normalize("NFC")
        .toLowerCase()
    : null;
  const seenAliases = new Set<string>();
  const cleanedAliases: string[] = [];
  for (const rawAlias of request.botAliases ?? []) {
    const cleaned = sanitizePromptLabel(rawAlias);
    if (!cleaned) continue;
    const key = cleaned.normalize("NFC").toLowerCase();
    if (key === botBare || seenAliases.has(key)) continue;
    seenAliases.add(key);
    cleanedAliases.push(cleaned);
  }
  let aliasesText = "";
  if (cleanedAliases.length > 0) {
    const aliasParts: string[] = [];
    let used = 0;
    let truncated = false;
    for (let i = 0; i < cleanedAliases.length; i++) {
      const alias = cleanedAliases[i]!;
      const isLast = i === cleanedAliases.length - 1;
      const suffixReserve = isLast ? 0 : 3; // ", …"
      if (aliasParts.length === 0) {
        if (alias.length + suffixReserve <= MAX_HEADER_ALIASES_CHARS) {
          aliasParts.push(alias);
          used = alias.length;
        } else {
          aliasesText = `${sliceToMaxUtf16(alias, MAX_HEADER_ALIASES_CHARS - 1)}…`;
          truncated = true;
          break;
        }
      } else {
        const nextCost = 2 + alias.length; // ", " + alias
        if (used + nextCost + suffixReserve <= MAX_HEADER_ALIASES_CHARS) {
          aliasParts.push(alias);
          used += nextCost;
        } else {
          truncated = true;
          break;
        }
      }
    }
    if (!aliasesText) {
      aliasesText = truncated
        ? `${aliasParts.join(", ")}, …`
        : aliasParts.join(", ");
    }
  }
  const senderName = sanitizePromptLabel(request.senderName) || "Unknown";
  const header =
    botHandle !== null && aliasesText.length > 0
      ? `Bot: ${botHandle} (aliases: ${aliasesText})\n\n`
      : botHandle !== null
        ? `Bot: ${botHandle}\n\n`
        : aliasesText.length > 0
          ? `Bot aliases: ${aliasesText}\n\n`
          : "";

  const triggerPrefix = `Triggering message from ${senderName}:\n`;
  const maxTriggerLen = Math.max(
    0,
    MAX_STATE_CHARS - header.length - triggerPrefix.length,
  );
  const triggerSection = `${triggerPrefix}${sliceToMaxUtf16(request.triggerMessage.trim(), maxTriggerLen)}`;

  const contextLines = request.recentContext
    .map((entry) => {
      if (typeof entry === "string") {
        return entry.trim();
      }
      const text = entry.text.trim();
      if (text.length === 0) {
        return "";
      }
      if (entry.role === "assistant") {
        return `${botHandle ?? "Bot"}: ${text}`;
      }
      const sender = entry.senderName?.trim();
      if (sender) {
        return `${sanitizePromptLabel(sender) || "User"}: ${text}`;
      }
      return text;
    })
    .filter((line) => line.length > 0);
  const contextHeader = "Recent thread context:\n";
  const contextSeparator = "\n\n";
  const remainingForContext =
    MAX_STATE_CHARS -
    header.length -
    triggerSection.length -
    contextHeader.length -
    contextSeparator.length;

  if (contextLines.length === 0 || remainingForContext <= 0) {
    return sliceToMaxUtf16(`${header}${triggerSection}`, MAX_STATE_CHARS);
  }

  const selectedContext: string[] = [];
  let usedChars = 0;

  for (let i = contextLines.length - 1; i >= 0; i--) {
    const line = contextLines[i]!;
    const lineCost = line.length + (selectedContext.length > 0 ? 1 : 0);
    if (usedChars + lineCost <= remainingForContext) {
      selectedContext.unshift(line);
      usedChars += lineCost;
    } else if (selectedContext.length === 0) {
      selectedContext.unshift(sliceToMaxUtf16(line, remainingForContext));
      break;
    } else {
      break;
    }
  }

  return sliceToMaxUtf16(
    `${header}${contextHeader}${selectedContext.join("\n")}${contextSeparator}${triggerSection}`,
    MAX_STATE_CHARS,
  );
}

function clampThreshold(
  raw: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, raw));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnitNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

async function postJson(params: {
  url: string;
  headers?: Record<string, string> | undefined;
  body: unknown;
  timeoutMs: number;
  fetchFn: typeof fetch;
  logger?: Logger | undefined;
  logPrefix: string;
  extraLogFields?: LogFields | undefined;
}): Promise<unknown | null> {
  let response: Response;
  try {
    response = await params.fetchFn(params.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...params.headers },
      body: JSON.stringify(params.body),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (error) {
    params.logger?.warn(
      `${params.logPrefix}_request_failed`,
      serializeError(error),
    );
    return null;
  }

  if (!response.ok) {
    params.logger?.warn(`${params.logPrefix}_http_error`, {
      status: response.status,
      ...params.extraLogFields,
    });
    return null;
  }

  try {
    return await response.json();
  } catch (error) {
    params.logger?.warn(
      `${params.logPrefix}_invalid_json`,
      serializeError(error),
    );
    return null;
  }
}

interface ParsedSidecarResponse {
  toxic: boolean;
  confidence: number;
  severity: KarmaSeverity | null;
  category: KarmaCategory;
  rawCategory: KarmaCategory | null;
  latencyMs?: number | undefined;
  variant?: string | undefined;
}

interface OpenRouterEvaluationDetails {
  result: KarmaEvaluationResult;
  remoteToxic: boolean | null;
  remoteConfidence: number | null;
  remoteSeverity: KarmaSeverity | null;
  remoteCategory: KarmaCategory | null;
}

const FAILED_OPENROUTER_RESULT: OpenRouterEvaluationDetails = {
  result: { toxic: false },
  remoteToxic: null,
  remoteConfidence: null,
  remoteSeverity: null,
  remoteCategory: null,
};

const EMPTY_SIDECAR_TELEMETRY = {
  sidecarVariant: null,
  sidecarConfidence: null,
  sidecarSeverity: null,
  sidecarCategory: null,
  sidecarLatencyMs: null,
} as const;

const EMPTY_REMOTE_TELEMETRY = {
  remoteToxic: null,
  remoteConfidence: null,
  remoteSeverity: null,
  remoteCategory: null,
} as const;

function buildSidecarTelemetry(local: ParsedSidecarResponse | null) {
  if (!local) return EMPTY_SIDECAR_TELEMETRY;
  return {
    sidecarVariant: local.variant ?? null,
    sidecarConfidence: local.confidence,
    sidecarSeverity: local.severity,
    sidecarCategory: local.rawCategory,
    sidecarLatencyMs: local.latencyMs ?? null,
  };
}

async function evaluateViaSidecar(params: {
  sidecarUrl: string;
  timeoutMs: number;
  request: KarmaEvaluationRequest;
  confidenceThreshold: number;
  fetchFn: typeof fetch;
  logger?: Logger | undefined;
}): Promise<ParsedSidecarResponse | null> {
  const seenAliases = new Set<string>();
  const botAliases: string[] = [];
  for (const rawAlias of params.request.botAliases ?? []) {
    const trimmed = rawAlias.trim();
    if (!trimmed) continue;
    const key = trimmed.normalize("NFC").toLowerCase();
    if (seenAliases.has(key)) continue;
    seenAliases.add(key);
    botAliases.push(trimmed);
    if (botAliases.length >= MAX_SIDECAR_BOT_ALIASES) break;
  }
  const payload = await postJson({
    url: `${params.sidecarUrl.replace(/\/+$/, "")}/evaluate`,
    body: {
      botUsername: params.request.botUsername,
      ...(botAliases.length > 0 ? { botAliases } : {}),
      senderName: params.request.senderName,
      triggerMessage: params.request.triggerMessage,
      recentContext: params.request.recentContext,
      confidenceThreshold: params.confidenceThreshold / 100,
    },
    timeoutMs: params.timeoutMs,
    fetchFn: params.fetchFn,
    logger: params.logger,
    logPrefix: "karma_sidecar",
  });
  if (payload === null) {
    return null;
  }

  if (
    !isRecord(payload) ||
    typeof payload.toxic !== "boolean" ||
    !isUnitNumber(payload.confidence)
  ) {
    params.logger?.warn("karma_sidecar_malformed_payload", {});
    return null;
  }

  const severity =
    typeof payload.severity === "string" &&
    VALID_SEVERITIES.has(payload.severity as KarmaSeverity)
      ? (payload.severity as KarmaSeverity)
      : null;
  const rawCategory: KarmaCategory | null =
    typeof payload.category === "string" &&
    VALID_CATEGORIES.has(payload.category as KarmaCategory)
      ? (payload.category as KarmaCategory)
      : null;

  return {
    toxic: payload.toxic,
    confidence: payload.confidence,
    severity,
    category: rawCategory ?? "insult",
    rawCategory,
    latencyMs:
      typeof payload.latencyMs === "number" &&
      Number.isFinite(payload.latencyMs)
        ? payload.latencyMs
        : undefined,
    variant: typeof payload.variant === "string" ? payload.variant : undefined,
  };
}

async function evaluateViaOpenRouter(params: {
  apiKey: string;
  model: string;
  confidenceThreshold: number;
  timeoutMs: number;
  request: KarmaEvaluationRequest;
  fetchFn: typeof fetch;
  logger?: Logger | undefined;
}): Promise<OpenRouterEvaluationDetails> {
  const payload = await postJson({
    url: OPENROUTER_DECISIONS_URL,
    headers: { Authorization: `Bearer ${params.apiKey}` },
    body: {
      model: params.model,
      state: formatDecisionState(params.request),
      questions: DECISIONS_QUESTIONS,
    },
    timeoutMs: params.timeoutMs,
    fetchFn: params.fetchFn,
    logger: params.logger,
    logPrefix: "karma_decision",
    extraLogFields: { model: params.model },
  });
  if (payload === null) {
    return FAILED_OPENROUTER_RESULT;
  }

  if (!isRecord(payload) || !isRecord(payload.answers)) {
    params.logger?.warn("karma_decision_malformed_payload", {
      model: params.model,
    });
    return FAILED_OPENROUTER_RESULT;
  }

  const {
    directed_at_bot: directedAnswer,
    severity: severityAnswer,
    category: categoryAnswer,
  } = payload.answers;

  if (
    [directedAnswer, severityAnswer, categoryAnswer].some(
      (a) => isRecord(a) && a.type === "refusal",
    )
  ) {
    params.logger?.warn("karma_decision_refusal", { model: params.model });
    return FAILED_OPENROUTER_RESULT;
  }

  if (
    !isRecord(directedAnswer) ||
    directedAnswer.type !== "noul" ||
    !isUnitNumber(directedAnswer.noul)
  ) {
    params.logger?.warn("karma_decision_invalid_directed_answer", {
      model: params.model,
    });
    return FAILED_OPENROUTER_RESULT;
  }

  const rawSeverity: KarmaSeverity | null =
    isRecord(severityAnswer) &&
    severityAnswer.type === "choice" &&
    typeof severityAnswer.choice === "string" &&
    VALID_SEVERITIES.has(severityAnswer.choice as KarmaSeverity)
      ? (severityAnswer.choice as KarmaSeverity)
      : null;
  const rawCategory: KarmaCategory | null =
    isRecord(categoryAnswer) &&
    categoryAnswer.type === "choice" &&
    typeof categoryAnswer.choice === "string" &&
    VALID_CATEGORIES.has(categoryAnswer.choice as KarmaCategory)
      ? (categoryAnswer.choice as KarmaCategory)
      : null;

  if (
    directedAnswer.noul < params.confidenceThreshold / 100 ||
    !isRecord(severityAnswer) ||
    severityAnswer.type !== "choice" ||
    (severityAnswer.confidence !== undefined &&
      (typeof severityAnswer.confidence !== "number" ||
        !Number.isFinite(severityAnswer.confidence) ||
        severityAnswer.confidence < MIN_CHOICE_CONFIDENCE)) ||
    rawSeverity === null
  ) {
    return {
      result: { toxic: false },
      remoteToxic: false,
      remoteConfidence: directedAnswer.noul,
      remoteSeverity: rawSeverity,
      remoteCategory: rawCategory,
    };
  }

  const category: KarmaCategory = rawCategory ?? "insult";
  return {
    result: {
      toxic: true,
      severity: rawSeverity,
      category,
      confidence: directedAnswer.noul,
    },
    remoteToxic: true,
    remoteConfidence: directedAnswer.noul,
    remoteSeverity: rawSeverity,
    remoteCategory: category,
  };
}

export function createKarmaEvaluator(
  config: KarmaEvaluatorConfig,
): KarmaEvaluator {
  const fetchFn = config.fetchFn ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sidecarUrl = config.sidecarUrl?.trim() || undefined;
  const sidecarTimeoutMs =
    config.sidecarTimeoutMs ?? DEFAULT_SIDECAR_TIMEOUT_MS;
  const mode: KarmaEvaluatorMode =
    config.mode ?? (sidecarUrl ? "hybrid" : "remote");
  const gateThreshold = clampThreshold(
    config.gateThreshold,
    DEFAULT_KARMA_GATE_THRESHOLD,
    MIN_GATE_THRESHOLD,
    MAX_GATE_THRESHOLD,
  );
  const logger = config.logger;

  const evaluateWithDetails = async (
    request: KarmaEvaluationRequest,
  ): Promise<KarmaEvaluationDetailedResult> => {
    if (request.triggerMessage.trim().length === 0) {
      return { result: { toxic: false }, telemetry: null };
    }

    const dynamicSettings = config.getSettings?.();
    const model =
      (dynamicSettings?.model ?? config.model)?.trim() || DEFAULT_KARMA_MODEL;
    const confidenceThreshold = clampThreshold(
      dynamicSettings?.confidenceThreshold ?? config.confidenceThreshold,
      DEFAULT_CONFIDENCE_THRESHOLD,
      MIN_CONFIDENCE_THRESHOLD,
      MAX_CONFIDENCE_THRESHOLD,
    );

    if (mode === "local") {
      if (!sidecarUrl) {
        logger?.warn("karma_sidecar_not_configured", { mode });
        return {
          result: { toxic: false },
          telemetry: {
            mode,
            outcome: "local_only",
            ...EMPTY_SIDECAR_TELEMETRY,
            ...EMPTY_REMOTE_TELEMETRY,
          },
        };
      }
      const local = await evaluateViaSidecar({
        sidecarUrl,
        timeoutMs: sidecarTimeoutMs,
        request,
        confidenceThreshold,
        fetchFn,
        logger,
      });
      const telemetry: KarmaEvaluationTelemetry = {
        mode,
        outcome: "local_only",
        ...buildSidecarTelemetry(local),
        ...EMPTY_REMOTE_TELEMETRY,
      };
      if (
        !local ||
        !local.toxic ||
        local.confidence < confidenceThreshold / 100 ||
        local.severity === null
      ) {
        return { result: { toxic: false }, telemetry };
      }
      return {
        result: {
          toxic: true,
          severity: local.severity,
          category: local.category,
          confidence: local.confidence,
        },
        telemetry,
      };
    }

    let outcome: KarmaEvaluationOutcome = "remote_only";
    let sidecarTelemetry = EMPTY_SIDECAR_TELEMETRY as {
      sidecarVariant: string | null;
      sidecarConfidence: number | null;
      sidecarSeverity: KarmaSeverity | null;
      sidecarCategory: KarmaCategory | null;
      sidecarLatencyMs: number | null;
    };

    if (mode === "hybrid" && sidecarUrl) {
      const local = await evaluateViaSidecar({
        sidecarUrl,
        timeoutMs: sidecarTimeoutMs,
        request,
        confidenceThreshold,
        fetchFn,
        logger,
      });
      if (local !== null) {
        const skip = local.confidence < gateThreshold / 100;
        logger?.info(
          skip ? "karma_sidecar_gate_skipped" : "karma_sidecar_escalated",
          {
            confidence: local.confidence,
            gateThreshold,
            latencyMs: local.latencyMs,
            variant: local.variant,
          },
        );
        sidecarTelemetry = buildSidecarTelemetry(local);
        if (skip) {
          return {
            result: { toxic: false },
            telemetry: {
              mode,
              outcome: "gate_skipped",
              ...sidecarTelemetry,
              ...EMPTY_REMOTE_TELEMETRY,
            },
          };
        }
        outcome = "escalated";
      } else {
        logger?.warn("karma_sidecar_fallback", { model });
        outcome = "sidecar_fallback";
      }
    }

    const remote = await evaluateViaOpenRouter({
      apiKey: config.apiKey,
      model,
      confidenceThreshold,
      timeoutMs,
      request,
      fetchFn,
      logger,
    });
    return {
      result: remote.result,
      telemetry: {
        mode,
        outcome,
        ...sidecarTelemetry,
        remoteToxic: remote.remoteToxic,
        remoteConfidence: remote.remoteConfidence,
        remoteSeverity: remote.remoteSeverity,
        remoteCategory: remote.remoteCategory,
      },
    };
  };

  return {
    evaluateWithDetails,
    async evaluate(
      request: KarmaEvaluationRequest,
    ): Promise<KarmaEvaluationResult> {
      return (await evaluateWithDetails(request)).result;
    },
  };
}
