import { createHmac } from "node:crypto";
import type { Agent } from "../agent.ts";
import { createThreadLockRunner } from "../bot.ts";
import { ChatThreadStore } from "../thread-store.ts";
import type { OpenRouterModelsLoader } from "./openrouter-models.ts";
import { type AdminServerHandle, createAdminServer } from "./server.ts";
import {
  resolveThreadStoreBudgets,
  RuntimeSettingsStore,
} from "./settings-store.ts";
import type { AdminBotInfo, AdminModelInfo } from "./types.ts";

const DEMO_BOT_TOKEN = "000000:VESPER_DEMO_TOKEN";
const DEMO_OWNER_ID = 100_424_242;
export const DEMO_PRIMARY_THREAD_KEY = "-1002145980112";

export const DEMO_OPENROUTER_MODELS: readonly AdminModelInfo[] = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek: DeepSeek V4.1 Flash",
    contextLength: 128_000,
    supportsImages: false,
  },
  {
    id: "anthropic/claude-sonnet-4.6",
    name: "Anthropic: Claude Sonnet 4.6",
    contextLength: 1_000_000,
    supportsImages: true,
  },
  {
    id: "anthropic/claude-opus-4.6",
    name: "Anthropic: Claude Opus 4.6",
    contextLength: 1_000_000,
    supportsImages: true,
  },
  {
    id: "anthropic/claude-haiku-4.5",
    name: "Anthropic: Claude Haiku 4.5",
    contextLength: 200_000,
    supportsImages: true,
  },
  {
    id: "openai/gpt-5.4",
    name: "OpenAI: GPT-5.4",
    contextLength: 400_000,
    supportsImages: true,
  },
  {
    id: "openai/gpt-5.4-mini",
    name: "OpenAI: GPT-5.4 Mini",
    contextLength: 400_000,
    supportsImages: true,
  },
  {
    id: "google/gemini-2.5-pro",
    name: "Google: Gemini 2.5 Pro",
    contextLength: 1_048_576,
    supportsImages: true,
  },
  {
    id: "google/gemini-2.5-flash",
    name: "Google: Gemini 2.5 Flash",
    contextLength: 1_048_576,
    supportsImages: true,
  },
  {
    id: "deepseek/deepseek-r1",
    name: "DeepSeek: DeepSeek R1",
    contextLength: 163_840,
    supportsImages: false,
  },
  {
    id: "x-ai/grok-4",
    name: "xAI: Grok 4",
    contextLength: 256_000,
    supportsImages: true,
  },
  {
    id: "meta-llama/llama-4-maverick",
    name: "Meta: Llama 4 Maverick",
    contextLength: 1_048_576,
    supportsImages: true,
  },
  {
    id: "qwen/qwen3-235b-a22b",
    name: "Qwen: Qwen3 235B A22B",
    contextLength: 131_072,
    supportsImages: false,
  },
  {
    id: "mistralai/mistral-medium-3",
    name: "Mistral: Mistral Medium 3",
    contextLength: 131_072,
    supportsImages: true,
  },
];

const DEFAULT_DEMO_HOST = "127.0.0.1";
const DEFAULT_DEMO_PORT = 8788;

export interface DemoAdminServerHandle {
  server: AdminServerHandle;
  store: ChatThreadStore;
  settingsStore: RuntimeSettingsStore;
  stop: () => Promise<void>;
}

function signDemoInitData(botToken: string, ownerId: number): string {
  const authDate = String(Math.floor(Date.now() / 1000));
  const user = JSON.stringify({
    id: ownerId,
    first_name: "Alex",
    last_name: "Owner",
    username: "alex_owner",
    language_code: "en",
  });
  const params: Record<string, string> = {
    auth_date: authDate,
    query_id: "AADemoQueryId000000000001",
    user,
  };
  const entries = Object.entries(params).toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret)
    .update(dataCheckString)
    .digest("hex");

  const search = new URLSearchParams(params);
  search.set("hash", hash);
  return search.toString();
}

/**
 * Generates a browser-side Telegram WebApp shim for local demo preview & screenshots.
 * Supports `?theme=light|dark`.
 */
