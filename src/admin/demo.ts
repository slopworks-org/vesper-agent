import { createHmac } from "node:crypto";
import type { Agent, AgentReasoningEffort } from "../agent.ts";
import { createThreadLockRunner } from "../bot.ts";
import {
  DEFAULT_KARMA_POLICY,
  type KarmaCategory,
  type KarmaSeverity,
  KarmaStore,
} from "../karma-store.ts";
import { McpServerStore } from "../mcp-store.ts";
import {
  type ProactiveTriggerOutcome,
  ProactiveTriggerStore,
} from "../proactive-store.ts";
import type {
  ProactiveAction,
  ProactiveTriggerClient,
} from "../proactive-trigger.ts";
import { ReminderStore } from "../reminder-store.ts";
import { ChatThreadStore } from "../thread-store.ts";
import type { OpenRouterModelEndpointsLoader } from "./openrouter-endpoints.ts";
import {
  createOpenRouterDecisionModelCatalog,
  createOpenRouterTranscriptionModelCatalog,
  type OpenRouterModelsLoader,
} from "./openrouter-models.ts";
import { type AdminServerHandle, createAdminServer } from "./server.ts";
import {
  resolveThreadStoreBudgets,
  RuntimeSettingsStore,
} from "./settings-store.ts";
import type {
  AdminBotInfo,
  AdminModelEndpointInfo,
  AdminModelInfo,
} from "./types.ts";

const DEMO_BOT_TOKEN = "000000:VESPER_DEMO_TOKEN";
const DEMO_OWNER_ID = 100_424_242;
export const DEMO_PRIMARY_THREAD_KEY = "-1002145980112";

const MODS: Record<string, readonly string[]> = {
  T: ["text"],
  V: ["text", "image"],
  D: ["text", "image", "file"],
  A: ["text", "image", "audio", "video", "file"],
  AU: ["audio"],
};

const EFFORTS: Record<string, readonly AgentReasoningEffort[]> = {
  ds: ["none", "low", "high", "max"],
  cl: ["none", "low", "medium", "high", "max"],
  ch: ["none", "low", "medium", "high"],
  oai: ["none", "low", "medium", "high", "xhigh"],
  gem: ["none", "minimal", "low", "medium", "high"],
  gp: ["low", "medium", "high"],
  r1: ["low", "high", "max"],
};

function parseTable(raw: string): string[][] {
  return raw
    .trim()
    .split("\n")
    .map((line) => line.split("|"));
}

function parseModels(table: string): AdminModelInfo[] {
  return parseTable(table).map(([id, name, ctx, modKey, reasoningSpec]) => {
    const mods = modKey ? MODS[modKey] : undefined;
    const model: AdminModelInfo = {
      id: id!,
      name: name!,
      contextLength: Number(ctx),
      supportsImages: Boolean(mods?.includes("image")),
    };
    if (mods) model.inputModalities = [...mods];
    if (reasoningSpec === "null") {
      model.reasoning = null;
    } else if (reasoningSpec) {
      const [m, defEn, defEff, effKey] = reasoningSpec.split(":");
      model.reasoning = {
        mandatory: m === "1",
        defaultEnabled: defEn === "_" ? null : defEn === "1",
        defaultEffort: defEff === "_" ? null : (defEff as AgentReasoningEffort),
        supportedEfforts: effKey === "_" ? null : [...EFFORTS[effKey!]!],
      };
    }
    return model;
  });
}

type EndpointRow = [
  string,
  string,
  number,
  number,
  number,
  number,
  number,
  string?,
  string?,
];

function buildEndpoints(
  contextLength: number,
  rows: readonly EndpointRow[],
): AdminModelEndpointInfo[] {
  return rows.map(([tag, providerName, pp, cp, lat, tps, up, quant, tier]) => ({
    tag,
    providerName,
    quantization: quant ?? null,
    serviceTier: tier ?? null,
    contextLength,
    promptPricePerMillion: pp,
    completionPricePerMillion: cp,
    latencyMsP50: lat,
    throughputTpsP50: tps,
    uptimePercent: up,
    status: 0,
  }));
}

