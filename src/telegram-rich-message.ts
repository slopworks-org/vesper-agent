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

const HTTP_URL_RE = /^https?:\/\/[^\s<>]+$/i;
const TG_EMOJI_URL_RE = /^tg:\/\/emoji\?id=\d+$/;
const TG_TIME_URL_RE =
  /^tg:\/\/time\?(?:unix=-?\d{1,12}(?:&format=(?:r|w?[dD]?[tT]?))?|format=(?:r|w?[dD]?[tT]?)?&unix=-?\d{1,12})$/;
const TG_TIME_FORMAT_RE = /^(?:r|w?[dD]?[tT]?)?$/;
const SIGNED_INT_RE = /^-?\d{1,12}$/;
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|data|file):/i;
const CURRENCY_START_RE = /^\d+(?:,\d{3})*(?:\.\d+)?(?:[kKmMbBtT]\b)?/;
const LATEX_SIGNAL_RE = /[\\^_{}=<>+\-*/()[\]|!]/;
const LIST_ITEM_RE = /^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])\s+/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const VALID_HTML_ATTRS_RE =
  /^(?:\s+(?:[a-zA-Z][a-zA-Z0-9-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)|open|expandable|reversed|checked|bordered|striped|compact))*\s*\/?$/i;

const SUPPORTED_NAMED_ENTITIES = new Set(
  "lt gt amp quot apos nbsp hellip mdash ndash lsquo rsquo ldquo rdquo".split(
    " ",
  ),
);
const SUPPORTED_HTML_TAGS = new Set(
  "b strong i em u ins s strike del code pre a blockquote details summary tg-spoiler tg-emoji tg-time tg-math tg-math-block tg-reference sub sup mark br hr p h1 h2 h3 h4 h5 h6 ul ol li aside footer cite table caption tr th td input".split(
    " ",
  ),
);

const sanitizeRawText = (s: string): string =>
  s.replaceAll("\0", "").replace(/\r\n?/g, "\n").replace(LONE_SURROGATE_RE, "");

const clampCodePoint = (s: string, i: number): number =>
  i <= 0
    ? 0
    : i >= s.length
      ? s.length
      : s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) <= 0xdbff
        ? i - 1
        : i;

const formatSafeLink = (label: string, url: string): string =>
  `[${(label.replaceAll("\n", " ").trim() || url).replaceAll("[", "\\[").replaceAll("]", "\\]")}](${url})`;

const matchFenceOpen = (line: string) => {
  const m = /^((?:[ ]{0,3}> ?)*[ ]*)((`{3,})|(~{3,}))(.*)$/.exec(line);
  if (!m) return undefined;
  const char = m[2]![0] === "~" ? "~" : "`";
  return char === "`" && (m[5] ?? "").includes("`")
    ? undefined
    : { prefix: m[1] ?? "", char, len: m[2]!.length };
};

const isFenceClose = (line: string, char: string, len: number): boolean => {
  const s = line.replace(/^(?:[ ]{0,3}> ?)*/, "").trim();
  return s.length >= len && s === char.repeat(s.length);
};

const hasUnescapedDD = (s: string): boolean => /(?<!\\)\$\$/.test(s);

class Stash {
  private readonly items: string[] = [];
  put = (v: string): string => `\0${this.items.push(v) - 1}\0`;
  restore(s: string): string {
    let out = s;
    while (out.includes("\0")) {
      const next = out.replace(
        /\0(\d+)\0/g,
        (_m, i: string) => this.items[Number(i)] ?? "",
      );
      if (next === out) break;
      out = next;
    }
    return out;
  }
}

function findProtectedBlock(
  lines: string[],
  i: number,
):
  | { kind: "fence" | "math"; end: number; autoClose?: string | undefined }
  | undefined {
  const line = lines[i]!;
  const fence = matchFenceOpen(line);
  if (fence) {
    let j = i + 1;
    while (j < lines.length && !isFenceClose(lines[j]!, fence.char, fence.len))
      j++;
    return {
      kind: "fence",
      end: Math.min(j + 1, lines.length),
      autoClose:
        j >= lines.length
          ? `${fence.prefix}${fence.char.repeat(fence.len)}`
          : undefined,
    };
  }
  const mm = /^((?:[ ]{0,3}> ?)*[ ]*)\$\$(.*)$/.exec(line);
  if (!mm) return undefined;
  const rest = mm[2] ?? "";
  if (hasUnescapedDD(rest)) {
    return !rest.replace(/^[\s\S]*?(?<!\\)\$\$/, "").trim()
      ? { kind: "math", end: i + 1 }
      : undefined;
  }
  let j = i + 1;
  while (j < lines.length && !hasUnescapedDD(lines[j]!)) j++;
  return {
    kind: "math",
    end: Math.min(j + 1, lines.length),
    autoClose: j >= lines.length ? `${mm[1] ?? ""}$$` : undefined,
  };
}

function stashProtectedBlocks(markdown: string, stash: Stash): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    const blk = findProtectedBlock(lines, i);
    if (!blk) {
      out.push(lines[i++]!);
      continue;
    }
    const slice = lines.slice(i, blk.end);
    if (blk.autoClose) slice.push(blk.autoClose);
    out.push(stash.put(slice.join("\n")));
    i = blk.end;
  }
  return out.join("\n");
}

