import type {
  RichBlock,
  RichBlockCaption,
  RichMessage,
  RichText,
} from "grammy/types";

export const MAX_RICH_MESSAGE_CHARS = 32_768;
export const MAX_RICH_MESSAGE_BLOCKS = 500;
export const MAX_RICH_MESSAGE_NESTING = 16;
export const MAX_RICH_MESSAGE_TABLE_COLUMNS = 20;
export const MAX_PLAIN_MESSAGE_CHARS = 4_096;

const MAX_BLOCK_NESTING = 10;
const MAX_LIST_NESTING = 6;
const SAFE_INLINE_HEADROOM = 1;

const TG_TIME_FORMAT_RE = /^(?:r|w?[dD]?[tT]?)?$/;
const DIGITS_RE = /^\d+$/;
const SIGNED_INT_RE = /^-?\d{1,12}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,4}$/;
const HTTP_URL_RE = /^https?:\/\/[^\s<>]+$/i;
const TG_EMOJI_URL_RE = /^tg:\/\/emoji\?id=(\d+)$/;
const TG_USER_URL_RE = /^tg:\/\/user\?id=\d+$/;

const SUPPORTED_NAMED_ENTITIES = new Set([
  "lt",
  "gt",
  "amp",
  "quot",
  "apos",
  "nbsp",
  "hellip",
  "mdash",
  "ndash",
  "lsquo",
  "rsquo",
  "ldquo",
  "rdquo",
]);

const COMMON_HTML5_ENTITIES: Readonly<Record<string, string>> = {
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  rarr: "\u2192",
  larr: "\u2190",
  uarr: "\u2191",
  darr: "\u2193",
  harr: "\u2194",
  rArr: "\u21D2",
  lArr: "\u21D0",
  uArr: "\u21D1",
  dArr: "\u21D3",
  hArr: "\u21D4",
  times: "\u00D7",
  divide: "\u00F7",
  plusmn: "\u00B1",
  minus: "\u2212",
  deg: "\u00B0",
  bull: "\u2022",
  middot: "\u00B7",
  sdot: "\u22C5",
  euro: "\u20AC",
  pound: "\u00A3",
  yen: "\u00A5",
  cent: "\u00A2",
  curren: "\u00A4",
  sect: "\u00A7",
  para: "\u00B6",
  dagger: "\u2020",
  Dagger: "\u2021",
  permil: "\u2030",
  check: "\u2713",
  cross: "\u2717",
  ne: "\u2260",
  le: "\u2264",
  ge: "\u2265",
  infin: "\u221E",
  approx: "\u2248",
  equiv: "\u2261",
  sum: "\u2211",
  prod: "\u220F",
  radic: "\u221A",
  int: "\u222B",
  part: "\u2202",
  nabla: "\u2207",
  forall: "\u2200",
  exist: "\u2203",
  empty: "\u2205",
  isin: "\u2208",
  notin: "\u2209",
  sub: "\u2282",
  sup: "\u2283",
  sube: "\u2286",
  supe: "\u2287",
  cap: "\u2229",
  cup: "\u222A",
  and: "\u2227",
  or: "\u2228",
  not: "\u00AC",
  laquo: "\u00AB",
  raquo: "\u00BB",
  lsaquo: "\u2039",
  rsaquo: "\u203A",
  iexcl: "\u00A1",
  iquest: "\u00BF",
  frac12: "\u00BD",
  frac14: "\u00BC",
  frac34: "\u00BE",
  sup1: "\u00B9",
  sup2: "\u00B2",
  sup3: "\u00B3",
  micro: "\u00B5",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  prime: "\u2032",
  Prime: "\u2033",
  loz: "\u25CA",
  spades: "\u2660",
  clubs: "\u2663",
  hearts: "\u2665",
  diams: "\u2666",
  alpha: "\u03B1",
  beta: "\u03B2",
  gamma: "\u03B3",
  delta: "\u03B4",
  epsilon: "\u03B5",
  zeta: "\u03B6",
  eta: "\u03B7",
  theta: "\u03B8",
  iota: "\u03B9",
  kappa: "\u03BA",
  lambda: "\u03BB",
  mu: "\u03BC",
  nu: "\u03BD",
  xi: "\u03BE",
  omicron: "\u03BF",
  pi: "\u03C0",
  rho: "\u03C1",
  sigma: "\u03C3",
  tau: "\u03C4",
  upsilon: "\u03C5",
  phi: "\u03C6",
  chi: "\u03C7",
  psi: "\u03C8",
  omega: "\u03C9",
  Alpha: "\u0391",
  Beta: "\u0392",
  Gamma: "\u0393",
  Delta: "\u0394",
  Epsilon: "\u0395",
  Zeta: "\u0396",
  Eta: "\u0397",
  Theta: "\u0398",
  Iota: "\u0399",
  Kappa: "\u039A",
  Lambda: "\u039B",
  Mu: "\u039C",
  Nu: "\u039D",
  Xi: "\u039E",
  Omicron: "\u039F",
  Pi: "\u03A0",
  Rho: "\u03A1",
  Sigma: "\u03A3",
  Tau: "\u03A4",
  Upsilon: "\u03A5",
  Phi: "\u03A6",
  Chi: "\u03A7",
  Psi: "\u03A8",
  Omega: "\u03A9",
};

const SUPPORTED_INLINE_TAGS = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ins",
  "s",
  "strike",
  "del",
  "mark",
  "tg-spoiler",
  "sub",
  "sup",
  "code",
  "a",
  "tg-emoji",
  "tg-time",
  "tg-math",
  "tg-reference",
  "cite",
]);

const SUPPORTED_VOID_TAGS = new Set(["br", "hr", "input"]);

const SUPPORTED_BLOCK_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "pre",
  "footer",
  "ul",
  "ol",
  "li",
  "blockquote",
  "aside",
  "table",
  "caption",
  "tr",
  "th",
  "td",
  "details",
  "summary",
  "tg-math-block",
]);

const SUPPORTED_ALL_TAGS = new Set([
  ...SUPPORTED_INLINE_TAGS,
  ...SUPPORTED_VOID_TAGS,
  ...SUPPORTED_BLOCK_TAGS,
]);

const EXCLUDED_MEDIA_VOID_OR_LEAF_TAGS = new Set([
  "img",
  "video",
  "audio",
  "tg-document",
  "tg-map",
]);

const EXCLUDED_UNWRAP_TAGS = new Set([
  "figure",
  "figcaption",
  "tg-collage",
  "tg-slideshow",
  "tg-button",
  "tg-button-row",
  "tg-thinking",
]);

const TABLE_SECTION_UNWRAP_TAGS = new Set(["thead", "tbody", "tfoot"]);

const NESTING_BLOCK_HTML_TAGS = new Set(["blockquote", "details", "ul", "ol"]);

const NESTING_INLINE_HTML_TAGS = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "ins",
  "s",
  "strike",
  "del",
  "mark",
  "tg-spoiler",
  "sub",
  "sup",
  "code",
  "a",
  "tg-reference",
]);

const RAW_HTML_MATH_TAGS = new Set(["tg-math", "tg-math-block"]);

const NON_DETAILS_BLOCK_HTML_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "pre",
  "footer",
  "ul",
  "ol",
  "li",
  "blockquote",
  "aside",
  "table",
  "caption",
  "tr",
  "th",
  "td",
  "tg-math-block",
]);

const TOP_LEVEL_HTML_BLOCK_TAGS = new Set([
  "details",
  "table",
  "ul",
  "ol",
  "blockquote",
  "aside",
  "footer",
  "pre",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "tg-math-block",
  "hr",
]);

const AUTOLINK_URL_STICKY_RE = /<(https?:\/\/[^\s<>]+)>/iy;
const AUTOLINK_MAIL_STICKY_RE =
  /<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)>/y;
const TG_BUTTON_OPEN_STICKY_RE = /<tg-button(?:\s|>)/iy;

// ---------------------------------------------------------------------------
// UTF-8 & surrogate helpers
// ---------------------------------------------------------------------------

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sanitizeRawText(input: string): string {
  const normalized = input.replaceAll("\0", "").replace(/\r\n?/g, "\n");
  let out = "";
  let changed = false;
  let lastCopy = 0;

  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < normalized.length ? normalized.charCodeAt(i + 1) : 0;
      if (isLowSurrogate(next)) {
        i += 1;
        continue;
      }
      changed = true;
      out += normalized.slice(lastCopy, i);
      lastCopy = i + 1;
    } else if (isLowSurrogate(code)) {
      changed = true;
      out += normalized.slice(lastCopy, i);
      lastCopy = i + 1;
    }
  }

  if (!changed) {
    return normalized;
  }
  return out + normalized.slice(lastCopy);
}

function clampToSafeCodePointIndex(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isHighSurrogate(text.charCodeAt(index - 1))) {
    return index - 1;
  }
  return index;
}

// ---------------------------------------------------------------------------
// URL & Telegram URI validators
// ---------------------------------------------------------------------------

function isValidTgTimeUrl(url: string): boolean {
  if (!url.startsWith("tg://time?")) return false;
  const query = url.slice("tg://time?".length);
  if (!query) return false;
  const params = query.split("&");
  let hasUnix = false;
  let hasFormat = false;
  for (const param of params) {
    const eqIdx = param.indexOf("=");
    if (eqIdx === -1) return false;
    const key = param.slice(0, eqIdx);
    const val = param.slice(eqIdx + 1);
    if (key === "unix") {
      if (hasUnix || !SIGNED_INT_RE.test(val)) return false;
      hasUnix = true;
    } else if (key === "format") {
      if (hasFormat || !TG_TIME_FORMAT_RE.test(val)) return false;
      hasFormat = true;
    } else {
      return false;
    }
  }
  return hasUnix;
}

function isValidTgEmojiUrl(url: string): boolean {
  return TG_EMOJI_URL_RE.test(url);
}

function isValidHttpUrl(url: string): boolean {
  return HTTP_URL_RE.test(url.trim());
}

function isValidLinkHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#")) return !/\s/.test(trimmed);
  if (HTTP_URL_RE.test(trimmed)) return true;
  if (/^mailto:[^\s<>]+$/i.test(trimmed)) return true;
  if (/^tel:[^\s<>]+$/i.test(trimmed)) return true;
  if (TG_USER_URL_RE.test(trimmed)) return true;
  return false;
}

function isDangerousScheme(url: string): boolean {
  return /^(?:javascript|vbscript|data):/i.test(url.trim());
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g, "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeAngleBrackets(text: string): string {
  return text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function sanitizeSafeTextFromAttr(raw: string): string {
  return sanitizeHtmlEntities(escapeAngleBrackets(raw));
}

function formatSafeMarkdownLink(label: string, url: string): string {
  const cleanLabel = label.replaceAll("\n", " ").trim() || url;
  const escapedLabel = sanitizeSafeTextFromAttr(cleanLabel)
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
  return `[${escapedLabel}](${url})`;
}

// ---------------------------------------------------------------------------
// Document segmentation: protect fenced code blocks & $$ math blocks
// ---------------------------------------------------------------------------

interface DocumentSegment {
  kind: "fence" | "math_block" | "prose";
  text: string;
}

interface FenceOpenMatch {
  quotePrefix: string;
  indent: string;
  fenceChar: "`" | "~";
  fenceLen: number;
  info: string;
}

function splitLeadingQuotePrefix(line: string): {
  quotePrefix: string;
  rest: string;
  depth: number;
} {
  let i = 0;
  let depth = 0;
  while (i < line.length) {
    let spaces = 0;
    while (spaces < 3 && i + spaces < line.length && line[i + spaces] === " ") {
      spaces++;
    }
    if (i + spaces < line.length && line[i + spaces] === ">") {
      i += spaces + 1;
      if (i < line.length && line[i] === " ") {
        i++;
      }
      depth++;
    } else {
      break;
    }
  }
  return {
    quotePrefix: line.slice(0, i),
    rest: line.slice(i),
    depth,
  };
}

function matchFenceOpen(line: string): FenceOpenMatch | undefined {
  const { quotePrefix, rest } = splitLeadingQuotePrefix(line);
  const m = /^([ ]*)((`{3,})|(~{3,}))(.*)$/.exec(rest);
  if (!m) return undefined;
  const indent = m[1] ?? "";
  const fence = m[2] ?? "";
  const info = m[5] ?? "";
  const fenceChar = fence[0] === "~" ? "~" : "`";
  if (fenceChar === "`" && info.includes("`")) {
    return undefined;
  }
  return {
    quotePrefix,
    indent,
    fenceChar,
    fenceLen: fence.length,
    info,
  };
}

function matchesFenceClose(
  line: string,
  fenceChar: string,
  minLen: number,
): boolean {
  let index = 0;
  while (index < line.length && line[index] === " ") {
    index += 1;
  }
  const fenceStart = index;
  while (index < line.length && line[index] === fenceChar) {
    index += 1;
  }
  if (index - fenceStart < minLen) {
    return false;
  }
  while (index < line.length && (line[index] === " " || line[index] === "\t")) {
    index += 1;
  }
  return index === line.length;
}

function isFenceClose(line: string, open: FenceOpenMatch): boolean {
  if (open.quotePrefix.length > 0) {
    const stripped = stripMatchingQuotePrefix(line, open.quotePrefix);
    if (stripped === undefined) return false;
    return matchesFenceClose(stripped, open.fenceChar, open.fenceLen);
  }
  return matchesFenceClose(line, open.fenceChar, open.fenceLen);
}

function stripMatchingQuotePrefix(
  line: string,
  expectedPrefix: string,
): string | undefined {
  const expectedDepth = countQuoteMarkers(expectedPrefix);
  let rest = line;
  for (let d = 0; d < expectedDepth; d++) {
    const m = /^[ ]{0,3}> ?(.*)$/.exec(rest);
    if (!m) return undefined;
    rest = m[1] ?? "";
  }
  return rest;
}

function countQuoteMarkers(prefix: string): number {
  let count = 0;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === ">") count++;
  }
  return count;
}

function segmentProtectedBlocks(markdown: string): DocumentSegment[] {
  const lines = markdown.split("\n");
  const segments: DocumentSegment[] = [];
  let proseLines: string[] = [];

  const flushProse = (): void => {
    if (proseLines.length > 0) {
      segments.push({ kind: "prose", text: proseLines.join("\n") });
      proseLines = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";

    // 1. Check fenced code block
    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      flushProse();
      const blockLines: string[] = [line];
      let closed = false;
      i++;
      while (i < lines.length) {
        const cur = lines[i] ?? "";
        // If fence was inside a blockquote and blockquote ended, close before cur
        if (
          fenceOpen.quotePrefix.length > 0 &&
          stripMatchingQuotePrefix(cur, fenceOpen.quotePrefix) === undefined
        ) {
          blockLines.push(
            `${fenceOpen.quotePrefix}${fenceOpen.indent}${fenceOpen.fenceChar.repeat(fenceOpen.fenceLen)}`,
          );
          closed = true;
          break;
        }
        blockLines.push(cur);
        if (isFenceClose(cur, fenceOpen)) {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        blockLines.push(
          `${fenceOpen.quotePrefix}${fenceOpen.indent}${fenceOpen.fenceChar.repeat(fenceOpen.fenceLen)}`,
        );
      }
      segments.push({ kind: "fence", text: blockLines.join("\n") });
      continue;
    }

    // 2. Check block math $$...$$
    const quoteSplit = splitLeadingQuotePrefix(line);
    const mathOpenMatch = /^([ ]*)\$\$(.*)$/.exec(quoteSplit.rest);
    if (mathOpenMatch) {
      const quotePrefix = quoteSplit.quotePrefix;
      const indent = mathOpenMatch[1] ?? "";
      const rest = mathOpenMatch[2] ?? "";
      // Single-line $$expr$$
      const closingIdx = findUnescapedDoubleDollar(rest);
      if (closingIdx !== -1) {
        const afterClose = rest.slice(closingIdx + 2);
        if (afterClose.trim().length === 0) {
          flushProse();
          segments.push({ kind: "math_block", text: line });
          i++;
          continue;
        }
      } else {
        // Multi-line $$ block
        flushProse();
        const blockLines: string[] = [line];
        let closed = false;
        i++;
        while (i < lines.length) {
          const cur = lines[i] ?? "";
          if (
            quotePrefix.length > 0 &&
            stripMatchingQuotePrefix(cur, quotePrefix) === undefined
          ) {
            blockLines.push(`${quotePrefix}${indent}$$`);
            closed = true;
            break;
          }
          blockLines.push(cur);
          const checkLine =
            quotePrefix.length > 0
              ? (stripMatchingQuotePrefix(cur, quotePrefix) ?? "")
              : cur;
          if (findUnescapedDoubleDollar(checkLine) !== -1) {
            closed = true;
            i++;
            break;
          }
          i++;
        }
        if (!closed) {
          blockLines.push(`${quotePrefix}${indent}$$`);
        }
        segments.push({ kind: "math_block", text: blockLines.join("\n") });
        continue;
      }
    }

    proseLines.push(line);
    i++;
  }

  flushProse();
  return segments;
}

function findUnescapedDoubleDollar(text: string): number {
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "$" && text[i + 1] === "$") {
      return i;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Inline code span splitting (CommonMark exact-backtick-length rule)
// ---------------------------------------------------------------------------

interface InlineChunk {
  kind: "code" | "text";
  text: string;
}

function splitInlineCodeSpans(input: string): InlineChunk[] {
  const chunks: InlineChunk[] = [];
  let textStart = 0;
  let i = 0;

  while (i < input.length) {
    if (input[i] === "\\") {
      i += 2;
      continue;
    }
    if (input[i] === "`") {
      let openLen = 0;
      while (i + openLen < input.length && input[i + openLen] === "`") {
        openLen++;
      }
      // Search for matching closing backtick run of exact length `openLen`
      // without crossing a blank line (\n\n).
      let j = i + openLen;
      let foundEnd = -1;
      while (j < input.length) {
        if (input[j] === "\n" && input[j + 1] === "\n") {
          break;
        }
        if (input[j] === "`") {
          let closeLen = 0;
          while (j + closeLen < input.length && input[j + closeLen] === "`") {
            closeLen++;
          }
          if (closeLen === openLen) {
            foundEnd = j + closeLen;
            break;
          }
          j += closeLen;
          continue;
        }
        j++;
      }

      if (foundEnd !== -1) {
        if (i > textStart) {
          chunks.push({ kind: "text", text: input.slice(textStart, i) });
        }
        chunks.push({ kind: "code", text: input.slice(i, foundEnd) });
        i = foundEnd;
        textStart = foundEnd;
        continue;
      }

      // No matching closing backticks -> literal text
      i += openLen;
      continue;
    }
    i++;
  }

  if (textStart < input.length) {
    chunks.push({ kind: "text", text: input.slice(textStart) });
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// HTML entity sanitization (outside code & math)
// ---------------------------------------------------------------------------

function sanitizeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g,
    (
      match: string,
      dec: string | undefined,
      hex: string | undefined,
      named: string | undefined,
    ) => {
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        if (
          Number.isFinite(cp) &&
          cp >= 1 &&
          cp <= 0x10ffff &&
          (cp < 0xd800 || cp > 0xdfff)
        ) {
          return match;
        }
        return `&amp;${match.slice(1)}`;
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (
          Number.isFinite(cp) &&
          cp >= 1 &&
          cp <= 0x10ffff &&
          (cp < 0xd800 || cp > 0xdfff)
        ) {
          return match;
        }
        return `&amp;${match.slice(1)}`;
      }
      if (named !== undefined) {
        if (SUPPORTED_NAMED_ENTITIES.has(named)) {
          return match;
        }
        const decoded = COMMON_HTML5_ENTITIES[named];
        if (decoded !== undefined) {
          return decoded;
        }
        return `&amp;${named};`;
      }
      return match;
    },
  );
}

// ---------------------------------------------------------------------------
// Markdown link reference definitions & protected inline HTML skipper
// ---------------------------------------------------------------------------

interface MarkdownRefDef {
  url: string;
  title: string;
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

const REF_DEF_SINGLE_LINE_RE =
  /^[ ]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))(?:[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\)))?[ \t]*$/;