export const DEMO_OPENROUTER_MODELS: readonly AdminModelInfo[] = parseModels(`
deepseek/deepseek-v4.1-flash|DeepSeek: DeepSeek V4.1 Flash|128000|T|0:1:high:ds
anthropic/claude-sonnet-4.6|Anthropic: Claude Sonnet 4.6|1000000|D|0:_:medium:cl
anthropic/claude-opus-4.6|Anthropic: Claude Opus 4.6|1000000|D|0:0:high:cl
anthropic/claude-haiku-4.5|Anthropic: Claude Haiku 4.5|200000|D|0:0:medium:ch
openai/gpt-5.4|OpenAI: GPT-5.4|400000|D|0:0:medium:oai
openai/gpt-5.4-mini|OpenAI: GPT-5.4 Mini|400000|D|0:0:medium:oai
google/gemini-3.1-flash-lite|Google: Gemini 3.1 Flash Lite|1048576|A|0:0:low:gem
google/gemini-2.5-pro|Google: Gemini 2.5 Pro|1048576|A|1:1:high:gp
google/gemini-2.5-flash|Google: Gemini 2.5 Flash|1048576|A|0:1:medium:gem
deepseek/deepseek-r1|DeepSeek: DeepSeek R1|163840|T|1:1:high:r1
x-ai/grok-4|xAI: Grok 4|256000|V|1:1:high:_
meta-llama/llama-4-maverick|Meta: Llama 4 Maverick|1048576|V|null
qwen/qwen3-235b-a22b|Qwen: Qwen3 235B A22B|131072|T|0:1:medium:_
mistralai/mistral-medium-3|Mistral: Mistral Medium 3|131072|V|null
`);

export const DEMO_OPENROUTER_DECISION_MODELS: readonly AdminModelInfo[] =
  parseModels(`
google/gemini-decision-2|Google: Gemini Decision 2|128000
typesafe/jev-1.16|TypeSafe: JEV 1.16|64000
openai/gpt-6-luna-decisions|OpenAI: GPT-6 Luna Decisions|128000
perplexity/pplx-decider-flash-v1.3:free|Perplexity: Decider Flash v1.3 (Free)|64000
liquid/d1.3|Liquid: D1.3|32768
`);

export const DEMO_OPENROUTER_TRANSCRIPTION_MODELS: readonly AdminModelInfo[] =
  parseModels(`
openai/gpt-4o-mini-transcribe|OpenAI: GPT-4o Mini Transcribe|16000|AU
mistralai/voxtral-mini-transcribe-3-0|Mistral: Voxtral Mini Transcribe 3.0|32000|AU
google/gemini-3.5-transcribe|Google: Gemini 3.5 Transcribe|128000|AU
`);

export const DEMO_OPENROUTER_ENDPOINTS: Readonly<
  Record<string, readonly AdminModelEndpointInfo[]>
> = {
  "deepseek/deepseek-v4.1-flash": buildEndpoints(1_048_576, [
    ["modelrun/fp8", "ModelRun", 0.14, 0.42, 450, 148, 100, "fp8"],
    ["parasail/fast", "Parasail", 0.45, 1.8, 550, 162, 100, "fp8", "priority"],
    ["deepinfra/fp8", "DeepInfra", 0.14, 0.42, 620, 112, 99.6, "fp8"],
    ["modelrun/fp4", "ModelRun", 0.12, 0.36, 740, 134, 99.8, "fp4"],
    ["particle-ai", "Particle AI", 0.15, 0.45, 4_000, 44, 98.2, "fp8"],
  ]),
  "anthropic/claude-sonnet-4.6": buildEndpoints(1_000_000, [
    ["anthropic", "Anthropic", 3, 15, 820, 76, 100],
    ["google-vertex/global", "Google", 3, 15, 1_150, 68, 99.9],
    ["amazon-bedrock", "Amazon Bedrock", 3, 15, 1_340, 62, 99.7],
  ]),
  "google/gemini-2.5-flash": buildEndpoints(1_048_576, [
    ["google-ai-studio", "Google AI Studio", 0.15, 0.6, 380, 185, 100],
    ["google-vertex/global", "Google", 0.15, 0.6, 510, 164, 99.9],
  ]),
};

const DEFAULT_DEMO_HOST = "127.0.0.1";
const DEFAULT_DEMO_PORT = 8788;

export interface DemoAdminServerHandle {
  server: AdminServerHandle;
  store: ChatThreadStore;
  settingsStore: RuntimeSettingsStore;
  karmaStore: KarmaStore;
  mcpStore: McpServerStore;
  reminderStore: ReminderStore;
  proactiveStore: ProactiveTriggerStore;
  stop: () => Promise<void>;
}

