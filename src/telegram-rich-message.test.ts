import { describe, expect, test } from "bun:test";
import type { RichMessage, RichText } from "grammy/types";
import {
  extractRichMessageText,
  extractRichTextsText,
  MAX_PLAIN_MESSAGE_CHARS,
  MAX_RICH_MESSAGE_BLOCKS,
  MAX_RICH_MESSAGE_CHARS,
  MAX_RICH_MESSAGE_NESTING,
  MAX_RICH_MESSAGE_TABLE_COLUMNS,
  prepareRichMessageChunks,
  splitPlainTextMessage,
} from "./telegram-rich-message.ts";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("telegram-rich-message constants", () => {
  test("exports Telegram Bot API 10.5 limits", () => {
    expect(MAX_RICH_MESSAGE_CHARS).toBe(32_768);
    expect(MAX_RICH_MESSAGE_BLOCKS).toBe(500);
    expect(MAX_RICH_MESSAGE_NESTING).toBe(16);
    expect(MAX_RICH_MESSAGE_TABLE_COLUMNS).toBe(20);
    expect(MAX_PLAIN_MESSAGE_CHARS).toBe(4_096);
  });
});

describe("prepareRichMessageChunks - supported constructs pass-through", () => {
  test("preserves all supported Rich Markdown and HTML formatting unmodified", () => {
    const doc = [
      "# Heading 1",
      "## Heading 2",
      "### Heading 3",
      "#### Heading 4",
      "##### Heading 5",
      "###### Heading 6",
      "<h1>HTML Heading 1</h1>",
      "<h6>HTML Heading 6</h6>",
      "",
      "**bold** __bold2__ <b>b</b> <strong>strong</strong>",
      "*italic* _italic2_ <i>i</i> <em>em</em>",
      "<u>underline</u> <ins>inserted</ins>",
      "~~strike~~ <s>s</s> <strike>strike2</strike> <del>del</del>",
      "==marked== <mark>mark</mark>",
      "||spoiler|| <tg-spoiler>tg-spoiler</tg-spoiler>",
      "H<sub>2</sub>O and x<sup>2</sup>",
      "`inline code` and <code>html code</code>",
      "",
      "[link](https://t.me/) [mail](mailto:a@b.com) [phone](tel:+123456) [user](tg://user?id=123456)",
      '<a href="https://example.com">html link</a> <a name="sec-1"></a> [jump](#sec-1)',
      "",
      '![👍](tg://emoji?id=5368324170671202286) <tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>',
      '![22:45 tomorrow](tg://time?unix=1647531900&format=wDT) <tg-time unix="1647531900" format="wDT">22:45 tomorrow</tg-time>',
      "",
      "```python",
      "print('hello')",
      "```",
      "",
      "~~~rust",
      "fn main() {}",
      "~~~",
      "",
      '<pre><code class="language-ts">const x = 1;</code></pre>',
      "",
      "---",
      "<hr/>",
      "",
      "- unordered 1",
      "* unordered 2",
      "+ unordered 3",
      "  - nested item",
      "1. ordered 1",
      "2. ordered 2",
      "- [ ] todo",
      "- [x] done",
      "",
      '<ol start="3" type="a" reversed><li value="7" type="i">explicit</li></ol>',
      '<ul><li><input type="checkbox" checked>Checked</li><li><input type="checkbox">Unchecked</li></ul>',
      "",
      "> Block quote line 1",
      "> Block quote line 2",
      "<blockquote>Quote<cite>Author</cite></blockquote>",
      "<blockquote expandable>Expandable quote</blockquote>",
      "<aside>Pull quote<cite>Author</cite></aside>",
      "<footer>Footer text</footer>",
      "",
      "| Header 1 | Header 2 |",
      "|:---------|:--------:|",
      "| left     | center   |",
      "",
      '<table bordered striped compact><caption>Metrics</caption><tr><th align="left">K</th><th align="right">V</th></tr><tr><td colspan="1" valign="top">A</td><td valign="bottom">1</td></tr></table>',
      "",
      'Text with footnote[^id1] and <tg-reference name="note-1">ref</tg-reference>.',
      "",
      "[^id1]: Footnote definition.",
      "",
      "<details open><summary>Summary with **bold**</summary>",
      "",
      "### Inside details",
      "- item 1",
      "",
      "</details>",
      "",
      "Inline math $x^2 + y^2$ and <tg-math>a + b</tg-math>.",
      "",
      "$$E = mc^2$$",
      "",
      "```math",
      "\\int_0^1 x^2 dx",
      "```",
      "",
      "<tg-math-block>E = mc^2</tg-math-block>",
    ].join("\n");

    const chunks = prepareRichMessageChunks(doc);
    expect(chunks).toEqual([doc]);
  });

  test("preserves all 13 Telegram named HTML entities and numeric entities", () => {
    const input =
      "&lt; &gt; &amp; &quot; &apos; &nbsp; &hellip; &mdash; &ndash; &lsquo; &rsquo; &ldquo; &rdquo; &#169; &#x1F600;";
    expect(prepareRichMessageChunks(input)).toEqual([input]);
  });

  test("preserves valid tg://time without format and with relative format", () => {
    const input =
      '![now](tg://time?unix=1700000000) and ![rel](tg://time?unix=1700000000&format=r) and <tg-time unix="1700000000">now</tg-time>';
    expect(prepareRichMessageChunks(input)).toEqual([input]);
  });
});