const REF_DEF_LABEL_ONLY_RE = /^[ ]{0,3}\[([^\]]+)\]:[ \t]*$/;
const REF_DEF_URL_LINE_RE =
  /^[ \t]*(?:<([^>\n]+)>|([^\s]+))(?:[ \t]+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\)))?[ \t]*$/;

function collectAndFilterMarkdownRefDefs(segments: DocumentSegment[]): {
  segments: DocumentSegment[];
  refDefs: Map<string, MarkdownRefDef>;
} {
  const refDefs = new Map<string, MarkdownRefDef>();
  const filteredSegments: DocumentSegment[] = [];

  for (const seg of segments) {
    if (seg.kind !== "prose") {
      filteredSegments.push(seg);
      continue;
    }

    const lines = seg.text.split("\n");
    const keptLines: string[] = [];
    let inHtmlPre = false;
    let i = 0;

    while (i < lines.length) {
      const line = lines[i] ?? "";
      // Track multi-line <pre>...</pre> so we never touch ref-like lines inside HTML code blocks
      const lower = line.toLowerCase();
      const preOpens = lower.match(/<pre(?:\s[^>]*)?>/g)?.length ?? 0;
      const preCloses = lower.match(/<\/pre>/g)?.length ?? 0;
      const wasInPre = inHtmlPre;
      if (preOpens > preCloses) inHtmlPre = true;
      else if (preCloses > preOpens) inHtmlPre = false;

      if (wasInPre || preOpens > 0) {
        keptLines.push(line);
        i++;
        continue;
      }

      const singleMatch = REF_DEF_SINGLE_LINE_RE.exec(line);
      if (singleMatch) {
        const rawLabel = singleMatch[1] ?? "";
        if (!rawLabel.trim().startsWith("^")) {
          const url = (singleMatch[2] ?? singleMatch[3] ?? "").trim();
          const title = (
            singleMatch[4] ??
            singleMatch[5] ??
            singleMatch[6] ??
            ""
          ).trim();
          const key = normalizeRefLabel(rawLabel);
          if (key.length > 0 && url.length > 0 && !refDefs.has(key)) {
            refDefs.set(key, { url, title });
          }
          if (!isValidLinkHref(url)) {
            i++;
            continue;
          }
        }
      } else {
        const labelOnly = REF_DEF_LABEL_ONLY_RE.exec(line);
        const nextLine = lines[i + 1];
        if (labelOnly && nextLine !== undefined) {
          const rawLabel = labelOnly[1] ?? "";
          const urlMatch = REF_DEF_URL_LINE_RE.exec(nextLine);
          if (!rawLabel.trim().startsWith("^") && urlMatch) {
            const url = (urlMatch[1] ?? urlMatch[2] ?? "").trim();
            const title = (
              urlMatch[3] ??
              urlMatch[4] ??
              urlMatch[5] ??
              ""
            ).trim();
            const key = normalizeRefLabel(rawLabel);
            if (key.length > 0 && url.length > 0 && !refDefs.has(key)) {
              refDefs.set(key, { url, title });
            }
            if (!isValidLinkHref(url)) {
              i += 2;
              continue;
            }
          }
        }
      }

      keptLines.push(line);
      i++;
    }

    filteredSegments.push({ kind: "prose", text: keptLines.join("\n") });
  }

  return { segments: filteredSegments, refDefs };
}

function trySkipProtectedInlineHtml(
  text: string,
  startIndex: number,
  getLower: () => string,
): number {
  if (text[startIndex] !== "<") return -1;
  const tag = tryParseHtmlTag(text, startIndex);
  if (!tag || tag.closing || tag.selfClosing || !tag.attrsValidSyntax) {
    return -1;
  }
  if (
    tag.name !== "code" &&
    tag.name !== "pre" &&
    tag.name !== "tg-math" &&
    tag.name !== "tg-math-block"
  ) {
    return -1;
  }
  const hasBareWordAttr = tag.attrs.some((a) => a.value === undefined);
  if (hasBareWordAttr) return -1;

  const closePat = `</${tag.name}>`;
  const closeIdx = getLower().indexOf(closePat, tag.endIndex);
  if (closeIdx === -1) return -1;
  return closeIdx + closePat.length;
}

function buildBracketMatchMap(text: string): Map<number, number> {
  const map = new Map<number, number>();
  const stack: number[] = [];
  let lowerCache: string | undefined;
  const getLower = (): string => {
    lowerCache ??= text.toLowerCase();
    return lowerCache;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "<") {
      const skipEnd = trySkipProtectedInlineHtml(text, i, getLower);
      if (skipEnd !== -1) {
        i = skipEnd;
        continue;
      }
    }
    if (ch === "[") {
      stack.push(i);
    } else if (ch === "]") {
      const openIdx = stack.pop();
      if (openIdx !== undefined) {
        map.set(openIdx, i);
      }
    }
    i++;
  }

  return map;
}

// ---------------------------------------------------------------------------
// Markdown images & dangerous links sanitizer (O(N) balanced bracket parser)
// ---------------------------------------------------------------------------

interface ParsedMarkdownLink {
  isImage: boolean;
  label: string;
  openBracket: number;
  closeBracket: number;
  url: string;
  title: string;
  endIndex: number;
}