function signDemoInitData(botToken: string, ownerId: number): string {
  const params: Record<string, string> = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: "AADemoQueryId000000000001",
    user: JSON.stringify({
      id: ownerId,
      first_name: "Alex",
      last_name: "Owner",
      username: "alex_owner",
      language_code: "en",
    }),
  };
  const dataCheckString = Object.entries(params)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret)
    .update(dataCheckString)
    .digest("hex");
  const search = new URLSearchParams(params);
  search.set("hash", hash);
  return search.toString();
}

/** Browser-side Telegram WebApp shim for local demo preview & screenshots (`?theme=light|dark`). */
function buildDemoShimScript(botToken: string, ownerId: number): string {
  const signedInitData = signDemoInitData(botToken, ownerId);

  return `(() => {
  const dark = new URLSearchParams(window.location.search).get("theme") === "dark";
  const colorScheme = dark ? "dark" : "light";
  const bg = dark ? "#1c1c1e" : "#ffffff";
  const sec = dark ? "#000000" : "#efeff4";
  const link = dark ? "#0a84ff" : "#007aff";
  const themeParams = {
    bg_color: bg, secondary_bg_color: sec, section_bg_color: bg,
    header_bg_color: sec, bottom_bar_bg_color: sec,
    text_color: dark ? "#ffffff" : "#000000",
    hint_color: "#8e8e93",
    subtitle_text_color: dark ? "#98989f" : "#8e8e93",
    section_header_text_color: dark ? "#8e8e93" : "#6d6d72",
    link_color: link, accent_text_color: link, button_color: link,
    button_text_color: "#ffffff",
    destructive_text_color: dark ? "#ff453a" : "#ff3b30",
    section_separator_color: dark ? "#38383a" : "#c8c7cc",
  };
  const rootStyle = document.documentElement.style;
  for (const [key, value] of Object.entries(themeParams)) {
    rootStyle.setProperty("--tg-theme-" + key.replace(/_/g, "-"), value);
  }
  rootStyle.setProperty("--tg-viewport-stable-height", "100dvh");

  const backHandlers = new Set();
  let backBarEl = null;
  const syncBackBar = (visible) => {
    if (!visible) {
      backBarEl?.remove();
      backBarEl = null;
      rootStyle.setProperty("--tg-content-safe-area-inset-top", "0px");
      return;
    }
    if (!backBarEl) {
      backBarEl = document.createElement("div");
      backBarEl.style.cssText =
        "position:fixed;top:0;left:0;right:0;height:44px;display:flex;align-items:center;padding:0 12px;z-index:95;background:var(--header-bg);border-bottom:0.5px solid var(--separator);";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "‹ Back";
      btn.style.cssText =
        "border:0;background:transparent;color:var(--accent);font:inherit;font-size:17px;font-weight:500;padding:6px 8px;cursor:pointer;";
      btn.addEventListener("click", () => { for (const fn of backHandlers) fn(); });
      backBarEl.appendChild(btn);
      document.body.appendChild(backBarEl);
    }
    rootStyle.setProperty("--tg-content-safe-area-inset-top", "44px");
  };

  const noop = () => {};
  window.Telegram = {
    WebApp: {
      initData: ${JSON.stringify(signedInitData)},
      version: "8.0",
      colorScheme,
      themeParams,
      ready: noop, expand: noop, isVersionAtLeast: () => true,
      setHeaderColor: noop, setBackgroundColor: noop, setBottomBarColor: noop,
      enableClosingConfirmation: noop, disableClosingConfirmation: noop,
      disableVerticalSwipes: noop, onEvent: noop, offEvent: noop,
      showPopup(p, cb) { cb && cb(window.confirm((p.title ? p.title + "\\n\\n" : "") + p.message) ? "confirm" : "cancel"); },
      showConfirm(msg, cb) { cb && cb(window.confirm(msg)); },
      showAlert(msg, cb) { window.alert(msg); cb && cb(); },
      HapticFeedback: { impactOccurred: noop, notificationOccurred: noop, selectionChanged: noop },
      MainButton: { hide: noop },
      BackButton: {
        isVisible: false,
        show() { this.isVisible = true; syncBackBar(true); },
        hide() { this.isVisible = false; syncBackBar(false); },
        onClick(fn) { backHandlers.add(fn); },
        offClick(fn) { backHandlers.delete(fn); },
      },
    },
  };
})();`;
}

