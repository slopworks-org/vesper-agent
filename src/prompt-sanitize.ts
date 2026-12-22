const ASCII_LINE_BREAK_OR_TAB_RE = /[\r\n\t\v\f]/g;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/gu;
const WHITESPACE_RUN_RE = /\s+/g;
const HORIZONTAL_WHITESPACE_RUN_RE = /[^\S\n]+/g;
const EXCESSIVE_NEWLINES_RE = /\n{3,}/g;
const RESERVED_SECTION_HEADER_RE =
  /^([\p{Zs}\t\p{Cf}]*)(\[(?:Background group chat|Triggering message|Follow-up message|Conversation memory[^\r\n\]]*|End of conversation memory|Earlier background|Recent episodes[^\r\n\]]*|Internal guidance[^\r\n\]]*)\])/gimu;

function clampByCodePoints(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) {
    return "";
  }
  const codePoints = Array.from(value);
  if (codePoints.length <= maxCodePoints) {
    return value;
  }
  const sliceLen = Math.max(1, maxCodePoints - 1);
  return `${codePoints.slice(0, sliceLen).join("").trimEnd()}…`;
}

/**
 * Escapes reserved prompt section headers at the start of lines inside
 * untrusted user content so they cannot spoof prompt structure.
 */
export function sanitizeSectionContent(content: string): string {
  return content.replace(RESERVED_SECTION_HEADER_RE, "$1\\$2");
}

/**
 * Sanitizes automatic speech-to-text transcripts before storing or embedding
 * them into prompt context: strips control/bidi/format characters, normalizes
 * whitespace and newlines, escapes reserved section headers, and clamps length.
 */
export function sanitizeVoiceTranscript(
  text: string,
  maxChars = 8_000,
): string {
  if (!text || maxChars <= 0) {
    return "";
  }

  const normalized = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\t\v\f]/g, " ")
    .replace(CONTROL_OR_FORMAT_RE, (ch) => (ch === "\n" ? "\n" : ""))
    .split("\n")
    .map((line) => line.replace(HORIZONTAL_WHITESPACE_RUN_RE, " ").trim())
    .join("\n")
    .replace(EXCESSIVE_NEWLINES_RE, "\n\n")
    .trim();

  if (!normalized) {
    return "";
  }

  const escaped = sanitizeSectionContent(normalized).trim();
  if (!escaped) {
    return "";
  }

  const codePoints = Array.from(escaped);
  if (codePoints.length <= maxChars) {
    return escaped;
  }
  if (maxChars <= 3) {
    return ".".repeat(maxChars);
  }
  return `${codePoints
    .slice(0, maxChars - 3)
    .join("")
    .trimEnd()}...`;
}

/**
 * Sanitizes untrusted metadata labels (sender names, chat/channel titles,
 * usernames, author signatures, filenames) before embedding them in prompts.
 */
export function sanitizePromptLabel(
  value: string | null | undefined,
  maxCodePoints = 100,
): string {
  if (!value) {
    return "";
  }

  const cleaned = value
    .replace(ASCII_LINE_BREAK_OR_TAB_RE, " ")
    .replace(CONTROL_OR_FORMAT_RE, "")
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .replace(WHITESPACE_RUN_RE, " ")
    .trim();

  if (!cleaned) {
    return "";
  }

  return clampByCodePoints(cleaned, maxCodePoints);
}

/**
 * Sanitizes untrusted quoted excerpts for safe single-line double-quoted
 * embedding inside prompt annotations.
 */
export function sanitizePromptQuote(
  value: string | null | undefined,
  maxCodePoints = 200,
): string {
  if (!value) {
    return "";
  }

  const cleaned = value
    .replace(ASCII_LINE_BREAK_OR_TAB_RE, " ")
    .replace(CONTROL_OR_FORMAT_RE, "")
    .replace(WHITESPACE_RUN_RE, " ")
    .trim();

  if (!cleaned) {
    return "";
  }

  const bounded = clampByCodePoints(cleaned, maxCodePoints);
  return bounded.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