function buildDemoShimScript(botToken: string, ownerId: number): string {
  const signedInitData = signDemoInitData(botToken, ownerId);

  return `(() => {
  const params = new URLSearchParams(window.location.search);
  const colorScheme = params.get("theme") === "dark" ? "dark" : "light";

  const PALETTES = {
    light: {
      bg_color: "#ffffff",
      secondary_bg_color: "#efeff4",
      section_bg_color: "#ffffff",
      header_bg_color: "#efeff4",
      bottom_bar_bg_color: "#efeff4",
      text_color: "#000000",
      hint_color: "#8e8e93",
      subtitle_text_color: "#8e8e93",
      section_header_text_color: "#6d6d72",
      link_color: "#007aff",
      accent_text_color: "#007aff",
      button_color: "#007aff",
      button_text_color: "#ffffff",
      destructive_text_color: "#ff3b30",
      section_separator_color: "#c8c7cc",
    },
    dark: {
      bg_color: "#1c1c1e",
      secondary_bg_color: "#000000",
      section_bg_color: "#1c1c1e",
      header_bg_color: "#000000",
      bottom_bar_bg_color: "#000000",
      text_color: "#ffffff",
      hint_color: "#8e8e93",
      subtitle_text_color: "#98989f",
      section_header_text_color: "#8e8e93",
      link_color: "#0a84ff",
      accent_text_color: "#0a84ff",
      button_color: "#0a84ff",
      button_text_color: "#ffffff",
      destructive_text_color: "#ff453a",
      section_separator_color: "#38383a",
    },
  };

  const themeParams = PALETTES[colorScheme];
  const rootStyle = document.documentElement.style;
  for (const [key, value] of Object.entries(themeParams)) {
    rootStyle.setProperty("--tg-theme-" + key.replace(/_/g, "-"), value);
  }
  rootStyle.setProperty("--tg-viewport-stable-height", "100dvh");

  const mainButtonHandlers = new Set();
  const backButtonHandlers = new Set();
  let demoMainBtnEl = null;
  let demoBackBarEl = null;

  const syncDemoBackBar = (visible) => {
    if (!visible) {
      if (demoBackBarEl) {
        demoBackBarEl.remove();
        demoBackBarEl = null;
      }
      rootStyle.setProperty("--tg-content-safe-area-inset-top", "0px");
      return;
    }
    if (!demoBackBarEl) {
      demoBackBarEl = document.createElement("div");
      demoBackBarEl.style.cssText =
        "position:fixed;top:0;left:0;right:0;height:44px;display:flex;align-items:center;padding:0 12px;z-index:95;background:var(--header-bg);border-bottom:0.5px solid var(--separator);";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "‹ Back";
      btn.style.cssText =
        "border:0;background:transparent;color:var(--accent);font:inherit;font-size:17px;font-weight:500;padding:6px 8px;cursor:pointer;";
      btn.addEventListener("click", () => {
        for (const fn of backButtonHandlers) fn();
      });
      demoBackBarEl.appendChild(btn);
      document.body.appendChild(demoBackBarEl);
    }
    rootStyle.setProperty("--tg-content-safe-area-inset-top", "44px");
  };

  const syncDemoMainBtn = (state) => {
    if (!state.isVisible) {
      if (demoMainBtnEl) {
        demoMainBtnEl.remove();
        demoMainBtnEl = null;
      }
      return;
    }
    if (!demoMainBtnEl) {
      demoMainBtnEl = document.createElement("button");
      demoMainBtnEl.type = "button";
      demoMainBtnEl.className = "tg-fallback-save";
      demoMainBtnEl.addEventListener("click", () => {
        if (!demoMainBtnEl.disabled) {
          for (const fn of mainButtonHandlers) fn();
        }
      });
      document.body.appendChild(demoMainBtnEl);
    }
    demoMainBtnEl.textContent = state.loading ? "Saving…" : state.text;
    demoMainBtnEl.disabled = !state.isActive || state.loading;
    if (state.color) demoMainBtnEl.style.background = state.color;
    if (state.textColor) demoMainBtnEl.style.color = state.textColor;
  };

  const mainState = {
    text: "Save Changes",
    isVisible: false,
    isActive: true,
    loading: false,
    color: themeParams.button_color,
    textColor: themeParams.button_text_color,
  };

  window.Telegram = {
    WebApp: {
      initData: ${JSON.stringify(signedInitData)},
      version: "8.0",
      colorScheme,
      themeParams,
      ready() {},
      expand() {},
      isVersionAtLeast() { return true; },
      setHeaderColor() {},
      setBackgroundColor() {},
      setBottomBarColor() {},
      enableClosingConfirmation() {},
      disableClosingConfirmation() {},
      disableVerticalSwipes() {},
      onEvent() {},
      offEvent() {},
      showPopup(p, cb) {
        const ok = window.confirm((p.title ? p.title + "\\n\\n" : "") + p.message);
        cb && cb(ok ? "confirm" : "cancel");
      },
      showConfirm(msg, cb) {
        cb && cb(window.confirm(msg));
      },
      showAlert(msg, cb) {
        window.alert(msg);
        cb && cb();
      },
      HapticFeedback: {
        impactOccurred() {},
        notificationOccurred() {},
        selectionChanged() {},
      },
      MainButton: {
        get text() { return mainState.text; },
        set text(v) { mainState.text = v; syncDemoMainBtn(mainState); },
        get isVisible() { return mainState.isVisible; },
        get isActive() { return mainState.isActive; },
        show() { mainState.isVisible = true; syncDemoMainBtn(mainState); },
        hide() { mainState.isVisible = false; syncDemoMainBtn(mainState); },
        enable() { mainState.isActive = true; syncDemoMainBtn(mainState); },
        disable() { mainState.isActive = false; syncDemoMainBtn(mainState); },
        showProgress() { mainState.loading = true; syncDemoMainBtn(mainState); },
        hideProgress() { mainState.loading = false; syncDemoMainBtn(mainState); },
        setParams(p) {
          if (p.text !== undefined) mainState.text = p.text;
          if (p.is_visible !== undefined) mainState.isVisible = p.is_visible;
          if (p.is_active !== undefined) mainState.isActive = p.is_active;
          if (p.color !== undefined) mainState.color = p.color;
          if (p.text_color !== undefined) mainState.textColor = p.text_color;
          syncDemoMainBtn(mainState);
        },
        onClick(fn) { mainButtonHandlers.add(fn); },
        offClick(fn) { mainButtonHandlers.delete(fn); },
      },
      BackButton: {
        isVisible: false,
        show() { this.isVisible = true; syncDemoBackBar(true); },
        hide() { this.isVisible = false; syncDemoBackBar(false); },
        onClick(fn) { backButtonHandlers.add(fn); },
        offClick(fn) { backButtonHandlers.delete(fn); },
      },
    },
  };
})();`;
}