function tryParseMarkdownLink(
  text: string,
  startIndex: number,
  closeBracketAt: Map<number, number>,
  rangeEnd: number = text.length,
): ParsedMarkdownLink | undefined {
  const isImage = text[startIndex] === "!";
  const openBracket = isImage ? startIndex + 1 : startIndex;
  if (text[openBracket] !== "[") return undefined;

  // Skip footnote definitions/refs like [^id]
  if (!isImage && text[openBracket + 1] === "^") return undefined;

  const closeBracket = closeBracketAt.get(openBracket);
  if (closeBracket === undefined || closeBracket >= rangeEnd) return undefined;
  if (closeBracket + 1 >= rangeEnd || text[closeBracket + 1] !== "(") {
    return undefined;
  }

  const label = text.slice(openBracket + 1, closeBracket);

  // Parse destination & optional title inside (...)
  let j = closeBracket + 2;
  while (j < rangeEnd && (text[j] === " " || text[j] === "\t")) j++;

  let url = "";
  if (text[j] === "<") {
    j++;
    const urlStart = j;
    while (j < rangeEnd && text[j] !== ">" && text[j] !== "\n") {
      if (text[j] === "\\") {
        j += 2;
        continue;
      }
      j++;
    }
    if (j >= rangeEnd || text[j] !== ">") return undefined;
    url = text.slice(urlStart, j);
    j++;
  } else {
    const urlStart = j;
    let parenDepth = 0;
    while (j < rangeEnd) {
      const ch = text[j];
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n") break;
      if (ch === "(") {
        parenDepth++;
        if (parenDepth > 32) return undefined;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      j++;
    }
    url = text.slice(urlStart, j);
  }

  while (j < rangeEnd && (text[j] === " " || text[j] === "\t")) j++;

  let title = "";
  if (j < rangeEnd && (text[j] === '"' || text[j] === "'" || text[j] === "(")) {
    const openQuote = text[j];
    const closeQuote = openQuote === "(" ? ")" : openQuote;
    j++;
    const titleStart = j;
    while (j < rangeEnd && text[j] !== closeQuote) {
      if (text[j] === "\\") {
        j += 2;
        continue;
      }
      if (text[j] === "\n" && text[j + 1] === "\n") return undefined;
      j++;
    }
    if (j >= rangeEnd || text[j] !== closeQuote) return undefined;
    title = text.slice(titleStart, j).replace(/\\(["'()\\])/g, "$1");
    j++;
    while (j < rangeEnd && (text[j] === " " || text[j] === "\t")) j++;
  }

  if (j >= rangeEnd || text[j] !== ")") return undefined;

  return {
    isImage,
    label,
    openBracket,
    closeBracket,
    url: url.trim(),
    title: title.trim(),
    endIndex: j + 1,
  };
}

interface ParsedMarkdownRefLink {
  isImage: boolean;
  label: string;
  openBracket: number;
  closeBracket: number;
  refKey: string;
  endIndex: number;
}

function tryParseMarkdownRefLink(
  text: string,
  startIndex: number,
  closeBracketAt: Map<number, number>,
  refDefs: Map<string, MarkdownRefDef>,
  rangeEnd: number,
): ParsedMarkdownRefLink | undefined {
  if (refDefs.size === 0) return undefined;
  const isImage = text[startIndex] === "!";
  const openBracket = isImage ? startIndex + 1 : startIndex;
  if (text[openBracket] !== "[") return undefined;
  if (!isImage && text[openBracket + 1] === "^") return undefined;

  const closeBracket = closeBracketAt.get(openBracket);
  if (closeBracket === undefined || closeBracket >= rangeEnd) return undefined;

  const label = text.slice(openBracket + 1, closeBracket);

  // Full [label][ref] or collapsed [label][]
  if (closeBracket + 1 < rangeEnd && text[closeBracket + 1] === "[") {
    const refClose = closeBracketAt.get(closeBracket + 1);
    if (refClose !== undefined && refClose < rangeEnd) {
      const rawRef = text.slice(closeBracket + 2, refClose);
      const refKey = normalizeRefLabel(rawRef.length === 0 ? label : rawRef);
      if (refKey.length > 0 && refDefs.has(refKey)) {
        return {
          isImage,
          label,
          openBracket,
          closeBracket,
          refKey,
          endIndex: refClose + 1,
        };
      }
    }
    return undefined;
  }

  // Shortcut [id] or ![id] — do not match link reference definitions `[id]:`
  if (closeBracket + 1 < rangeEnd && text[closeBracket + 1] === ":") {
    return undefined;
  }
  const refKey = normalizeRefLabel(label);
  if (refKey.length > 0 && refDefs.has(refKey)) {
    return {
      isImage,
      label,
      openBracket,
      closeBracket,
      refKey,
      endIndex: closeBracket + 1,
    };
  }
  return undefined;
}

function sanitizeImageFallbackText(
  label: string,
  title: string,
  url: string,
  insideLink: boolean,
): string {
  const raw = label.trim() || title || (isDangerousScheme(url) ? "" : url);
  if (insideLink) {
    return raw.replaceAll("[", "\\[").replaceAll("]", "\\]");
  }
  return raw;
}

function sanitizeMarkdownLinksAndImagesInText(
  text: string,
  refDefs: Map<string, MarkdownRefDef> = new Map(),
): string {
  if (!text.includes("[")) return text;

  const closeBracketAt = buildBracketMatchMap(text);
  let lowerCache: string | undefined;
  const getLower = (): string => {
    lowerCache ??= text.toLowerCase();
    return lowerCache;
  };

  const sanitizeRange = (
    rangeStart: number,
    rangeEnd: number,
    insideLink: boolean,
    depth: number,
  ): string => {
    let out = "";
    let i = rangeStart;

    while (i < rangeEnd) {
      const ch = text[i]!;
      if (ch === "\\") {
        const nextIdx = Math.min(rangeEnd, i + 2);
        out += text.slice(i, nextIdx);
        i = nextIdx;
        continue;
      }

      if (ch === "<") {
        const skipEnd = trySkipProtectedInlineHtml(text, i, getLower);
        if (skipEnd !== -1 && skipEnd <= rangeEnd) {
          out += text.slice(i, skipEnd);
          i = skipEnd;
          continue;
        }
      }

      if (ch === "!" && i + 1 < rangeEnd && text[i + 1] === "[") {
        const parsed = tryParseMarkdownLink(text, i, closeBracketAt, rangeEnd);
        if (parsed) {
          const { label, url, title, endIndex } = parsed;
          if (
            label.trim().length > 0 &&
            (isValidTgEmojiUrl(url) || isValidTgTimeUrl(url))
          ) {
            out += text.slice(i, endIndex);
          } else if (!insideLink && isValidHttpUrl(url)) {
            const linkLabel = label.trim() || title || url;
            out += formatSafeMarkdownLink(linkLabel, url);
          } else {
            out += sanitizeImageFallbackText(label, title, url, insideLink);
          }
          i = endIndex;
          continue;
        }

        const refParsed = tryParseMarkdownRefLink(
          text,
          i,
          closeBracketAt,
          refDefs,
          rangeEnd,
        );
        if (refParsed) {
          const def = refDefs.get(refParsed.refKey)!;
          const { label, endIndex } = refParsed;
          if (
            label.trim().length > 0 &&
            (isValidTgEmojiUrl(def.url) || isValidTgTimeUrl(def.url))
          ) {
            out += `![${label}](${def.url})`;
          } else if (!insideLink && isValidHttpUrl(def.url)) {
            const linkLabel = label.trim() || def.title || def.url;
            out += formatSafeMarkdownLink(linkLabel, def.url);
          } else {
            out += sanitizeImageFallbackText(
              label,
              def.title,
              def.url,
              insideLink,
            );
          }
          i = endIndex;
          continue;
        }
      }

      if (ch === "[") {
        const parsed = tryParseMarkdownLink(text, i, closeBracketAt, rangeEnd);
        if (parsed) {
          const { label, openBracket, closeBracket, url, endIndex } = parsed;
          const cleanLabel =
            depth < 32
              ? sanitizeRange(openBracket + 1, closeBracket, true, depth + 1)
              : label;
          if (!insideLink && isValidLinkHref(url)) {
            if (cleanLabel === label) {
              out += text.slice(i, endIndex);
            } else {
              out += `[${cleanLabel}](${url}${parsed.title ? ` "${parsed.title}"` : ""})`;
            }
          } else {
            // Disallowed link scheme (javascript:, data:, tg://photo) or nested link -> plain text
            out += cleanLabel;
          }
          i = endIndex;
          continue;
        }

        const refParsed = tryParseMarkdownRefLink(
          text,
          i,
          closeBracketAt,
          refDefs,
          rangeEnd,
        );
        if (refParsed) {
          const def = refDefs.get(refParsed.refKey)!;
          const { label, openBracket, closeBracket, endIndex } = refParsed;
          const cleanLabel =
            depth < 32
              ? sanitizeRange(openBracket + 1, closeBracket, true, depth + 1)
              : label;
          if (!insideLink && isValidLinkHref(def.url)) {
            if (cleanLabel === label) {
              out += text.slice(i, endIndex);
            } else {
              out += `[${cleanLabel}]${text.slice(closeBracket + 1, endIndex)}`;
            }
          } else {
            out += cleanLabel;
          }
          i = endIndex;
          continue;
        }
      }

      out += ch;
      i++;
    }

    return out;
  };

  return sanitizeRange(0, text.length, false, 0);
}

// ---------------------------------------------------------------------------
// Currency $ vs Inline LaTeX $...$ detection
// ---------------------------------------------------------------------------

interface InlineMathProtectedChunk {
  kind: "math" | "text";
  text: string;
}

const CURRENCY_START_RE = /^\d+(?:,\d{3})*(?:\.\d+)?(?:[kKmMbBtT]\b)?/;
const LATEX_SIGNAL_RE = /[\\^_{}=<>+\-*/()[\]|!]/;

function isLikelyInlineLatex(inner: string, afterClosingChar: string): boolean {
  if (inner.length === 0) return false;
  if (/^\s/.test(inner) || /\s$/.test(inner)) return false;
  if (inner.includes("\n")) return false;
  if (/^\d/.test(afterClosingChar)) return false;

  // Currency range or currency followed by prose, e.g. "1,000-" or "10 and"
  if (/^\d+(?:,\d{3})*(?:\.\d+)?(?:[kKmMbBtT])?\s*[-–—~/]\s*$/.test(inner)) {
    return false;
  }

  // If it starts with a currency-like amount followed by a space and English words
  // without strong math signals, treat as currency.
  const currMatch = CURRENCY_START_RE.exec(inner);
  if (currMatch) {
    const rest = inner.slice(currMatch[0].length);
    if (rest.length > 0 && !LATEX_SIGNAL_RE.test(rest)) {
      return false;
    }
    if (/^\s+[a-zA-Z]{2,}/.test(rest) && !/[\\^_{}=]/.test(rest)) {
      return false;
    }
  }

  return true;
}

function findInlineDoubleDollarClose(text: string, fromIndex: number): number {
  for (let i = fromIndex; i < text.length - 1; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "$" && text[i + 1] === "$") {
      if (text[i + 2] === "$") {
        while (i + 1 < text.length && text[i + 1] === "$") i++;
        continue;
      }
      return i;
    }
  }
  return -1;
}

function splitAndSanitizeInlineMath(text: string): InlineMathProtectedChunk[] {
  if (!text.includes("$")) {
    return [{ kind: "text", text }];
  }

  // Process per paragraph (separated by blank lines) so a currency $ in one
  // paragraph never pairs across paragraphs.
  const parts = text.split(/(\n[ \t]*\n)/);
  const result: InlineMathProtectedChunk[] = [];

  for (const part of parts) {
    if (/^\n[ \t]*\n$/.test(part) || !part.includes("$")) {
      result.push({ kind: "text", text: part });
      continue;
    }

    let lowerPart: string | undefined;
    const getLowerPart = (): string => {
      lowerPart ??= part.toLowerCase();
      return lowerPart;
    };

    const closeBracketAt = part.includes("](")
      ? buildBracketMatchMap(part)
      : undefined;
    const urlSkipEnd = new Map<number, number>();

    // Collect positions of unescaped single `$` and inline `$$...$$` pairs,
    // skipping HTML tags (including `href` attributes), `<code>`/`<tg-math>`,
    // Markdown link destinations `](url)`, and link reference definition lines.
    const positions: number[] = [];
    const doubleDollarRanges: Array<{ start: number; end: number }> = [];

    let i = 0;
    while (i < part.length) {
      const skipTo = urlSkipEnd.get(i);
      if (skipTo !== undefined) {
        i = skipTo;
        continue;
      }

      // Skip link reference definition lines so `$` inside ref URLs is untouched
      if (i === 0 || part[i - 1] === "\n") {
        const nlIdx = part.indexOf("\n", i);
        const lineEnd = nlIdx === -1 ? part.length : nlIdx;
        const lineText = part.slice(i, lineEnd);
        if (REF_DEF_SINGLE_LINE_RE.test(lineText)) {
          i = lineEnd + 1;
          continue;
        }
      }

      const ch = part[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }

      if (ch === "<") {
        const protectedEnd = trySkipProtectedInlineHtml(part, i, getLowerPart);
        if (protectedEnd !== -1) {
          i = protectedEnd;
          continue;
        }
        const tag = tryParseHtmlTag(part, i);
        if (tag) {
          i = tag.endIndex;
          continue;
        }
      }

      if (
        closeBracketAt !== undefined &&
        ((ch === "!" && part[i + 1] === "[") || ch === "[")
      ) {
        const parsed = tryParseMarkdownLink(part, i, closeBracketAt);
        if (parsed) {
          // Record URL destination range (from `(` to `)`) to skip `$` in URLs
          urlSkipEnd.set(parsed.closeBracket + 1, parsed.endIndex);
        }
      }

      if (ch === "$") {
        if (part[i + 1] === "$") {
          if (part[i + 2] === "$") {
            while (i + 1 < part.length && part[i + 1] === "$") i++;
            i++;
            continue;
          }
          const closeIdx = findInlineDoubleDollarClose(part, i + 2);
          if (closeIdx !== -1 && closeIdx > i + 2) {
            doubleDollarRanges.push({ start: i, end: closeIdx + 2 });
            i = closeIdx + 2;
            continue;
          }
          i += 2;
          continue;
        }
        positions.push(i);
      }

      i++;
    }

    if (positions.length < 2 && doubleDollarRanges.length === 0) {
      result.push({ kind: "text", text: part });
      continue;
    }

    const spansDoubleDollar = (from: number, to: number): boolean => {
      for (const dd of doubleDollarRanges) {
        if (dd.start >= from && dd.start < to) return true;
      }
      return false;
    };

    const escapePositions = new Set<number>();
    const mathRanges: Array<{ start: number; end: number }> = [
      ...doubleDollarRanges,
    ];
    let escapedAnyCurrency = false;

    let p = 0;
    while (p < positions.length) {
      const start = positions[p]!;
      if (p + 1 < positions.length) {
        const end = positions[p + 1]!;
        const inner = part.slice(start + 1, end);
        const afterChar = part[end + 1] ?? "";
        if (
          !spansDoubleDollar(start, end) &&
          isLikelyInlineLatex(inner, afterChar)
        ) {
          mathRanges.push({ start, end: end + 1 });
          p += 2;
          continue;
        }
        if (/^\d/.test(part[start + 1] ?? "")) {
          escapePositions.add(start);
          escapedAnyCurrency = true;
        }
        p += 1;
      } else {
        if (escapedAnyCurrency && /^\d/.test(part[start + 1] ?? "")) {
          escapePositions.add(start);
        }
        p += 1;
      }
    }

    mathRanges.sort((a, b) => a.start - b.start);

    // Build output chunks with protected math spans and escaped currency $
    let cursor = 0;
    let mathIdx = 0;

    const emitTextRange = (from: number, to: number): void => {
      if (from >= to) return;
      let buf = "";
      for (let idx = from; idx < to; idx++) {
        if (escapePositions.has(idx)) {
          buf += "\\$";
        } else {
          buf += part[idx]!;
        }
      }
      if (buf.length > 0) {
        result.push({ kind: "text", text: buf });
      }
    };

    while (mathIdx < mathRanges.length) {
      const range = mathRanges[mathIdx]!;
      emitTextRange(cursor, range.start);
      result.push({ kind: "math", text: part.slice(range.start, range.end) });
      cursor = range.end;
      mathIdx++;
    }
    emitTextRange(cursor, part.length);
  }

  return result;
}

// ---------------------------------------------------------------------------
// HTML parser, attribute validator, excluded-tag converter & tag balancer
// ---------------------------------------------------------------------------

interface ParsedAttr {
  name: string;
  value: string | undefined;
}

interface ParsedHtmlTag {
  raw: string;
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: ParsedAttr[];
  attrsValidSyntax: boolean;
  endIndex: number;
}

function parseHtmlAttributes(rawAttrs: string): {
  attrs: ParsedAttr[];
  validSyntax: boolean;
} {
  const attrs: ParsedAttr[] = [];
  let i = 0;
  const len = rawAttrs.length;

  while (i < len) {
    while (i < len && /\s/.test(rawAttrs[i]!)) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && /[a-zA-Z0-9_-]/.test(rawAttrs[i]!)) i++;
    if (i === nameStart) {
      return { attrs, validSyntax: false };
    }
    const name = rawAttrs.slice(nameStart, i).toLowerCase();

    while (i < len && /\s/.test(rawAttrs[i]!)) i++;

    let value: string | undefined;
    if (rawAttrs[i] === "=") {
      i++;
      while (i < len && /\s/.test(rawAttrs[i]!)) i++;
      const quote = rawAttrs[i];
      if (quote === '"' || quote === "'") {
        i++;
        const valStart = i;
        while (i < len && rawAttrs[i] !== quote) i++;
        if (i >= len) return { attrs, validSyntax: false };
        value = rawAttrs.slice(valStart, i);
        i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s"'=<>`]/.test(rawAttrs[i]!)) i++;
        if (i === valStart) return { attrs, validSyntax: false };
        value = rawAttrs.slice(valStart, i);
      }
    }

    attrs.push({ name, value });
  }

  return { attrs, validSyntax: true };
}

function tryParseHtmlTag(
  text: string,
  startIndex: number,
): ParsedHtmlTag | undefined {
  if (text[startIndex] !== "<") return undefined;
  let i = startIndex + 1;
  if (i >= text.length) return undefined;

  const closing = text[i] === "/";
  if (closing) i++;

  if (i >= text.length || !/[a-zA-Z]/.test(text[i]!)) return undefined;

  const nameStart = i;
  while (i < text.length && /[a-zA-Z0-9-]/.test(text[i]!)) i++;
  const name = text.slice(nameStart, i).toLowerCase();

  // Scan until closing `>`, respecting quoted attribute values
  const attrStart = i;
  let quote: string | undefined;
  while (i < text.length) {
    const ch = text[i]!;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "<") {
      // Unclosed tag before another `<`
      return undefined;
    }
    if (ch === ">") {
      break;
    }
    i++;
  }

  if (i >= text.length || text[i] !== ">") return undefined;

  let attrSlice = text.slice(attrStart, i);
  let selfClosing = false;
  if (!closing && attrSlice.trimEnd().endsWith("/")) {
    selfClosing = true;
    attrSlice = attrSlice.trimEnd().slice(0, -1);
  }

  // Closing tags cannot have attributes
  if (closing && attrSlice.trim().length > 0) {
    return {
      raw: text.slice(startIndex, i + 1),
      name,
      closing: true,
      selfClosing: false,
      attrs: [],
      attrsValidSyntax: false,
      endIndex: i + 1,
    };
  }

  // Require whitespace (or end) after tag name so `<a_b>` or `<i, b>` is detected cleanly
  if (attrSlice.length > 0 && !/^\s/.test(attrSlice)) {
    return {
      raw: text.slice(startIndex, i + 1),
      name,
      closing,
      selfClosing,
      attrs: [],
      attrsValidSyntax: false,
      endIndex: i + 1,
    };
  }

  const parsedAttrs = parseHtmlAttributes(attrSlice);
  return {
    raw: text.slice(startIndex, i + 1),
    name,
    closing,
    selfClosing,
    attrs: parsedAttrs.attrs,
    attrsValidSyntax: parsedAttrs.validSyntax,
    endIndex: i + 1,
  };
}

function getAttr(attrs: ParsedAttr[], name: string): string | undefined {
  for (const attr of attrs) {
    if (attr.name === name) return attr.value;
  }
  return undefined;
}

function hasAttr(attrs: ParsedAttr[], name: string): boolean {
  return attrs.some((attr) => attr.name === name);
}

interface StackEntry {
  name: string;
  openTag: string;
  mode: "emit" | "unwrap" | "drop";
  isDetails?: boolean;
  detailsHasSummary?: boolean;
  detailsBuffer?: string;
}

function isInsideRawHtmlCode(stack: StackEntry[]): boolean {
  for (let i = stack.length - 1; i >= 0; i--) {
    const e = stack[i]!;
    if (e.mode === "emit" && (e.name === "pre" || e.name === "code")) {
      return true;
    }
  }
  return false;
}

function isInsideNonDetailsBlockHtml(stack: StackEntry[]): boolean {
  for (let i = stack.length - 1; i >= 0; i--) {
    const e = stack[i]!;
    if (e.mode !== "emit") continue;
    if (e.name === "details") return false;
    if (NON_DETAILS_BLOCK_HTML_TAGS.has(e.name)) return true;
  }
  return false;
}

function isInsideAnchor(stack: StackEntry[]): boolean {
  return stack.some((e) => e.mode === "emit" && e.name === "a");
}

function isInsideTableCell(stack: StackEntry[]): boolean {
  return stack.some(
    (e) => e.mode === "emit" && (e.name === "td" || e.name === "th"),
  );
}

function getNearestEmittedBlockTag(stack: StackEntry[]): string | undefined {
  for (let i = stack.length - 1; i >= 0; i--) {
    const e = stack[i]!;
    if (e.mode === "emit" && SUPPORTED_BLOCK_TAGS.has(e.name)) {
      return e.name;
    }
  }
  return undefined;
}

function buildValidatedSupportedTag(
  tag: ParsedHtmlTag,
  stack: StackEntry[],
):
  | { action: "emit"; openTag: string; voidTag?: boolean }
  | { action: "unwrap" }
  | { action: "escape" } {
  const { name, attrs, attrsValidSyntax, selfClosing } = tag;

  // Reject junk non-HTML prose like `<b and c>` or `<i, b>` where attributes have
  // no valid syntax or bare non-boolean words on attribute-less tags.
  if (!attrsValidSyntax) {
    return { action: "escape" };
  }

  const hasBareWordAttr = attrs.some((a) => a.value === undefined);

  // Telegram table cells (<td>/<th>) only allow inline formatting; unwrap any
  // nested block HTML tags (including nested <table>, <tr>, <td>, <p>, <ul>, etc.).
  if (
    isInsideTableCell(stack) &&
    (SUPPORTED_BLOCK_TAGS.has(name) || name === "hr")
  ) {
    return { action: "unwrap" };
  }

  const nearestBlock = getNearestEmittedBlockTag(stack);

  switch (name) {
    case "b":
    case "strong":
    case "i":
    case "em":
    case "u":
    case "ins":
    case "s":
    case "strike":
    case "del":
    case "mark":
    case "tg-spoiler":
    case "sub":
    case "sup":
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
    case "p":
    case "pre":
    case "footer":
    case "ul":
    case "aside":
    case "tg-math":
    case "tg-math-block": {
      if (hasBareWordAttr) return { action: "escape" };
      return { action: "emit", openTag: `<${name}>` };
    }

    case "caption":
    case "tr": {
      if (hasBareWordAttr) return { action: "escape" };
      if (nearestBlock !== "table") return { action: "unwrap" };
      return { action: "emit", openTag: `<${name}>` };
    }

    case "summary": {
      if (hasBareWordAttr) return { action: "escape" };
      if (nearestBlock !== "details") return { action: "unwrap" };
      return { action: "emit", openTag: "<summary>" };
    }

    case "cite": {
      if (hasBareWordAttr) return { action: "escape" };
      const insideQuote = stack.some(
        (e) =>
          e.mode === "emit" && (e.name === "blockquote" || e.name === "aside"),
      );
      if (!insideQuote) {
        return { action: "unwrap" };
      }
      return { action: "emit", openTag: "<cite>" };
    }

    case "br": {
      if (hasBareWordAttr) return { action: "escape" };
      return {
        action: "emit",
        openTag: selfClosing ? "<br/>" : "<br>",
        voidTag: true,
      };
    }

    case "hr": {
      if (hasBareWordAttr) return { action: "escape" };
      return { action: "emit", openTag: "<hr/>", voidTag: true };
    }

    case "input": {
      const typeVal = getAttr(attrs, "type")?.toLowerCase();
      if (typeVal !== "checkbox") {
        return { action: "escape" };
      }
      const checked = hasAttr(attrs, "checked");
      const insideLi = stack.some((e) => e.mode === "emit" && e.name === "li");
      if (!insideLi) {
        return { action: "escape" };
      }
      return {
        action: "emit",
        openTag: checked
          ? '<input type="checkbox" checked>'
          : '<input type="checkbox">',
        voidTag: true,
      };
    }

    case "code": {
      if (hasBareWordAttr) return { action: "escape" };
      const top = stack[stack.length - 1];
      const cls = getAttr(attrs, "class")?.trim();
      if (
        top &&
        top.mode === "emit" &&
        top.name === "pre" &&
        cls &&
        /^language-[a-zA-Z0-9_+#.-]+$/.test(cls)
      ) {
        return {
          action: "emit",
          openTag: `<code class="${escapeHtmlAttr(cls)}">`,
        };
      }
      return { action: "emit", openTag: "<code>" };
    }

    case "a": {
      const href = getAttr(attrs, "href");
      const anchorName = getAttr(attrs, "name");
      if (href !== undefined) {
        if (!isValidLinkHref(href)) {
          return { action: "unwrap" };
        }
        return {
          action: "emit",
          openTag: `<a href="${escapeHtmlAttr(href.trim())}">`,
        };
      }
      if (anchorName !== undefined && anchorName.trim().length > 0) {
        return {
          action: "emit",
          openTag: `<a name="${escapeHtmlAttr(anchorName.trim())}">`,
        };
      }
      if (hasBareWordAttr) return { action: "escape" };
      return { action: "unwrap" };
    }

    case "tg-emoji": {
      const emojiId = getAttr(attrs, "emoji-id")?.trim();
      if (!emojiId || !DIGITS_RE.test(emojiId)) {
        return { action: "unwrap" };
      }
      return { action: "emit", openTag: `<tg-emoji emoji-id="${emojiId}">` };
    }

    case "tg-time": {
      const unix = getAttr(attrs, "unix")?.trim();
      const format = getAttr(attrs, "format");
      if (!unix || !SIGNED_INT_RE.test(unix)) {
        return { action: "unwrap" };
      }
      if (format !== undefined && !TG_TIME_FORMAT_RE.test(format)) {
        return { action: "unwrap" };
      }
      const fmtAttr =
        format !== undefined && format.length > 0
          ? ` format="${escapeHtmlAttr(format)}"`
          : "";
      return {
        action: "emit",
        openTag: `<tg-time unix="${unix}"${fmtAttr}>`,
      };
    }

    case "tg-reference": {
      const refName = getAttr(attrs, "name")?.trim();
      if (!refName) return { action: "unwrap" };
      return {
        action: "emit",
        openTag: `<tg-reference name="${escapeHtmlAttr(refName)}">`,
      };
    }

    case "blockquote": {
      const invalidBare = attrs.some(
        (a) => a.value === undefined && a.name !== "expandable",
      );
      if (invalidBare) return { action: "escape" };
      const expandable = hasAttr(attrs, "expandable");
      return {
        action: "emit",
        openTag: expandable ? "<blockquote expandable>" : "<blockquote>",
      };
    }

    case "details": {
      const invalidBare = attrs.some(
        (a) => a.value === undefined && a.name !== "open",
      );
      if (invalidBare) return { action: "escape" };
      const isOpen = hasAttr(attrs, "open");
      return {
        action: "emit",
        openTag: isOpen ? "<details open>" : "<details>",
      };
    }

    case "ol": {
      const invalidBare = attrs.some(
        (a) => a.value === undefined && a.name !== "reversed",
      );
      if (invalidBare) return { action: "escape" };
      const parts: string[] = [];
      const start = getAttr(attrs, "start")?.trim();
      if (start && SIGNED_INT_RE.test(start)) parts.push(`start="${start}"`);
      const type = getAttr(attrs, "type")?.trim();
      if (type && /^[aAiI1]$/.test(type)) parts.push(`type="${type}"`);
      if (hasAttr(attrs, "reversed")) parts.push("reversed");
      return {
        action: "emit",
        openTag: parts.length > 0 ? `<ol ${parts.join(" ")}>` : "<ol>",
      };
    }

    case "li": {
      if (hasBareWordAttr) return { action: "escape" };
      if (nearestBlock !== "ul" && nearestBlock !== "ol") {
        return { action: "unwrap" };
      }
      const parts: string[] = [];
      const val = getAttr(attrs, "value")?.trim();
      if (val && SIGNED_INT_RE.test(val)) parts.push(`value="${val}"`);
      const type = getAttr(attrs, "type")?.trim();
      if (type && /^[aAiI1]$/.test(type)) parts.push(`type="${type}"`);
      return {
        action: "emit",
        openTag: parts.length > 0 ? `<li ${parts.join(" ")}>` : "<li>",
      };
    }

    case "table": {
      const allowedBool = new Set(["bordered", "striped", "compact"]);
      const invalidBare = attrs.some(
        (a) => a.value === undefined && !allowedBool.has(a.name),
      );
      if (invalidBare) return { action: "escape" };
      if (stack.some((e) => e.mode === "emit" && e.name === "table")) {
        return { action: "unwrap" };
      }
      const flags: string[] = [];
      if (hasAttr(attrs, "bordered")) flags.push("bordered");
      if (hasAttr(attrs, "striped")) flags.push("striped");
      if (hasAttr(attrs, "compact")) flags.push("compact");
      return {
        action: "emit",
        openTag: flags.length > 0 ? `<table ${flags.join(" ")}>` : "<table>",
      };
    }

    case "th":
    case "td": {
      if (hasBareWordAttr) return { action: "escape" };
      if (nearestBlock !== "tr") return { action: "unwrap" };
      const parts: string[] = [];
      const colspan = getAttr(attrs, "colspan")?.trim();
      if (colspan && POSITIVE_INT_RE.test(colspan)) {
        parts.push(`colspan="${colspan}"`);
      }
      const rowspan = getAttr(attrs, "rowspan")?.trim();
      if (rowspan && POSITIVE_INT_RE.test(rowspan)) {
        parts.push(`rowspan="${rowspan}"`);
      }
      const align = getAttr(attrs, "align")?.trim().toLowerCase();
      if (align === "left" || align === "center" || align === "right") {
        parts.push(`align="${align}"`);
      }
      const valign = getAttr(attrs, "valign")?.trim().toLowerCase();
      if (valign === "top" || valign === "middle" || valign === "bottom") {
        parts.push(`valign="${valign}"`);
      }
      return {
        action: "emit",
        openTag:
          parts.length > 0 ? `<${name} ${parts.join(" ")}>` : `<${name}>`,
      };
    }

    default:
      return { action: "escape" };
  }
}

function convertExcludedMediaOpenTag(
  tag: ParsedHtmlTag,
  insideBlockHtml: boolean,
  insideAnchor: boolean,
): string {
  const { name, attrs } = tag;
  const src = getAttr(attrs, "src")?.trim() ?? "";
  const alt = getAttr(attrs, "alt")?.trim() ?? "";
  const title = getAttr(attrs, "title")?.trim() ?? "";

  const formatHttpMediaLink = (rawLabel: string, url: string): string => {
    const label = rawLabel.replaceAll("\n", " ").trim() || url;
    if (insideAnchor) {
      return sanitizeSafeTextFromAttr(label);
    }
    if (insideBlockHtml) {
      return `<a href="${escapeHtmlAttr(url)}">${sanitizeSafeTextFromAttr(label)}</a>`;
    }
    return formatSafeMarkdownLink(label, url);
  };

  if (name === "img") {
    const emojiMatch = TG_EMOJI_URL_RE.exec(src);
    if (emojiMatch && alt.length > 0) {
      const safeAlt = sanitizeMarkdownLinksAndImagesInText(
        sanitizeSafeTextFromAttr(alt),
      );
      return `<tg-emoji emoji-id="${emojiMatch[1]}">${safeAlt}</tg-emoji>`;
    }
    if (isValidHttpUrl(src)) {
      return formatHttpMediaLink(alt || title || src, src);
    }
    const rawFallback = alt || title || (isDangerousScheme(src) ? "" : src);
    const escapedFallback = sanitizeSafeTextFromAttr(rawFallback);
    return insideBlockHtml
      ? escapedFallback
      : sanitizeMarkdownLinksAndImagesInText(escapedFallback);
  }

  if (name === "tg-map") {
    const lat = getAttr(attrs, "lat")?.trim();
    const long = getAttr(attrs, "long")?.trim();
    if (
      lat &&
      long &&
      /^-?\d+(?:\.\d+)?$/.test(lat) &&
      /^-?\d+(?:\.\d+)?$/.test(long)
    ) {
      return `Location (${lat}, ${long})`;
    }
    return "";
  }

  // video, audio, tg-document
  if (isValidHttpUrl(src)) {
    return formatHttpMediaLink(alt || title || src, src);
  }
  const escapedFallback = sanitizeSafeTextFromAttr(alt || title || "");
  return insideBlockHtml
    ? escapedFallback
    : sanitizeMarkdownLinksAndImagesInText(escapedFallback);
}

function finalizeDetailsContent(openTag: string, body: string): string {
  // Check if body already has a <summary>...</summary>
  const summaryRe = /<summary>([\s\S]*?)<\/summary>/i;
  const match = summaryRe.exec(body);
  let normalizedBody: string;
  if (match) {
    const summaryText = (match[1] ?? "").trim();
    if (summaryText.length === 0) {
      normalizedBody = body.replace(summaryRe, "<summary>Details</summary>");
    } else {
      normalizedBody = body;
    }
  } else {
    normalizedBody = `<summary>Details</summary>${body}`;
  }

  // If the body after </summary> begins on a new line with a Markdown block
  // (heading, list, blockquote, fence, hr, table), ensure blank lines so
  // Telegram's Rich Markdown parser recognizes it as Markdown blocks.
  const afterSummaryIdx = normalizedBody.indexOf("</summary>");
  if (afterSummaryIdx !== -1) {
    const prefix = normalizedBody.slice(
      0,
      afterSummaryIdx + "</summary>".length,
    );
    let rest = normalizedBody.slice(afterSummaryIdx + "</summary>".length);
    if (
      rest.startsWith("\n") &&
      !rest.startsWith("\n\n") &&
      /^\n[ \t]*(?:#{1,6} |[-*+] |\d+\. |>|```|~~~|---|\|)/.test(rest)
    ) {
      rest = `\n${rest}`;
    }
    if (
      rest.includes("\n") &&
      rest.endsWith("\n") &&
      !rest.endsWith("\n\n") &&
      /\n[ \t]*(?:#{1,6} |[-*+] |\d+\. |>|```|~~~|---|\|)/.test(rest)
    ) {
      rest = `${rest}\n`;
    }
    normalizedBody = prefix + rest;
  }

  return `${openTag}${normalizedBody}</details>`;
}

function stripEmptyInlineFormattingTags(text: string): string {
  // Clean up empty pairs left over after misnested inline tag repair (e.g. `<i></i>`).
  // Never strip `<a name="..."></a>` anchors!
  let prev = text;
  const emptyInlineRe =
    /<(b|strong|i|em|u|ins|s|strike|del|mark|tg-spoiler|sub|sup)><\/\1>/g;
  for (let pass = 0; pass < 4; pass++) {
    const next = prev.replace(emptyInlineRe, "");
    if (next === prev) break;
    prev = next;
  }
  return prev;
}

function findUnclosedMathStopIndex(
  text: string,
  lowerText: string,
  startIdx: number,
  stack: StackEntry[],
): number {
  let stopIdx = text.length;

  // Stop at the earliest blank line (\n\n or \n[ \t]*\n)
  const blankLineRe = /\n[ \t]*\n/g;
  blankLineRe.lastIndex = startIdx;
  const blankMatch = blankLineRe.exec(text);
  if (blankMatch && blankMatch.index < stopIdx) {
    stopIdx = blankMatch.index;
  }

  // Stop before any closing tag matching an active emitted element on the stack
  for (let s = stack.length - 1; s >= 0; s--) {
    const entry = stack[s]!;
    if (entry.mode !== "emit") continue;
    const closePat = `</${entry.name}>`;
    const found = lowerText.indexOf(closePat, startIdx);
    if (found !== -1 && found < stopIdx) {
      stopIdx = found;
    }
  }

  return stopIdx;
}

function sanitizeSegmentsHtmlAndMarkdown(segments: DocumentSegment[]): string {
  const { segments: filteredSegments, refDefs } =
    collectAndFilterMarkdownRefDefs(segments);
  const stack: StackEntry[] = [];
  let rootOutput = "";

  const emit = (chunk: string): void => {
    // If inside an active <details> entry, buffer into the innermost <details>
    for (let idx = stack.length - 1; idx >= 0; idx--) {
      const entry = stack[idx]!;
      if (entry.isDetails) {
        entry.detailsBuffer = (entry.detailsBuffer ?? "") + chunk;
        return;
      }
    }
    rootOutput += chunk;
  };

  const closeTopEntry = (): void => {
    const entry = stack.pop();
    if (!entry) return;
    if (entry.isDetails) {
      const rendered = finalizeDetailsContent(
        entry.openTag,
        entry.detailsBuffer ?? "",
      );
      emit(rendered);
      return;
    }
    if (entry.mode === "emit") {
      emit(`</${entry.name}>`);
    }
  };

  const emitRawCodeChunk = (text: string): void => {
    let i = 0;
    while (i < text.length) {
      const ltIdx = text.indexOf("<", i);
      if (ltIdx === -1) {
        emit(sanitizeHtmlEntities(text.slice(i)));
        break;
      }
      if (ltIdx > i) {
        emit(sanitizeHtmlEntities(text.slice(i, ltIdx)));
      }
      const tag = tryParseHtmlTag(text, ltIdx);
      if (tag) {
        emit(escapeAngleBrackets(tag.raw));
        i = tag.endIndex;
        continue;
      }
      if (
        ltIdx + 1 < text.length &&
        (/[a-zA-Z]/.test(text[ltIdx + 1]!) ||
          (text[ltIdx + 1] === "/" &&
            ltIdx + 2 < text.length &&
            /[a-zA-Z]/.test(text[ltIdx + 2]!)))
      ) {
        emit("&lt;");
      } else {
        emit("<");
      }
      i = ltIdx + 1;
    }
  };

  const handleClosingSupportedTag = (tag: ParsedHtmlTag): void => {
    if (!tag.attrsValidSyntax) {
      emit(escapeAngleBrackets(tag.raw));
      return;
    }
    if (SUPPORTED_VOID_TAGS.has(tag.name)) {
      return;
    }

    let matchIdx = -1;
    for (let s = stack.length - 1; s >= 0; s--) {
      if (stack[s]!.name === tag.name) {
        matchIdx = s;
        break;
      }
    }

    if (matchIdx === -1) {
      return;
    }

    const reopenList: StackEntry[] = [];
    while (stack.length - 1 > matchIdx) {
      const top = stack[stack.length - 1]!;
      if (top.mode === "emit" && SUPPORTED_INLINE_TAGS.has(top.name)) {
        reopenList.push({
          name: top.name,
          openTag: top.openTag,
          mode: "emit",
        });
      }
      closeTopEntry();
    }

    closeTopEntry();

    for (let r = reopenList.length - 1; r >= 0; r--) {
      const entry = reopenList[r]!;
      emit(entry.openTag);
      stack.push(entry);
    }
  };

  const handleOpeningSupportedTag = (tag: ParsedHtmlTag): void => {
    const validated = buildValidatedSupportedTag(tag, stack);
    if (validated.action === "escape") {
      emit(escapeAngleBrackets(tag.raw));
      return;
    }
    if (validated.action === "unwrap") {
      if (
        tag.name === "td" ||
        tag.name === "th" ||
        tag.name === "tr" ||
        tag.name === "li" ||
        tag.name === "p" ||
        tag.name === "summary"
      ) {
        const cur = getCurrentBufferTail(stack, rootOutput);
        if (cur.length > 0 && !/[\s>]$/.test(cur)) {
          emit(" ");
        }
      }
      if (!tag.selfClosing && !SUPPORTED_VOID_TAGS.has(tag.name)) {
        stack.push({ name: tag.name, openTag: "", mode: "unwrap" });
      }
      return;
    }

    if (validated.voidTag) {
      emit(validated.openTag);
      return;
    }

    if (tag.selfClosing) {
      if (tag.name === "details") {
        emit(finalizeDetailsContent(validated.openTag, ""));
      } else {
        emit(`${validated.openTag}</${tag.name}>`);
      }
      return;
    }

    if (tag.name === "details") {
      stack.push({
        name: "details",
        openTag: validated.openTag,
        mode: "emit",
        isDetails: true,
        detailsHasSummary: false,
        detailsBuffer: "",
      });
      return;
    }

    if (tag.name === "summary") {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s]!.isDetails) {
          stack[s]!.detailsHasSummary = true;
          break;
        }
      }
    }

    emit(validated.openTag);
    stack.push({
      name: tag.name,
      openTag: validated.openTag,
      mode: "emit",
    });
  };

  const processHtmlInPlainText = (
    text: string,
    stopOnModeChange: boolean = false,
  ): number => {
    let lowerCache: string | undefined;
    const getLower = (): string => {
      lowerCache ??= text.toLowerCase();
      return lowerCache;
    };

    let i = 0;
    while (i < text.length) {
      if (isInsideRawHtmlCode(stack)) {
        const ltIdx = text.indexOf("<", i);
        if (ltIdx === -1) {
          emitRawCodeChunk(text.slice(i));
          return text.length;
        }
        if (ltIdx > i) {
          emitRawCodeChunk(text.slice(i, ltIdx));
        }
        const tag = tryParseHtmlTag(text, ltIdx);
        if (tag && tag.attrsValidSyntax) {
          const top = stack[stack.length - 1];
          if (
            tag.closing &&
            (tag.name === "code" || tag.name === "pre") &&
            stack.some((e) => e.mode === "emit" && e.name === tag.name)
          ) {
            handleClosingSupportedTag(tag);
            i = tag.endIndex;
            if (stopOnModeChange && !isInsideRawHtmlCode(stack)) {
              return i;
            }
            continue;
          }
          if (
            !tag.closing &&
            tag.name === "code" &&
            top &&
            top.mode === "emit" &&
            top.name === "pre"
          ) {
            handleOpeningSupportedTag(tag);
            i = tag.endIndex;
            continue;
          }
        }
        if (tag) {
          emit(escapeAngleBrackets(tag.raw));
          i = tag.endIndex;
          continue;
        }
        if (
          ltIdx + 1 < text.length &&
          (/[a-zA-Z]/.test(text[ltIdx + 1]!) ||
            (text[ltIdx + 1] === "/" &&
              ltIdx + 2 < text.length &&
              /[a-zA-Z]/.test(text[ltIdx + 2]!)))
        ) {
          emit("&lt;");
        } else {
          emit("<");
        }
        i = ltIdx + 1;
        continue;
      }

      const ltIdx = text.indexOf("<", i);
      if (ltIdx === -1) {
        emit(sanitizeHtmlEntities(text.slice(i)));
        return text.length;
      }

      if (ltIdx > i) {
        emit(sanitizeHtmlEntities(text.slice(i, ltIdx)));
      }

      // 1. HTML comment <!-- ... -->
      if (text.startsWith("<!--", ltIdx)) {
        const closeComment = text.indexOf("-->", ltIdx + 4);
        if (closeComment !== -1) {
          i = closeComment + 3;
          continue;
        }
        // Unclosed comment -> strip to end of chunk
        return text.length;
      }

      // 2. Markdown autolink <https://...> or <mailto:...> (sticky, O(1))
      AUTOLINK_URL_STICKY_RE.lastIndex = ltIdx;
      const autoLinkMatch = AUTOLINK_URL_STICKY_RE.exec(text);
      if (autoLinkMatch) {
        const url = autoLinkMatch[1]!;
        if (isInsideAnchor(stack)) {
          emit(sanitizeSafeTextFromAttr(url));
        } else if (isInsideNonDetailsBlockHtml(stack)) {
          emit(
            `<a href="${escapeHtmlAttr(url)}">${sanitizeSafeTextFromAttr(url)}</a>`,
          );
        } else {
          emit(formatSafeMarkdownLink(url, url));
        }
        i = ltIdx + autoLinkMatch[0].length;
        continue;
      }

      AUTOLINK_MAIL_STICKY_RE.lastIndex = ltIdx;
      const autoMailMatch = AUTOLINK_MAIL_STICKY_RE.exec(text);
      if (autoMailMatch) {
        const email = autoMailMatch[1]!;
        if (isInsideAnchor(stack)) {
          emit(sanitizeSafeTextFromAttr(email));
        } else if (isInsideNonDetailsBlockHtml(stack)) {
          emit(
            `<a href="${escapeHtmlAttr(`mailto:${email}`)}">${sanitizeSafeTextFromAttr(email)}</a>`,
          );
        } else {
          emit(formatSafeMarkdownLink(email, `mailto:${email}`));
        }
        i = ltIdx + autoMailMatch[0].length;
        continue;
      }

      // 3. Check if `<` starts an HTML tag
      const tag = tryParseHtmlTag(text, ltIdx);
      if (!tag) {
        if (
          ltIdx + 1 < text.length &&
          (/[a-zA-Z]/.test(text[ltIdx + 1]!) ||
            (text[ltIdx + 1] === "/" &&
              ltIdx + 2 < text.length &&
              /[a-zA-Z]/.test(text[ltIdx + 2]!)))
        ) {
          emit("&lt;");
        } else {
          emit("<");
        }
        i = ltIdx + 1;
        continue;
      }

      // 4. Excluded media tags (<img>, <video>, <audio>, <tg-document>, <tg-map>)
      if (EXCLUDED_MEDIA_VOID_OR_LEAF_TAGS.has(tag.name)) {
        if (!tag.closing) {
          const replacement = convertExcludedMediaOpenTag(
            tag,
            isInsideNonDetailsBlockHtml(stack),
            isInsideAnchor(stack),
          );
          if (replacement) {
            emit(replacement);
          }
          if (!tag.selfClosing && tag.name !== "img" && tag.name !== "tg-map") {
            stack.push({ name: tag.name, openTag: "", mode: "unwrap" });
          }
        } else {
          for (let s = stack.length - 1; s >= 0; s--) {
            if (stack[s]!.name === tag.name && stack[s]!.mode === "unwrap") {
              stack.splice(s, 1);
              break;
            }
          }
        }
        i = tag.endIndex;
        continue;
      }

      // 5. Excluded unwrap tags (<figure>, <figcaption>, <tg-collage>, <tg-slideshow>,
      //    <tg-button>, <tg-button-row>, <tg-thinking>)
      if (EXCLUDED_UNWRAP_TAGS.has(tag.name)) {
        if (!tag.closing) {
          if (!tag.selfClosing) {
            stack.push({ name: tag.name, openTag: "", mode: "unwrap" });
          }
          if (tag.name === "figcaption") {
            const cur = getCurrentBufferTail(stack, rootOutput);
            if (cur.length > 0 && !/\s$/.test(cur)) {
              emit(" ");
            }
          }
        } else {
          for (let s = stack.length - 1; s >= 0; s--) {
            if (stack[s]!.name === tag.name && stack[s]!.mode === "unwrap") {
              stack.splice(s, 1);
              break;
            }
          }
          if (tag.name === "tg-button") {
            TG_BUTTON_OPEN_STICKY_RE.lastIndex = tag.endIndex;
            const nextChar = text[tag.endIndex] ?? "";
            if (
              TG_BUTTON_OPEN_STICKY_RE.test(text) ||
              (nextChar.length > 0 && !/[\s<.,!?;:)\]]/.test(nextChar))
            ) {
              emit(" ");
            }
          }
        }
        i = tag.endIndex;
        continue;
      }

      // 6. Table section tags (<thead>, <tbody>, <tfoot>) inside <table> -> unwrap cleanly
      if (TABLE_SECTION_UNWRAP_TAGS.has(tag.name)) {
        const insideTable = stack.some(
          (e) => e.mode === "emit" && e.name === "table",
        );
        if (insideTable) {
          i = tag.endIndex;
          continue;
        }
        emit(escapeAngleBrackets(tag.raw));
        i = tag.endIndex;
        continue;
      }

      // 7. Unknown HTML tags & generics (<T>, <user_id>, <div>, <script>, <span>, etc.)
      if (!SUPPORTED_ALL_TAGS.has(tag.name)) {
        emit(escapeAngleBrackets(tag.raw));
        i = tag.endIndex;
        continue;
      }

      // 8. Raw LaTeX HTML tags (<tg-math>, <tg-math-block>)
      if (RAW_HTML_MATH_TAGS.has(tag.name)) {
        if (!tag.closing) {
          const validated = buildValidatedSupportedTag(tag, stack);
          if (validated.action === "escape") {
            emit(escapeAngleBrackets(tag.raw));
            i = tag.endIndex;
            continue;
          }
          if (validated.action === "unwrap") {
            if (!tag.selfClosing) {
              stack.push({ name: tag.name, openTag: "", mode: "unwrap" });
            }
            i = tag.endIndex;
            continue;
          }
          const closePattern = `</${tag.name}>`;
          const lower = getLower();
          const closeIdx = lower.indexOf(closePattern, tag.endIndex);
          if (closeIdx !== -1) {
            const innerMath = text.slice(tag.endIndex, closeIdx);
            emit(`<${tag.name}>${innerMath}</${tag.name}>`);
            i = closeIdx + closePattern.length;
            continue;
          }
          // Unclosed <tg-math> / <tg-math-block> -> auto-close before any
          // enclosing closing tag or blank line so outer tags aren't swallowed.
          const stopIdx = findUnclosedMathStopIndex(
            text,
            lower,
            tag.endIndex,
            stack,
          );
          const innerMath = text.slice(tag.endIndex, stopIdx);
          emit(`<${tag.name}>${innerMath}</${tag.name}>`);
          i = stopIdx;
          continue;
        }
        // Stray closing </tg-math> -> drop
        i = tag.endIndex;
        continue;
      }

      // 9. Supported HTML tags: closing tag
      if (tag.closing) {
        handleClosingSupportedTag(tag);
        i = tag.endIndex;
        if (stopOnModeChange && !isInsideNonDetailsBlockHtml(stack)) {
          return i;
        }
        continue;
      }

      // 10. Supported HTML tags: opening tag
      handleOpeningSupportedTag(tag);
      i = tag.endIndex;
      if (
        stopOnModeChange &&
        (isInsideRawHtmlCode(stack) || !isInsideNonDetailsBlockHtml(stack))
      ) {
        return i;
      }
    }
    return text.length;
  };

  const flushMarkdownBuffer = (mdBuf: string): void => {
    if (mdBuf.length === 0) return;
    const withSafeLinks = sanitizeMarkdownLinksAndImagesInText(mdBuf, refDefs);
    const mathChunks = splitAndSanitizeInlineMath(withSafeLinks);
    for (const mChunk of mathChunks) {
      if (mChunk.kind === "math") {
        emit(mChunk.text);
        continue;
      }
      processHtmlInPlainText(mChunk.text, false);
    }
  };

  const processProseSegment = (segText: string): void => {
    let lowerCache: string | undefined;
    const getLower = (): string => {
      lowerCache ??= segText.toLowerCase();
      return lowerCache;
    };

    let pos = 0;
    while (pos < segText.length) {
      // Raw HTML code or non-<details> block HTML mode: bypass Markdown/currency transforms
      if (isInsideRawHtmlCode(stack) || isInsideNonDetailsBlockHtml(stack)) {
        const consumed = processHtmlInPlainText(segText.slice(pos), true);
        pos += consumed;
        continue;
      }

      // Markdown mode: accumulate text until an inline code span, closed <tg-math>,
      // non-<details> block HTML opening tag, or mode-changing closing </details>.
      let mdBuf = "";
      let i = pos;

      while (i < segText.length) {
        const ch = segText[i]!;
        if (ch === "\\") {
          const next = Math.min(segText.length, i + 2);
          mdBuf += segText.slice(i, next);
          i = next;
          continue;
        }

        // Inline backtick code span (CommonMark exact-length rule, no blank line)
        if (ch === "`") {
          let openLen = 0;
          while (i + openLen < segText.length && segText[i + openLen] === "`") {
            openLen++;
          }
          let j = i + openLen;
          let foundEnd = -1;
          while (j < segText.length) {
            if (segText[j] === "\n" && segText[j + 1] === "\n") break;
            if (segText[j] === "`") {
              let closeLen = 0;
              while (
                j + closeLen < segText.length &&
                segText[j + closeLen] === "`"
              ) {
                closeLen++;
              }
              if (closeLen === openLen) {
                foundEnd = j + closeLen;
                break;
              }
              j += closeLen;
              continue;
            }
            j++;
          }
          if (foundEnd !== -1) {
            flushMarkdownBuffer(mdBuf);
            mdBuf = "";
            emit(segText.slice(i, foundEnd));
            i = foundEnd;
            continue;
          }
          mdBuf += segText.slice(i, i + openLen);
          i += openLen;
          continue;
        }

        if (ch === "<") {
          // 1. Strip HTML comments BEFORE <tg-math> / block tag scanning
          if (segText.startsWith("<!--", i)) {
            const closeComment = segText.indexOf("-->", i + 4);
            if (closeComment !== -1) {
              i = closeComment + 3;
              continue;
            }
            i = segText.length;
            break;
          }

          const tag = tryParseHtmlTag(segText, i);
          if (tag) {
            // 2. Keep inline <code>...</code> intact inside mdBuf so comments/links/$ inside it stay protected
            if (
              !tag.closing &&
              !tag.selfClosing &&
              tag.name === "code" &&
              tag.attrsValidSyntax &&
              !tag.attrs.some((a) => a.value === undefined)
            ) {
              const closeIdx = getLower().indexOf("</code>", tag.endIndex);
              if (closeIdx !== -1) {
                mdBuf += segText.slice(i, closeIdx + "</code>".length);
                i = closeIdx + "</code>".length;
                continue;
              }
            }

            // 3. Closed <tg-math> / <tg-math-block> -> protect verbatim from Markdown/$
            if (
              !tag.closing &&
              !tag.selfClosing &&
              RAW_HTML_MATH_TAGS.has(tag.name)
            ) {
              const validated = buildValidatedSupportedTag(tag, stack);
              if (validated.action === "emit") {
                const closePat = `</${tag.name}>`;
                const closeIdx = getLower().indexOf(closePat, tag.endIndex);
                if (closeIdx !== -1) {
                  flushMarkdownBuffer(mdBuf);
                  mdBuf = "";
                  emit(
                    `<${tag.name}>${segText.slice(tag.endIndex, closeIdx)}</${tag.name}>`,
                  );
                  i = closeIdx + closePat.length;
                  continue;
                }
              }
            }

            // 4. Opening non-<details> block HTML tag -> switch into HTML-block / raw-code mode
            if (
              !tag.closing &&
              !tag.selfClosing &&
              NON_DETAILS_BLOCK_HTML_TAGS.has(tag.name)
            ) {
              // Flush pending mdBuf first so stack reflects any inline tags before this block tag
              flushMarkdownBuffer(mdBuf);
              mdBuf = "";
              const validated = buildValidatedSupportedTag(tag, stack);
              if (validated.action === "emit") {
                handleOpeningSupportedTag(tag);
                i = tag.endIndex;
                break;
              }
              // If unwrapped/escaped (e.g. orphan <tr>, <td>, <li>), handle directly and continue
              handleOpeningSupportedTag(tag);
              i = tag.endIndex;
              continue;
            }

            // 5. Closing </details> may return to an enclosing non-<details> block HTML tag
            if (tag.closing && tag.name === "details") {
              flushMarkdownBuffer(mdBuf);
              mdBuf = "";
              handleClosingSupportedTag(tag);
              i = tag.endIndex;
              if (isInsideNonDetailsBlockHtml(stack)) {
                break;
              }
              continue;
            }
          }
        }

        mdBuf += ch;
        i++;
      }

      flushMarkdownBuffer(mdBuf);
      pos = i;
    }
  };

  for (let segIdx = 0; segIdx < filteredSegments.length; segIdx++) {
    const seg = filteredSegments[segIdx]!;
    if (segIdx > 0) {
      emit("\n");
    }
    if (seg.kind === "fence" || seg.kind === "math_block") {
      emit(seg.text);
      continue;
    }

    processProseSegment(seg.text);
  }

  // Auto-close any remaining open tags at EOF
  while (stack.length > 0) {
    closeTopEntry();
  }

  return stripEmptyInlineFormattingTags(rootOutput);
}