describe("prepareRichMessageChunks - excluded constructs sanitized", () => {
  test("converts HTTP(S) markdown images to safe links", () => {
    expect(
      prepareRichMessageChunks("![Logo](https://example.com/logo.png)"),
    ).toEqual(["[Logo](https://example.com/logo.png)"]);

    expect(
      prepareRichMessageChunks("![](https://example.com/photo.jpg)"),
    ).toEqual([
      "[https://example.com/photo.jpg](https://example.com/photo.jpg)",
    ]);

    expect(
      prepareRichMessageChunks(
        '![](https://example.com/photo.jpg "Photo caption")',
      ),
    ).toEqual(["[Photo caption](https://example.com/photo.jpg)"]);
  });

  test("handles nested brackets in alt text and balanced parens in image URLs", () => {
    const input =
      "See ![diagram [2026]](https://en.wikipedia.org/wiki/Foo_(bar).png) here.";
    const [out] = prepareRichMessageChunks(input);
    expect(out).toBe(
      "See [diagram \\[2026\\]](https://en.wikipedia.org/wiki/Foo_(bar).png) here.",
    );
  });

  test("converts non-HTTP(S) markdown images to plain readable text", () => {
    expect(
      prepareRichMessageChunks("![chart](data:image/png;base64,AAA)"),
    ).toEqual(["chart"]);
    expect(prepareRichMessageChunks("![xss](javascript:alert(1))")).toEqual([
      "xss",
    ]);
    expect(prepareRichMessageChunks("![doc](file:///etc/passwd)")).toEqual([
      "doc",
    ]);
    expect(prepareRichMessageChunks("![pic](tg://photo?id=abc123)")).toEqual([
      "pic",
    ]);
    expect(prepareRichMessageChunks("![clip](tg://video?id=v1)")).toEqual([
      "clip",
    ]);
    expect(prepareRichMessageChunks("![file](tg://document?id=d1)")).toEqual([
      "file",
    ]);
    expect(prepareRichMessageChunks("![song](tg://audio?id=a1)")).toEqual([
      "song",
    ]);
    expect(prepareRichMessageChunks("![](images/local.png)")).toEqual([
      "images/local.png",
    ]);
  });

  test("sanitizes images inline in paragraphs, tables, and lists", () => {
    const input = [
      "Paragraph with ![img](https://example.com/a.png) inside.",
      "",
      "- List item ![b](https://example.com/b.png)",
      "",
      "| Name | Preview |",
      "| --- | --- |",
      "| One | ![c](https://example.com/c.png) |",
    ].join("\n");

    const [out] = prepareRichMessageChunks(input);
    expect(out).not.toContain("![");
    expect(out).toContain("[img](https://example.com/a.png)");
    expect(out).toContain("[b](https://example.com/b.png)");
    expect(out).toContain("[c](https://example.com/c.png)");
  });

  test("strips/converts disallowed HTML media and embed tags", () => {
    const input = [
      '<img alt="Chart" src="https://example.com/chart.png"/>',
      '<video src="https://example.com/movie.mp4"></video>',
      '<audio src="https://example.com/song.mp3"></audio>',
      '<tg-document src="https://example.com/file.pdf"></tg-document>',
      '<figure><img src="https://example.com/p.jpg" alt="Sunset"/><figcaption>Nice view<cite>Photographer</cite></figcaption></figure>',
      '<tg-collage><img src="https://example.com/1.jpg" alt="One"/></tg-collage>',
      '<tg-slideshow><video src="https://example.com/2.mp4" title="Two"></video></tg-slideshow>',
      '<tg-map lat="41.9" long="12.5" zoom="14"/>',
    ].join("\n\n");

    const [out] = prepareRichMessageChunks(input);
    expect(out).not.toMatch(
      /<\/?(?:img|video|audio|tg-document|figure|figcaption|tg-collage|tg-slideshow|tg-map|cite)\b/i,
    );
    expect(out).toContain("[Chart](https://example.com/chart.png)");
    expect(out).toContain(
      "[https://example.com/movie.mp4](https://example.com/movie.mp4)",
    );
    expect(out).toContain(
      "[https://example.com/song.mp3](https://example.com/song.mp3)",
    );
    expect(out).toContain(
      "[https://example.com/file.pdf](https://example.com/file.pdf)",
    );
    expect(out).toContain("[Sunset](https://example.com/p.jpg)");
    expect(out).toContain("Nice view");
    expect(out).toContain("Photographer");
    expect(out).toContain("[One](https://example.com/1.jpg)");
    expect(out).toContain("[Two](https://example.com/2.mp4)");
    expect(out).toContain("Location (41.9, 12.5)");
  });

  test("strips <tg-button> and <tg-button-row> while preserving readable text", () => {
    const input = [
      '<p>Actions: <tg-button type="url" url="https://t.me">Open</tg-button></p>',
      '<tg-button-row align="center">',
      '  <tg-button type="callback_data" data="ok">Confirm</tg-button>',
      '  <tg-button type="disabled">Cancel</tg-button>',
      "</tg-button-row>",
    ].join("\n");

    const [out] = prepareRichMessageChunks(input);
    expect(out).not.toContain("<tg-button");
    expect(out).not.toContain("</tg-button");
    expect(out).toContain("Open");
    expect(out).toContain("Confirm");
    expect(out).toContain("Cancel");
  });

  test("strips draft-only <tg-thinking> tags", () => {
    const [out] = prepareRichMessageChunks(
      "<tg-thinking>Analyzing request...</tg-thinking>\n\nFinal answer.",
    );
    expect(out).not.toContain("<tg-thinking");
    expect(out).not.toContain("</tg-thinking");
    expect(out).toContain("Analyzing request...");
    expect(out).toContain("Final answer.");
  });
});

describe("prepareRichMessageChunks - code protection & auto-closing", () => {
  test("never mutates disallowed tags, images, currency, generics, or entities inside code", () => {
    const input = [
      "Inline: `![img](https://a.com/x.png)` `<tg-button>hi</tg-button>` `<tg-thinking>x</tg-thinking>` `$10 and $20` `Array<string>` `&copy;`",
      "",
      "Double ticks: ``use `<img>` and `<script>` here``",
      "",
      "```html",
      '<img src="https://example.com/a.png" />',
      '<tg-button type="url" url="https://t.me">Click</tg-button>',
      "<tg-thinking>hidden</tg-thinking>",
      "const price = '$10 and $20';",
      "type Box<T> = { value: T };",
      "const sym = '&copy; &unknown;';",
      "```",
      "",
      "~~~markdown",
      "![pic](https://example.com/b.png)",
      '<div class="x">raw</div>',
      "~~~",
    ].join("\n");

    expect(prepareRichMessageChunks(input)).toEqual([input]);
  });

  test("auto-closes unclosed fenced code blocks and unclosed $$ math blocks", () => {
    const [fenceOut] = prepareRichMessageChunks("````ts\nconst a = 1;");
    expect(fenceOut).toBe("````ts\nconst a = 1;\n````");

    const [tildeOut] = prepareRichMessageChunks("~~~python\nprint(1)");
    expect(tildeOut).toBe("~~~python\nprint(1)\n~~~");

    const [mathOut] = prepareRichMessageChunks("$$\nE = mc^2");
    expect(mathOut).toBe("$$\nE = mc^2\n$$");
  });
});