function seedDemoData(
  store: ChatThreadStore,
  settingsStore: RuntimeSettingsStore,
  now = Date.now(),
): void {
  settingsStore.update({
    model: "deepseek/deepseek-v4.1-flash",
    customInstructions:
      "Keep replies crisp, direct, and grounded in what the group actually discussed. Use concise bullet points when summarizing action items.",
    allowedChatIds: [-1002145980112, -1002145980205],
    allowedUserIds: [201_100_001, 201_100_002, 201_100_003],
  });

  const demoUserIds = {
    Maya: 201_100_001,
    Liam: 201_100_002,
    Noah: 201_100_003,
    Elena: 201_100_004,
    Sam: 201_100_005,
  };

  // 1. Core Engineering (active thread with compacted Tier 2 archive + Tier 1 episode + recent messages & images)
  const engKey = DEMO_PRIMARY_THREAD_KEY;
  const engMessages: Array<{
    kind: "message" | "assistant";
    role: "user" | "assistant";
    senderId?: number;
    senderName?: string;
    content: string;
    minutesAgo: number;
    hasPhoto?: boolean;
  }> = [
    {
      kind: "message",
      role: "user",
      senderId: demoUserIds.Maya,
      senderName: "Maya",
      content:
        "Maya: We migrated the staging bot to SQLite WAL mode and p99 latency dropped under 12ms.",
      minutesAgo: 260,
    },
    {
      kind: "message",
      role: "user",
      senderId: demoUserIds.Liam,
      senderName: "Liam",
      content:
        "Liam: Nice! Let's keep prompt cache keys tied to thread epochs so OpenRouter hits cache on every turn.",
      minutesAgo: 245,
    },
    {
      kind: "assistant",
      role: "assistant",
      content:
        "Agreed — keeping `tg:<threadKey>:e<epoch>` stable until compaction maximizes cache reuse.",
      minutesAgo: 244,
    },
    {
      kind: "message",
      role: "user",
      senderId: demoUserIds.Noah,
      senderName: "Noah",
      content:
        "Noah: [photo] Here is the Telegram Mini App layout on iOS dark mode — spacing matches native Settings.",
      minutesAgo: 42,
      hasPhoto: true,
    },
    {
      kind: "message",
      role: "user",
      senderId: demoUserIds.Maya,
      senderName: "Maya",
      content:
        "Maya: Looks super clean. Can we also add a one-tap toggle for group allowlists?",
      minutesAgo: 18,
    },
    {
      kind: "message",
      role: "user",
      senderId: demoUserIds.Liam,
      senderName: "Liam",
      content:
        "Liam: @vesper_agent_bot summarize what's left before we tag v0.2.0.",
      minutesAgo: 5,
    },
    {
      kind: "assistant",
      role: "assistant",
      content:
        "Remaining for v0.2.0:\n• Finish allowlist toggles for known groups\n• Verify iOS/Android light & dark themes\n• Run live E2E smoke test before tagging",
      minutesAgo: 4,
    },
  ];

  const engSeqs: number[] = [];
  for (const [idx, item] of engMessages.entries()) {
    const res = store.appendEvent({
      threadKey: engKey,
      kind: item.kind,
      role: item.role,
      content: item.content,
      telegramMessageId: 100 + idx,
      senderId: item.senderId,
      senderName: item.senderName,
      chatTitle: "Core Engineering",
      createdAt: now - item.minutesAgo * 60_000,
      attachments: item.hasPhoto
        ? [
            {
              kind: "photo",
              fileId: `demo-photo-eng-${idx}`,
              fileUniqueId: `u-demo-eng-${idx}`,
              mimeType: "image/jpeg",
              width: 1170,
              height: 2532,
              fileSize: 214_800,
            },
          ]
        : undefined,
    });
    if (res.seq !== null) {
      engSeqs.push(res.seq);
    }
  }

  // Commit realistic Tier 2 archive + Tier 1 episode for Core Engineering
  if (engSeqs.length >= 4) {
    store.commitCompaction({
      threadKey: engKey,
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

  // 2. Product & Design (forum topic #17)
  const designKey = "-1002145980205:17";
  store.appendEvent({
    threadKey: designKey,
    kind: "message",
    role: "user",
    content:
      "Noah: [photo] Comparing iOS inset grouped sections vs Android full-width sections.",
    telegramMessageId: 201,
    senderId: demoUserIds.Noah,
    senderName: "Noah",
    chatTitle: "Product & Design",
    createdAt: now - 55 * 60_000,
    attachments: [
      {
        kind: "photo",
        fileId: "demo-photo-design-1",
        fileUniqueId: "u-demo-design-1",
        mimeType: "image/png",
        width: 1280,
        height: 960,
        fileSize: 185_200,
      },
    ],
  });
  store.appendEvent({
    threadKey: designKey,
    kind: "message",
    role: "user",
    content:
      "Elena: Love using Telegram's native MainButton instead of a web Save button.",
    telegramMessageId: 202,
    senderId: demoUserIds.Elena,
    senderName: "Elena",
    chatTitle: "Product & Design",
    createdAt: now - 31 * 60_000,
  });

  // 3. Release Ops (forum topic #88 in Core Engineering supergroup)
  const opsKey = "-1002145980112:88";
  store.appendEvent({
    threadKey: opsKey,
    kind: "message",
    role: "user",
    content: "Maya: Staging deploy #412 is green, all 103 unit tests passed.",
    telegramMessageId: 301,
    senderId: demoUserIds.Maya,
    senderName: "Maya",
    chatTitle: "Core Engineering",
    createdAt: now - 3 * 3_600_000,
  });

  // 4. Weekend Hiking Crew (not in allowedChatIds -> shows "Blocked" pill in UI)
  const hikingKey = "-1002145980399";
  store.appendEvent({
    threadKey: hikingKey,
    kind: "message",
    role: "user",
    content: "Sam: Trailhead meetup is 7:30 AM Saturday, bring layers!",
    telegramMessageId: 401,
    senderId: demoUserIds.Sam,
    senderName: "Sam",
    chatTitle: "Weekend Hiking Crew",
    createdAt: now - 26 * 3_600_000,
  });
}

export async function startDemoAdminServer(options?: {
  host?: string | undefined;
  port?: number | undefined;
  empty?: boolean | undefined;
  loadOpenRouterModels?: OpenRouterModelsLoader | undefined;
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

  settingsStore = new RuntimeSettingsStore(store.getDatabase(), {
    maxContextChars: 120_000,
  });

  if (!options?.empty) {
    seedDemoData(store, settingsStore);
  }

  const botInfo: AdminBotInfo = {
    id: 712_345_678,
    username: "vesper_agent_bot",
    firstName: "Vesper Agent",
    canJoinGroups: true,
    canReadAllGroupMessages: true,
  };

  const demoAgent: Agent = {
    async reply() {
      return "Demo response";
    },
    async summarize() {
      return "• Demo episodic summary generated on demand from recent group messages.";
    },
  };

  const server = await createAdminServer({
    host,
    port,
    botToken: DEMO_BOT_TOKEN,
    ownerId: DEMO_OWNER_ID,
    webAppUrl: `https://demo.vesper.local`,
    databasePath: "./data/vesper.sqlite",
    store,
    settingsStore,
    agent: demoAgent,
    withThreadLock: createThreadLockRunner(),
    getBotInfo: () => botInfo,
    reapplyGroupSettings: async () => ({ updated: false, bot: botInfo }),
    startedAt: Date.now() - (3 * 86_400 + 14 * 3_600 + 22 * 60) * 1000,
    loadOpenRouterModels:
      options?.loadOpenRouterModels ??
      (async () => [...DEMO_OPENROUTER_MODELS]),
    demoShimScript: () => buildDemoShimScript(DEMO_BOT_TOKEN, DEMO_OWNER_ID),
  });

  return {
    server,
    store,
    settingsStore,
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
    void handle.stop().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.main) {
  await main();
}