function getCurrentBufferTail(stack: StackEntry[], rootOutput: string): string {
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    const entry = stack[idx]!;
    if (entry.isDetails) {
      return entry.detailsBuffer ?? "";
    }
  }
  return rootOutput;
}

// ---------------------------------------------------------------------------
// Table validation & column limit enforcement (GFM pipe tables & HTML tables)
// ---------------------------------------------------------------------------

function splitGfmTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let cur = "";
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      cur += trimmed.slice(i, i + 2);
      i += 2;
      continue;
    }
    // Preserve inline code spans
    if (ch === "`") {
      let run = 0;
      while (i + run < trimmed.length && trimmed[i + run] === "`") run++;
      let k = i + run;
      let closed = -1;
      while (k < trimmed.length) {
        if (trimmed[k] === "`") {
          let c = 0;
          while (k + c < trimmed.length && trimmed[k + c] === "`") c++;
          if (c === run) {
            closed = k + c;
            break;
          }
          k += c;
          continue;
        }
        k++;
      }
      if (closed !== -1) {
        cur += trimmed.slice(i, closed);
        i = closed;
        continue;
      }
      cur += trimmed.slice(i, i + run);
      i += run;
      continue;
    }
    // Preserve Telegram spoiler ||...||
    if (ch === "|" && trimmed[i + 1] === "|") {
      const closeSpoiler = trimmed.indexOf("||", i + 2);
      if (closeSpoiler !== -1) {
        cur += trimmed.slice(i, closeSpoiler + 2);
        i = closeSpoiler + 2;
        continue;
      }
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  cells.push(cur.trim());
  return cells;
}

function isGfmDelimiterRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  if (!trimmed.includes("|") && !/^:?-+:?$/.test(trimmed)) return false;
  const cells = splitGfmTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function stripBlockHtmlFromTableCell(cell: string): string {
  const chunks = splitInlineCodeSpans(cell);
  return chunks
    .map((chunk) => {
      if (chunk.kind === "code") return chunk.text;
      return chunk.text
        .replace(
          /<\/?(?:h[1-6]|p|pre|footer|ul|ol|li|blockquote|aside|table|caption|tr|th|td|details|summary|hr|tg-math-block)(?:\s[^>]*)?>/gi,
          " ",
        )
        .replace(/\s+/g, " ")
        .trim();
    })
    .join("");
}

function formatBoldTableLabel(text: string): string {
  return text.length <= 200 && !text.includes("\n") ? `**${text}**` : text;
}

function degradeTableRowsToMarkdown(
  headers: string[],
  rows: string[][],
  caption?: string,
): string {
  const lines: string[] = [];
  if (caption && caption.trim().length > 0) {
    lines.push(formatBoldTableLabel(caption.trim()), "");
  }
  if (rows.length === 0 && headers.length > 0) {
    lines.push(`- ${headers.filter(Boolean).join("; ")}`);
    return lines.join("\n");
  }
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    const pairs: string[] = [];
    const maxCols = Math.max(headers.length, row.length);
    for (let c = 0; c < maxCols; c++) {
      const header = (headers[c] ?? "").trim();
      const value = (row[c] ?? "").trim();
      if (!header && !value) continue;
      if (header && value) {
        pairs.push(`${formatBoldTableLabel(header)}: ${value}`);
      } else if (value) {
        pairs.push(value);
      } else {
        pairs.push(formatBoldTableLabel(header));
      }
    }
    if (pairs.length > 0) {
      lines.push(`- ${pairs.join("; ")}`);
    }
  }
  return lines.join("\n");
}

function sanitizeGfmTablesInProse(prose: string): string {
  const lines = prose.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const nextLine = lines[i + 1];

    if (
      nextLine !== undefined &&
      line.includes("|") &&
      isGfmDelimiterRow(nextLine)
    ) {
      const rawHeaderCells = splitGfmTableRow(line);
      const headerCells = rawHeaderCells.map(stripBlockHtmlFromTableCell);
      const delimCells = splitGfmTableRow(nextLine);
      const rawBodyLines: string[] = [];
      const bodyRows: string[][] = [];
      let hasCellMutation = headerCells.some(
        (c, idx) => c !== rawHeaderCells[idx],
      );
      let j = i + 2;
      while (j < lines.length) {
        const rowLine = lines[j] ?? "";
        if (rowLine.trim().length === 0 || !rowLine.includes("|")) {
          break;
        }
        rawBodyLines.push(rowLine);
        const rawRow = splitGfmTableRow(rowLine);
        const cleanRow = rawRow.map(stripBlockHtmlFromTableCell);
        if (cleanRow.some((c, idx) => c !== rawRow[idx])) {
          hasCellMutation = true;
        }
        bodyRows.push(cleanRow);
        j++;
      }

      let maxCols = Math.max(headerCells.length, delimCells.length);
      let isRagged = headerCells.length !== delimCells.length;
      for (const row of bodyRows) {
        if (row.length > maxCols) maxCols = row.length;
        if (row.length !== headerCells.length) isRagged = true;
      }

      if (maxCols > MAX_RICH_MESSAGE_TABLE_COLUMNS) {
        out.push(degradeTableRowsToMarkdown(headerCells, bodyRows));
      } else if (!isRagged && !hasCellMutation) {
        // Already valid and uniform: preserve original lines verbatim
        out.push(line, nextLine, ...rawBodyLines);
      } else {
        // Normalize column count across header, delimiter, and body rows
        const padRow = (cells: string[], fill: string): string[] => {
          const copy = cells.slice(0, maxCols);
          while (copy.length < maxCols) copy.push(fill);
          return copy;
        };
        const normHeader = padRow(headerCells, "");
        const normDelim = padRow(
          delimCells.map((d) => (d.trim().length > 0 ? d.trim() : "---")),
          "---",
        );
        out.push(`| ${normHeader.join(" | ")} |`);
        out.push(`| ${normDelim.join(" | ")} |`);
        for (const row of bodyRows) {
          out.push(`| ${padRow(row, "").join(" | ")} |`);
        }
      }

      i = j;
      continue;
    }

    out.push(line);
    i++;
  }

  return out.join("\n");
}

function sanitizeHtmlTablesInProse(prose: string): string {
  // Protect inline code spans from HTML table regex matching
  const chunks = splitInlineCodeSpans(prose);
  const placeholders: string[] = [];
  const masked = chunks
    .map((chunk) => {
      if (chunk.kind === "code") {
        const idx = placeholders.length;
        placeholders.push(chunk.text);
        return `\uE000CODE${idx}\uE001`;
      }
      return chunk.text;
    })
    .join("");

  const tableRe = /<table(?:\s[^>]*)?>[\s\S]*?<\/table>/gi;
  const processed = masked.replace(tableRe, (tableHtml: string) => {
    const captionMatch = /<caption>([\s\S]*?)<\/caption>/i.exec(tableHtml);
    const caption = captionMatch ? (captionMatch[1] ?? "").trim() : undefined;

    const rowMatches = [...tableHtml.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)];
    if (rowMatches.length === 0) return tableHtml;

    // Track rowspan occupancy per row to compute accurate effective column count,
    // short-circuiting immediately if column budget is exceeded to prevent OOM/CPU DoS.
    const occupied: boolean[][] = [];
    const parsedRows: Array<{ isHeaderRow: boolean; cells: string[] }> = [];
    let maxEffectiveCols = 0;
    let exceededColumns = false;

    for (let rIdx = 0; rIdx < rowMatches.length; rIdx++) {
      const rowInner = rowMatches[rIdx]![1] ?? "";
      const rowOcc = exceededColumns ? undefined : (occupied[rIdx] ?? []);
      if (rowOcc) occupied[rIdx] = rowOcc;

      const cellMatches = [
        ...rowInner.matchAll(/<(th|td)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi),
      ];
      let colCursor = 0;
      const cellTexts: string[] = [];
      let allHeaders = cellMatches.length > 0;

      for (const cm of cellMatches) {
        const tagKind = (cm[1] ?? "td").toLowerCase();
        if (tagKind !== "th") allHeaders = false;
        const rawAttrs = cm[2] ?? "";
        const inner = stripBlockHtmlFromTableCell(cm[3] ?? "");
        cellTexts.push(inner);

        if (!exceededColumns && rowOcc) {
          const parsedAttrs = parseHtmlAttributes(rawAttrs).attrs;
          const colspan = Math.max(
            1,
            Number.parseInt(getAttr(parsedAttrs, "colspan") ?? "1", 10) || 1,
          );
          const rowspan = Math.max(
            1,
            Number.parseInt(getAttr(parsedAttrs, "rowspan") ?? "1", 10) || 1,
          );

          while (rowOcc[colCursor]) colCursor++;
          if (colCursor + colspan > MAX_RICH_MESSAGE_TABLE_COLUMNS) {
            exceededColumns = true;
            maxEffectiveCols = Math.max(maxEffectiveCols, colCursor + colspan);
          } else {
            const clampedRowspan = Math.min(rowspan, rowMatches.length - rIdx);
            for (let rr = 0; rr < clampedRowspan; rr++) {
              const targetRow = occupied[rIdx + rr] ?? [];
              occupied[rIdx + rr] = targetRow;
              for (let cc = 0; cc < colspan; cc++) {
                targetRow[colCursor + cc] = true;
              }
            }
            colCursor += colspan;
          }
        }
      }

      if (!exceededColumns && rowOcc) {
        const rowWidth = Math.max(colCursor, rowOcc.length);
        if (rowWidth > maxEffectiveCols) maxEffectiveCols = rowWidth;
      }
      parsedRows.push({ isHeaderRow: allHeaders, cells: cellTexts });
    }

    if (maxEffectiveCols > MAX_RICH_MESSAGE_TABLE_COLUMNS) {
      const firstRow = parsedRows[0];
      const headers = firstRow && firstRow.isHeaderRow ? firstRow.cells : [];
      const body =
        firstRow && firstRow.isHeaderRow
          ? parsedRows.slice(1).map((r) => r.cells)
          : parsedRows.map((r) => r.cells);
      return degradeTableRowsToMarkdown(headers, body, caption);
    }

    // Keep valid HTML table, stripping any block HTML that snuck into <td>/<th>
    return tableHtml.replace(
      /(<(?:th|td)(?:\s[^>]*)?>)([\s\S]*?)(<\/(?:th|td)>)/gi,
      (_m: string, open: string, inner: string, close: string): string =>
        `${open}${stripBlockHtmlFromTableCell(inner)}${close}`,
    );
  });

  if (placeholders.length === 0) return processed;
  return processed.replace(
    /\uE000CODE(\d+)\uE001/g,
    (_m: string, idx: string) => placeholders[Number(idx)] ?? "",
  );
}