describe("prepareRichMessageChunks - malformed HTML, generics, entities & validation", () => {
  test("escapes unknown HTML tags and TypeScript generics", () => {
    const input =
      'Use Array<string>, Map<string, number>, <T>, <user_id>, <div class="x">box</div>, <script>alert(1)</script>, <span>text</span>.';
    const [out] = prepareRichMessageChunks(input);
    expect(out).toBe(
      'Use Array&lt;string&gt;, Map&lt;string, number&gt;, &lt;T&gt;, &lt;user_id&gt;, &lt;div class="x"&gt;box&lt;/div&gt;, &lt;script&gt;alert(1)&lt;/script&gt;, &lt;span&gt;text&lt;/span&gt;.',
    );
  });

  test("removes HTML comments and avoids false HTML tag matches in comparisons", () => {
    const [out] = prepareRichMessageChunks(
      "Hello <!-- hidden comment --> world! Check if a<b and c>d and x < 5.",
    );
    expect(out).not.toContain("hidden comment");
    expect(out).not.toContain("<b>");
    expect(out).toContain("x < 5");
  });

  test("repairs unclosed, misnested, and stray supported HTML tags", () => {
    expect(prepareRichMessageChunks("<b>hello")).toEqual(["<b>hello</b>"]);
    expect(prepareRichMessageChunks("<u>underlined")).toEqual([
      "<u>underlined</u>",
    ]);
    expect(prepareRichMessageChunks("<b><i>text</b></i>")).toEqual([
      "<b><i>text</i></b>",
    ]);
    expect(prepareRichMessageChunks("<b><i>text</b> more</i>")).toEqual([
      "<b><i>text</i></b><i> more</i>",
    ]);
    expect(prepareRichMessageChunks("Hello</details> world</b>")).toEqual([
      "Hello world",
    ]);
  });

  test("repairs <details> without <summary>, empty <summary>, and unclosed <details>", () => {
    expect(prepareRichMessageChunks("<details>Hidden body</details>")).toEqual([
      "<details><summary>Details</summary>Hidden body</details>",
    ]);
    expect(
      prepareRichMessageChunks("<details><summary>  </summary>Body</details>"),
    ).toEqual(["<details><summary>Details</summary>Body</details>"]);
    expect(
      prepareRichMessageChunks("<details open><summary>Info</summary>Unclosed"),
    ).toEqual(["<details open><summary>Info</summary>Unclosed</details>"]);
  });

  test("decodes common HTML5 named entities and escapes unknown or invalid numeric entities", () => {
    const [out] = prepareRichMessageChunks(
      "2026 &copy; Foo &rarr; Bar &times; 2 &alpha; &unknownentity; &#0; &#xD800;",
    );
    expect(out).toBe(
      "2026 \u00A9 Foo \u2192 Bar \u00D7 2 \u03B1 &amp;unknownentity; &amp;#0; &amp;#xD800;",
    );
  });

  test("strips dangerous javascript: and data: links to plain text", () => {
    expect(prepareRichMessageChunks("[click me](javascript:alert(1))")).toEqual(
      ["click me"],
    );
    expect(
      prepareRichMessageChunks('<a href="javascript:alert(1)">click me</a>'),
    ).toEqual(["click me"]);
    expect(
      prepareRichMessageChunks('<a href="data:text/html,hi">bad</a>'),
    ).toEqual(["bad"]);
  });

  test("falls back to inner text for invalid tg://time and tg://emoji attributes", () => {
    expect(
      prepareRichMessageChunks(
        '<tg-time unix="1647531900" format="BAD">tomorrow</tg-time>',
      ),
    ).toEqual(["tomorrow"]);
    expect(
      prepareRichMessageChunks(
        '<tg-time unix="abc" format="r">tomorrow</tg-time>',
      ),
    ).toEqual(["tomorrow"]);
    expect(
      prepareRichMessageChunks('<tg-emoji emoji-id="notdigits">👍</tg-emoji>'),
    ).toEqual(["👍"]);
    expect(
      prepareRichMessageChunks(
        "![tomorrow](tg://time?unix=1647531900&format=INVALID)",
      ),
    ).toEqual(["tomorrow"]);
  });

  test("strips NUL bytes and lone UTF-16 surrogates while preserving valid emoji", () => {
    const input = `Hi\0\r\nThere \uD800 mid \uDC00 👍`;
    const [out] = prepareRichMessageChunks(input);
    expect(out).toBe("Hi\nThere  mid  👍");
    expect(out!.includes("\0")).toBe(false);
    expect(hasLoneSurrogate(out!)).toBe(false);
  });
});

describe("prepareRichMessageChunks - currency $ vs inline LaTeX", () => {
  test("escapes obvious currency pairs as \\$", () => {
    expect(prepareRichMessageChunks("Between $10 and $20.")).toEqual([
      "Between \\$10 and \\$20.",
    ]);
    expect(prepareRichMessageChunks("Price is $5.50 to $12.00")).toEqual([
      "Price is \\$5.50 to \\$12.00",
    ]);
    expect(prepareRichMessageChunks("Range $1,000-$2,000")).toEqual([
      "Range \\$1,000-\\$2,000",
    ]);
    expect(prepareRichMessageChunks("Plans: $50/month and $100/year")).toEqual([
      "Plans: \\$50/month and \\$100/year",
    ]);
  });

  test("preserves legitimate inline LaTeX expressions untouched", () => {
    const expressions = [
      "$x^2 + y^2$",
      "$\\frac{a}{b}$",
      "$E = mc^2$",
      "$a + b = c$",
      "$n \\ge 1$",
      "$\\alpha$",
      "$O(n \\log n)$",
      "$1 + 1 = 2$",
      "$a < b$",
    ];
    for (const expr of expressions) {
      expect(prepareRichMessageChunks(`Formula: ${expr}.`)).toEqual([
        `Formula: ${expr}.`,
      ]);
    }
  });

  test("handles mixed currency and inline LaTeX in the same sentence", () => {
    const [out] = prepareRichMessageChunks(
      "It costs $10, and $x^2 + y^2$ is quadratic.",
    );
    expect(out).toBe("It costs \\$10, and $x^2 + y^2$ is quadratic.");
  });

  test("does not double-escape already escaped currency signs", () => {
    expect(prepareRichMessageChunks("Between \\$10 and \\$20.")).toEqual([
      "Between \\$10 and \\$20.",
    ]);
  });
});

