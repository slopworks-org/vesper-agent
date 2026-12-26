import type { KarmaCategory, KarmaSeverity } from "./karma-store.ts";
import { type Logger, serializeError } from "./log.ts";
import { sanitizePromptLabel } from "./prompt-sanitize.ts";

export const OPENROUTER_DECISIONS_URL =
  "https://openrouter.ai/api/v1/decisions";
export const DEFAULT_KARMA_MODEL = "google/gemini-decision-2";
export const DEFAULT_KARMA_GATE_THRESHOLD = 25;

export type KarmaEvaluatorMode = "remote" | "hybrid" | "local";

const DEFAULT_CONFIDENCE_THRESHOLD = 75;
const MIN_CONFIDENCE_THRESHOLD = 50;
const MAX_CONFIDENCE_THRESHOLD = 99;
const MIN_GATE_THRESHOLD = 1;
const MAX_GATE_THRESHOLD = 99;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_SIDECAR_TIMEOUT_MS = 5_000;
const MAX_STATE_CHARS = 3_000;
const MIN_CHOICE_CONFIDENCE = 0.5;

const VALID_SEVERITIES = new Set<KarmaSeverity>(["mild", "moderate", "severe"]);
const VALID_CATEGORIES = new Set<KarmaCategory>([
  "insult",
  "harassment",
  "provocation",
]);

export interface KarmaEvaluationRequest {
  botUsername?: string | undefined;
  senderName: string;
  triggerMessage: string;
  recentContext: readonly string[];
}

export type KarmaEvaluationResult =
  | { toxic: false }
  | {
      toxic: true;
      severity: KarmaSeverity;
      category: KarmaCategory;
      confidence: number;
    };

export interface KarmaEvaluator {
  evaluate(request: KarmaEvaluationRequest): Promise<KarmaEvaluationResult>;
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
  const botHandle =
    botUsername && botUsername.length > 0
      ? botUsername.startsWith("@")
        ? botUsername
        : `@${botUsername}`
      : null;
  const senderName = sanitizePromptLabel(request.senderName) || "Unknown";

  const headerLines: string[] = [];
  if (botHandle !== null) {
    headerLines.push(`Bot: ${botHandle}`);
  }
  const header = headerLines.length > 0 ? `${headerLines.join("\n")}\n\n` : "";

  const triggerPrefix = `Triggering message from ${senderName}:\n`;
  const maxTriggerLen = Math.max(
    0,
    MAX_STATE_CHARS - header.length - triggerPrefix.length,
  );
  const triggerText = sliceToMaxUtf16(
    request.triggerMessage.trim(),
    maxTriggerLen,
  );
  const triggerSection = `${triggerPrefix}${triggerText}`;

  const baseLength = header.length + triggerSection.length;
  const contextLines = request.recentContext
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (contextLines.length === 0) {
    return sliceToMaxUtf16(`${header}${triggerSection}`, MAX_STATE_CHARS);
  }

  const contextHeader = "Recent thread context:\n";
  const contextSeparator = "\n\n";
  const remainingForContext =
    MAX_STATE_CHARS -
    baseLength -
    contextHeader.length -
    contextSeparator.length;

  if (remainingForContext <= 0) {
    return sliceToMaxUtf16(`${header}${triggerSection}`, MAX_STATE_CHARS);
  }

  const selectedContext: string[] = [];
  let usedChars = 0;

  for (let i = contextLines.length - 1; i >= 0; i--) {
    const line = contextLines[i];
    if (line === undefined) {
      continue;
    }
    const lineCost = line.length + (selectedContext.length > 0 ? 1 : 0);
    if (usedChars + lineCost <= remainingForContext) {
      selectedContext.unshift(line);
      usedChars += lineCost;
    } else if (selectedContext.length === 0 && remainingForContext > 0) {
      selectedContext.unshift(sliceToMaxUtf16(line, remainingForContext));
      break;
    } else {
      break;
    }
  }

  if (selectedContext.length === 0) {
    return sliceToMaxUtf16(`${header}${triggerSection}`, MAX_STATE_CHARS);
  }

  return sliceToMaxUtf16(
    `${header}${contextHeader}${selectedContext.join("\n")}${contextSeparator}${triggerSection}`,
    MAX_STATE_CHARS,
  );
}