function enforceTables(markdown: string): string {
  const segments = segmentProtectedBlocks(markdown);
  return segments
    .map((seg) => {
      if (seg.kind !== "prose") return seg.text;
      // Protect inline code spans during HTML table regex pass? HTML tables
      // only match balanced <table>...</table>; ensure we don't touch fenced code.
      const afterGfm = sanitizeGfmTablesInProse(seg.text);
      return sanitizeHtmlTablesInProse(afterGfm);
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Nesting depth clamping (<= 16 combined blocks + inline formatting)
// ---------------------------------------------------------------------------

interface InlineHtmlNestingState {
  depth: number;
  stack: Array<{ name: string; skipped: boolean }>;
}

function clampMarkdownBlockNestingLine(
  line: string,
  htmlBlockDepth: number = 0,
): {
  line: string;
  blockDepth: number;
} {
  // 1. Clamp leading blockquote markers `>` considering active HTML block nesting
  let rest = line;
  let quoteDepth = 0;
  while (true) {
    const m = /^[ ]{0,3}> ?(.*)$/.exec(rest);
    if (!m) break;
    quoteDepth++;
    rest = m[1] ?? "";
  }
  const remainingBlockBudget = Math.max(0, MAX_BLOCK_NESTING - htmlBlockDepth);
  const quoteClamped = quoteDepth > remainingBlockBudget;
  const clampedQuoteDepth = Math.min(quoteDepth, remainingBlockBudget);
  const quotePrefix = "> ".repeat(clampedQuoteDepth);

  // 2. Clamp nested list indentation
  const listMatch = /^([ \t]*)([-*+]|\d+\.)([ \t]+)(.*)$/.exec(rest);
  if (listMatch) {
    const indentRaw = listMatch[1] ?? "";
    const marker = listMatch[2] ?? "-";
    const gap = listMatch[3] ?? " ";
    const body = listMatch[4] ?? "";
    const spaces = indentRaw.replaceAll("\t", "  ").length;
    const listLevel = Math.floor(spaces / 2) + 1;
    const maxAllowedList = Math.max(
      1,
      Math.min(
        MAX_LIST_NESTING,
        Math.floor(
          Math.max(0, MAX_BLOCK_NESTING - htmlBlockDepth - clampedQuoteDepth) /
            1.5,
        ),
      ),
    );
    const listClamped = listLevel > maxAllowedList;
    const clampedListLevel = Math.min(listLevel, maxAllowedList);
    const effectiveBlockDepth = clampedQuoteDepth + clampedListLevel * 2;
    if (!quoteClamped && !listClamped) {
      return {
        line,
        blockDepth: Math.min(MAX_RICH_MESSAGE_NESTING - 2, effectiveBlockDepth),
      };
    }
    const clampedIndent = "  ".repeat(Math.max(0, clampedListLevel - 1));
    return {
      line: `${quotePrefix}${clampedIndent}${marker}${gap}${body}`,
      blockDepth: Math.min(MAX_RICH_MESSAGE_NESTING - 2, effectiveBlockDepth),
    };
  }

  return {
    line: quoteClamped ? `${quotePrefix}${rest}` : line,
    blockDepth: clampedQuoteDepth,
  };
}

function clampInlineMarkdownDepth(
  text: string,
  baseDepth: number,
  inlineHtmlState: InlineHtmlNestingState,
): string {
  const maxInline = Math.max(
    0,
    MAX_RICH_MESSAGE_NESTING - SAFE_INLINE_HEADROOM - baseDepth,
  );
  const chunks = splitInlineCodeSpans(text);
  let mdDepth = 0;
  const openMdDelims: string[] = [];

  const processNonCode = (str: string): string => {
    let lowerCache: string | undefined;
    const getLower = (): string => {
      lowerCache ??= str.toLowerCase();
      return lowerCache;
    };

    const closeBracketAt = str.includes("](")
      ? buildBracketMatchMap(str)
      : undefined;
    const urlSkipEnd = new Map<number, number>();

    let out = "";
    let i = 0;
    while (i < str.length) {
      const skipTo = urlSkipEnd.get(i);
      if (skipTo !== undefined) {
        out += str.slice(i, skipTo);
        i = skipTo;
        continue;
      }

      const ch = str[i]!;
      if (ch === "\\") {
        out += str.slice(i, i + 2);
        i += 2;
        continue;
      }

      // Skip Markdown link URL destinations so `__` or `*` in URLs are never stripped
      if (
        closeBracketAt !== undefined &&
        ((ch === "!" && str[i + 1] === "[") || ch === "[")
      ) {
        const parsed = tryParseMarkdownLink(str, i, closeBracketAt);
        if (parsed) {
          urlSkipEnd.set(parsed.closeBracket + 1, parsed.endIndex);
        }
      }

      // Skip inline LaTeX $$...$$ and $...$
      if (ch === "$") {
        if (str[i + 1] === "$" && str[i + 2] !== "$") {
          const closeIdx = findInlineDoubleDollarClose(str, i + 2);
          if (closeIdx !== -1 && closeIdx > i + 2) {
            out += str.slice(i, closeIdx + 2);
            i = closeIdx + 2;
            continue;
          }
        } else if (str[i + 1] !== "$") {
          const nextDollar = str.indexOf("$", i + 1);
          if (
            nextDollar !== -1 &&
            isLikelyInlineLatex(
              str.slice(i + 1, nextDollar),
              str[nextDollar + 1] ?? "",
            )
          ) {
            out += str.slice(i, nextDollar + 1);
            i = nextDollar + 1;
            continue;
          }
        }
      }

      // Skip raw HTML math tags, HTML <code>/<pre> bodies, and track persistent inline HTML tags
      if (ch === "<") {
        const tag = tryParseHtmlTag(str, i);
        if (tag) {
          if (RAW_HTML_MATH_TAGS.has(tag.name) && !tag.closing) {
            const closePat = `</${tag.name}>`;
            const closeIdx = getLower().indexOf(closePat, tag.endIndex);
            if (closeIdx !== -1) {
              out += str.slice(i, closeIdx + closePat.length);
              i = closeIdx + closePat.length;
              continue;
            }
          }
          if (tag.name === "pre" && !tag.closing && !tag.selfClosing) {
            const closeIdx = getLower().indexOf("</pre>", tag.endIndex);
            if (closeIdx !== -1) {
              out += str.slice(i, closeIdx + "</pre>".length);
              i = closeIdx + "</pre>".length;
              continue;
            }
          }
          if (tag.name === "code" && !tag.closing && !tag.selfClosing) {
            const closeIdx = getLower().indexOf("</code>", tag.endIndex);
            if (closeIdx !== -1) {
              const inner = str.slice(tag.endIndex, closeIdx);
              if (inlineHtmlState.depth + mdDepth < maxInline) {
                out += `${tag.raw}${inner}</code>`;
              } else {
                out += inner;
              }
              i = closeIdx + "</code>".length;
              continue;
            }
          }
          if (NESTING_INLINE_HTML_TAGS.has(tag.name)) {
            if (!tag.closing && !tag.selfClosing) {
              if (inlineHtmlState.depth + mdDepth < maxInline) {
                inlineHtmlState.depth++;
                inlineHtmlState.stack.push({ name: tag.name, skipped: false });
                out += tag.raw;
              } else {
                inlineHtmlState.stack.push({ name: tag.name, skipped: true });
              }
              i = tag.endIndex;
              continue;
            }
            if (tag.closing) {
              let matched = false;
              for (let s = inlineHtmlState.stack.length - 1; s >= 0; s--) {
                const entry = inlineHtmlState.stack[s]!;
                if (entry.name === tag.name) {
                  inlineHtmlState.stack.splice(s, 1);
                  if (!entry.skipped) {
                    inlineHtmlState.depth = Math.max(
                      0,
                      inlineHtmlState.depth - 1,
                    );
                    out += tag.raw;
                  }
                  matched = true;
                  break;
                }
              }
              if (!matched) {
                out += tag.raw;
              }
              i = tag.endIndex;
              continue;
            }
          }
          // Any other HTML tag: emit verbatim without scanning its attributes as Markdown
          out += tag.raw;
          i = tag.endIndex;
          continue;
        }
      }

      // Check 2-char Markdown inline delimiters: **, __, ~~, ==, ||
      const two = str.slice(i, i + 2);
      if (
        two === "**" ||
        two === "__" ||
        two === "~~" ||
        two === "==" ||
        two === "||"
      ) {
        const prev = i > 0 ? str[i - 1]! : "";
        const next = str[i + 2] ?? "";
        const canOpen = next.length > 0 && !/\s/.test(next);
        const canClose = prev.length > 0 && !/\s/.test(prev);
        const topEntry = openMdDelims[openMdDelims.length - 1];
        const isTopSame =
          topEntry === `md:${two}` || topEntry === `skip-md:${two}`;
        const topMatch = findLastIndex(
          openMdDelims,
          (d) => d === `md:${two}` || d === `skip-md:${two}`,
        );
        const shouldClose =
          topMatch !== -1 &&
          canClose &&
          (!canOpen || isTopSame || str.indexOf(two, i + 2) === -1);

        if (shouldClose) {
          const entry = openMdDelims[topMatch]!;
          openMdDelims.splice(topMatch, 1);
          if (entry.startsWith("md:")) {
            mdDepth = Math.max(0, mdDepth - 1);
            out += two;
          }
          i += 2;
          continue;
        }
        if (canOpen && str.indexOf(two, i + 2) !== -1) {
          if (inlineHtmlState.depth + mdDepth < maxInline) {
            mdDepth++;
            openMdDelims.push(`md:${two}`);
            out += two;
          } else {
            openMdDelims.push(`skip-md:${two}`);
          }
          i += 2;
          continue;
        }
      }

      // Check 1-char Markdown inline delimiters: * or _ (avoiding intra-word `_`)
      if (ch === "*" || ch === "_") {
        const prev = i > 0 ? str[i - 1]! : "";
        const next = str[i + 1] ?? "";
        const isIntraWordUnderscore =
          ch === "_" && /\w/.test(prev) && /\w/.test(next);
        if (!isIntraWordUnderscore) {
          const canOpen = next.length > 0 && !/\s/.test(next);
          const canClose = prev.length > 0 && !/\s/.test(prev);
          const topEntry = openMdDelims[openMdDelims.length - 1];
          const isTopSame =
            topEntry === `md:${ch}` || topEntry === `skip-md:${ch}`;
          const topMatch = findLastIndex(
            openMdDelims,
            (d) => d === `md:${ch}` || d === `skip-md:${ch}`,
          );
          const shouldClose =
            topMatch !== -1 &&
            canClose &&
            (!canOpen || isTopSame || str.indexOf(ch, i + 1) === -1);

          if (shouldClose) {
            const entry = openMdDelims[topMatch]!;
            openMdDelims.splice(topMatch, 1);
            if (entry.startsWith("md:")) {
              mdDepth = Math.max(0, mdDepth - 1);
              out += ch;
            }
            i += 1;
            continue;
          }
          if (canOpen && str.indexOf(ch, i + 1) !== -1) {
            if (inlineHtmlState.depth + mdDepth < maxInline) {
              mdDepth++;
              openMdDelims.push(`md:${ch}`);
              out += ch;
            } else {
              openMdDelims.push(`skip-md:${ch}`);
            }
            i += 1;
            continue;
          }
        }
      }

      out += ch;
      i++;
    }
    return out;
  };

  return chunks
    .map((chunk) =>
      chunk.kind === "code" ? chunk.text : processNonCode(chunk.text),
    )
    .join("");
}

function findLastIndex<T>(arr: T[], predicate: (item: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (predicate(arr[i]!)) return i;
  }
  return -1;
}

function enforceNestingLimits(markdown: string): string {
  const segments = segmentProtectedBlocks(markdown);
  let htmlBlockDepth = 0;
  // Each ul/ol counts as 2 (list + list-item wrapper); blockquote/details count as 1.
  const htmlBlockStack: Array<{
    name: string;
    skipped: boolean;
    weight: number;
  }> = [];
  const inlineHtmlState: InlineHtmlNestingState = { depth: 0, stack: [] };
  let skippingSummaryDepth = 0;
  let skippingLiDepth = 0;
  let inHtmlPreDepth = 0;

  const isTopSkipped = (parentNames: string[]): boolean => {
    for (let s = htmlBlockStack.length - 1; s >= 0; s--) {
      const e = htmlBlockStack[s]!;
      if (parentNames.includes(e.name)) {
        return e.skipped;
      }
    }
    return false;
  };

  const processHtmlBlockNesting = (line: string): string => {
    const chunks = splitInlineCodeSpans(line);
    return chunks
      .map((chunk) => {
        if (chunk.kind === "code") return chunk.text;
        let out = "";
        let i = 0;
        const s = chunk.text;
        while (i < s.length) {
          const lt = s.indexOf("<", i);
          if (lt === -1) {
            out += s.slice(i);
            break;
          }
          out += s.slice(i, lt);
          const tag = tryParseHtmlTag(s, lt);
          if (!tag) {
            out += s[lt]!;
            i = lt + 1;
            continue;
          }

          if (tag.name === "pre" && !tag.selfClosing) {
            if (!tag.closing) inHtmlPreDepth++;
            else inHtmlPreDepth = Math.max(0, inHtmlPreDepth - 1);
            out += tag.raw;
            i = tag.endIndex;
            continue;
          }

          if (inHtmlPreDepth > 0) {
            out += tag.raw;
            i = tag.endIndex;
            continue;
          }

          // Unwrap <summary> belonging to a flattened <details>
          if (tag.name === "summary") {
            if (!tag.closing && isTopSkipped(["details"])) {
              skippingSummaryDepth++;
              out += "**";
              i = tag.endIndex;
              continue;
            }
            if (tag.closing && skippingSummaryDepth > 0) {
              skippingSummaryDepth--;
              out += "** ";
              i = tag.endIndex;
              continue;
            }
          }

          // Unwrap <li> belonging to a flattened <ul>/<ol>
          if (tag.name === "li") {
            if (!tag.closing && isTopSkipped(["ul", "ol"])) {
              skippingLiDepth++;
              out += "\n- ";
              i = tag.endIndex;
              continue;
            }
            if (tag.closing && skippingLiDepth > 0) {
              skippingLiDepth--;
              i = tag.endIndex;
              continue;
            }
          }

          if (!NESTING_BLOCK_HTML_TAGS.has(tag.name)) {
            out += tag.raw;
            i = tag.endIndex;
            continue;
          }
          const weight = tag.name === "ul" || tag.name === "ol" ? 2 : 1;
          if (!tag.closing && !tag.selfClosing) {
            if (htmlBlockDepth + weight <= MAX_BLOCK_NESTING) {
              htmlBlockDepth += weight;
              htmlBlockStack.push({ name: tag.name, skipped: false, weight });
              out += tag.raw;
            } else {
              htmlBlockStack.push({ name: tag.name, skipped: true, weight });
            }
            i = tag.endIndex;
            continue;
          }
          if (tag.closing) {
            const idx = findLastIndex(
              htmlBlockStack,
              (e) => e.name === tag.name,
            );
            if (idx !== -1) {
              const entry = htmlBlockStack[idx]!;
              htmlBlockStack.splice(idx, 1);
              if (!entry.skipped) {
                htmlBlockDepth = Math.max(0, htmlBlockDepth - entry.weight);
                out += tag.raw;
              }
            }
            i = tag.endIndex;
            continue;
          }
          out += tag.raw;
          i = tag.endIndex;
        }
        return out;
      })
      .join("");
  };

  return segments
    .map((seg) => {
      if (seg.kind !== "prose") return seg.text;
      const lines = seg.text.split("\n");
      const outLines: string[] = [];
      for (const rawLine of lines) {
        const wasInPre = inHtmlPreDepth > 0;
        const htmlClamped = processHtmlBlockNesting(rawLine);
        if (wasInPre || inHtmlPreDepth > 0) {
          outLines.push(htmlClamped);
          continue;
        }
        const { line: blockClamped, blockDepth } =
          clampMarkdownBlockNestingLine(htmlClamped, htmlBlockDepth);
        const totalBlockDepth = Math.min(
          MAX_RICH_MESSAGE_NESTING - 2,
          blockDepth + htmlBlockDepth,
        );
        const inlineClamped = clampInlineMarkdownDepth(
          blockClamped,
          totalBlockDepth,
          inlineHtmlState,
        );
        outLines.push(inlineClamped);
      }
      return outLines.join("\n");
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Conservative Rich Message block estimator
// ---------------------------------------------------------------------------

function countHtmlBlocksInLine(line: string): number {
  let count = 0;
  const openMatches = line.match(
    /<(?:p|h[1-6]|pre|footer|hr|ul|ol|blockquote|aside|table|details|tg-math-block)(?:\s[^>]*)?\/?>/gi,
  );
  if (openMatches) count += openMatches.length;

  // Each <tr> counts as a table row block; each <li> counts as list item + inner paragraph (2)
  const trMatches = line.match(/<tr(?:\s[^>]*)?>/gi);
  if (trMatches) count += trMatches.length;
  const liMatches = line.match(/<li(?:\s[^>]*)?>/gi);
  if (liMatches) count += liMatches.length * 2;
  return count;
}

function estimateRichBlockCount(markdown: string): number {
  const trimmed = markdown.trim();
  if (!trimmed) return 0;

  const segments = segmentProtectedBlocks(trimmed);
  let total = 0;

  for (const seg of segments) {
    if (seg.kind === "fence" || seg.kind === "math_block") {
      total += 1;
      continue;
    }

    const lines = seg.text.split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i] ?? "";
      const t = line.trim();
      if (t.length === 0) {
        i++;
        continue;
      }

      // Heading
      if (/^#{1,6}\s/.test(t)) {
        total += 1;
        i++;
        continue;
      }

      // Horizontal rule
      if (/^(?:---+|\*\*\*+|___+)$/.test(t)) {
        total += 1;
        i++;
        continue;
      }

      // GFM table
      const nextLine = lines[i + 1];
      if (
        nextLine !== undefined &&
        line.includes("|") &&
        isGfmDelimiterRow(nextLine)
      ) {
        // 1 for table + 1 for header row
        total += 2;
        i += 2;
        while (i < lines.length) {
          const r = lines[i] ?? "";
          if (r.trim().length === 0 || !r.includes("|")) break;
          total += 1;
          i++;
        }
        continue;
      }

      // Markdown list block
      if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(line)) {
        total += 1; // list container
        while (i < lines.length) {
          const l = lines[i] ?? "";
          if (l.trim().length === 0) break;
          if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(l)) {
            // 1 for list item + 1 for its inner paragraph block
            total += 2;
          }
          i++;
        }
        continue;
      }

      // Markdown blockquote
      if (/^[ ]{0,3}>/.test(line)) {
        const innerLines: string[] = [];
        while (i < lines.length) {
          const ql = lines[i] ?? "";
          const m = /^[ ]{0,3}> ?(.*)$/.exec(ql);
          if (!m) break;
          innerLines.push(m[1] ?? "");
          i++;
        }
        total += 1 + Math.max(1, estimateRichBlockCount(innerLines.join("\n")));
        continue;
      }

      // Footnote definition
      if (/^\[\^[^\]]+\]:/.test(t)) {
        total += 1;
        i++;
        continue;
      }

      // HTML block or regular paragraph
      let htmlCount = 0;
      let hasNonHtmlText = false;
      while (i < lines.length) {
        const pl = lines[i] ?? "";
        const pt = pl.trim();
        if (pt.length === 0) break;
        if (
          /^#{1,6}\s/.test(pt) ||
          /^(?:---+|\*\*\*+|___+)$/.test(pt) ||
          /^[ ]{0,3}>/.test(pl) ||
          /^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(pl)
        ) {
          break;
        }
        const nextPl = lines[i + 1];
        if (
          nextPl !== undefined &&
          pl.includes("|") &&
          isGfmDelimiterRow(nextPl)
        ) {
          break;
        }
        const lineHtmlBlocks = countHtmlBlocksInLine(pl);
        htmlCount += lineHtmlBlocks;
        if (lineHtmlBlocks === 0) {
          hasNonHtmlText = true;
        }
        i++;
      }

      total += htmlCount > 0 ? htmlCount + (hasNonHtmlText ? 1 : 0) : 1;
    }
  }

  return total;
}

// ---------------------------------------------------------------------------
// Semantic document splitter & chunk packer
// ---------------------------------------------------------------------------

interface SemanticUnit {
  kind:
    | "heading"
    | "fence"
    | "math_block"
    | "gfm_table"
    | "list"
    | "html_list"
    | "blockquote"
    | "html_blockquote"
    | "details"
    | "html_table"
    | "other";
  text: string;
}

function htmlTagKindToSemanticKind(tagName: string): SemanticUnit["kind"] {
  if (tagName === "details") return "details";
  if (tagName === "table") return "html_table";
  if (tagName === "ul" || tagName === "ol") return "html_list";
  if (tagName === "blockquote") return "html_blockquote";
  if (/^h[1-6]$/.test(tagName)) return "heading";
  return "other";
}

function isTopLevelHtmlBlockLineStart(trimmedLine: string): boolean {
  if (!trimmedLine.startsWith("<")) return false;
  const tag = tryParseHtmlTag(trimmedLine, 0);
  return (
    tag !== undefined && !tag.closing && TOP_LEVEL_HTML_BLOCK_TAGS.has(tag.name)
  );
}

function parseTopLevelSemanticUnits(markdown: string): SemanticUnit[] {
  const segments = segmentProtectedBlocks(markdown);
  const units: SemanticUnit[] = [];

  let segIdx = 0;
  let lines: string[] = [];
  let lineIdx = 0;
  let charIdx = 0;

  const advanceToSegment = (nextSegIdx: number): void => {
    segIdx = nextSegIdx;
    if (segIdx < segments.length && segments[segIdx]!.kind === "prose") {
      lines = segments[segIdx]!.text.split("\n");
      lineIdx = 0;
      charIdx = 0;
    } else {
      lines = [];
      lineIdx = 0;
      charIdx = 0;
    }
  };

  advanceToSegment(0);

  while (segIdx < segments.length) {
    const seg = segments[segIdx]!;
    if (seg.kind === "fence") {
      units.push({ kind: "fence", text: seg.text });
      advanceToSegment(segIdx + 1);
      continue;
    }
    if (seg.kind === "math_block") {
      units.push({ kind: "math_block", text: seg.text });
      advanceToSegment(segIdx + 1);
      continue;
    }

    if (lineIdx >= lines.length) {
      advanceToSegment(segIdx + 1);
      continue;
    }

    const fullLine = lines[lineIdx] ?? "";
    while (
      charIdx < fullLine.length &&
      (fullLine[charIdx] === " " || fullLine[charIdx] === "\t")
    ) {
      charIdx++;
    }
    if (charIdx >= fullLine.length) {
      lineIdx++;
      charIdx = 0;
      continue;
    }

    const line = charIdx === 0 ? fullLine : fullLine.slice(charIdx);
    const t = line.trim();
    if (t.length === 0) {
      lineIdx++;
      charIdx = 0;
      continue;
    }

    // Top-level HTML block elements (single-line, chained on one line, or multi-line
    // including fences/math blocks embedded inside <details> / <blockquote>).
    if (fullLine[charIdx] === "<") {
      const startTag = tryParseHtmlTag(fullLine, charIdx);
      if (
        startTag &&
        !startTag.closing &&
        TOP_LEVEL_HTML_BLOCK_TAGS.has(startTag.name)
      ) {
        const targetTag = startTag.name;
        const unitKind = htmlTagKindToSemanticKind(targetTag);

        if (targetTag === "hr" || startTag.selfClosing) {
          units.push({ kind: unitKind, text: startTag.raw });
          charIdx = startTag.endIndex;
          continue;
        }

        // Scan forward on current line, and across subsequent lines/segments if needed
        let depth = 1;
        let scanPos = startTag.endIndex;
        let closedOnStartLine = -1;

        while (scanPos < fullLine.length) {
          const lt = fullLine.indexOf("<", scanPos);
          if (lt === -1) break;
          const tag = tryParseHtmlTag(fullLine, lt);
          if (!tag) {
            scanPos = lt + 1;
            continue;
          }
          if (tag.name === targetTag && !tag.selfClosing) {
            if (tag.closing) {
              depth--;
              if (depth === 0) {
                closedOnStartLine = tag.endIndex;
                break;
              }
            } else {
              depth++;
            }
          }
          scanPos = tag.endIndex;
        }

        if (closedOnStartLine !== -1) {
          units.push({
            kind: unitKind,
            text: fullLine.slice(charIdx, closedOnStartLine),
          });
          charIdx = closedOnStartLine;
          continue;
        }

        // Multi-line HTML block (possibly spanning fence/math_block segments)
        const buf: string[] = [fullLine.slice(charIdx)];
        lineIdx++;
        charIdx = 0;

        while (depth > 0 && segIdx < segments.length) {
          const curSeg = segments[segIdx]!;
          if (curSeg.kind !== "prose") {
            buf.push(curSeg.text);
            advanceToSegment(segIdx + 1);
            continue;
          }

          if (lineIdx >= lines.length) {
            advanceToSegment(segIdx + 1);
            continue;
          }

          const curLine = lines[lineIdx] ?? "";
          let curPos = 0;
          let closedAt = -1;

          while (curPos < curLine.length) {
            const lt = curLine.indexOf("<", curPos);
            if (lt === -1) break;
            const tag = tryParseHtmlTag(curLine, lt);
            if (!tag) {
              curPos = lt + 1;
              continue;
            }
            if (tag.name === targetTag && !tag.selfClosing) {
              if (tag.closing) {
                depth--;
                if (depth === 0) {
                  closedAt = tag.endIndex;
                  break;
                }
              } else {
                depth++;
              }
            }
            curPos = tag.endIndex;
          }

          if (closedAt !== -1) {
            buf.push(curLine.slice(0, closedAt));
            if (curLine.slice(closedAt).trim().length > 0) {
              charIdx = closedAt;
            } else {
              lineIdx++;
              charIdx = 0;
            }
            break;
          }

          buf.push(curLine);
          lineIdx++;
          charIdx = 0;
        }

        units.push({ kind: unitKind, text: buf.join("\n") });
        continue;
      }
    }

    // Markdown constructs only start at line start (charIdx === 0 or remaining tail)
    // Heading
    if (/^#{1,6}\s/.test(t)) {
      units.push({ kind: "heading", text: line });
      lineIdx++;
      charIdx = 0;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(t)) {
      units.push({ kind: "other", text: line });
      lineIdx++;
      charIdx = 0;
      continue;
    }

    // GFM pipe table
    const nextLine = charIdx === 0 ? lines[lineIdx + 1] : undefined;
    if (
      nextLine !== undefined &&
      line.includes("|") &&
      isGfmDelimiterRow(nextLine)
    ) {
      const buf: string[] = [line, nextLine];
      lineIdx += 2;
      charIdx = 0;
      while (lineIdx < lines.length) {
        const r = lines[lineIdx] ?? "";
        if (r.trim().length === 0 || !r.includes("|")) break;
        buf.push(r);
        lineIdx++;
      }
      units.push({ kind: "gfm_table", text: buf.join("\n") });
      continue;
    }

    // Markdown list
    if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(line)) {
      const buf: string[] = [line];
      lineIdx++;
      charIdx = 0;
      while (lineIdx < lines.length) {
        const l = lines[lineIdx] ?? "";
        if (l.trim().length === 0) break;
        if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(l) || /^[ \t]{2,}\S/.test(l)) {
          buf.push(l);
          lineIdx++;
          continue;
        }
        break;
      }
      units.push({ kind: "list", text: buf.join("\n") });
      continue;
    }

    // Blockquote
    if (/^[ ]{0,3}>/.test(line)) {
      const buf: string[] = [line];
      lineIdx++;
      charIdx = 0;
      while (lineIdx < lines.length) {
        const ql = lines[lineIdx] ?? "";
        if (!/^[ ]{0,3}>/.test(ql)) break;
        buf.push(ql);
        lineIdx++;
      }
      units.push({ kind: "blockquote", text: buf.join("\n") });
      continue;
    }

    // Paragraph / other block
    const buf: string[] = [line];
    lineIdx++;
    charIdx = 0;
    while (lineIdx < lines.length) {
      const pl = lines[lineIdx] ?? "";
      const pt = pl.trim();
      if (pt.length === 0) break;
      if (
        /^#{1,6}\s/.test(pt) ||
        /^(?:---+|\*\*\*+|___+)$/.test(pt) ||
        /^[ ]{0,3}>/.test(pl) ||
        /^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(pl) ||
        isTopLevelHtmlBlockLineStart(pt)
      ) {
        break;
      }
      const nextPl = lines[lineIdx + 1];
      if (
        nextPl !== undefined &&
        pl.includes("|") &&
        isGfmDelimiterRow(nextPl)
      ) {
        break;
      }
      buf.push(pl);
      lineIdx++;
    }
    units.push({ kind: "other", text: buf.join("\n") });
  }

  return units;
}