describe("prepareRichMessageChunks - hard limits & semantic splitting", () => {
  test("splits > 32,768 chars cleanly along heading and paragraph boundaries", () => {
    const sections = Array.from({ length: 12 }, (_, idx) => {
      const body = `Section ${idx + 1} content. `.repeat(150).trim();
      return `## Section ${idx + 1}\n\n${body}`;
    });
    const doc = sections.join("\n\n");
    expect(doc.length).toBeGreaterThan(MAX_RICH_MESSAGE_CHARS);

    const chunks = prepareRichMessageChunks(doc);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(chunk.trim().length).toBeGreaterThan(0);
    }
    expect(chunks.join("\n\n")).toContain("## Section 1");
    expect(chunks.join("\n\n")).toContain("## Section 12");
  });

  test("splits oversized fenced code block while preserving language fence", () => {
    const codeLines = Array.from(
      { length: 700 },
      (_, idx) => `const line_${idx} = "${"x".repeat(50)}";`,
    );
    const doc = `\`\`\`typescript\n${codeLines.join("\n")}\n\`\`\``;
    expect(doc.length).toBeGreaterThan(MAX_RICH_MESSAGE_CHARS);

    const chunks = prepareRichMessageChunks(doc);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(chunk.startsWith("```typescript\n")).toBe(true);
      expect(chunk.endsWith("\n```")).toBe(true);
    }
  });

  test("splits oversized GFM table repeating header and delimiter in every chunk", () => {
    const rows = Array.from(
      { length: 600 },
      (_, idx) => `| Row ${idx + 1} | Value ${idx + 1} |`,
    );
    const doc = ["| Name | Value |", "| --- | --- |", ...rows].join("\n");

    const chunks = prepareRichMessageChunks(doc);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      const lines = chunk.split("\n");
      expect(lines[0]).toBe("| Name | Value |");
      expect(lines[1]).toBe("| --- | --- |");
      // Header + data rows + table wrapper must stay <= 500 blocks
      expect(lines.length - 1).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
    }
  });

  test("splits > 500 list items and > 500 paragraphs into <= 500 block chunks", () => {
    const listDoc = Array.from(
      { length: 600 },
      (_, idx) => `- Item ${idx + 1}`,
    ).join("\n");
    const listChunks = prepareRichMessageChunks(listDoc);
    expect(listChunks.length).toBeGreaterThan(1);
    for (const chunk of listChunks) {
      const itemCount = chunk
        .split("\n")
        .filter((l) => l.startsWith("- ")).length;
      expect(itemCount).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
    }

    const paraDoc = Array.from(
      { length: 600 },
      (_, idx) => `Paragraph ${idx + 1}.`,
    ).join("\n\n");
    const paraChunks = prepareRichMessageChunks(paraDoc);
    expect(paraChunks.length).toBeGreaterThan(1);
    for (const chunk of paraChunks) {
      const paraCount = chunk.split("\n\n").length;
      expect(paraCount).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
    }
  });

  test("never splits UTF-16 surrogate pairs at chunk boundaries", () => {
    const doc = `a${"🚀".repeat(20_000)}`;
    const chunks = prepareRichMessageChunks(doc);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
    expect(chunks.join("")).toBe(doc);
  });

  test("clamps > 16 nesting levels for blockquotes, lists, HTML, and Markdown inline formatting", () => {
    // 60 nested blockquotes (also verifies O(n) linear scan with no regex backtracking)
    const deepQuote = `${"> ".repeat(60)}deep quote`;
    const [qOut] = prepareRichMessageChunks(deepQuote);
    const quoteMarkers = qOut!.match(/>/g)?.length ?? 0;
    expect(quoteMarkers).toBeLessThanOrEqual(MAX_RICH_MESSAGE_NESTING);
    expect(qOut).toContain("deep quote");

    // 20 nested lists
    const deepList = Array.from(
      { length: 20 },
      (_, idx) => `${"  ".repeat(idx)}- level ${idx + 1}`,
    ).join("\n");
    const [lOut] = prepareRichMessageChunks(deepList);
    const maxSpaces = Math.max(
      ...lOut!.split("\n").map((l) => /^ */.exec(l)?.[0].length ?? 0),
    );
    expect(maxSpaces / 2 + 1).toBeLessThanOrEqual(MAX_RICH_MESSAGE_NESTING);
    expect(lOut).toContain("level 20");

    // 20 nested inline HTML tags
    const tags = [
      "b",
      "i",
      "u",
      "s",
      "mark",
      "tg-spoiler",
      "sub",
      "sup",
      "strong",
      "em",
      "ins",
      "del",
      "strike",
      "b",
      "i",
      "u",
      "s",
      "mark",
      "b",
      "i",
    ];
    const deepHtml = `${tags.map((t) => `<${t}>`).join("")}core${tags
      .toReversed()
      .map((t) => `</${t}>`)
      .join("")}`;
    const [hOut] = prepareRichMessageChunks(deepHtml);
    const openCount = hOut!.match(/<[a-z-]+>/g)?.length ?? 0;
    const closeCount = hOut!.match(/<\/[a-z-]+>/g)?.length ?? 0;
    expect(openCount).toBe(closeCount);
    expect(openCount).toBeLessThanOrEqual(MAX_RICH_MESSAGE_NESTING - 1);
    expect(hOut).toContain("core");

    // 20 nested Markdown inline formatting delimiters combined with blockquote
    const mdDelims = [
      "**",
      "__",
      "~~",
      "==",
      "||",
      "*",
      "_",
      "**",
      "~~",
      "==",
      "||",
      "__",
      "*",
      "_",
      "**",
      "~~",
      "==",
      "||",
      "__",
      "*",
    ];
    const deepMd = `> ${mdDelims.join("")}inner${mdDelims.toReversed().join("")}`;
    const [mOut] = prepareRichMessageChunks(deepMd);
    expect(mOut).toContain("inner");
    expect(mOut!.length).toBeLessThan(deepMd.length);

    // Deeply nested <details> produces no orphan <summary>
    const deepDetails = `${"<details><summary>S</summary>".repeat(15)}leaf${"</details>".repeat(15)}`;
    const [dOut] = prepareRichMessageChunks(deepDetails);
    const detailsOpen = dOut!.match(/<details>/g)?.length ?? 0;
    const detailsClose = dOut!.match(/<\/details>/g)?.length ?? 0;
    const summaryOpen = dOut!.match(/<summary>/g)?.length ?? 0;
    expect(detailsOpen).toBe(detailsClose);
    expect(summaryOpen).toBe(detailsOpen);
    expect(detailsOpen).toBeLessThanOrEqual(MAX_RICH_MESSAGE_NESTING);
    expect(dOut).toContain("leaf");
  });

  test("degrades GFM and HTML tables with > 20 columns cleanly", () => {
    const colCount = 25;
    const headers = Array.from({ length: colCount }, (_, i) => `C${i + 1}`);
    const delim = Array.from({ length: colCount }, () => "---");
    const row = Array.from({ length: colCount }, (_, i) => `V${i + 1}`);
    const gfmWide = [
      `| ${headers.join(" | ")} |`,
      `| ${delim.join(" | ")} |`,
      `| ${row.join(" | ")} |`,
    ].join("\n");

    const [gfmOut] = prepareRichMessageChunks(gfmWide);
    expect(gfmOut).not.toContain("| --- |");
    expect(gfmOut).toContain("**C1**: V1");
    expect(gfmOut).toContain("**C25**: V25");

    // HTML table exceeding 20 columns via colspan
    const htmlWide =
      '<table><caption>Wide</caption><tr><th colspan="15">A</th><th colspan="10">B</th></tr><tr><td colspan="15">1</td><td colspan="10">2</td></tr></table>';
    const [htmlOut] = prepareRichMessageChunks(htmlWide);
    expect(htmlOut).not.toContain("<table");
    expect(htmlOut).toContain("**Wide**");
    expect(htmlOut).toContain("**A**: 1");
    expect(htmlOut).toContain("**B**: 2");
  });

  test("normalizes ragged GFM tables and strips forbidden block HTML in cells", () => {
    const ragged = [
      "| A | B |",
      "| --- | --- |",
      "| 1 | <p>two</p> | 3 |",
    ].join("\n");
    const [out] = prepareRichMessageChunks(ragged);
    expect(out).not.toContain("<p>");
    const lines = out!.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("| A | B |  |");
    expect(lines[1]).toBe("| --- | --- | --- |");
    expect(lines[2]).toBe("| 1 | two | 3 |");
  });

  test("returns [] for empty input and never returns [] for non-empty input", () => {
    expect(prepareRichMessageChunks("")).toEqual([]);
    expect(prepareRichMessageChunks("   \n\t  ")).toEqual([]);
    const nonEmptyOnlyEmptyTag = prepareRichMessageChunks(
      "<tg-thinking></tg-thinking>",
    );
    expect(nonEmptyOnlyEmptyTag.length).toBeGreaterThan(0);
    expect(nonEmptyOnlyEmptyTag[0]!.trim().length).toBeGreaterThan(0);
    expect(nonEmptyOnlyEmptyTag[0]).not.toContain("tg-thinking");
  });
});

