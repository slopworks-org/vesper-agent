import { sanitizePromptLabel } from "./prompt-sanitize.ts";

const FORWARD_CLAUSE_END_RE =
  /, \d{4}-\d{2}-\d{2}(?=$|; (?:via |reply to |external reply to ))/;
const DATE_SUFFIX_RE = /, \d{4}-\d{2}-\d{2}$/;
const VIA_USERNAME_RE = /^@[a-zA-Z0-9_]+$/;
const VOICE_SUFFIX_RE = / \[(?:voice|video note) \d+:\d{2}\]$/;
const FORWARDED_REPLY_TARGET_SUFFIX_RE =
  / \((?:forwarded from .+|linked channel post(?:, by .+)?), \d{4}-\d{2}-\d{2}\)$/;
const ESCAPED_PROMPT_QUOTE_RE = /^(?:[^"\\]|\\["\\])+$/;

function unescapePromptQuote(value: string): string {
  return value.replace(/\\(["\\])/g, "$1");
}

function countPrecedingBackslashes(value: string, index: number): number {
  let count = 0;
  for (let i = index - 1; i >= 0 && value[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count;
}

function splitTrailingQuotedExcerpt(
  clause: string,
): { prefix: string; quote: string } | null {
  if (!clause.endsWith('"')) {
    return null;
  }
  const closeQuoteIndex = clause.length - 1;
  if (countPrecedingBackslashes(clause, closeQuoteIndex) % 2 !== 0) {
    return null;
  }
  for (let i = closeQuoteIndex - 1; i >= 2; i -= 1) {
    if (clause[i] === '"' && countPrecedingBackslashes(clause, i) % 2 === 0) {
      if (clause[i - 2] === ":" && clause[i - 1] === " ") {
        const rawQuote = clause.slice(i + 1, closeQuoteIndex);
        const prefix = clause.slice(0, i - 2);
        if (prefix.length > 0 && ESCAPED_PROMPT_QUOTE_RE.test(rawQuote)) {
          return { prefix, quote: unescapePromptQuote(rawQuote) };
        }
      }
      return null;
    }
  }
  return null;
}

function isValidExternalReplyClause(extBody: string): boolean {
  if (extBody.length === 0) {
    return false;
  }
  return (
    splitTrailingQuotedExcerpt(extBody) !== null || DATE_SUFFIX_RE.test(extBody)
  );
}

function splitReplyAndExternalReply(replyAndMaybeExternal: string): {
  replyBody: string;
  hasExternalReply: boolean;
} {
  const marker = "; external reply to ";
  let searchFrom = replyAndMaybeExternal.length;
  while (searchFrom >= 0) {
    const idx = replyAndMaybeExternal.lastIndexOf(marker, searchFrom);
    if (idx < 0) {
      break;
    }
    const candidateReply = replyAndMaybeExternal.slice(0, idx);
    const candidateExt = replyAndMaybeExternal.slice(idx + marker.length);
    if (candidateReply.length > 0 && isValidExternalReplyClause(candidateExt)) {
      return { replyBody: candidateReply, hasExternalReply: true };
    }
    searchFrom = idx - 1;
  }
  return { replyBody: replyAndMaybeExternal, hasExternalReply: false };
}

interface ParsedAnnotations {
  forwarded: boolean;
  replyToText: string | null;
  anchored: boolean;
}

function parseAnnotations(annotations: string): ParsedAnnotations | null {
  if (annotations.length === 0) {
    return null;
  }

  let rest = annotations;
  let forwarded = false;

  // 1. Optional "edited"
  if (rest === "edited") {
    return { forwarded: false, replyToText: null, anchored: true };
  }
  if (rest.startsWith("edited; ")) {
    rest = rest.slice("edited; ".length);
  }

  // 2. Optional "forwarded from ..." or "linked channel post..."
  if (
    rest.startsWith("forwarded from ") ||
    rest.startsWith("linked channel post")
  ) {
    forwarded = true;
    const match = rest.match(FORWARD_CLAUSE_END_RE);
    if (!match || match.index === undefined) {
      return null;
    }
    const clauseEnd = match.index + match[0].length;
    if (clauseEnd === rest.length) {
      return { forwarded: true, replyToText: null, anchored: true };
    }
    rest = rest.slice(clauseEnd + 2);
  }

  // 3. Optional "via <bot>"
  if (rest.startsWith("via ")) {
    const afterVia = rest.slice("via ".length);
    if (afterVia.length === 0) {
      return null;
    }
    const nextClauseMatch = afterVia.match(
      /; (?:reply to |external reply to )/,
    );
    if (!nextClauseMatch || nextClauseMatch.index === undefined) {
      return {
        forwarded,
        replyToText: null,
        anchored: VIA_USERNAME_RE.test(afterVia),
      };
    }
    if (nextClauseMatch.index === 0) {
      return null;
    }
    rest = afterVia.slice(nextClauseMatch.index + 2);
  }

  // 4. Optional "reply to ..." (optionally followed by "; external reply to ...")
  if (rest.startsWith("reply to ")) {
    const afterReply = rest.slice("reply to ".length);
    if (afterReply.length === 0) {
      return null;
    }
    const { replyBody, hasExternalReply } =
      splitReplyAndExternalReply(afterReply);
    const quoted = splitTrailingQuotedExcerpt(replyBody);
    const replyToText = quoted ? quoted.quote.trim() || null : null;
    const anchored =
      hasExternalReply ||
      quoted !== null ||
      VOICE_SUFFIX_RE.test(replyBody) ||
      FORWARDED_REPLY_TARGET_SUFFIX_RE.test(replyBody);
    return { forwarded, replyToText, anchored };
  }

  // 5. Optional "external reply to ..."
  if (rest.startsWith("external reply to ")) {
    const extBody = rest.slice("external reply to ".length);
    if (!isValidExternalReplyClause(extBody)) {
      return null;
    }
    return { forwarded, replyToText: null, anchored: true };
  }

  return null;
}

function matchSenderPrefix(
  content: string,
  senderName: string | null,
): string | null {
  if (!senderName) {
    return null;
  }
  const sanitized = sanitizePromptLabel(senderName);
  const candidates =
    sanitized.length > 0 && sanitized !== senderName
      ? [sanitized, senderName]
      : [sanitized || senderName];
  for (const candidate of candidates) {
    if (!candidate || !content.startsWith(candidate)) {
      continue;
    }
    const rest = content.slice(candidate.length);
    if (
      rest === "" ||
      rest === ":" ||
      rest.startsWith(": ") ||
      rest.startsWith(" (")
    ) {
      return rest;
    }
  }
  return null;
}

function extractBodyAfterParen(
  afterName: string,
  closeIndex: number,
): string | null {
  const rest = afterName.slice(closeIndex + 1);
  if (rest === "" || rest === ":") {
    return "";
  }
  return rest.startsWith(": ") ? rest.slice(2) : null;
}

export interface StoredUserEventHeader {
  body: string;
  forwarded: boolean;
  replyToText: string | null;
}

export function parseStoredUserEventHeader(
  content: string,
  senderName: string | null,
): StoredUserEventHeader {
  let parsedAnnotations: ParsedAnnotations | null = null;
  let body = content;

  const afterName = matchSenderPrefix(content, senderName);
  if (afterName !== null) {
    if (afterName.startsWith(": ")) {
      body = afterName.slice(2);
    } else if (afterName === ":" || afterName === "") {
      body = "";
    } else if (afterName.startsWith(" (")) {
      const newlineIndex = afterName.indexOf("\n");
      const firstLineEnd =
        newlineIndex === -1 ? afterName.length : newlineIndex;

      let chosen: { parsed: ParsedAnnotations; body: string } | null = null;
      for (let closeIndex = 2; closeIndex < firstLineEnd; closeIndex += 1) {
        if (afterName[closeIndex] !== ")") {
          continue;
        }
        const candidateBody = extractBodyAfterParen(afterName, closeIndex);
        if (candidateBody === null) {
          continue;
        }
        const parsed = parseAnnotations(afterName.slice(2, closeIndex));
        if (!parsed) {
          continue;
        }
        if (chosen === null || parsed.anchored) {
          chosen = { parsed, body: candidateBody };
          if (parsed.anchored) {
            break;
          }
        }
      }

      if (chosen) {
        parsedAnnotations = chosen.parsed;
        body = chosen.body;
      }
    }
  }

  return {
    body,
    forwarded: parsedAnnotations?.forwarded ?? false,
    replyToText: parsedAnnotations?.replyToText ?? null,
  };
}

export function stripStoredUserEventHeader(
  content: string,
  senderName: string | null,
): string {
  return parseStoredUserEventHeader(content, senderName).body;
}