function splitOversizedFence(fenceText: string, maxChars: number): string[] {
  const lines = fenceText.split("\n");
  if (lines.length <= 2) {
    return splitPlainTextMessage(fenceText, maxChars);
  }
  const openLine = lines[0]!;
  const closeLine = lines[lines.length - 1]!;
  const bodyLines = lines.slice(1, -1);
  const overhead = openLine.length + closeLine.length + 2; // 2 newlines
  if (overhead >= maxChars - 16) {
    return splitPlainTextMessage(fenceText, maxChars);
  }
  const maxBodyChars = Math.max(16, maxChars - overhead);

  const chunks: string[] = [];
  let curLines: string[] = [];
  let curLen = 0;

  const flush = (): void => {
    if (curLines.length > 0) {
      chunks.push(`${openLine}\n${curLines.join("\n")}\n${closeLine}`);
      curLines = [];
      curLen = 0;
    }
  };

  for (const rawLine of bodyLines) {
    if (rawLine.length > maxBodyChars) {
      flush();
      let offset = 0;
      while (offset < rawLine.length) {
        const end = clampToSafeCodePointIndex(
          rawLine,
          Math.min(rawLine.length, offset + maxBodyChars),
        );
        const safeEnd =
          end > offset ? end : Math.min(rawLine.length, offset + 2);
        chunks.push(
          `${openLine}\n${rawLine.slice(offset, safeEnd)}\n${closeLine}`,
        );
        offset = safeEnd;
      }
      continue;
    }

    const addedLen =
      curLines.length === 0 ? rawLine.length : rawLine.length + 1;
    if (curLen + addedLen > maxBodyChars) {
      flush();
    }
    curLines.push(rawLine);
    curLen += curLines.length === 1 ? rawLine.length : rawLine.length + 1;
  }

  flush();
  return chunks;
}

function splitOversizedGfmTable(
  tableText: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const lines = tableText.split("\n");
  if (lines.length <= 2) {
    return splitPlainTextMessage(tableText, maxChars);
  }
  const headerLine = lines[0]!;
  const delimLine = lines[1]!;
  const bodyLines = lines.slice(2);
  const headerPrefix = `${headerLine}\n${delimLine}`;
  const maxRowsPerChunk = maxBlocks - 2; // table + header row = 2

  const headerTooBig =
    headerPrefix.length > Math.floor(maxChars / 2) || maxRowsPerChunk < 1;
  const anyRowCannotFit = bodyLines.some(
    (row) => headerPrefix.length + 1 + row.length > maxChars,
  );

  // If header alone exceeds half of maxChars or any row+header cannot fit,
  // degrade the table cleanly to Markdown list/text so header content is never dropped.
  if (headerTooBig || anyRowCannotFit) {
    const headerCells = splitGfmTableRow(headerLine);
    const bodyRows = bodyLines.map((row) => splitGfmTableRow(row));
    const degraded = degradeTableRowsToMarkdown(headerCells, bodyRows);
    return packUnitsIntoChunks(
      parseTopLevelSemanticUnits(degraded),
      maxChars,
      maxBlocks,
    );
  }

  const chunks: string[] = [];
  let curRows: string[] = [];
  let curLen = headerPrefix.length;

  const flush = (): void => {
    if (curRows.length > 0) {
      chunks.push(`${headerPrefix}\n${curRows.join("\n")}`);
      curRows = [];
      curLen = headerPrefix.length;
    }
  };

  for (const row of bodyLines) {
    if (
      curRows.length >= maxRowsPerChunk ||
      curLen + 1 + row.length > maxChars
    ) {
      flush();
    }
    curRows.push(row);
    curLen += 1 + row.length;
  }

  flush();
  return chunks.length > 0 ? chunks : [headerPrefix];
}

function degradeHtmlTableToMarkdown(tableHtml: string): string {
  const captionMatch = /<caption>([\s\S]*?)<\/caption>/i.exec(tableHtml);
  const caption = captionMatch ? (captionMatch[1] ?? "").trim() : undefined;
  const rowMatches = [...tableHtml.matchAll(/<tr>([\s\S]*?)<\/tr>/gi)];
  const parsedRows: Array<{ isHeaderRow: boolean; cells: string[] }> = [];

  for (const rm of rowMatches) {
    const rowInner = rm[1] ?? "";
    const cellMatches = [
      ...rowInner.matchAll(/<(th|td)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi),
    ];
    let allHeaders = cellMatches.length > 0;
    const cells: string[] = [];
    for (const cm of cellMatches) {
      if ((cm[1] ?? "td").toLowerCase() !== "th") allHeaders = false;
      cells.push(stripBlockHtmlFromTableCell(cm[2] ?? ""));
    }
    parsedRows.push({ isHeaderRow: allHeaders, cells });
  }

  const firstRow = parsedRows[0];
  const headers = firstRow && firstRow.isHeaderRow ? firstRow.cells : [];
  const body =
    firstRow && firstRow.isHeaderRow
      ? parsedRows.slice(1).map((r) => r.cells)
      : parsedRows.map((r) => r.cells);
  return degradeTableRowsToMarkdown(headers, body, caption);
}

function splitOversizedHtmlTable(
  tableHtml: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const openMatch = /^<table(?:\s[^>]*)?>/i.exec(tableHtml);
  if (!openMatch) {
    return splitOversizedGenericUnit(tableHtml, maxChars, maxBlocks);
  }
  const openTag = openMatch[0];
  const captionMatch = /<caption>[\s\S]*?<\/caption>/i.exec(tableHtml);
  const captionTag = captionMatch ? captionMatch[0] : "";
  const rowMatches = [...tableHtml.matchAll(/<tr>[\s\S]*?<\/tr>/gi)].map(
    (m) => m[0],
  );
  if (rowMatches.length <= 1) {
    const degraded = degradeHtmlTableToMarkdown(tableHtml);
    return packUnitsIntoChunks(
      parseTopLevelSemanticUnits(degraded),
      maxChars,
      maxBlocks,
    );
  }

  const firstRow = rowMatches[0]!;
  const hasHeaderRow = /<th(?:\s|>)/i.test(firstRow);
  const headerPrefix = hasHeaderRow
    ? `${openTag}${captionTag}${firstRow}`
    : `${openTag}${captionTag}`;
  const dataRows = hasHeaderRow ? rowMatches.slice(1) : rowMatches;
  const closeTag = "</table>";
  const maxRowsPerChunk = maxBlocks - (hasHeaderRow ? 2 : 1);

  const headerOverhead = headerPrefix.length + closeTag.length;
  const headerTooBig =
    headerOverhead > Math.floor(maxChars / 2) || maxRowsPerChunk < 1;
  const anyRowCannotFit = dataRows.some(
    (row) => headerOverhead + row.length > maxChars,
  );

  // Never emit bare <tr> outside <table> or silently drop oversized headers!
  if (headerTooBig || anyRowCannotFit) {
    const degraded = degradeHtmlTableToMarkdown(tableHtml);
    return packUnitsIntoChunks(
      parseTopLevelSemanticUnits(degraded),
      maxChars,
      maxBlocks,
    );
  }

  const chunks: string[] = [];
  let curRows: string[] = [];
  let curLen = headerOverhead;

  const flush = (): void => {
    if (curRows.length > 0) {
      chunks.push(`${headerPrefix}${curRows.join("\n")}${closeTag}`);
      curRows = [];
      curLen = headerOverhead;
    }
  };

  for (const row of dataRows) {
    const addedLen = curRows.length === 0 ? row.length : 1 + row.length;
    if (curRows.length >= maxRowsPerChunk || curLen + addedLen > maxChars) {
      flush();
    }
    curRows.push(row);
    curLen += curRows.length === 1 ? row.length : 1 + row.length;
  }

  flush();
  return chunks.length > 0 ? chunks : [tableHtml];
}

function splitOversizedList(
  listText: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const lines = listText.split("\n");
  const items: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(line) && current.length > 0) {
      items.push(current.join("\n"));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    items.push(current.join("\n"));
  }

  const chunks: string[] = [];
  let curItems: string[] = [];
  let curLen = 0;
  // 1 block for list + 2 per item conservatively
  const maxItemsPerChunk = Math.max(1, Math.floor((maxBlocks - 1) / 2));

  const flush = (): void => {
    if (curItems.length > 0) {
      chunks.push(curItems.join("\n"));
      curItems = [];
      curLen = 0;
    }
  };

  for (const item of items) {
    if (item.length > maxChars) {
      flush();
      chunks.push(...splitPlainTextMessage(item, maxChars));
      continue;
    }
    const addedLen = curItems.length === 0 ? item.length : item.length + 1;
    if (curItems.length >= maxItemsPerChunk || curLen + addedLen > maxChars) {
      flush();
    }
    curItems.push(item);
    curLen += curItems.length === 1 ? item.length : item.length + 1;
  }

  flush();
  return chunks;
}

function extractTopLevelHtmlListItems(innerHtml: string): string[] {
  const items: string[] = [];
  let pos = 0;

  while (pos < innerHtml.length) {
    const lt = innerHtml.indexOf("<", pos);
    if (lt === -1) break;
    const tag = tryParseHtmlTag(innerHtml, lt);
    if (!tag) {
      pos = lt + 1;
      continue;
    }
    if (!tag.closing && tag.name === "li") {
      if (tag.selfClosing) {
        items.push(tag.raw);
        pos = tag.endIndex;
        continue;
      }
      let depth = 1;
      let scan = tag.endIndex;
      let endPos = innerHtml.length;
      while (scan < innerHtml.length) {
        const nextLt = innerHtml.indexOf("<", scan);
        if (nextLt === -1) break;
        const innerTag = tryParseHtmlTag(innerHtml, nextLt);
        if (!innerTag) {
          scan = nextLt + 1;
          continue;
        }
        if (innerTag.name === "li" && !innerTag.selfClosing) {
          if (innerTag.closing) {
            depth--;
            if (depth === 0) {
              endPos = innerTag.endIndex;
              break;
            }
          } else {
            depth++;
          }
        }
        scan = innerTag.endIndex;
      }
      items.push(innerHtml.slice(lt, endPos));
      pos = endPos;
      continue;
    }
    pos = tag.endIndex;
  }

  return items;
}

function buildHtmlListOpenTag(
  listTagName: "ul" | "ol",
  parsedAttrs: ParsedAttr[],
  startOverride?: number,
): string {
  if (listTagName === "ul") return "<ul>";
  const parts: string[] = [];
  const reversed = hasAttr(parsedAttrs, "reversed");
  const startStr =
    startOverride !== undefined && !reversed
      ? String(startOverride)
      : getAttr(parsedAttrs, "start")?.trim();
  if (startStr && SIGNED_INT_RE.test(startStr)) {
    parts.push(`start="${startStr}"`);
  }
  const type = getAttr(parsedAttrs, "type")?.trim();
  if (type && /^[aAiI1]$/.test(type)) {
    parts.push(`type="${type}"`);
  }
  if (reversed) parts.push("reversed");
  return parts.length > 0 ? `<ol ${parts.join(" ")}>` : "<ol>";
}

function splitOversizedHtmlList(
  listHtml: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const trimmed = listHtml.trim();
  const openTagObj = tryParseHtmlTag(trimmed, 0);
  if (
    !openTagObj ||
    openTagObj.closing ||
    (openTagObj.name !== "ul" && openTagObj.name !== "ol")
  ) {
    return splitOversizedGenericUnit(listHtml, maxChars, maxBlocks);
  }
  const listName = openTagObj.name;
  const closeTag = `</${listName}>`;
  const lowerTrimmed = trimmed.toLowerCase();
  if (!lowerTrimmed.endsWith(closeTag)) {
    return splitOversizedGenericUnit(listHtml, maxChars, maxBlocks);
  }

  const inner = trimmed.slice(
    openTagObj.endIndex,
    trimmed.length - closeTag.length,
  );
  const items = extractTopLevelHtmlListItems(inner);
  if (items.length === 0) {
    return splitOversizedGenericUnit(listHtml, maxChars, maxBlocks);
  }

  const isOrdered = listName === "ol";
  const isReversed = isOrdered && hasAttr(openTagObj.attrs, "reversed");
  const initialStart = isOrdered
    ? Number.parseInt(getAttr(openTagObj.attrs, "start") ?? "1", 10) || 1
    : 1;

  const chunks: string[] = [];
  let curItems: string[] = [];
  let curLen = 0;
  let curBlocks = 1; // list wrapper block
  let chunkStartNum = initialStart;
  let processedItemCount = 0;

  const getOpenTagForChunk = (): string => {
    if (!isOrdered || isReversed || chunks.length === 0) {
      return openTagObj.raw;
    }
    return buildHtmlListOpenTag("ol", openTagObj.attrs, chunkStartNum);
  };

  const flush = (): void => {
    if (curItems.length > 0) {
      const openStr = getOpenTagForChunk();
      chunks.push(`${openStr}${curItems.join("")}${closeTag}`);
      curItems = [];
      curLen = 0;
      curBlocks = 1;
      chunkStartNum = initialStart + processedItemCount;
    }
  };

  // Reserve a few extra chars for `start="..."` on continuation chunks
  const wrapperOverhead = Math.max(openTagObj.raw.length, 24) + closeTag.length;
  const maxInnerChars = Math.max(64, maxChars - wrapperOverhead);

  for (const item of items) {
    const itemBlocks = Math.max(2, estimateRichBlockCount(item));
    if (item.length > maxInnerChars || 1 + itemBlocks > maxBlocks) {
      flush();
      // Degrade an individually oversized <li> to readable chunks
      const innerLi = item
        .replace(/^<li(?:\s[^>]*)?>/i, "")
        .replace(/<\/li>$/i, "");
      const subParts = packUnitsIntoChunks(
        parseTopLevelSemanticUnits(innerLi),
        maxChars,
        maxBlocks,
      );
      chunks.push(...subParts);
      processedItemCount++;
      chunkStartNum = initialStart + processedItemCount;
      continue;
    }

    if (
      curItems.length > 0 &&
      (curLen + item.length > maxInnerChars ||
        curBlocks + itemBlocks > maxBlocks)
    ) {
      flush();
    }

    curItems.push(item);
    curLen += item.length;
    curBlocks += itemBlocks;
    processedItemCount++;
  }

  flush();
  return chunks;
}

function splitOversizedBlockquote(
  quoteText: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const lines = quoteText.split("\n");
  const chunks: string[] = [];
  let curLines: string[] = [];
  let curLen = 0;
  let curBlocks = 1; // outer blockquote block
  let inPara: boolean = false;
  let inList: boolean = false;

  const flush = (): void => {
    if (curLines.length > 0) {
      chunks.push(curLines.join("\n"));
      curLines = [];
      curLen = 0;
      curBlocks = 1;
      inPara = false;
      inList = false;
    }
  };

  for (const line of lines) {
    if (line.length > maxChars) {
      flush();
      const q = splitLeadingQuotePrefix(line);
      const prefix = q.quotePrefix.length > 0 ? q.quotePrefix : "> ";
      const content = q.quotePrefix.length > 0 ? q.rest : line;
      const parts = splitPlainTextMessage(
        content,
        Math.max(64, maxChars - prefix.length),
      );
      for (const part of parts) {
        chunks.push(`${prefix}${part}`);
      }
      continue;
    }

    // O(1) conservative incremental block estimate for the stripped inner line
    const stripped = splitLeadingQuotePrefix(line);
    const inner = stripped.rest;
    const innerTrim = inner.trim();
    let deltaBlocks = 0;
    let nextInPara: boolean = inPara;
    let nextInList: boolean = inList;

    if (innerTrim.length === 0) {
      nextInPara = false;
      nextInList = false;
    } else if (
      /^#{1,6}\s/.test(innerTrim) ||
      /^(?:---+|\*\*\*+|___+)$/.test(innerTrim)
    ) {
      deltaBlocks = 1;
      nextInPara = false;
      nextInList = false;
    } else if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(inner)) {
      deltaBlocks = inList ? 2 : 3;
      nextInPara = false;
      nextInList = true;
    } else {
      const htmlBlocks = countHtmlBlocksInLine(inner);
      if (htmlBlocks > 0) {
        deltaBlocks = htmlBlocks;
        nextInPara = false;
        nextInList = false;
      } else {
        if (!inPara) {
          deltaBlocks = 1;
          nextInPara = true;
        }
        nextInList = false;
      }
    }
    // Account for extra nested `>` levels beyond 1
    if (stripped.depth > 1 && curLines.length === 0) {
      deltaBlocks += stripped.depth - 1;
    }

    const addedLen = curLines.length === 0 ? line.length : 1 + line.length;
    if (
      curLines.length > 0 &&
      (curLen + addedLen > maxChars || curBlocks + deltaBlocks > maxBlocks)
    ) {
      flush();
      // Re-account for starting a fresh chunk with this line
      inPara = false;
      inList = false;
      if (innerTrim.length > 0) {
        if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/.test(inner)) {
          curBlocks = 1 + 3;
          inList = true;
        } else {
          const htmlBlocks = countHtmlBlocksInLine(inner);
          curBlocks = 1 + Math.max(1, htmlBlocks);
          inPara = htmlBlocks === 0 && !/^#{1,6}\s/.test(innerTrim);
        }
        if (stripped.depth > 1) {
          curBlocks += stripped.depth - 1;
        }
      }
      curLines.push(line);
      curLen = line.length;
      continue;
    }

    curLines.push(line);
    curLen += addedLen;
    curBlocks += deltaBlocks;
    inPara = nextInPara;
    inList = nextInList;
  }

  flush();
  return chunks;
}

function splitOversizedHtmlBlockquote(
  quoteHtml: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const trimmed = quoteHtml.trim();
  const match = /^(<blockquote(?:\s[^>]*)?>)([\s\S]*)(<\/blockquote>)$/i.exec(
    trimmed,
  );
  if (!match) {
    return splitOversizedGenericUnit(quoteHtml, maxChars, maxBlocks);
  }
  const openTag = match[1]!;
  const inner = (match[2] ?? "").trim();
  const closeTag = match[3]!;
  const overhead = openTag.length + closeTag.length + 2;

  if (
    overhead > Math.floor(maxChars / 2) ||
    maxChars - overhead < 128 ||
    maxBlocks <= 2
  ) {
    return packUnitsIntoChunks(
      parseTopLevelSemanticUnits(inner),
      maxChars,
      maxBlocks,
    );
  }

  const innerParts = packUnitsIntoChunks(
    parseTopLevelSemanticUnits(inner),
    maxChars - overhead,
    maxBlocks - 1,
  );
  return innerParts.map((part) => `${openTag}\n${part}\n${closeTag}`);
}