const DURATION_UNITS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseDurationMs(spec: string): number {
  let total = 0;
  for (const [, amount, unit] of spec.matchAll(/(\d+)([mhd])/g)) {
    total += Number(amount) * DURATION_UNITS[unit!]!;
  }
  return total;
}

function seedDemoData(
  store: ChatThreadStore,
  settingsStore: RuntimeSettingsStore,
  karmaStore: KarmaStore,
  mcpStore: McpServerStore,
  reminderStore: ReminderStore,
  proactiveStore: ProactiveTriggerStore,
  now = Date.now(),
): void {
  settingsStore.update({
    model: "deepseek/deepseek-v4.1-flash",
    customInstructions:
      "Keep replies crisp, direct, and grounded in what the group actually discussed. Use concise bullet points when summarizing action items.",
    guestModeEnabled: true,
    allowedChatIds: [-1002145980112, -1002145980205],
    allowedUserIds: [201_100_001, 201_100_002, 201_100_003],
    chatAccessRules: {
      "-1002145980112": { mode: "all" },
      "-1002145980205": { mode: "allowlist", userIds: [201_100_004] },
    },
    proactiveMode: "live",
  });

  const users = {
    Maya: 201_100_001,
    Liam: 201_100_002,
    Noah: 201_100_003,
    Elena: 201_100_004,
    Sam: 201_100_005,
  } as const;
  type DemoUser = keyof typeof users;

  const threads = {
    eng: {
      key: DEMO_PRIMARY_THREAD_KEY,
      chatId: -1002145980112,
      chatTitle: "Core Engineering",
    },
    design: {
      key: "-1002145980205:17",
      chatId: -1002145980205,
      topicId: 17,
      chatTitle: "Product & Design",
    },
    ops: {
      key: "-1002145980112:88",
      chatId: -1002145980112,
      topicId: 88,
      chatTitle: "Core Engineering",
    },
    hiking: {
      key: "-1002145980399",
      chatId: -1002145980399,
      chatTitle: "Weekend Hiking Crew",
    },
  } as const;
  type DemoThread = keyof typeof threads;

  // 1–4. Demo threads & events
  const engSeqs: number[] = [];
  for (const [tKey, msgId, sender, ago, media, content] of parseTable(`
eng|100|Maya|260m||Maya: We migrated the staging bot to SQLite WAL mode and p99 latency dropped under 12ms.
eng|101|Liam|245m||Liam: Nice! Let's keep prompt cache keys tied to thread epochs so OpenRouter hits cache on every turn.
eng|102||244m||Agreed — keeping \`tg:<threadKey>:e<epoch>\` stable until compaction maximizes cache reuse.
eng|103|Noah|42m|photo-eng|Noah: [photo] Here is the Telegram Mini App layout on iOS dark mode — spacing matches native Settings.
eng|104|Maya|18m|voice:Looks super clean! Can we also add a one-tap toggle for group allowlists before we tag the release?|Maya:
eng|105|Liam|5m||Liam: @vesper_agent_bot summarize what's left before we tag v0.2.0.
eng|106||4m||Remaining for v0.2.0:\\n• Finish allowlist toggles for known groups\\n• Verify iOS/Android light & dark themes\\n• Run live E2E smoke test before tagging
design|201|Noah|55m|photo-design|Noah: [photo] Comparing iOS inset grouped sections vs Android full-width sections.
design|202|Elena|31m||Elena: Love how settings autosave immediately instead of needing a Save button.
ops|301|Maya|3h||Maya: Staging deploy #412 is green, all 103 unit tests passed.
hiking|401|Sam|26h||Sam: Trailhead meetup is 7:30 AM Saturday, bring layers!
`)) {
    const t = threads[tKey as DemoThread];
    const u = sender ? (sender as DemoUser) : undefined;
    const isVoice = media?.startsWith("voice:");
    const res = store.appendEvent({
      threadKey: t.key,
      kind: u ? "message" : "assistant",
      role: u ? "user" : "assistant",
      content: content!.replaceAll("\\n", "\n"),
      telegramMessageId: Number(msgId),
      senderId: u ? users[u] : undefined,
      senderName: u,
      chatTitle: t.chatTitle,
      createdAt: now - parseDurationMs(ago!),
      attachments:
        media === "photo-eng"
          ? [
              {
                kind: "photo",
                fileId: "demo-photo-eng-3",
                fileUniqueId: "u-demo-eng-3",
                mimeType: "image/jpeg",
                width: 1170,
                height: 2532,
                fileSize: 214_800,
              },
            ]
          : media === "photo-design"
            ? [
                {
                  kind: "photo",
                  fileId: "demo-photo-design-1",
                  fileUniqueId: "u-demo-design-1",
                  mimeType: "image/png",
                  width: 1280,
                  height: 960,
                  fileSize: 185_200,
                },
              ]
            : undefined,
      voices: isVoice
        ? [
            {
              fileId: "demo-voice-eng-1",
              fileUniqueId: "u-demo-voice-eng-1",
              duration: 24,
              fileSize: 38_400,
              mimeType: "audio/ogg",
              sourceRole: "primary",
              originTelegramMessageId: Number(msgId),
              transcriptStatus: "done",
              transcriptText: media!.slice(6),
            },
          ]
        : undefined,
    });
    if (tKey === "eng" && res.seq !== null) engSeqs.push(res.seq);
  }

  if (engSeqs.length >= 4) {
    store.commitCompaction({
      threadKey: threads.eng.key,
      expectedEpoch: 1,
      expectedStartSeq: 1,
      nextStartSeq: engSeqs[3]!,
      supersedeIds: [],
      insertSummaries: [
        {
          tier: 2,
          seqFrom: engSeqs[0]!,
          seqTo: engSeqs[1]!,
          content:
            "• Team standardized on Bun + grammY + SQLite WAL mode for append-only group context.\n• Prompt-cache stability across turns is a hard requirement (`tg:<threadKey>:e<epoch>`).\n• Maya owns backend infra; Liam owns model/compaction tuning; Noah leads Telegram UX.",
        },
        {
          tier: 1,
          seqFrom: engSeqs[1]!,
          seqTo: engSeqs[2]!,
          content:
            "• Confirmed staging WAL migration dropped p99 DB latency below 12ms.\n• Agreed to keep prompt cache keys bound to thread compaction epochs.",
        },
      ],
    });
  }

  // 5–6. Guest Mode demo threads (isolated Guest DM with compacted episode + Guest Group)
  const guestDmKey = "guest:dm:201100001:201100002";
  const guestDmSeqs: number[] = [];
  for (const [msgId, sender, ago, content] of parseTable(`
601|Maya|3h|Maya: @vesper_agent_bot compare SQLite WAL vs rollback journal for our edge sync prototype.
602||3h|WAL allows concurrent readers during writes and lower fsync overhead for frequent small commits; rollback journal is simpler when single-writer batch durability matters most.
603|Liam|12m|Liam (reply to Maya: "Let's check if 5-minute checkpoints work on our 1GB VM"): @vesper_agent_bot any downside to 5-minute WAL checkpoints on a 1GB box?
604||11m|A 5-minute interval is fine for moderate write rates, but watch WAL file growth under bursty writes — keeping \`wal_autocheckpoint\` at default 1000 pages prevents sudden memory/disk spikes.
`)) {
    const u = sender ? (sender as DemoUser) : undefined;
    const res = store.appendEvent({
      threadKey: guestDmKey,
      kind: u ? "message" : "assistant",
      role: u ? "user" : "assistant",
      content: content!,
      telegramMessageId: Number(msgId),
      senderId: u ? users[u] : undefined,
      senderName: u,
      chatTitle: "Maya & Liam",
      createdAt: now - parseDurationMs(ago!),
      isTrigger: u !== undefined,
    });
    if (res.seq !== null) guestDmSeqs.push(res.seq);
  }
  if (guestDmSeqs.length >= 3) {
    store.commitCompaction({
      threadKey: guestDmKey,
      expectedEpoch: 1,
      expectedStartSeq: 1,
      nextStartSeq: guestDmSeqs[2]!,
      supersedeIds: [],
      insertSummaries: [
        {
          tier: 1,
          seqFrom: guestDmSeqs[0]!,
          seqTo: guestDmSeqs[1]!,
          content:
            "• Maya asked for a comparison of SQLite WAL vs rollback journal for an edge sync prototype.\n• Assistant summarized concurrent-reader and fsync trade-offs.",
        },
      ],
    });
  }

  const guestGroupKey = "guest:group:-1002145980555";
  store.appendEvent({
    threadKey: guestGroupKey,
    kind: "message",
    role: "user",
    content:
      'Maya (reply to Jordan: "Can we verify the RFC 9110 caching headers?"): @vesper_agent_bot summarize what `Cache-Control: no-cache` means in RFC 9110.',
    telegramMessageId: 701,
    senderId: users.Maya,
    senderName: "Maya",
    chatTitle: "External Partners",
    createdAt: now - parseDurationMs("22m"),
    isTrigger: true,
  });
  store.appendEvent({
    threadKey: guestGroupKey,
    kind: "assistant",
    role: "assistant",
    content:
      "`Cache-Control: no-cache` allows storing the response, but requires revalidation with the origin server (e.g., via `ETag` / `If-None-Match`) before reusing it.",
    telegramMessageId: 702,
    chatTitle: "External Partners",
    createdAt: now - parseDurationMs("21m"),
  });

  // Realistic karma states across demo users
  const policy = DEFAULT_KARMA_POLICY;
  for (const [u, t, severity, category, conf, ago, text] of parseTable(`
Sam|hiking|moderate|insult|0.86|2d1h|stop pretending you know anything
Sam|hiking|severe|harassment|0.94|2d30m|you're completely useless
Sam|hiking|severe|harassment|0.97|1d|shut up nobody asked you
Elena|design|moderate|provocation|0.82|4h|nice hallucination again
Elena|design|moderate|insult|0.89|2h|why are you so dense
Elena|design|severe|harassment|0.95|35m|quit wasting everyone's time
Noah|eng|moderate|provocation|0.81|6h|that answer makes zero sense
Noah|eng|severe|insult|0.9|3h|stop giving garbage replies
Noah|eng|mild|insult|0.79|45m|lazy response
Liam|eng|mild|provocation|0.78|4d|try reading the thread first
`)) {
    karmaStore.recordOffense(
      {
        userId: users[u as DemoUser],
        senderName: u!,
        threadKey: threads[t as DemoThread].key,
        severity: severity as KarmaSeverity,
        category: category as KarmaCategory,
        confidence: Number(conf),
        excerpt: `@vesper_agent_bot ${text}`,
      },
      policy,
      now - parseDurationMs(ago!),
    );
  }
  karmaStore.markReplySent(
    users.Elena,
    policy,
    { warned: true, inCooldown: true, senderName: "Elena" },
    now - parseDurationMs("5m"),
  );
  karmaStore.markReplySent(
    users.Noah,
    policy,
    { warned: true, senderName: "Noah" },
    now - parseDurationMs("20m"),
  );

  // Realistic MCP servers
  const githubDocs = mcpStore.create({
    name: "GitHub Docs",
    url: "https://mcp.github.example/v1",
    authHeaderName: "Authorization",
    authHeaderValue: "Bearer ghp_demoSecretToken9876543210abcd",
    enabled: true,
    timeoutMs: 15_000,
    toolAccessMode: "allowlist",
    toolList: ["search_docs", "get_release_notes"],
  });
  mcpStore.recordDiscoveryResult(githubDocs.id, {
    ok: true,
    tools: [
      {
        name: "search_docs",
        description: "Search GitHub documentation and API guides.",
      },
      {
        name: "get_release_notes",
        description: "Fetch recent release notes for a repository.",
      },
      { name: "list_issues", description: "List open issues in a repository." },
    ],
  });

  const linearWorkspace = mcpStore.create({
    name: "Linear Workspace",
    url: "https://mcp.linear.example/mcp",
    enabled: true,
    timeoutMs: 10_000,
    toolAccessMode: "all",
  });
  mcpStore.recordDiscoveryResult(linearWorkspace.id, {
    ok: false,
    error: "Connection timed out after 10000ms",
  });

  // Realistic pending reminders
  reminderStore.create({
    threadKey: threads.eng.key,
    chatId: threads.eng.chatId,
    createdByUserId: users.Maya,
    createdByName: "Maya",
    message: "Check Q3 deploy metrics with @alex",
    dueAt: now + parseDurationMs("2h"),
  });
  reminderStore.create({
    threadKey: threads.design.key,
    chatId: threads.design.chatId,
    topicId: threads.design.topicId,
    createdByUserId: users.Noah,
    createdByName: "Noah",
    message: "Follow up on design review notes",
    dueAt: now + parseDurationMs("26h"),
  });

  // Realistic proactive trigger log records showcasing live outcomes & badges
  for (const [
    t,
    msgId,
    sender,
    action,
    outcome,
    reason,
    probs,
    lat,
    ago,
    excerpt,
  ] of parseTable(`
eng|501|Maya|reply_world|acted||0.12,0.78,0.18,0.09|41|3m|Does SQLite WAL mode auto-checkpoint during long read transactions, or should we tune wal_autocheckpoint?
design|502|Elena|react|acted|🔥|0.64,0.06,0.04,0.27|33|11m|Just hit zero layout shift across all 12 screens in dark mode!
design|503|Noah|reply_social|vetoed|LLM chose to stay silent|0.34,0.09,0.03,0.56|39|24m|Deploying on a Friday evening with zero coffee left, wish me luck
design|504|Elena|react|cooldown|React cooldown (12m left)|0.58,0.05,0.03,0.19|31|36m|Finally green on CI too!
eng|505|Liam|reply_memory|shadow||0.08,0.22,0.71,0.05|36|52m|Wait, what prompt cache key format did we settle on last week for compacted threads?
ops|506|Maya|silent|silent||0.19,0.04,0.07,0.11|29|95m|Sounds good, moving the ticket to Done.
`)) {
    const info = threads[t as DemoThread];
    const [react, reply_world, reply_memory, reply_social] = probs!
      .split(",")
      .map(Number);
    const act = action as ProactiveAction;
    proactiveStore.record({
      threadKey: info.key,
      chatId: info.chatId,
      topicId: "topicId" in info ? info.topicId : undefined,
      chatTitle: info.chatTitle,
      telegramMessageId: Number(msgId),
      senderId: users[sender as DemoUser],
      senderName: sender!,
      messageExcerpt: excerpt!,
      action: act,
      outcome: outcome as ProactiveTriggerOutcome,
      reason: reason || null,
      probabilities: {
        react: react!,
        reply_world: reply_world!,
        reply_memory: reply_memory!,
        reply_social: reply_social!,
      },
      latencyMs: Number(lat),
      modelVariant: "rumodernbert-base",
      createdAt: now - parseDurationMs(ago!),
    });
  }
}

