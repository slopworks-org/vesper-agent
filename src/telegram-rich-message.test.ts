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
  prepareSingleRichMessage,
  splitPlainTextMessage,
  truncatePlainTextMessage,
} from "./telegram-rich-message.ts";

const para = (text: RichText) => ({ type: "paragraph" as const, text });
const cell = (text: string, isHeader = false) => ({
  text,
  ...(isHeader ? { is_header: true as const } : {}),
  align: "left" as const,
  valign: "top" as const,
});

function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    text,
  );
}

describe("telegram-rich-message constants", () => {
  test("exports Telegram Bot API limits", () => {
    expect([
      MAX_RICH_MESSAGE_CHARS,
      MAX_RICH_MESSAGE_BLOCKS,
      MAX_RICH_MESSAGE_NESTING,
      MAX_RICH_MESSAGE_TABLE_COLUMNS,
      MAX_PLAIN_MESSAGE_CHARS,
    ]).toEqual([32_768, 500, 16, 20, 4_096]);
  });
});

describe("prepareRichMessageChunks - pass-through & sanitization", () => {
  test("preserves supported Markdown, Telegram HTML, links, math, and entities unmodified", () => {
    const doc = [
      "# Heading 1",
      "**bold** *italic* ~~strike~~ ==marked== ||spoiler|| `code`",
      "<b>b</b> <i>i</i> <u>u</u> <s>s</s> <ins>in</ins> <del>d</del> <mark>m</mark> <tg-spoiler>sp</tg-spoiler> H<sub>2</sub>O x<sup>2</sup><br/>",
      '[link](https://t.me/) [user](tg://user?id=123456) <a href="https://example.com">html</a>',
      '![👍](tg://emoji?id=5368324170671202286) <tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>',
      '![now](tg://time?unix=1700000000&format=wDT) <tg-time unix="1700000000" format="r">now</tg-time>',
      "",
      "```python",
      "print('hello')",
      "```",
      '<pre><code class="language-ts">const x = 1;</code></pre>',
      "- item 1",
      "- [x] done",
      "> Blockquote line",
      "<blockquote expandable>Expandable</blockquote>",
      "<details open><summary>More</summary>Hidden</details>",
      "",
      "| H1 | H2 |",
      "|:---|---:|",
      "| a  | b  |",
      "",
      "Math $x^2 + y^2$ and <tg-math>a + b</tg-math>.",
      "$$E = mc^2$$",
      "&lt; &gt; &amp; &quot; &apos; &nbsp; &hellip; &mdash; &ndash; &lsquo; &rsquo; &ldquo; &rdquo; &#169; &#x1F600;",
    ].join("\n");

    expect(prepareRichMessageChunks(doc)).toEqual([doc]);
  });

  test("converts HTTP(S) images, degrades non-HTTP(S) images, and strips dangerous links", () => {
    const cases: Array<[string, string]> = [
      ["![Logo](https://ex.com/a.png)", "[Logo](https://ex.com/a.png)"],
      [
        "![](https://ex.com/p.jpg)",
        "[https://ex.com/p.jpg](https://ex.com/p.jpg)",
      ],
      ['![](https://ex.com/p.jpg "Cap")', "[Cap](https://ex.com/p.jpg)"],
      [
        "See ![diag [2026]](https://en.wiki.org/Foo_(bar).png) here.",
        "See [diag \\[2026\\]](https://en.wiki.org/Foo_(bar).png) here.",
      ],
      [
        "[![badge](https://x.com/i.png)](https://x.com)",
        "[badge](https://x.com)",
      ],
      [
        '<img alt="Chart" src="https://ex.com/c.png"/>',
        "[Chart](https://ex.com/c.png)",
      ],
      ["![chart](data:image/png;base64,AAA)", "chart"],
      ["![xss](javascript:alert(1))", "xss"],
      ["![doc](file:///etc/passwd)", "doc"],
      ["![pic](tg://photo?id=abc123)", "pic"],
      ["![](images/local.png)", "images/local.png"],
      ["[click](javascript:alert(1))", "click"],
      ["[file](file:///etc/passwd)", "file"],
      ["[bad](vbscript:msgbox(1))", "bad"],
      ['<a href="javascript:alert(1)">click</a>', "click"],
      ['<a href="data:text/html,hi">bad</a>', "bad"],
      [
        '<tg-time unix="1647531900" format="BAD">tomorrow</tg-time>',
        "tomorrow",
      ],
      ['<tg-emoji emoji-id="notdigits">👍</tg-emoji>', "👍"],
      ["![tomorrow](tg://time?unix=1647531900&format=INVALID)", "tomorrow"],
      ["![now](tg://time?unix=1647531900&format=r&format=wDT)", "now"],
    ];
    for (const [input, expected] of cases) {
      expect(prepareRichMessageChunks(input)).toEqual([expected]);
    }
  });

  test("strips excluded tags (<tg-thinking>, <script>, <style>, comments) and unwraps <tg-button>", () => {
    expect(
      prepareRichMessageChunks("<tg-thinking>Draft</tg-thinking>\n\nAnswer."),
    ).toEqual(["Answer."]);
    expect(
      prepareRichMessageChunks(
        "<script>x()</script><style>a{}</style>Hi <!-- c --> there",
      ),
    ).toEqual(["Hi  there"]);
    expect(
      prepareRichMessageChunks(
        '<tg-button-row><tg-button url="https://t.me">Yes</tg-button><tg-button>No</tg-button></tg-button-row>',
      ),
    ).toEqual(["Yes No"]);
  });

  test("protects code/math spans and auto-closes unclosed fences and $$ blocks", () => {
    const protectedDoc = [
      "Inline: `![img](https://a.com/x.png)` `<tg-button>hi</tg-button>` `$10 and $20` `Array<string>` `&copy;`",
      "Double: ``use `<img>` and `<script>` here`` | HTML: <code>$10 and $20</code> <tg-math>a < b</tg-math>",
      "",
      "```ts",
      "<script>alert(1)</script>",
      "type Box<T> = { price: '$10 and $20'; value: T };",
      "```",
      "",
      "~~~md",
      "![pic](https://example.com/b.png)",
      "~~~",
    ].join("\n");

    expect(prepareRichMessageChunks(protectedDoc)).toEqual([protectedDoc]);
    for (const [raw, closed] of [
      ["````ts\nconst a = 1;", "````ts\nconst a = 1;\n````"],
      ["~~~py\nprint(1)", "~~~py\nprint(1)\n~~~"],
      ["$$\nE = mc^2", "$$\nE = mc^2\n$$"],
    ]) {
      expect(prepareRichMessageChunks(raw!)).toEqual([closed!]);
    }
  });

  test("escapes unsupported HTML tags, generics, and unknown entities; sanitizes raw text", () => {
    expect(
      prepareRichMessageChunks(
        'Array<string>, Map<string, number>, <T>, <user_id>, <div class="x">box</div>, a < b > c.',
      ),
    ).toEqual([
      'Array&lt;string&gt;, Map&lt;string, number&gt;, &lt;T&gt;, &lt;user_id&gt;, &lt;div class="x"&gt;box&lt;/div&gt;, a < b > c.',
    ]);
    expect(
      prepareRichMessageChunks("&amp; &unknown; &#0; &#xD800; &#169;"),
    ).toEqual(["&amp; &amp;unknown; &amp;#0; &amp;#xD800; &#169;"]);

    const [clean] = prepareRichMessageChunks("Hi\0\r\nThere \uD800 \uDC00 👍");
    expect(clean).toBe("Hi\nThere   👍");
    expect(hasLoneSurrogate(clean!)).toBe(false);
  });

  test("escapes bare currency $ while preserving inline LaTeX and URL query params", () => {
    const cases: Array<[string, string]> = [
      ["Costs $5.", "Costs \\$5."],
      ["Between $10 and $20.", "Between \\$10 and \\$20."],
      ["Price is $5.50 to $12.00", "Price is \\$5.50 to \\$12.00"],
      ["Range $1,000-$2,000", "Range \\$1,000-\\$2,000"],
      ["Plans: $50/mo and $100/yr", "Plans: \\$50/mo and \\$100/yr"],
      ["Between \\$10 and \\$20.", "Between \\$10 and \\$20."],
      ["Costs $10, and $x^2 + y^2$.", "Costs \\$10, and $x^2 + y^2$."],
      ["Formula: $x^2 + y^2$.", "Formula: $x^2 + y^2$."],
      ["Formula: $\\frac{a}{b}$.", "Formula: $\\frac{a}{b}$."],
      ["Formula: $E = mc^2$.", "Formula: $E = mc^2$."],
      ["Formula: $1 + 1 = 2$.", "Formula: $1 + 1 = 2$."],
      ["Formula: $a < b$.", "Formula: $a < b$."],
      ["Inline $$a < b$$ here.", "Inline $$a < b$$ here."],
      ["[cost](https://x.com/?a=$1&b=$2)", "[cost](https://x.com/?a=$1&b=$2)"],
      [
        '<a href="https://x.com/?a=$1&b=$2">c</a>',
        '<a href="https://x.com/?a=$1&b=$2">c</a>',
      ],
    ];
    for (const [input, expected] of cases) {
      expect(prepareRichMessageChunks(input)).toEqual([expected]);
    }
  });
});