function normalizeThreshold(rawThreshold: number | undefined): number {
  if (rawThreshold === undefined || !Number.isFinite(rawThreshold)) {
    return DEFAULT_CONFIDENCE_THRESHOLD;
  }
  return Math.min(
    MAX_CONFIDENCE_THRESHOLD,
    Math.max(MIN_CONFIDENCE_THRESHOLD, rawThreshold),
  );
}

function normalizeGateThreshold(rawThreshold: number | undefined): number {
  if (rawThreshold === undefined || !Number.isFinite(rawThreshold)) {
    return DEFAULT_KARMA_GATE_THRESHOLD;
  }
  return Math.min(
    MAX_GATE_THRESHOLD,
    Math.max(MIN_GATE_THRESHOLD, rawThreshold),
  );
}

function buildSidecarEvaluateUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/evaluate`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ParsedSidecarResponse {
  toxic: boolean;
  confidence: number;
  severity: KarmaSeverity | null;
  category: KarmaCategory;
  latencyMs?: number | undefined;
  variant?: string | undefined;
}

async function evaluateViaSidecar(params: {
  sidecarUrl: string;
  timeoutMs: number;
  request: KarmaEvaluationRequest;
  confidenceThreshold: number;
  fetchFn: typeof fetch;
  logger?: Logger | undefined;
}): Promise<ParsedSidecarResponse | null> {
  const url = buildSidecarEvaluateUrl(params.sidecarUrl);
  let response: Response;
  try {
    response = await params.fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        botUsername: params.request.botUsername,
        senderName: params.request.senderName,
        triggerMessage: params.request.triggerMessage,
        recentContext: params.request.recentContext,
        confidenceThreshold: params.confidenceThreshold / 100,
      }),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (error) {
    params.logger?.warn("karma_sidecar_request_failed", serializeError(error));
    return null;
  }

  if (!response.ok) {
    params.logger?.warn("karma_sidecar_http_error", {
      status: response.status,
    });
    return null;
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    params.logger?.warn("karma_sidecar_invalid_json", serializeError(error));
    return null;
  }

  if (
    !isRecord(payload) ||
    typeof payload.toxic !== "boolean" ||
    typeof payload.confidence !== "number" ||
    !Number.isFinite(payload.confidence) ||
    payload.confidence < 0 ||
    payload.confidence > 1
  ) {
    params.logger?.warn("karma_sidecar_malformed_payload", {});
    return null;
  }

  const severity =
    typeof payload.severity === "string" &&
    VALID_SEVERITIES.has(payload.severity as KarmaSeverity)
      ? (payload.severity as KarmaSeverity)
      : null;

  const category: KarmaCategory =
    typeof payload.category === "string" &&
    VALID_CATEGORIES.has(payload.category as KarmaCategory)
      ? (payload.category as KarmaCategory)
      : "insult";

  const latencyMs =
    typeof payload.latencyMs === "number" && Number.isFinite(payload.latencyMs)
      ? payload.latencyMs
      : undefined;
  const variant =
    typeof payload.variant === "string" ? payload.variant : undefined;

  return {
    toxic: payload.toxic,
    confidence: payload.confidence,
    severity,
    category,
    latencyMs,
    variant,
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
}): Promise<KarmaEvaluationResult> {
  const state = formatDecisionState(params.request);

  let response: Response;
  try {
    response = await params.fetchFn(OPENROUTER_DECISIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: params.model,
        state,
        questions: DECISIONS_QUESTIONS,
      }),
      signal: AbortSignal.timeout(params.timeoutMs),
    });
  } catch (error) {
    params.logger?.warn("karma_decision_request_failed", serializeError(error));
    return { toxic: false };
  }

  if (!response.ok) {
    params.logger?.warn("karma_decision_http_error", {
      status: response.status,
      model: params.model,
    });
    return { toxic: false };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    params.logger?.warn("karma_decision_invalid_json", serializeError(error));
    return { toxic: false };
  }

  if (!isRecord(payload) || !isRecord(payload.answers)) {
    params.logger?.warn("karma_decision_malformed_payload", {
      model: params.model,
    });
    return { toxic: false };
  }

  const answers = payload.answers;
  const directedAnswer = answers.directed_at_bot;
  const severityAnswer = answers.severity;
  const categoryAnswer = answers.category;

  if (
    (isRecord(directedAnswer) && directedAnswer.type === "refusal") ||
    (isRecord(severityAnswer) && severityAnswer.type === "refusal") ||
    (isRecord(categoryAnswer) && categoryAnswer.type === "refusal")
  ) {
    params.logger?.warn("karma_decision_refusal", { model: params.model });
    return { toxic: false };
  }

  if (
    !isRecord(directedAnswer) ||
    directedAnswer.type !== "noul" ||
    typeof directedAnswer.noul !== "number" ||
    !Number.isFinite(directedAnswer.noul) ||
    directedAnswer.noul < 0 ||
    directedAnswer.noul > 1
  ) {
    params.logger?.warn("karma_decision_invalid_directed_answer", {
      model: params.model,
    });
    return { toxic: false };
  }

  if (directedAnswer.noul < params.confidenceThreshold / 100) {
    return { toxic: false };
  }

  if (!isRecord(severityAnswer) || severityAnswer.type !== "choice") {
    return { toxic: false };
  }

  if (
    severityAnswer.confidence !== undefined &&
    (typeof severityAnswer.confidence !== "number" ||
      !Number.isFinite(severityAnswer.confidence) ||
      severityAnswer.confidence < MIN_CHOICE_CONFIDENCE)
  ) {
    return { toxic: false };
  }

  if (
    typeof severityAnswer.choice !== "string" ||
    !VALID_SEVERITIES.has(severityAnswer.choice as KarmaSeverity)
  ) {
    return { toxic: false };
  }
  const severity = severityAnswer.choice as KarmaSeverity;

  let category: KarmaCategory = "insult";
  if (
    isRecord(categoryAnswer) &&
    categoryAnswer.type === "choice" &&
    typeof categoryAnswer.choice === "string" &&
    VALID_CATEGORIES.has(categoryAnswer.choice as KarmaCategory)
  ) {
    category = categoryAnswer.choice as KarmaCategory;
  }

  return {
    toxic: true,
    severity,
    category,
    confidence: directedAnswer.noul,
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
  const gateThreshold = normalizeGateThreshold(config.gateThreshold);
  const logger = config.logger;

  return {
    async evaluate(
      request: KarmaEvaluationRequest,
    ): Promise<KarmaEvaluationResult> {
      if (request.triggerMessage.trim().length === 0) {
        return { toxic: false };
      }

      const dynamicSettings = config.getSettings?.();
      const rawModel = dynamicSettings?.model ?? config.model;
      const model = rawModel?.trim() || DEFAULT_KARMA_MODEL;
      const confidenceThreshold = normalizeThreshold(
        dynamicSettings?.confidenceThreshold ?? config.confidenceThreshold,
      );

      if (mode === "local") {
        if (!sidecarUrl) {
          logger?.warn("karma_sidecar_not_configured", { mode });
          return { toxic: false };
        }
        const local = await evaluateViaSidecar({
          sidecarUrl,
          timeoutMs: sidecarTimeoutMs,
          request,
          confidenceThreshold,
          fetchFn,
          logger,
        });
        if (
          !local ||
          !local.toxic ||
          local.confidence < confidenceThreshold / 100 ||
          local.severity === null
        ) {
          return { toxic: false };
        }
        return {
          toxic: true,
          severity: local.severity,
          category: local.category,
          confidence: local.confidence,
        };
      }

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
          if (local.confidence < gateThreshold / 100) {
            logger?.info("karma_sidecar_gate_skipped", {
              confidence: local.confidence,
              gateThreshold,
              latencyMs: local.latencyMs,
              variant: local.variant,
            });
            return { toxic: false };
          }
          logger?.info("karma_sidecar_escalated", {
            confidence: local.confidence,
            gateThreshold,
            latencyMs: local.latencyMs,
            variant: local.variant,
          });
        } else {
          logger?.warn("karma_sidecar_fallback", { model });
        }
      }

      return evaluateViaOpenRouter({
        apiKey: config.apiKey,
        model,
        confidenceThreshold,
        timeoutMs,
        request,
        fetchFn,
        logger,
      });
    },
  };
}