describe("splitPlainTextMessage", () => {
  test("returns [] for empty/whitespace and single chunk when within limit", () => {
    expect(splitPlainTextMessage("")).toEqual([]);
    expect(splitPlainTextMessage("   \n\n  ")).toEqual([]);
    expect(splitPlainTextMessage("Hello world")).toEqual(["Hello world"]);
  });

  test("splits along paragraph, line, whitespace, and hard boundaries <= maxLength", () => {
    const para1 = "a".repeat(3000);
    const para2 = "b".repeat(3000);
    const chunks = splitPlainTextMessage(`${para1}\n\n${para2}`);
    expect(chunks).toEqual([para1, para2]);

    const longWord = "x".repeat(5000);
    const hardChunks = splitPlainTextMessage(longWord, 2000);
    expect(hardChunks.map((c) => c.length)).toEqual([2000, 2000, 1000]);
    expect(hardChunks.join("")).toBe(longWord);
  });

  test("preserves surrogate pairs and strips NULs and lone surrogates", () => {
    const input = `a${"🎉".repeat(2100)}\0\uD800`;
    const chunks = splitPlainTextMessage(input, MAX_PLAIN_MESSAGE_CHARS);
    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_PLAIN_MESSAGE_CHARS);
      expect(chunk.includes("\0")).toBe(false);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
    expect(chunks.join("")).toBe(`a${"🎉".repeat(2100)}`);
  });
});

describe("extractRichMessageText", () => {
  test("returns empty string for undefined or empty blocks", () => {
    expect(extractRichMessageText(undefined)).toBe("");
    expect(extractRichMessageText({ blocks: [] })).toBe("");
  });

  test("extracts readable text across all RichBlock and RichText variants", () => {
    const msg: RichMessage = {
      blocks: [
        {
          type: "heading",
          size: 1,
          text: [
            "Report ",
            { type: "bold", text: { type: "italic", text: "Q1" } },
          ],
        },
        {
          type: "paragraph",
          text: [
            { type: "underline", text: "Note: " },
            { type: "strikethrough", text: "old " },
            { type: "marked", text: "new " },
            { type: "spoiler", text: "secret " },
            { type: "subscript", text: "2" },
            { type: "superscript", text: "3" },
            " ",
            { type: "code", text: "fn()" },
            " ",
            {
              type: "custom_emoji",
              custom_emoji_id: "123",
              alternative_text: "🔥",
            },
            " ",
            {
              type: "date_time",
              text: "tomorrow",
              unix_time: 1700000000,
              date_time_format: "wDT",
            },
            " ",
            { type: "mathematical_expression", expression: "x^2" },
            " ",
            { type: "url", text: "site", url: "https://example.com" },
            " ",
            { type: "anchor", name: "a1" },
            { type: "anchor_link", text: "top", anchor_name: "" },
            " ",
            { type: "reference", text: "ref1", name: "r1" },
            " ",
            { type: "reference_link", text: "[1]", reference_name: "r1" },
          ],
        },
        { type: "divider" },
        { type: "anchor", name: "top" },
        { type: "pre", language: "ts", text: "const a = 1;" },
        { type: "mathematical_expression", expression: "E = mc^2" },
        {
          type: "list",
          items: [
            {
              label: "•",
              blocks: [{ type: "paragraph", text: "First" }],
            },
            {
              label: "",
              has_checkbox: true,
              is_checked: true,
              blocks: [{ type: "paragraph", text: "Done task" }],
            },
            {
              label: "",
              has_checkbox: true,
              blocks: [{ type: "paragraph", text: "Open task" }],
            },
          ],
        },
        {
          type: "blockquote",
          blocks: [{ type: "paragraph", text: "Quoted text" }],
          credit: "Alice",
        },
        {
          type: "expandable_blockquote",
          blocks: [{ type: "paragraph", text: "Long quote" }],
        },
        {
          type: "pullquote",
          text: "Highlight quote",
          credit: "Bob",
        },
        {
          type: "table",
          caption: "Summary Table",
          cells: [
            [
              { text: "Metric", is_header: true, align: "left", valign: "top" },
              { text: "Val", is_header: true, align: "right", valign: "top" },
            ],
            [
              { text: "Speed", align: "left", valign: "middle" },
              { text: "42ms", align: "right", valign: "middle" },
            ],
          ],
        },
        {
          type: "details",
          summary: "More info",
          blocks: [{ type: "paragraph", text: "Hidden details" }],
        },
        {
          type: "collage",
          blocks: [
            {
              type: "photo",
              photo: [],
              caption: { text: "Photo 1", credit: "Cam" },
            },
          ],
          caption: { text: "Collage cap" },
        },
        {
          type: "buttons",
          buttons: [
            { text: "Open", url: "https://t.me" },
            { text: "Copy", copy_text: { text: "abc" } },
          ],
        },
        { type: "footer", text: "Footer note" },
      ],
    };

    const text = extractRichMessageText(msg);
    expect(text).toContain("Report Q1");
    expect(text).toContain(
      "Note: old new secret 23 fn() 🔥 tomorrow x^2 site top ref1 [1]",
    );
    expect(text).toContain("const a = 1;");
    expect(text).toContain("E = mc^2");
    expect(text).toContain("• First");
    expect(text).toContain("[x] Done task");
    expect(text).toContain("[ ] Open task");
    expect(text).toContain("Quoted text\n— Alice");
    expect(text).toContain("Long quote");
    expect(text).toContain("Highlight quote\n— Bob");
    expect(text).toContain("Summary Table\nMetric | Val\nSpeed | 42ms");
    expect(text).toContain("More info\nHidden details");
    expect(text).toContain("Photo 1 — Cam");
    expect(text).toContain("Collage cap");
    expect(text).toContain("Open | Copy");
    expect(text).toContain("Footer note");
  });
});