const stashInlineCode = (s: string, stash: Stash): string =>
  s.includes("`")
    ? s
        .split("\n\n")
        .map((p) =>
          p.replace(/(?<!\\)(`+)(?!`)([\s\S]+?)(?<!`)\1(?!`)/g, stash.put),
        )
        .join("\n\n")
    : s;

const getHtmlAttr = (attrs: string, name: string): string => {
  const m = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`,
    "i",
  ).exec(attrs);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
};

const stripExcludedHtml = (text: string): string =>
  text
    .replace(/<(script|style|tg-thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?(?:script|style|tg-thinking)\b[^>]*>/gi, "")
    .replace(/<\/tg-button>\s*(?=<tg-button\b)/gi, " ")
    .replace(/<\/?tg-button(?:-row)?\b[^>]*>/gi, "")
    .replace(/<img\b([^>]*)\/?>/gi, (_m, a: string) => {
      const src = getHtmlAttr(a, "src");
      const alt = getHtmlAttr(a, "alt") || getHtmlAttr(a, "title");
      return HTTP_URL_RE.test(src) ? formatSafeLink(alt || src, src) : alt;
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (f, a: string, inner: string) =>
      DANGEROUS_SCHEME_RE.test(getHtmlAttr(a, "href")) ? inner : f,
    )
    .replace(
      /<tg-emoji\b([^>]*)>([\s\S]*?)<\/tg-emoji>/gi,
      (f, a: string, inner: string) =>
        /^\d+$/.test(getHtmlAttr(a, "emoji-id")) ? f : inner,
    )
    .replace(
      /<tg-time\b([^>]*)>([\s\S]*?)<\/tg-time>/gi,
      (f, a: string, inner: string) =>
        SIGNED_INT_RE.test(getHtmlAttr(a, "unix")) &&
        TG_TIME_FORMAT_RE.test(getHtmlAttr(a, "format"))
          ? f
          : inner,
    );

function buildDelimMap(
  text: string,
  open: string,
  close: string,
): Map<number, number> {
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === open) stack.push(i);
    else if (text[i] === close && stack.length > 0) map.set(stack.pop()!, i);
  }
  return map;
}

function rewriteImage(
  label: string,
  url: string,
  title: string,
  raw: string,
  stash: Stash,
): string {
  if (TG_EMOJI_URL_RE.test(url) || TG_TIME_URL_RE.test(url))
    return stash.put(raw);
  return HTTP_URL_RE.test(url)
    ? stash.put(formatSafeLink(label.trim() || title || url, url))
    : label.trim() || title.trim() || url;
}

function sanitizeMdLinksAndImages(text: string, stash: Stash): string {
  if (!text.includes("](")) return text;
  const brackets = buildDelimMap(text, "[", "]");
  const parens = buildDelimMap(text, "(", ")");
  let out = "";

  const destAt = (closeB: number | undefined) => {
    if (closeB === undefined || text[closeB + 1] !== "(") return undefined;
    const closeP = parens.get(closeB + 1);
    if (closeP === undefined) return undefined;
    const raw = text.slice(closeB + 2, closeP).trim();
    const m =
      !raw.includes("\n\n") &&
      /^(?:<([^>\n]+)>|(\S+))(?:\s+(?:"([^"]*)"|'([^']*)'))?$/.exec(raw);
    return m
      ? {
          url: (m[1] ?? m[2]!).trim(),
          title: m[3] ?? m[4] ?? "",
          end: closeP + 1,
        }
      : undefined;
  };

  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === "\\") {
      out += text.slice(i, (i += 2));
      continue;
    }
    if (ch === "[" && text[i + 1] === "!" && text[i + 2] === "[") {
      const inClose = brackets.get(i + 2);
      const outClose = brackets.get(i);
      const inner = destAt(inClose);
      const outer = destAt(outClose);
      if (inner && outer && inner.end === outClose) {
        const alt =
          text.slice(i + 3, inClose).trim() || inner.title || outer.url;
        out += DANGEROUS_SCHEME_RE.test(outer.url)
          ? alt
          : stash.put(formatSafeLink(alt, outer.url));
        i = outer.end;
        continue;
      }
    }
    const isImg = ch === "!" && text[i + 1] === "[";
    const openB = isImg ? i + 1 : i;
    const closeB = isImg || ch === "[" ? brackets.get(openB) : undefined;
    const dest = destAt(closeB);
    if (dest) {
      const label = text.slice(openB + 1, closeB);
      const raw = text.slice(i, dest.end);
      out += isImg
        ? rewriteImage(label, dest.url, dest.title, raw, stash)
        : DANGEROUS_SCHEME_RE.test(dest.url)
          ? label
          : stash.put(raw);
      i = dest.end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isLikelyInlineLatex(inner: string, afterChar: string): boolean {
  if (!inner || /^\s|\s$/.test(inner) || inner.includes("\n")) return false;
  if (/^\d/.test(afterChar)) return false;
  if (/^\d+(?:,\d{3})*(?:\.\d+)?(?:[kKmMbBtT])?\s*[-–—~/]\s*$/.test(inner)) {
    return false;
  }
  const curr = CURRENCY_START_RE.exec(inner);
  if (!curr) return true;
  const rest = inner.slice(curr[0].length);
  return (
    (!rest || LATEX_SIGNAL_RE.test(rest)) &&
    !(/^\s+[a-zA-Z]{2,}/.test(rest) && !/[\\^_{}=]/.test(rest))
  );
}

function sanitizeInlineMathAndCurrency(text: string, stash: Stash): string {
  if (!text.includes("$")) return text;
  return text
    .split(/(\n[ \t]*\n)/)
    .map((part) => {
      if (/^\n[ \t]*\n$/.test(part) || !part.includes("$")) return part;
      const s = part.replace(
        /(?<!\\)(?<!\$)\$\$(?!\$)((?:\\.|[^$])+?)\$\$(?!\$)/g,
        stash.put,
      );
      if (!s.includes("$")) return s;
      const pos: number[] = [];
      for (let i = 0; i < s.length; i++) {
        if (s[i] === "\\") i++;
        else if (s[i] === "$") pos.push(i);
      }
      let out = "";
      let cur = 0;
      for (let p = 0; p < pos.length;) {
        const start = pos[p]!;
        const end = pos[p + 1];
        if (
          end !== undefined &&
          isLikelyInlineLatex(s.slice(start + 1, end), s[end + 1] ?? "")
        ) {
          out += s.slice(cur, start) + stash.put(s.slice(start, end + 1));
          cur = end + 1;
          p += 2;
        } else {
          if (/^\d/.test(s[start + 1] ?? "")) {
            out += `${s.slice(cur, start)}\\$`;
            cur = start + 1;
          }
          p++;
        }
      }
      return out + s.slice(cur);
    })
    .join("");
}

const escapeUnsupportedTagsAndEntities = (text: string): string =>
  text
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*[^<>\n]*>/g, (m) =>
      m.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    )
    .replace(
      /&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
      (full, body: string) => {
        if (body.startsWith("#")) {
          const hex = body[1] === "x" || body[1] === "X";
          const cp = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
          return cp >= 1 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
            ? full
            : `&amp;${body};`;
        }
        return SUPPORTED_NAMED_ENTITIES.has(body) ? full : `&amp;${body};`;
      },
    );

// GFM tables & semantic chunk splitting

function splitGfmRow(line: string): string[] {
  const s = line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length;) {
    if (s[i] === "\\" && i + 1 < s.length) cur += s.slice(i, (i += 2));
    else if (s[i] === "|" && s[i + 1] === "|") {
      const close = s.indexOf("||", i + 2);
      const end = close !== -1 ? close + 2 : i + 2;
      cur += s.slice(i, end);
      i = end;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
      i++;
    } else cur += s[i++]!;
  }
  cells.push(cur.trim());
  return cells;
}

const isGfmDelimRow = (line: string): boolean => {
  const s = line.trim();
  return (
    s.includes("-") &&
    (s.includes("|") || /^:?-+:?$/.test(s)) &&
    splitGfmRow(s).every((c) => /^:?-+:?$/.test(c))
  );
};

const isTableStart = (ls: string[], i: number): boolean =>
  ls[i + 1] !== undefined && ls[i]!.includes("|") && isGfmDelimRow(ls[i + 1]!);

function enforceGfmTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (!isTableStart(lines, i)) {
      out.push(lines[i++]!);
      continue;
    }
    const headers = splitGfmRow(lines[i]!);
    let j = i + 2;
    while (j < lines.length && lines[j]!.trim() && lines[j]!.includes("|")) j++;
    const rows = lines.slice(i + 2, j).map(splitGfmRow);
    const maxCols = Math.max(
      headers.length,
      splitGfmRow(lines[i + 1]!).length,
      ...rows.map((r) => r.length),
    );
    if (maxCols <= MAX_RICH_MESSAGE_TABLE_COLUMNS) {
      out.push(...lines.slice(i, j));
    } else if (!rows.length) {
      out.push(`- ${headers.filter(Boolean).join("; ")}`);
    } else {
      for (const row of rows) {
        const pairs: string[] = [];
        for (let c = 0; c < Math.max(headers.length, row.length); c++) {
          const [h, v] = [headers[c] ?? "", row[c] ?? ""];
          if (!h && !v) continue;
          const lbl = h.length <= 200 ? `**${h}**` : h;
          pairs.push(h && v ? `${lbl}: ${v}` : v || lbl);
        }
        if (pairs.length) out.push(`- ${pairs.join("; ")}`);
      }
    }
    i = j;
  }
  return out.join("\n");
}

interface SemanticUnit {
  kind: "fence" | "math" | "table" | "list" | "quote" | "para";
  text: string;
}

function parseSemanticUnits(markdown: string): SemanticUnit[] {
  const lines = markdown.split("\n");
  const units: SemanticUnit[] = [];
  let i = 0;
  const take = (kind: SemanticUnit["kind"], end: number) => {
    units.push({ kind, text: lines.slice(i, end).join("\n") });
    i = end;
  };
  const isBlockStart = (k: number): boolean => {
    const l = lines[k]!;
    return (
      !l.trim() ||
      Boolean(matchFenceOpen(l)) ||
      /^[ ]*\$\$/.test(l) ||
      /^[ ]{0,3}>/.test(l) ||
      LIST_ITEM_RE.test(l) ||
      isTableStart(lines, k)
    );
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const blk = findProtectedBlock(lines, i);
    if (blk) take(blk.kind, blk.end);
    else if (isTableStart(lines, i)) {
      let j = i + 2;
      while (j < lines.length && lines[j]!.trim() && lines[j]!.includes("|")) {
        j++;
      }
      take("table", j);
    } else if (/^[ ]{0,3}>/.test(line)) {
      let j = i + 1;
      while (j < lines.length && /^[ ]{0,3}>/.test(lines[j]!)) j++;
      take("quote", j);
    } else if (LIST_ITEM_RE.test(line)) {
      let j = i + 1;
      while (
        j < lines.length &&
        lines[j]!.trim() &&
        (LIST_ITEM_RE.test(lines[j]!) || /^[ ]{2,}\S/.test(lines[j]!))
      ) {
        j++;
      }
      take("list", j);
    } else {
      let j = i + 1;
      while (j < lines.length && !isBlockStart(j)) j++;
      take("para", j);
    }
  }
  return units;
}

function estimateUnitBlocks(u: SemanticUnit): number {
  const lines = u.text.split("\n");
  if (u.kind === "table") return 2 + Math.max(0, lines.length - 2);
  if (u.kind === "list") {
    return 1 + Math.max(1, lines.filter((l) => LIST_ITEM_RE.test(l)).length);
  }
  if (u.kind === "quote") {
    return (
      2 + lines.filter((l) => !l.replace(/^(?:[ ]{0,3}> ?)+/, "").trim()).length
    );
  }
  return 1;
}

interface Packable {
  text: string;
  blocks: number;
}

function packSegments<T extends Packable>(
  items: T[],
  maxChars: number,
  maxBlocks: number,
  opts: {
    sep?: string;
    prefix?: string;
    suffix?: string;
    onOversized?: (item: T) => string[];
  } = {},
): string[] {
  const { sep = "\n", prefix = "", suffix = "", onOversized } = opts;
  const budget =
    maxChars -
    (prefix ? prefix.length + 1 : 0) -
    (suffix ? suffix.length + 1 : 0);
  if (budget < 16) {
    return splitPlainTextMessage(items.map((x) => x.text).join(sep), maxChars);
  }
  const chunks: string[] = [];
  let cur: string[] = [];
  let [curLen, curBlocks] = [0, 0];
  const wrap = (b: string) =>
    `${prefix ? `${prefix}\n` : ""}${b}${suffix ? `\n${suffix}` : ""}`;
  const flush = () => {
    if (!cur.length) return;
    chunks.push(wrap(cur.join(sep)));
    cur = [];
    curLen = curBlocks = 0;
  };
  for (const item of items) {
    if (item.text.length > budget || item.blocks > maxBlocks) {
      flush();
      chunks.push(
        ...(onOversized
          ? onOversized(item)
          : splitPlainTextMessage(item.text, budget).map((p) =>
              prefix && suffix ? wrap(p) : p,
            )),
      );
      continue;
    }
    const added = item.text.length + (cur.length ? sep.length : 0);
    if (
      cur.length &&
      (curLen + added > budget || curBlocks + item.blocks > maxBlocks)
    ) {
      flush();
    }
    cur.push(item.text);
    curLen += item.text.length + (cur.length > 1 ? sep.length : 0);
    curBlocks += item.blocks;
  }
  flush();
  return chunks;
}

const oneBlock = (ls: string[]): Packable[] =>
  ls.map((text) => ({ text, blocks: 1 }));

function splitOversizedUnit(
  unit: SemanticUnit,
  maxChars: number,
  maxBlocks: number,
): string[] {
  const lines = unit.text.split("\n");
  if (unit.kind === "fence" && lines.length >= 2) {
    const body = lines.slice(1, -1);
    return body.length
      ? packSegments(oneBlock(body), maxChars, Infinity, {
          prefix: lines[0]!,
          suffix: lines.at(-1)!,
        })
      : [unit.text];
  }
  if (unit.kind === "table" && lines.length > 2) {
    return packSegments(
      oneBlock(lines.slice(2)),
      maxChars,
      Math.max(1, maxBlocks - 2),
      {
        prefix: `${lines[0]!}\n${lines[1]!}`,
      },
    );
  }
  if (unit.kind === "list") {
    const items: string[] = [];
    for (const l of lines) {
      if (LIST_ITEM_RE.test(l) || !items.length) items.push(l);
      else items[items.length - 1] += `\n${l}`;
    }
    return packSegments(oneBlock(items), maxChars, Math.max(1, maxBlocks - 1));
  }
  return unit.kind === "quote"
    ? packSegments(oneBlock(lines), maxChars, Math.max(1, maxBlocks - 1))
    : splitPlainTextMessage(unit.text, maxChars);
}

// Public API: prepareRichMessageChunks & splitPlainTextMessage

export function prepareRichMessageChunks(markdown: string): string[] {
  const cleaned = sanitizeRawText(markdown);
  const trimmedRaw = cleaned.trim();
  if (!trimmedRaw) return [];

  const stash = new Stash();
  let work = stashInlineCode(stashProtectedBlocks(cleaned, stash), stash)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(pre|code|tg-math-block|tg-math)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/gi,
      stash.put,
    );
  work = sanitizeMdLinksAndImages(stripExcludedHtml(work), stash).replace(
    /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^<>\n]*)>/g,
    (full, slash: string, name: string, attrs: string) =>
      SUPPORTED_HTML_TAGS.has(name.toLowerCase()) &&
      (slash === "/" ? !attrs.trim() : VALID_HTML_ATTRS_RE.test(attrs))
        ? stash.put(full)
        : full,
  );
  work = enforceGfmTables(
    escapeUnsupportedTagsAndEntities(
      sanitizeInlineMathAndCurrency(work, stash),
    ),
  );

  const sanitized = stash.restore(work).trim();
  if (!sanitized) {
    const fb = trimmedRaw
      .replace(/<!--[\s\S]*?-->|<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return fb ? splitPlainTextMessage(fb, MAX_RICH_MESSAGE_CHARS) : ["\u2014"];
  }

  const units = parseSemanticUnits(sanitized).map((u) => ({
    ...u,
    blocks: estimateUnitBlocks(u),
  }));
  if (
    sanitized.length <= MAX_RICH_MESSAGE_CHARS &&
    units.reduce((sum, u) => sum + u.blocks, 0) <= MAX_RICH_MESSAGE_BLOCKS
  ) {
    return [sanitized];
  }

  const chunks = packSegments(
    units,
    MAX_RICH_MESSAGE_CHARS,
    MAX_RICH_MESSAGE_BLOCKS,
    {
      sep: "\n\n",
      onOversized: (u) =>
        splitOversizedUnit(u, MAX_RICH_MESSAGE_CHARS, MAX_RICH_MESSAGE_BLOCKS),
    },
  ).flatMap((c) => {
    const t = c.trim();
    return !t
      ? []
      : t.length <= MAX_RICH_MESSAGE_CHARS
        ? [t]
        : splitPlainTextMessage(t, MAX_RICH_MESSAGE_CHARS);
  });
  return chunks.length ? chunks : ["\u2014"];
}

export function splitPlainTextMessage(
  text: string,
  maxLength: number = MAX_PLAIN_MESSAGE_CHARS,
): string[] {
  const cleaned = sanitizeRawText(text);
  if (!cleaned.trim()) return [];
  const limit = Math.max(1, Math.floor(maxLength));
  if (cleaned.length <= limit) return [cleaned];

  const chunks: string[] = [];
  for (let offset = 0; offset < cleaned.length;) {
    if (chunks.length) while (cleaned[offset] === "\n") offset++;
    if (offset >= cleaned.length) break;
    if (cleaned.length - offset <= limit) {
      const tail = cleaned.slice(offset);
      if (tail.trim()) chunks.push(tail);
      break;
    }

    let safeEnd = clampCodePoint(cleaned, offset + limit);
    if (safeEnd <= offset) safeEnd = Math.min(cleaned.length, offset + 2);
    const win = cleaned.slice(offset, safeEnd);
    const minPref = Math.floor(win.length / 3);
    const para = win.lastIndexOf("\n\n");
    const line = win.lastIndexOf("\n");
    const ws = /\s[^\s]*$/.exec(win)?.index ?? -1;

    const [splitRel, skip] =
      para >= minPref && para > 0
        ? [para, 2]
        : line >= minPref && line > 0
          ? [line, 1]
          : para > 0
            ? [para, 2]
            : line > 0
              ? [line, 1]
              : ws > 0
                ? [ws, 1]
                : [win.length, 0];

    const piece = cleaned.slice(offset, offset + splitRel);
    if (piece.trim()) chunks.push(piece);
    offset += splitRel + skip;
  }
  return chunks;
}

export function truncatePlainTextMessage(
  text: string,
  maxLength: number = MAX_PLAIN_MESSAGE_CHARS,
): string {
  const cleaned = sanitizeRawText(text);
  if (!cleaned.trim()) return "";
  const limit = Math.max(1, Math.floor(maxLength));
  if (cleaned.length <= limit) return cleaned;
  if (limit === 1) return "\u2026";

  const first = splitPlainTextMessage(cleaned, limit - 1)[0]?.trimEnd() ?? "";
  if (first.length > 0 && first.length <= limit - 1) {
    return `${first}\u2026`;
  }
  const cut = cleaned.slice(0, clampCodePoint(cleaned, limit - 1)).trimEnd();
  return cut.length > 0 ? `${cut}\u2026` : "\u2026";
}

export function prepareSingleRichMessage(markdown: string): string | null {
  const chunks = prepareRichMessageChunks(markdown);
  if (chunks.length === 0) return null;
  if (chunks.length === 1) return chunks[0]!;

  const first = chunks[0]!.trimEnd();
  const suffix = "\n\n\u2026";
  if (first.length + suffix.length <= MAX_RICH_MESSAGE_CHARS) {
    return `${first}${suffix}`;
  }
  return truncatePlainTextMessage(first, MAX_RICH_MESSAGE_CHARS);
}

// Public API: extractRichMessageText & extractRichTextsText

function extractRichText(node: RichText | undefined): string {
  if (node === undefined) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(extractRichText).join("");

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

const joinCredit = (body: string, credit?: RichText, sep = "\n"): string => {
  const c = credit ? extractRichText(credit).trim() : "";
  return body && c ? `${body}${sep}\u2014 ${c}` : body || c;
};

const extractCaptionText = (caption: RichBlockCaption | undefined): string =>
  caption
    ? joinCredit(extractRichText(caption.text).trim(), caption.credit, " ")
    : "";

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
    case "list":
      return block.items
        .map((it) => {
          const pre = it.has_checkbox
            ? `[${it.is_checked ? "x" : " "}] `
            : it.label.trim()
              ? `${it.label.trim()} `
              : "";
          return `${pre}${extractRichBlocks(it.blocks)}`.trim();
        })
        .filter(Boolean)
        .join("\n");
    case "blockquote":
    case "expandable_blockquote":
      return joinCredit(extractRichBlocks(block.blocks), block.credit);
    case "pullquote":
      return joinCredit(extractRichText(block.text).trim(), block.credit);
    case "collage":
    case "slideshow":
      return [
        extractRichBlocks(block.blocks),
        extractCaptionText(block.caption),
      ]
        .filter(Boolean)
        .join("\n");
    case "table": {
      const rows = block.cells.map((row) =>
        row
          .map((c) => (c.text ? extractRichText(c.text).trim() : ""))
          .filter(Boolean)
          .join(" | "),
      );
      return [
        block.caption ? extractRichText(block.caption).trim() : "",
        ...rows,
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "details":
      return [
        extractRichText(block.summary).trim(),
        extractRichBlocks(block.blocks),
      ]
        .filter(Boolean)
        .join("\n");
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
        .filter(Boolean)
        .join(" | ");
    default: {
      const exhaustiveCheck: never = block;
      return exhaustiveCheck;
    }
  }
}

const extractRichBlocks = (blocks: RichBlock[]): string =>
  blocks.map(extractRichBlock).filter(Boolean).join("\n\n");

export function extractRichTextsText(
  richTexts: readonly RichText[] | undefined,
): string {
  return Array.isArray(richTexts)
    ? richTexts
        .map((n) => extractRichText(n).trim())
        .filter(Boolean)
        .join("\n")
    : "";
}

export function extractRichMessageText(
  richMessage: RichMessage | undefined,
): string {
  return richMessage && Array.isArray(richMessage.blocks)
    ? extractRichBlocks(richMessage.blocks).trim()
    : "";
}