function splitOversizedDetails(
  detailsText: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const trimmed = detailsText.trim();
  const match =
    /^(<details(?:\s[^>]*)?>)\s*(<summary>([\s\S]*?)<\/summary>)([\s\S]*)(<\/details>)$/i.exec(
      trimmed,
    );
  if (!match) {
    return splitOversizedGenericUnit(detailsText, maxChars, maxBlocks);
  }
  const openTag = match[1]!;
  const summaryTag = match[2]!;
  const summaryInner = (match[3] ?? "").trim();
  const inner = (match[4] ?? "").trim();
  const closeTag = match[5]!;
  const overhead = openTag.length + summaryTag.length + closeTag.length + 4;

  // If the <details><summary>...</summary></details> wrapper leaves insufficient
  // room for inner content (e.g. a 32,700-char summary), unwrap cleanly before splitting.
  if (
    overhead > Math.floor(maxChars / 2) ||
    maxChars - overhead < 256 ||
    maxBlocks <= 3
  ) {
    const formattedSummary =
      summaryInner.length === 0
        ? ""
        : summaryInner.length <= 200 && !summaryInner.includes("\n")
          ? `**${summaryInner}**`
          : summaryInner;
    const unwrapped = [formattedSummary, inner].filter(Boolean).join("\n\n");
    return packUnitsIntoChunks(
      parseTopLevelSemanticUnits(unwrapped),
      maxChars,
      maxBlocks,
    );
  }

  const maxInnerChars = maxChars - overhead;
  const maxInnerBlocks = maxBlocks - 2;

  const innerParts = packUnitsIntoChunks(
    parseTopLevelSemanticUnits(inner),
    maxInnerChars,
    maxInnerBlocks,
  );
  if (innerParts.length === 0) {
    return [`${openTag}${summaryTag}${closeTag}`];
  }
  return innerParts.map(
    (part) => `${openTag}${summaryTag}\n\n${part}\n\n${closeTag}`,
  );
}

function splitOversizedGenericUnit(
  text: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const charBudget = Math.max(64, maxChars);
  const charPieces =
    text.length > charBudget ? splitPlainTextMessage(text, charBudget) : [text];

  const result: string[] = [];
  for (const piece of charPieces) {
    if (estimateRichBlockCount(piece) <= maxBlocks) {
      result.push(piece);
      continue;
    }

    // Split by lines respecting both maxChars and maxBlocks
    const lines = piece.split("\n");
    if (lines.length > 1) {
      let curLines: string[] = [];
      let curLen = 0;
      let curBlocks = 0;

      const flush = (): void => {
        if (curLines.length > 0) {
          result.push(curLines.join("\n"));
          curLines = [];
          curLen = 0;
          curBlocks = 0;
        }
      };

      for (const line of lines) {
        const lineBlocks = Math.max(1, estimateRichBlockCount(line));
        if (lineBlocks > maxBlocks) {
          flush();
          result.push(
            ...splitSingleLineByBlockBudget(line, charBudget, maxBlocks),
          );
          continue;
        }
        const addedLen = curLines.length === 0 ? line.length : 1 + line.length;
        if (
          curLines.length > 0 &&
          (curLen + addedLen > charBudget || curBlocks + lineBlocks > maxBlocks)
        ) {
          flush();
        }
        curLines.push(line);
        curLen += curLines.length === 1 ? line.length : 1 + line.length;
        curBlocks += lineBlocks;
      }
      flush();
      continue;
    }

    result.push(...splitSingleLineByBlockBudget(piece, charBudget, maxBlocks));
  }

  return result;
}

function splitSingleLineByBlockBudget(
  line: string,
  maxChars: number,
  maxBlocks: number,
): string[] {
  if (line.length <= maxChars && estimateRichBlockCount(line) <= maxBlocks) {
    return [line];
  }

  // Split along HTML block opening boundaries if present
  const parts = line
    .split(
      /(?=<(?:p|h[1-6]|pre|footer|hr|ul|ol|li|blockquote|aside|table|tr|details|tg-math-block)(?:\s|\/?>))/i,
    )
    .filter((p) => p.length > 0);

  if (parts.length > 1) {
    const out: string[] = [];
    let cur = "";
    let curBlocks = 0;

    for (const part of parts) {
      const partBlocks = Math.max(1, estimateRichBlockCount(part));
      if (
        cur.length > 0 &&
        (cur.length + part.length > maxChars ||
          curBlocks + partBlocks > maxBlocks)
      ) {
        out.push(cur);
        cur = "";
        curBlocks = 0;
      }
      cur += part;
      curBlocks += partBlocks;
    }
    if (cur.length > 0) out.push(cur);
    if (out.length > 1) return out;
  }

  // Last-resort safe bisection
  if (line.length <= 2) return [line];
  const mid = clampToSafeCodePointIndex(line, Math.floor(line.length / 2));
  const safeMid =
    mid > 0 && mid < line.length ? mid : Math.floor(line.length / 2);
  if (safeMid <= 0 || safeMid >= line.length) return [line];
  return [
    ...splitSingleLineByBlockBudget(
      line.slice(0, safeMid),
      maxChars,
      maxBlocks,
    ),
    ...splitSingleLineByBlockBudget(line.slice(safeMid), maxChars, maxBlocks),
  ];
}

function splitOversizedUnit(
  unit: SemanticUnit,
  maxChars: number,
  maxBlocks: number,
): string[] {
  if (
    unit.text.length <= maxChars &&
    estimateRichBlockCount(unit.text) <= maxBlocks
  ) {
    return [unit.text];
  }

  switch (unit.kind) {
    case "fence":
      return splitOversizedFence(unit.text, maxChars);
    case "gfm_table":
      return splitOversizedGfmTable(unit.text, maxChars, maxBlocks);
    case "html_table":
      return splitOversizedHtmlTable(unit.text, maxChars, maxBlocks);
    case "list":
      return splitOversizedList(unit.text, maxChars, maxBlocks);
    case "html_list":
      return splitOversizedHtmlList(unit.text, maxChars, maxBlocks);
    case "blockquote":
      return splitOversizedBlockquote(unit.text, maxChars, maxBlocks);
    case "html_blockquote":
      return splitOversizedHtmlBlockquote(unit.text, maxChars, maxBlocks);
    case "details":
      return splitOversizedDetails(unit.text, maxChars, maxBlocks);
    default:
      return splitOversizedGenericUnit(unit.text, maxChars, maxBlocks);
  }
}

function packUnitsIntoChunks(
  units: SemanticUnit[],
  maxChars: number,
  maxBlocks: number,
): string[] {
  const expanded: Array<{ isHeading: boolean; text: string }> = [];
  for (const unit of units) {
    const pieces = splitOversizedUnit(unit, maxChars, maxBlocks);
    for (let idx = 0; idx < pieces.length; idx++) {
      const piece = pieces[idx]!;
      if (piece.trim().length > 0) {
        expanded.push({
          isHeading: unit.kind === "heading" && idx === 0,
          text: piece,
        });
      }
    }
  }

  const chunks: string[] = [];
  let curPieces: string[] = [];
  let curLen = 0;
  let curBlocks = 0;

  const flush = (): void => {
    if (curPieces.length > 0) {
      const joined = curPieces.join("\n\n").trim();
      if (joined.length > 0) {
        chunks.push(joined);
      }
      curPieces = [];
      curLen = 0;
      curBlocks = 0;
    }
  };

  for (let i = 0; i < expanded.length; i++) {
    const piece = expanded[i]!;
    const pieceBlocks = estimateRichBlockCount(piece.text);
    const sepLen = curPieces.length === 0 ? 0 : 2;

    // Heading affinity: if this is a heading and current chunk already has content,
    // prefer flushing before the heading if heading + next block wouldn't fit together.
    if (piece.isHeading && curPieces.length > 0 && i + 1 < expanded.length) {
      const next = expanded[i + 1]!;
      const nextBlocks = estimateRichBlockCount(next.text);
      if (
        curLen + sepLen + piece.text.length + 2 + next.text.length > maxChars ||
        curBlocks + pieceBlocks + nextBlocks > maxBlocks
      ) {
        flush();
      }
    }

    const actualSep = curPieces.length === 0 ? 0 : 2;
    if (
      curPieces.length > 0 &&
      (curLen + actualSep + piece.text.length > maxChars ||
        curBlocks + pieceBlocks > maxBlocks)
    ) {
      flush();
    }

    curPieces.push(piece.text);
    curLen += (curPieces.length === 1 ? 0 : 2) + piece.text.length;
    curBlocks += pieceBlocks;
  }

  flush();
  return chunks;
}

function finalizeAndVerifyChunk(chunk: string, attempt: number = 0): string[] {
  const trimmed = chunk.trim();
  if (trimmed.length === 0) return [];

  const balanced = sanitizeSegmentsHtmlAndMarkdown(
    segmentProtectedBlocks(trimmed),
  ).trim();
  if (balanced.length === 0) return [];

  if (
    balanced.length <= MAX_RICH_MESSAGE_CHARS &&
    estimateRichBlockCount(balanced) <= MAX_RICH_MESSAGE_BLOCKS
  ) {
    return [balanced];
  }

  if (attempt < 2) {
    const tighterChars = Math.max(
      1024,
      MAX_RICH_MESSAGE_CHARS - (attempt + 1) * 512,
    );
    const tighterBlocks = Math.max(
      10,
      MAX_RICH_MESSAGE_BLOCKS - (attempt + 1) * 4,
    );
    const resplit = packUnitsIntoChunks(
      parseTopLevelSemanticUnits(balanced),
      tighterChars,
      tighterBlocks,
    );
    if (resplit.length > 1) {
      const out: string[] = [];
      for (const sub of resplit) {
        out.push(...finalizeAndVerifyChunk(sub, attempt + 1));
      }
      return out;
    }
  }

  // Last-resort hard split: re-balance EVERY resulting sub-chunk so no
  // unbalanced tags/fences are ever emitted.
  const hardParts = splitPlainTextMessage(
    balanced,
    Math.max(1024, MAX_RICH_MESSAGE_CHARS - 256),
  );
  const out: string[] = [];
  for (const part of hardParts) {
    const rebalanced = sanitizeSegmentsHtmlAndMarkdown(
      segmentProtectedBlocks(part),
    ).trim();
    if (rebalanced.length === 0) continue;
    if (rebalanced.length <= MAX_RICH_MESSAGE_CHARS) {
      out.push(rebalanced);
    } else {
      out.push(
        rebalanced.slice(
          0,
          clampToSafeCodePointIndex(rebalanced, MAX_RICH_MESSAGE_CHARS),
        ),
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public API: prepareRichMessageChunks
// ---------------------------------------------------------------------------

export function prepareRichMessageChunks(markdown: string): string[] {
  const cleaned = sanitizeRawText(markdown);
  const trimmedRaw = cleaned.trim();
  if (trimmedRaw.length === 0) {
    return [];
  }

  // Stage 1: Segment protected code fences & $$ math blocks (auto-closing unclosed ones)
  const segments = segmentProtectedBlocks(cleaned);

  // Stage 2: Sanitize links/images, currency $ vs inline LaTeX, HTML tags/entities
  const sanitizedHtml = sanitizeSegmentsHtmlAndMarkdown(segments);

  // Stage 3: Enforce table column limit (<= 20) & cell inline-only rule
  const sanitizedTables = enforceTables(sanitizedHtml);

  // Stage 4: Enforce nesting depth limit (<= 16 combined blocks + inline formatting)
  const sanitized = enforceNestingLimits(sanitizedTables).trim();

  // Never return empty array for non-empty input
  if (sanitized.length === 0) {
    const plainFallback = trimmedRaw
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (plainFallback.length > 0) {
      return splitPlainTextMessage(plainFallback, MAX_RICH_MESSAGE_CHARS);
    }
    return ["\u2014"];
  }

  // Fast path: already fits within both char and block limits
  if (
    sanitized.length <= MAX_RICH_MESSAGE_CHARS &&
    estimateRichBlockCount(sanitized) <= MAX_RICH_MESSAGE_BLOCKS
  ) {
    return [sanitized];
  }

  // Stage 5: Semantic splitting & packing
  const units = parseTopLevelSemanticUnits(sanitized);
  const chunks = packUnitsIntoChunks(
    units,
    MAX_RICH_MESSAGE_CHARS,
    MAX_RICH_MESSAGE_BLOCKS,
  );

  // Final safety pass: ensure every chunk is non-empty, balanced, and within ALL limits
  const verified: string[] = [];
  for (const chunk of chunks) {
    verified.push(...finalizeAndVerifyChunk(chunk, 0));
  }

  if (verified.length === 0) {
    return ["\u2014"];
  }
  return verified;
}

// ---------------------------------------------------------------------------
// Public API: splitPlainTextMessage
// ---------------------------------------------------------------------------

export function splitPlainTextMessage(
  text: string,
  maxLength: number = MAX_PLAIN_MESSAGE_CHARS,
): string[] {
  const cleaned = sanitizeRawText(text);
  if (cleaned.trim().length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.floor(maxLength));
  if (cleaned.length <= limit) {
    return [cleaned];
  }

  const chunks: string[] = [];
  let offset = 0;

  while (offset < cleaned.length) {
    // Skip separator newlines between chunks (only after the first chunk)
    if (chunks.length > 0) {
      while (offset < cleaned.length && cleaned[offset] === "\n") {
        offset++;
      }
      if (offset >= cleaned.length) break;
    }

    const remaining = cleaned.length - offset;
    if (remaining <= limit) {
      const tail = cleaned.slice(offset);
      if (tail.trim().length > 0) {
        chunks.push(tail);
      }
      break;
    }

    const rawEnd = offset + limit;
    let safeEnd = clampToSafeCodePointIndex(cleaned, rawEnd);
    if (safeEnd <= offset) {
      // Edge case: limit === 1 and first char is a surrogate pair
      safeEnd = Math.min(cleaned.length, offset + 2);
    }

    const window = cleaned.slice(offset, safeEnd);
    const minPreferred = Math.floor(window.length / 3);

    let splitRel = -1;
    let skipChars = 0;

    // 1. Prefer paragraph break \n\n in latter two-thirds
    const latePara = window.lastIndexOf("\n\n");
    if (latePara >= minPreferred && latePara > 0) {
      splitRel = latePara;
      skipChars = 2;
    }

    // 2. Else line break \n in latter two-thirds
    if (splitRel === -1) {
      const lateLine = window.lastIndexOf("\n");
      if (lateLine >= minPreferred && lateLine > 0) {
        splitRel = lateLine;
        skipChars = 1;
      }
    }

    // 3. Else any paragraph break \n\n
    if (splitRel === -1 && latePara > 0) {
      splitRel = latePara;
      skipChars = 2;
    }

    // 4. Else any line break \n
    if (splitRel === -1) {
      const anyLine = window.lastIndexOf("\n");
      if (anyLine > 0) {
        splitRel = anyLine;
        skipChars = 1;
      }
    }

    // 5. Else last sentence / whitespace boundary
    if (splitRel === -1) {
      for (let k = window.length - 1; k > 0; k--) {
        if (/\s/.test(window[k]!)) {
          splitRel = k;
          skipChars = 1;
          break;
        }
      }
    }

    // 6. Hard code-point-safe cut
    if (splitRel === -1) {
      splitRel = window.length;
      skipChars = 0;
    }

    const piece = cleaned.slice(offset, offset + splitRel);
    if (piece.trim().length > 0) {
      chunks.push(piece);
    }
    offset += splitRel + skipChars;
  }

  return chunks;
}

// ---------------------------------------------------------------------------
// Public API: extractRichMessageText
// ---------------------------------------------------------------------------

function extractRichText(node: RichText | undefined): string {
  if (node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) {
    return node.map((item) => extractRichText(item)).join("");
  }

  switch (node.type) {
    case "bold":
    case "italic":
    case "underline":
    case "strikethrough":
    case "spoiler":
    case "date_time":
    case "text_mention":
    case "subscript":
    case "superscript":
    case "marked":
    case "code":
    case "anchor_link":
    case "reference":
    case "reference_link":
      return extractRichText(node.text);

    case "custom_emoji":
      return node.alternative_text;

    case "mathematical_expression":
      return node.expression;

    case "url":
      return extractRichText(node.text) || node.url;

    case "email_address":
      return extractRichText(node.text) || node.email_address;

    case "phone_number":
      return extractRichText(node.text) || node.phone_number;

    case "bank_card_number":
      return extractRichText(node.text) || node.bank_card_number;

    case "ton_address":
      return extractRichText(node.text) || node.address;

    case "mention":
      return extractRichText(node.text) || node.username;

    case "hashtag":
      return extractRichText(node.text) || node.hashtag;

    case "cashtag":
      return extractRichText(node.text) || node.cashtag;

    case "bot_command":
      return extractRichText(node.text) || node.bot_command;

    case "button":
      return extractRichText(node.button.text);

    case "anchor":
      return "";

    default: {
      const exhaustiveCheck: never = node;
      return exhaustiveCheck;
    }
  }
}

function extractCaptionText(caption: RichBlockCaption | undefined): string {
  if (!caption) return "";
  const text = extractRichText(caption.text).trim();
  const credit = caption.credit ? extractRichText(caption.credit).trim() : "";
  if (text && credit) return `${text} — ${credit}`;
  return text || credit;
}

function extractRichBlock(block: RichBlock): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
    case "pre":
    case "footer":
    case "thinking":
      return extractRichText(block.text).trim();

    case "divider":
    case "anchor":
      return "";

    case "mathematical_expression":
      return block.expression.trim();

    case "list": {
      const items: string[] = [];
      for (const item of block.items) {
        const body = extractRichBlocks(item.blocks);
        const checkbox = item.has_checkbox
          ? item.is_checked
            ? "[x] "
            : "[ ] "
          : "";
        const label =
          !item.has_checkbox && item.label.trim().length > 0
            ? `${item.label.trim()} `
            : "";
        const line = `${checkbox}${label}${body}`.trim();
        if (line.length > 0) {
          items.push(line);
        }
      }
      return items.join("\n");
    }

    case "blockquote":
    case "expandable_blockquote": {
      const body = extractRichBlocks(block.blocks);
      const credit = block.credit ? extractRichText(block.credit).trim() : "";
      if (body && credit) return `${body}\n— ${credit}`;
      return body || credit;
    }

    case "pullquote": {
      const body = extractRichText(block.text).trim();
      const credit = block.credit ? extractRichText(block.credit).trim() : "";
      if (body && credit) return `${body}\n— ${credit}`;
      return body || credit;
    }

    case "collage":
    case "slideshow": {
      const parts: string[] = [];
      const inner = extractRichBlocks(block.blocks);
      if (inner) parts.push(inner);
      const cap = extractCaptionText(block.caption);
      if (cap) parts.push(cap);
      return parts.join("\n");
    }

    case "table": {
      const lines: string[] = [];
      const caption = block.caption
        ? extractRichText(block.caption).trim()
        : "";
      if (caption) lines.push(caption);
      for (const row of block.cells) {
        const cells = row
          .map((cell) => (cell.text ? extractRichText(cell.text).trim() : ""))
          .filter((cell) => cell.length > 0);
        if (cells.length > 0) {
          lines.push(cells.join(" | "));
        }
      }
      return lines.join("\n");
    }

    case "details": {
      const parts: string[] = [];
      const summary = extractRichText(block.summary).trim();
      if (summary) parts.push(summary);
      const body = extractRichBlocks(block.blocks);
      if (body) parts.push(body);
      return parts.join("\n");
    }

    case "map":
    case "animation":
    case "audio":
    case "document":
    case "photo":
    case "video":
    case "voice_note":
      return extractCaptionText(block.caption);

    case "buttons":
      return block.buttons
        .map((btn) => extractRichText(btn.text).trim())
        .filter((label) => label.length > 0)
        .join(" | ");

    default: {
      const exhaustiveCheck: never = block;
      return exhaustiveCheck;
    }
  }
}

function extractRichBlocks(blocks: RichBlock[]): string {
  return blocks
    .map((block) => extractRichBlock(block))
    .filter((text) => text.length > 0)
    .join("\n\n");
}

export function extractRichTextsText(
  richTexts: readonly RichText[] | undefined,
): string {
  if (!Array.isArray(richTexts) || richTexts.length === 0) {
    return "";
  }
  return richTexts
    .map((node) => extractRichText(node).trim())
    .filter((text) => text.length > 0)
    .join("\n");
}

export function extractRichMessageText(
  richMessage: RichMessage | undefined,
): string {
  if (!richMessage || !Array.isArray(richMessage.blocks)) {
    return "";
  }
  return extractRichBlocks(richMessage.blocks).trim();
}