describe("prepareRichMessageChunks - adversarial audit regressions", () => {
  test("#1: short-circuits huge colspan x rowspan HTML tables in <50ms without OOM", () => {
    const start1 = performance.now();
    const [out1] = prepareRichMessageChunks(
      '<table><tr><td colspan="15000" rowspan="15000">boom</td></tr></table>',
    );
    const elapsed1 = performance.now() - start1;
    expect(out1).not.toContain("<table");
    expect(out1).toContain("boom");
    expect(elapsed1).toBeLessThan(50);

    const start2 = performance.now();
    const [out2] = prepareRichMessageChunks(
      '<table><tr><td colspan="99999" rowspan="99999">boom</td></tr></table>',
    );
    const elapsed2 = performance.now() - start2;
    expect(out2).not.toContain("<table");
    expect(out2).toContain("boom");
    expect(elapsed2).toBeLessThan(50);
  });

  test("#2: escapes raw HTML tags and entities smuggled via media alt/title attributes", () => {
    const [out1] = prepareRichMessageChunks(
      '<img src="tg://photo?id=1" alt="<img src=https://evil.com/x.png/>"/>',
    );
    expect(out1).not.toContain("<img");
    expect(out1).toContain("&lt;img");

    const [out2] = prepareRichMessageChunks(
      '<video src="tg://video?id=1" title="<tg-button>hack</tg-button>"></video>',
    );
    expect(out2).not.toContain("<tg-button");
    expect(out2).toContain("&lt;tg-button&gt;hack&lt;/tg-button&gt;");

    const [out3] = prepareRichMessageChunks(
      '<img src="tg://emoji?id=12345" alt="</tg-emoji><img src=https://evil.com/x.png/>"/>',
    );
    expect(out3).toBe(
      '<tg-emoji emoji-id="12345">&lt;/tg-emoji&gt;&lt;img src=https://evil.com/x.png/&gt;</tg-emoji>',
    );

    const [out4] = prepareRichMessageChunks(
      '<img src="https://x.com/a.png" alt="<b>unclosed"/>',
    );
    expect(out4).not.toContain("<b>");
    expect(out4).toBe("[&lt;b&gt;unclosed](https://x.com/a.png)");

    const [out5] = prepareRichMessageChunks(
      '<img src="tg://photo?id=1" alt="bad &unknownentity; &copy;"/>',
    );
    expect(out5).toBe("bad &amp;unknownentity; \u00A9");

    const [out6] = prepareRichMessageChunks(
      '<img src="tg://photo?id=1" alt="![evil](https://evil.com/x.png) [xss](javascript:alert(1))"/>',
    );
    expect(out6).not.toContain("![");
    expect(out6).not.toContain("javascript:");
    expect(out6).toBe("[evil](https://evil.com/x.png) xss");
  });

  test("#3: resolves and sanitizes reference-style Markdown images and dangerous reference links", () => {
    const [fullImg] = prepareRichMessageChunks(
      "![alt][id]\n\n[id]: https://x.com/a.png",
    );
    expect(fullImg).not.toContain("![");
    expect(fullImg).toContain("[alt](https://x.com/a.png)");

    const [collapsedImg] = prepareRichMessageChunks(
      "![id][]\n\n[id]: https://x.com/a.png",
    );
    expect(collapsedImg).not.toContain("![");
    expect(collapsedImg).toContain("[id](https://x.com/a.png)");

    const [shortcutTgImg] = prepareRichMessageChunks(
      "![id]\n\n[id]: tg://photo?id=1",
    );
    expect(shortcutTgImg).toBe("id");
    expect(shortcutTgImg).not.toContain("tg://photo");

    const [badRefLink] = prepareRichMessageChunks(
      "[click][bad]\n\n[bad]: javascript:alert(1)",
    );
    expect(badRefLink).toBe("click");
    expect(badRefLink).not.toContain("javascript:");

    const [caseInsensitiveImg] = prepareRichMessageChunks(
      '![Chart][My   Ref]\n\n[my ref]: https://x.com/c.png "My Title"',
    );
    expect(caseInsensitiveImg).not.toContain("![");
    expect(caseInsensitiveImg).toContain("[Chart](https://x.com/c.png)");

    const [emojiRefImg] = prepareRichMessageChunks(
      "![👍][em]\n\n[em]: tg://emoji?id=5368324170671202286",
    );
    expect(emojiRefImg).toBe("![👍](tg://emoji?id=5368324170671202286)");

    const [collapsedBadLink] = prepareRichMessageChunks(
      "[bad][]\n\n[bad]: data:text/html,hi",
    );
    expect(collapsedBadLink).toBe("bad");

    const [shortcutBadLink] = prepareRichMessageChunks(
      "[bad]\n\n[bad]: tg://photo?id=1",
    );
    expect(shortcutBadLink).toBe("bad");
  });

  test("#4: splits HTML lists and HTML block sequences exceeding 500 blocks under 32,768 chars", () => {
    const ulDoc = `<ul>${Array.from({ length: 600 }, (_, i) => `<li>item ${i}</li>`).join("")}</ul>`;
    expect(ulDoc.length).toBeLessThan(MAX_RICH_MESSAGE_CHARS);
    const ulChunks = prepareRichMessageChunks(ulDoc);
    expect(ulChunks.length).toBeGreaterThan(1);
    let totalItems = 0;
    for (const chunk of ulChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(chunk.startsWith("<ul>")).toBe(true);
      expect(chunk.endsWith("</ul>")).toBe(true);
      const liCount = chunk.match(/<li(?:\s|>)/g)?.length ?? 0;
      // 1 for <ul> + 2 per <li> must stay <= 500
      expect(1 + liCount * 2).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
      totalItems += liCount;
    }
    expect(totalItems).toBe(600);

    const olDoc = `<ol>${Array.from({ length: 600 }, (_, i) => `<li>step ${i + 1}</li>`).join("")}</ol>`;
    const olChunks = prepareRichMessageChunks(olDoc);
    expect(olChunks.length).toBeGreaterThan(1);
    expect(olChunks[0]!.startsWith("<ol>")).toBe(true);
    expect(olChunks[1]!).toMatch(/^<ol start="\d+">/);

    const pInline = "<p>x</p>".repeat(600);
    const pInlineChunks = prepareRichMessageChunks(pInline);
    expect(pInlineChunks.length).toBeGreaterThan(1);
    let pInlineCount = 0;
    for (const chunk of pInlineChunks) {
      const count = chunk.match(/<p>/g)?.length ?? 0;
      expect(count).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
      expect(count).toBe(chunk.match(/<\/p>/g)?.length ?? 0);
      pInlineCount += count;
    }
    expect(pInlineCount).toBe(600);

    const pLines = "<p>x</p>\n".repeat(600);
    const pLineChunks = prepareRichMessageChunks(pLines);
    expect(pLineChunks.length).toBeGreaterThan(1);
    let pLineCount = 0;
    for (const chunk of pLineChunks) {
      const count = chunk.match(/<p>/g)?.length ?? 0;
      expect(count).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
      pLineCount += count;
    }
    expect(pLineCount).toBe(600);
  });

  test("#5: propagates maxChars/maxBlocks into splitOversizedDetails and unwraps huge summaries cleanly", () => {
    const tableRows = Array.from(
      { length: 600 },
      (_, i) => `| R${i} | V${i} |`,
    ).join("\n");
    const detailsTable = `<details><summary>Big Table</summary>\n\n| A | B |\n|---|---|\n${tableRows}\n\n</details>`;
    const tableChunks = prepareRichMessageChunks(detailsTable);
    expect(tableChunks.length).toBeGreaterThan(1);
    for (const chunk of tableChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(chunk.match(/<details>/g)?.length).toBe(1);
      expect(chunk.match(/<\/details>/g)?.length).toBe(1);
      expect(chunk.match(/<summary>/g)?.length).toBe(1);
      // Table data rows + header + table + details + closing must stay <= 500
      const dataRowLines = chunk
        .split("\n")
        .filter((l) => /^\| R\d+ \|/.test(l)).length;
      expect(dataRowLines + 4).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
    }

    const hugeSummary = `<details><summary>${"S".repeat(32_700)}</summary>\n\n${"B".repeat(1000)}\n\n</details>`;
    const summaryChunks = prepareRichMessageChunks(hugeSummary);
    expect(summaryChunks.length).toBeGreaterThan(1);
    for (const chunk of summaryChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(chunk.match(/<details/g)?.length ?? 0).toBe(
        chunk.match(/<\/details>/g)?.length ?? 0,
      );
      expect(chunk.match(/<summary>/g)?.length ?? 0).toBe(
        chunk.match(/<\/summary>/g)?.length ?? 0,
      );
    }
    const joined = summaryChunks.join("");
    expect(joined).toContain("S".repeat(1000));
    expect(joined).toContain("B".repeat(1000));
  });

  test("#6: bracket/paren scanning is strictly O(N) on pathological repeated [ / ![ / [a](", () => {
    const start1 = performance.now();
    const out1 = prepareRichMessageChunks("![".repeat(30_000));
    const elapsed1 = performance.now() - start1;
    expect(out1.length).toBeGreaterThan(0);
    expect(elapsed1).toBeLessThan(100);

    const start2 = performance.now();
    const out2 = prepareRichMessageChunks("[".repeat(30_000));
    const elapsed2 = performance.now() - start2;
    expect(out2.length).toBeGreaterThan(0);
    expect(elapsed2).toBeLessThan(100);

    const start3 = performance.now();
    const out3 = prepareRichMessageChunks("[a](".repeat(15_000));
    const elapsed3 = performance.now() - start3;
    expect(out3.length).toBeGreaterThan(0);
    expect(elapsed3).toBeLessThan(100);
  });

  test("#8: degrades linked image badges cleanly without nested Markdown links", () => {
    expect(
      prepareRichMessageChunks("[![img](https://x.com/i.png)](https://x.com)"),
    ).toEqual(["[img](https://x.com)"]);

    const [refBadge] = prepareRichMessageChunks(
      "[![img][badge]](https://x.com)\n\n[badge]: https://x.com/i.png",
    );
    expect(refBadge).toContain("[img](https://x.com)");
    expect(refBadge).not.toContain("[[");

    expect(
      prepareRichMessageChunks(
        '<a href="https://x.com"><img src="https://x.com/i.png" alt="img"/></a>',
      ),
    ).toEqual(['<a href="https://x.com">img</a>']);
  });

  test("#9: degrades oversized HTML and GFM tables without bare <tr> or dropped headers", () => {
    const bigHeader = `H${"A".repeat(19_999)}`;
    const bigRow1 = `R1${"B".repeat(19_998)}`;
    const bigRow2 = `R2${"C".repeat(19_998)}`;
    const htmlTable = `<table><tr><th>${bigHeader}</th></tr><tr><td>${bigRow1}</td></tr><tr><td>${bigRow2}</td></tr></table>`;
    const htmlChunks = prepareRichMessageChunks(htmlTable);
    expect(htmlChunks.length).toBeGreaterThan(1);
    for (const chunk of htmlChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      // Never emit bare <tr> outside <table>
      if (chunk.includes("<tr>")) {
        expect(chunk).toContain("<table");
        expect(chunk).toContain("</table>");
      }
    }
    const htmlJoined = htmlChunks.join("\n");
    expect(htmlJoined).toContain(bigHeader.slice(0, 100));
    expect(htmlJoined).toContain(bigRow1.slice(0, 100));
    expect(htmlJoined).toContain(bigRow2.slice(0, 100));

    const hugeGfmHeader = `HDR_${"X".repeat(34_996)}`;
    const gfmTable = `| ${hugeGfmHeader} |\n| --- |\n| tiny |`;
    const gfmChunks = prepareRichMessageChunks(gfmTable);
    expect(gfmChunks.length).toBeGreaterThan(1);
    for (const chunk of gfmChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
    }
    const gfmJoined = gfmChunks.join("");
    expect(gfmJoined).toContain("HDR_");
    expect(gfmJoined).toContain("tiny");
  });

  test("#10: unwraps nested HTML <table> and block tags inside <td>/<th> cleanly", () => {
    const [out] = prepareRichMessageChunks(
      "<table><tr><td><table><tr><td>inner</td></tr></table></td></tr></table>",
    );
    expect(out).toBe("<table><tr><td>inner</td></tr></table>");
    expect(out!.match(/<table>/g)?.length).toBe(1);
    expect(out!.match(/<\/table>/g)?.length).toBe(1);
    expect(out!.match(/<td>/g)?.length).toBe(1);
    expect(out!.match(/<\/td>/g)?.length).toBe(1);

    const [blockInCell] = prepareRichMessageChunks(
      "<table><tr><td><p>first</p><ul><li>second</li></ul></td></tr></table>",
    );
    expect(blockInCell).toBe("<table><tr><td>first second</td></tr></table>");
  });

  test("#11: handles oversized <details> with newline before <summary> and embedded code fences", () => {
    const paras = Array.from(
      { length: 400 },
      (_, i) => `Paragraph ${i} ${"word ".repeat(20).trim()}`,
    ).join("\n\n");
    const detailsNewline = `<details>\n<summary>Title</summary>\n\n${paras}\n</details>`;
    const newlineChunks = prepareRichMessageChunks(detailsNewline);
    expect(newlineChunks.length).toBeGreaterThan(1);
    for (const chunk of newlineChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(chunk.startsWith("<details><summary>Title</summary>")).toBe(true);
      expect(chunk.endsWith("</details>")).toBe(true);
    }

    const codeBody = Array.from(
      { length: 3500 },
      (_, i) => `const line_${i} = "abcdefghij";`,
    ).join("\n");
    const detailsCode = `<details><summary>Big Code</summary>\n\n\`\`\`ts\n${codeBody}\n\`\`\`\n\n</details>`;
    const codeChunks = prepareRichMessageChunks(detailsCode);
    expect(codeChunks.length).toBeGreaterThan(1);
    for (const chunk of codeChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(chunk.startsWith("<details><summary>Big Code</summary>")).toBe(
        true,
      );
      expect(chunk.endsWith("</details>")).toBe(true);
      expect(chunk).toContain("```ts\n");
      expect(chunk.match(/```/g)?.length).toBe(2);
    }
  });

  test("#12: clamps multi-line inline HTML, combined HTML+MD blockquotes, and nested HTML <ul><li>", () => {
    // Multi-line inline HTML (21 levels deep across newlines)
    const inlineTags = Array.from({ length: 21 }, (_, i) =>
      i % 2 === 0 ? "b" : "i",
    );
    const multiLineInline = [
      ...inlineTags.map((t) => `<${t}>`),
      "core",
      ...inlineTags.toReversed().map((t) => `</${t}>`),
    ].join("\n");
    const [inlineOut] = prepareRichMessageChunks(multiLineInline);
    const openInline = inlineOut!.match(/<(?:b|i)>/g)?.length ?? 0;
    const closeInline = inlineOut!.match(/<\/(?:b|i)>/g)?.length ?? 0;
    expect(openInline).toBe(closeInline);
    expect(openInline).toBeLessThanOrEqual(MAX_RICH_MESSAGE_NESTING - 1);
    expect(inlineOut).toContain("core");

    // Combined 10 HTML <blockquote> + 10 Markdown >
    const combinedQuote = `${"<blockquote>\n".repeat(10)}${"> ".repeat(10)}deep${"\n</blockquote>".repeat(10)}`;
    const [quoteOut] = prepareRichMessageChunks(combinedQuote);
    const htmlBqCount = quoteOut!.match(/<blockquote>/g)?.length ?? 0;
    const htmlBqCloseCount = quoteOut!.match(/<\/blockquote>/g)?.length ?? 0;
    const mdQuoteLine = quoteOut!.split("\n").find((l) => l.includes("deep"))!;
    const mdQuoteDepth =
      mdQuoteLine.match(/^(?:[ ]{0,3}> ?)+/)?.[0].match(/>/g)?.length ?? 0;
    expect(htmlBqCount).toBe(htmlBqCloseCount);
    expect(htmlBqCount + mdQuoteDepth).toBeLessThanOrEqual(
      MAX_RICH_MESSAGE_NESTING,
    );
    expect(quoteOut).toContain("deep");

    // 10 levels of nested HTML <ul><li> (20+ block levels without clamping)
    const nestedUl = `${"<ul><li>".repeat(10)}leaf${"</li></ul>".repeat(10)}`;
    const [ulOut] = prepareRichMessageChunks(nestedUl);
    const ulOpen = ulOut!.match(/<ul>/g)?.length ?? 0;
    const ulClose = ulOut!.match(/<\/ul>/g)?.length ?? 0;
    const liOpen = ulOut!.match(/<li>/g)?.length ?? 0;
    const liClose = ulOut!.match(/<\/li>/g)?.length ?? 0;
    expect(ulOpen).toBe(ulClose);
    expect(liOpen).toBe(liClose);
    // Each <ul> + <li> pair adds 2 nesting levels; must stay <= 16
    expect(ulOpen + liOpen).toBeLessThanOrEqual(MAX_RICH_MESSAGE_NESTING);
    expect(ulOut).toContain("leaf");
  });

  test("#13: protects URLs, HTML <pre>/<code>, and block HTML tags from Markdown/currency-$ rewriting", () => {
    expect(
      prepareRichMessageChunks("[cost](https://example.com/?a=$1&b=$2)"),
    ).toEqual(["[cost](https://example.com/?a=$1&b=$2)"]);

    const [htmlLink] = prepareRichMessageChunks(
      '<a href="https://example.com/?a=$1&b=$2">click</a>',
    );
    expect(htmlLink).not.toContain("\\$");
    expect(htmlLink).toContain("$1");
    expect(htmlLink).toContain("$2");

    // Deep nesting must not strip __ or * from Markdown link URL
    const deepUrl = `${"> ".repeat(10)}**__~~==||[foo](https://example.com/__init__/*bar*)||==~~__**`;
    const [deepUrlOut] = prepareRichMessageChunks(deepUrl);
    expect(deepUrlOut).toContain("(https://example.com/__init__/*bar*)");

    // HTML <pre><code> and inline <code> must not mutate currency $ or Markdown image syntax
    const htmlPreCode =
      '<pre><code class="language-ts">const x = "$10 and $20";\nconst img = "![a](https://x.com/a.png)";</code></pre>';
    expect(prepareRichMessageChunks(htmlPreCode)).toEqual([htmlPreCode]);
    expect(
      prepareRichMessageChunks("Inline <code>$10 and $20</code> stays intact."),
    ).toEqual(["Inline <code>$10 and $20</code> stays intact."]);

    // Non-<details> block HTML: do not escape currency $, and convert <img> to <a>
    expect(prepareRichMessageChunks("<p>Costs $10 and $20 today.</p>")).toEqual(
      ["<p>Costs $10 and $20 today.</p>"],
    );
    expect(
      prepareRichMessageChunks(
        '<p><img src="https://x.com/a.png" alt="Chart"/></p>',
      ),
    ).toEqual(['<p><a href="https://x.com/a.png">Chart</a></p>']);
  });

  test("#14: strips HTML comments before <tg-math>, closes unclosed <tg-math> before outer tags, and protects inline $$...$$", () => {
    const [commentMath] = prepareRichMessageChunks(
      "<!-- <tg-math> --> hidden </tg-math> after",
    );
    expect(commentMath).not.toContain("<tg-math>");
    expect(commentMath).not.toContain("</tg-math>");
    expect(commentMath).not.toContain("-->");
    expect(commentMath).toContain("hidden");
    expect(commentMath).toContain("after");

    expect(prepareRichMessageChunks("<b><tg-math>x + y</b> after")).toEqual([
      "<b><tg-math>x + y</tg-math></b> after",
    ]);

    expect(prepareRichMessageChunks("Inline $$a<b$$ here")).toEqual([
      "Inline $$a<b$$ here",
    ]);
  });

  test("#15: unwraps orphan context-dependent HTML tags at top level", () => {
    const [out] = prepareRichMessageChunks(
      "<tr><td>orphan cell</td></tr> <li>orphan item</li> <summary>orphan summary</summary>",
    );
    expect(out).not.toMatch(/<\/?(?:tr|td|th|caption|li|summary)\b/i);
    expect(out).toBe("orphan cell orphan item orphan summary");

    const [capTh] = prepareRichMessageChunks(
      "<caption>orphan cap</caption><th>orphan th</th>",
    );
    expect(capTh).not.toMatch(/<\/?(?:caption|th)\b/i);
    expect(capTh).toContain("orphan cap");
    expect(capTh).toContain("orphan th");
  });

  test("#16: separates adjacent unwrapped <tg-button> elements with a space", () => {
    expect(
      prepareRichMessageChunks(
        "<tg-button>Yes</tg-button><tg-button>No</tg-button>",
      ),
    ).toEqual(["Yes No"]);
  });

  test("#17: avoids O(N^2) slowdown on huge blockquotes and many <tg-math> tags", () => {
    const bigQuote = Array.from(
      { length: 1200 },
      (_, i) => `> Line ${i}\n>`,
    ).join("\n");
    const start1 = performance.now();
    const quoteChunks = prepareRichMessageChunks(bigQuote);
    const elapsed1 = performance.now() - start1;
    expect(quoteChunks.length).toBeGreaterThan(1);
    expect(elapsed1).toBeLessThan(100);

    const manyMath = Array.from(
      { length: 1000 },
      () => "<tg-math>x</tg-math>",
    ).join(" ");
    const start2 = performance.now();
    const mathChunks = prepareRichMessageChunks(manyMath);
    const elapsed2 = performance.now() - start2;
    expect(mathChunks.length).toBe(1);
    expect(elapsed2).toBeLessThan(100);
  });

  test("#18: rejects duplicate format query parameters in tg://time URLs", () => {
    expect(
      prepareRichMessageChunks(
        "![now](tg://time?unix=1647531900&format=r&format=wDT)",
      ),
    ).toEqual(["now"]);
  });
});

describe("extractRichTextsText", () => {
  test("returns empty string for undefined, empty, or whitespace-only entries", () => {
    expect(extractRichTextsText(undefined)).toBe("");
    expect(extractRichTextsText([])).toBe("");
    expect(extractRichTextsText(["   ", { type: "anchor", name: "a" }])).toBe(
      "",
    );
  });

  test("extracts and joins formatted RichText nodes from TextQuote.rich_texts", () => {
    const richTexts: RichText[] = [
      ["Hello ", { type: "bold", text: { type: "italic", text: "world" } }],
      "   ",
      [
        { type: "mathematical_expression", expression: "E = mc^2" },
        " ",
        {
          type: "custom_emoji",
          custom_emoji_id: "42",
          alternative_text: "🔥",
        },
      ],
      {
        type: "date_time",
        text: "tomorrow",
        unix_time: 1_700_000_000,
        date_time_format: "wDT",
      },
    ];

    expect(extractRichTextsText(richTexts)).toBe(
      "Hello world\nE = mc^2 🔥\ntomorrow",
    );
  });
});