describe("prepareRichMessageChunks - tables & chunk splitting", () => {
  test("degrades GFM tables with > 20 columns into bullet lists", () => {
    const cols = Array.from({ length: 25 }, (_, i) => i + 1);
    const wide = [
      `| ${cols.map((i) => `C${i}`).join(" | ")} |`,
      `| ${cols.map(() => "---").join(" | ")} |`,
      `| ${cols.map((i) => `V${i}`).join(" | ")} |`,
    ].join("\n");

    const [wideOut] = prepareRichMessageChunks(wide);
    expect(wideOut).not.toContain("| --- |");
    expect(wideOut).toContain("**C1**: V1");
    expect(wideOut).toContain("**C25**: V25");
  });

  test("splits oversized prose, fenced code, GFM tables, lists, and blockquotes cleanly", () => {
    const longDoc = Array.from(
      { length: 12 },
      (_, i) => `## Sec ${i + 1}\n\n${`Sec ${i + 1} content. `.repeat(200)}`,
    ).join("\n\n");
    const docChunks = prepareRichMessageChunks(longDoc);
    expect(docChunks.length).toBeGreaterThan(1);
    expect(docChunks.every((c) => c.length <= MAX_RICH_MESSAGE_CHARS)).toBe(
      true,
    );
    expect(docChunks.join("\n\n")).toContain("## Sec 12");

    const longCode = `\`\`\`ts\n${Array.from({ length: 700 }, (_, i) => `const l${i} = "${"x".repeat(50)}";`).join("\n")}\n\`\`\``;
    const codeChunks = prepareRichMessageChunks(longCode);
    expect(codeChunks.length).toBeGreaterThan(1);
    for (const c of codeChunks) {
      expect(c.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
      expect(c.startsWith("```ts\n") && c.endsWith("\n```")).toBe(true);
    }

    const longTable = [
      "| Name | Value |",
      "| --- | --- |",
      ...Array.from({ length: 600 }, (_, i) => `| R${i} | V${i} |`),
    ].join("\n");
    const tableChunks = prepareRichMessageChunks(longTable);
    expect(tableChunks.length).toBeGreaterThan(1);
    for (const c of tableChunks) {
      const lines = c.split("\n");
      expect(lines.slice(0, 2)).toEqual(["| Name | Value |", "| --- | --- |"]);
      expect(lines.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_BLOCKS);
    }

    const listChunks = prepareRichMessageChunks(
      Array.from({ length: 600 }, (_, i) => `- Item ${i}`).join("\n"),
    );
    expect(listChunks.length).toBeGreaterThan(1);
    expect(
      listChunks.every((c) => c.split("\n").length <= MAX_RICH_MESSAGE_BLOCKS),
    ).toBe(true);

    expect(
      prepareRichMessageChunks(
        Array.from({ length: 600 }, (_, i) => `P ${i}.`).join("\n\n"),
      ).length,
    ).toBeGreaterThan(1);
    expect(
      prepareRichMessageChunks(
        Array.from({ length: 600 }, (_, i) => `> L${i}\n>`).join("\n"),
      ).length,
    ).toBeGreaterThan(1);
  });

  test("preserves surrogate pairs across splits, handles blank/stripped input, and runs in O(n)", () => {
    const emojiDoc = `a${"🚀".repeat(20_000)}`;
    const chunks = prepareRichMessageChunks(emojiDoc);
    expect(chunks.length).toBeGreaterThan(1);
    expect(
      chunks.every(
        (c) => c.length <= MAX_RICH_MESSAGE_CHARS && !hasLoneSurrogate(c),
      ),
    ).toBe(true);
    expect(chunks.join("")).toBe(emojiDoc);

    const start = performance.now();
    expect(
      prepareRichMessageChunks("[a](".repeat(15_000)).length,
    ).toBeGreaterThan(0);
    expect(performance.now() - start).toBeLessThan(100);

    expect(prepareRichMessageChunks("")).toEqual([]);
    expect(prepareRichMessageChunks("   \n\t  ")).toEqual([]);
    expect(prepareRichMessageChunks("<tg-thinking></tg-thinking>")).toEqual([
      "\u2014",
    ]);
  });
});

describe("splitPlainTextMessage", () => {
  test("splits along paragraph, hard-cut, and surrogate-safe boundaries", () => {
    expect(splitPlainTextMessage("")).toEqual([]);
    expect(splitPlainTextMessage("   \n\n  ")).toEqual([]);
    expect(splitPlainTextMessage("Hello world")).toEqual(["Hello world"]);

    const p1 = "a".repeat(3000);
    const p2 = "b".repeat(3000);
    expect(splitPlainTextMessage(`${p1}\n\n${p2}`)).toEqual([p1, p2]);

    const longWord = "x".repeat(5000);
    const hard = splitPlainTextMessage(longWord, 2000);
    expect(hard.map((c) => c.length)).toEqual([2000, 2000, 1000]);
    expect(hard.join("")).toBe(longWord);

    const emojiChunks = splitPlainTextMessage(
      `a${"🎉".repeat(2100)}\0\uD800`,
      MAX_PLAIN_MESSAGE_CHARS,
    );
    expect(emojiChunks.length).toBe(2);
    expect(
      emojiChunks.every(
        (c) => c.length <= MAX_PLAIN_MESSAGE_CHARS && !hasLoneSurrogate(c),
      ),
    ).toBe(true);
    expect(emojiChunks.join("")).toBe(`a${"🎉".repeat(2100)}`);
  });
});

describe("extractRichMessageText & extractRichTextsText", () => {
  test("extracts text across RichBlock and RichText variants and handles empty inputs", () => {
    expect(extractRichMessageText(undefined)).toBe("");
    expect(extractRichMessageText({ blocks: [] })).toBe("");
    expect(extractRichTextsText(undefined)).toBe("");
    expect(extractRichTextsText([])).toBe("");
    expect(extractRichTextsText(["   ", { type: "anchor", name: "a" }])).toBe(
      "",
    );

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
        para([
          { type: "underline", text: "Note: " },
          { type: "strikethrough", text: "old " },
          { type: "marked", text: "new " },
          { type: "spoiler", text: "secret " },
          { type: "code", text: "fn()" },
          " ",
          {
            type: "custom_emoji",
            custom_emoji_id: "123",
            alternative_text: "🔥",
          },
          " ",
          { type: "mathematical_expression", expression: "x^2" },
          " ",
          { type: "url", text: "site", url: "https://example.com" },
        ]),
        { type: "divider" },
        { type: "pre", language: "ts", text: "const a = 1;" },
        { type: "mathematical_expression", expression: "E = mc^2" },
        {
          type: "list",
          items: [
            { label: "•", blocks: [para("First")] },
            {
              label: "",
              has_checkbox: true,
              is_checked: true,
              blocks: [para("Done")],
            },
            { label: "", has_checkbox: true, blocks: [para("Open")] },
          ],
        },
        { type: "blockquote", blocks: [para("Quoted")], credit: "Alice" },
        { type: "pullquote", text: "Highlight", credit: "Bob" },
        {
          type: "table",
          caption: "Summary",
          cells: [
            [cell("Metric", true), cell("Val", true)],
            [cell("Speed"), cell("42ms")],
          ],
        },
        { type: "details", summary: "More", blocks: [para("Hidden")] },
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
    const expected = [
      "Report Q1",
      "Note: old new secret fn() 🔥 x^2 site",
      "const a = 1;",
      "E = mc^2",
      "• First\n[x] Done\n[ ] Open",
      "Quoted\n— Alice",
      "Highlight\n— Bob",
      "Summary\nMetric | Val\nSpeed | 42ms",
      "More\nHidden",
      "Photo 1 — Cam\nCollage cap",
      "Open | Copy",
      "Footer note",
    ];
    for (const part of expected) expect(text).toContain(part);

    const richTexts: RichText[] = [
      ["Hello ", { type: "bold", text: { type: "italic", text: "world" } }],
      "   ",
      [
        { type: "mathematical_expression", expression: "E = mc^2" },
        " ",
        { type: "custom_emoji", custom_emoji_id: "42", alternative_text: "🔥" },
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

describe("single-message guest formatting helpers", () => {
  test("prepareSingleRichMessage preserves normal markdown and truncates oversized output into one message", () => {
    expect(prepareSingleRichMessage("   ")).toBeNull();
    expect(prepareSingleRichMessage("**Hello** guest")).toBe("**Hello** guest");

    const huge = Array.from(
      { length: 60 },
      (_, i) => `Paragraph ${i + 1}: ${"word ".repeat(150)}`,
    ).join("\n\n");
    const single = prepareSingleRichMessage(huge);
    expect(single).not.toBeNull();
    expect(single!.length).toBeLessThanOrEqual(MAX_RICH_MESSAGE_CHARS);
    expect(single!.endsWith("…")).toBe(true);
    expect(hasLoneSurrogate(single!)).toBe(false);
  });

  test("truncatePlainTextMessage caps plain text cleanly at UTF-16 code-point boundaries", () => {
    expect(truncatePlainTextMessage("   ")).toBe("");
    expect(truncatePlainTextMessage("Short reply", 100)).toBe("Short reply");

    const longText = `${"😀".repeat(20)} tail`;
    const truncated = truncatePlainTextMessage(longText, 12);
    expect(truncated.length).toBeLessThanOrEqual(12);
    expect(truncated.endsWith("…")).toBe(true);
    expect(hasLoneSurrogate(truncated)).toBe(false);

    const overMax = "a".repeat(MAX_PLAIN_MESSAGE_CHARS + 500);
    const capped = truncatePlainTextMessage(overMax);
    expect(capped.length).toBeLessThanOrEqual(MAX_PLAIN_MESSAGE_CHARS);
    expect(capped.endsWith("…")).toBe(true);
  });
});