export async function startDemoAdminServer(options?: {
  host?: string | undefined;
  port?: number | undefined;
  empty?: boolean | undefined;
  loadOpenRouterModels?: OpenRouterModelsLoader | undefined;
  loadOpenRouterDecisionModels?: OpenRouterModelsLoader | undefined;
  loadOpenRouterTranscriptionModels?: OpenRouterModelsLoader | undefined;
  loadOpenRouterModelEndpoints?: OpenRouterModelEndpointsLoader | undefined;
}): Promise<DemoAdminServerHandle> {
  const host = options?.host ?? DEFAULT_DEMO_HOST;
  const port = options?.port ?? DEFAULT_DEMO_PORT;

  let settingsStore: RuntimeSettingsStore | undefined;
  const store = new ChatThreadStore(":memory:", {
    maxContextChars: 120_000,
    getBudgets: () =>
      settingsStore
        ? resolveThreadStoreBudgets(settingsStore.get())
        : { maxContextChars: 120_000 },
  });

  const db = store.getDatabase();
  settingsStore = new RuntimeSettingsStore(db, { maxContextChars: 120_000 });
  const karmaStore = new KarmaStore(db);
  const mcpStore = new McpServerStore(db);
  const reminderStore = new ReminderStore(db);
  const proactiveStore = new ProactiveTriggerStore(db);

  if (!options?.empty) {
    seedDemoData(
      store,
      settingsStore,
      karmaStore,
      mcpStore,
      reminderStore,
      proactiveStore,
    );
  }

  const proactiveTriggerClient: ProactiveTriggerClient | undefined =
    options?.empty
      ? undefined
      : {
          predict: async () => ({
            action: "silent",
            probabilities: {
              react: 0.12,
              reply_world: 0.08,
              reply_memory: 0.05,
              reply_social: 0.1,
            },
            skippedReason: null,
            latencyMs: 38,
            variant: "rumodernbert-base",
          }),
          checkHealth: async () => ({
            configured: true,
            available: true,
            variant: "rumodernbert-base",
            latencyMs: 38,
            error: null,
            defaultThresholds: {
              react: 0.29,
              reply_world: 0.455,
              reply_memory: 0.35,
              reply_social: 0.45,
            },
          }),
        };

  const botInfo: AdminBotInfo = {
    id: 712_345_678,
    username: "vesper_agent_bot",
    firstName: "Vesper Agent",
    canJoinGroups: true,
    canReadAllGroupMessages: true,
    supportsGuestQueries: true,
    guestSettingsWarning: null,
  };

  const demoAgent: Agent = {
    reply: async () => "Demo response",
    summarize: async () =>
      "• Demo episodic summary generated on demand from recent group messages.",
  };

  const server = await createAdminServer({
    host,
    port,
    botToken: DEMO_BOT_TOKEN,
    ownerId: DEMO_OWNER_ID,
    webAppUrl: "https://demo.vesper.local",
    databasePath: "./data/vesper.sqlite",
    store,
    settingsStore,
    karmaStore,
    mcpStore,
    reminderStore,
    proactiveStore,
    proactiveTriggerClient,
    testMcpServer: async (serverId) => {
      const existing = mcpStore.getById(serverId);
      if (!existing) return null;
      const tools =
        existing.cachedTools.length > 0
          ? existing.cachedTools
          : existing.name.toLowerCase().includes("linear")
            ? [
                {
                  name: "search_issues",
                  description: "Search Linear issues by query or team.",
                },
                {
                  name: "get_issue",
                  description: "Fetch full details for a Linear issue by key.",
                },
              ]
            : [
                {
                  name: "search_records",
                  description: `Search resources on ${existing.name}.`,
                },
                {
                  name: "get_status",
                  description: `Check service status for ${existing.name}.`,
                },
              ];
      return mcpStore.recordDiscoveryResult(serverId, { ok: true, tools });
    },
    decisionModelCatalog: createOpenRouterDecisionModelCatalog({
      loader:
        options?.loadOpenRouterDecisionModels ??
        (async () => [...DEMO_OPENROUTER_DECISION_MODELS]),
    }),
    transcriptionModelCatalog: createOpenRouterTranscriptionModelCatalog({
      loader:
        options?.loadOpenRouterTranscriptionModels ??
        (async () => [...DEMO_OPENROUTER_TRANSCRIPTION_MODELS]),
    }),
    agent: demoAgent,
    withThreadLock: createThreadLockRunner(),
    getBotInfo: () => botInfo,
    reapplyGroupSettings: async () => ({ updated: false, bot: botInfo }),
    syncGuestModeSetting: async (enabled: boolean) => {
      const updated = botInfo.supportsGuestQueries !== enabled;
      botInfo.supportsGuestQueries = enabled;
      botInfo.guestSettingsWarning = null;
      return { updated, bot: { ...botInfo } };
    },
    startedAt: Date.now() - (3 * 86_400 + 14 * 3_600 + 22 * 60) * 1000,
    loadOpenRouterModels:
      options?.loadOpenRouterModels ??
      (async () => [...DEMO_OPENROUTER_MODELS]),
    loadOpenRouterModelEndpoints:
      options?.loadOpenRouterModelEndpoints ??
      (async (modelId) => [...(DEMO_OPENROUTER_ENDPOINTS[modelId] ?? [])]),
    demoShimScript: () => buildDemoShimScript(DEMO_BOT_TOKEN, DEMO_OWNER_ID),
  });

  return {
    server,
    store,
    settingsStore,
    karmaStore,
    mcpStore,
    reminderStore,
    proactiveStore,
    async stop() {
      await server.stop();
      store.close();
    },
  };
}

async function main(): Promise<void> {
  const host = Bun.env.DEMO_HOST?.trim() || DEFAULT_DEMO_HOST;
  const rawPort = Bun.env.DEMO_PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_DEMO_PORT;
  const rawEmpty = Bun.env.DEMO_EMPTY?.trim().toLowerCase();
  const empty = rawEmpty === "1" || rawEmpty === "true";

  const handle = await startDemoAdminServer({ host, port, empty });
  const base = handle.server.url;
  console.log(`Vesper Agent Admin Demo running at ${base}`);
  console.log(`  Light:     ${base}/?theme=light`);
  console.log(`  Dark:      ${base}/?theme=dark`);
  console.log(
    `  Deep link: ${base}/?theme=dark&screen=thread-detail&thread=${DEMO_PRIMARY_THREAD_KEY}`,
  );

  const shutdown = (): void => {
    void handle.stop().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.main) {
  await main();
}
