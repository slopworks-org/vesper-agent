const ASCII_LINE_BREAK_OR_TAB_RE = /[\r\n\t\v\f]/g;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/gu;
const WHITESPACE_RUN_RE = /\s+/g;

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
