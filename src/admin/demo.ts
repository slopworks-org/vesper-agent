import { createHmac } from "node:crypto";
import type { Agent } from "../agent.ts";
import { createThreadLockRunner } from "../bot.ts";
import { DEFAULT_KARMA_POLICY, KarmaStore } from "../karma-store.ts";
import { McpServerStore } from "../mcp-store.ts";
import { ProactiveTriggerStore } from "../proactive-store.ts";
import type { ProactiveTriggerClient } from "../proactive-trigger.ts";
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

export const DEMO_OPENROUTER_MODELS: readonly AdminModelInfo[] = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek: DeepSeek V4.1 Flash",
    contextLength: 128_000,
    supportsImages: false,
    inputModalities: ["text"],
    reasoning: {
      mandatory: false,
      defaultEnabled: true,
      defaultEffort: "high",
      supportedEfforts: ["none", "low", "high", "max"],
    },
  },
  {
    id: "anthropic/claude-sonnet-4.6",
    name: "Anthropic: Claude Sonnet 4.6",
    contextLength: 1_000_000,
    supportsImages: true,
    inputModalities: ["text", "image", "file"],
    reasoning: {
      mandatory: false,
      defaultEnabled: null,
      defaultEffort: "medium",
      supportedEfforts: ["none", "low", "medium", "high", "max"],
    },
  },
  {
    id: "anthropic/claude-opus-4.6",
    name: "Anthropic: Claude Opus 4.6",
    contextLength: 1_000_000,
    supportsImages: true,
    inputModalities: ["text", "image", "file"],
    reasoning: {
      mandatory: false,
      defaultEnabled: false,
      defaultEffort: "high",
      supportedEfforts: ["none", "low", "medium", "high", "max"],
    },
  },
  {
    id: "anthropic/claude-haiku-4.5",
    name: "Anthropic: Claude Haiku 4.5",
    contextLength: 200_000,
    supportsImages: true,
    inputModalities: ["text", "image", "file"],
    reasoning: {
      mandatory: false,
      defaultEnabled: false,
      defaultEffort: "medium",
      supportedEfforts: ["none", "low", "medium", "high"],
    },
  },
  {
    id: "openai/gpt-5.4",
    name: "OpenAI: GPT-5.4",
    contextLength: 400_000,
    supportsImages: true,
    inputModalities: ["text", "image", "file"],
    reasoning: {
      mandatory: false,
      defaultEnabled: false,
      defaultEffort: "medium",
      supportedEfforts: ["none", "low", "medium", "high", "xhigh"],
    },
  },
  {
    id: "openai/gpt-5.4-mini",
    name: "OpenAI: GPT-5.4 Mini",
    contextLength: 400_000,
    supportsImages: true,
    inputModalities: ["text", "image", "file"],
    reasoning: {
      mandatory: false,
      defaultEnabled: false,
      defaultEffort: "medium",
      supportedEfforts: ["none", "low", "medium", "high", "xhigh"],
    },
  },
  {
    id: "google/gemini-3.1-flash-lite",
    name: "Google: Gemini 3.1 Flash Lite",
    contextLength: 1_048_576,
    supportsImages: true,
    inputModalities: ["text", "image", "audio", "video", "file"],
    reasoning: {
      mandatory: false,
      defaultEnabled: false,
      defaultEffort: "low",
      supportedEfforts: ["none", "minimal", "low", "medium", "high"],
    },
  },
  {
    id: "google/gemini-2.5-pro",
    name: "Google: Gemini 2.5 Pro",
    contextLength: 1_048_576,
    supportsImages: true,
    inputModalities: ["text", "image", "audio", "video", "file"],
    reasoning: {
      mandatory: true,
      defaultEnabled: true,
      defaultEffort: "high",
      supportedEfforts: ["low", "medium", "high"],
    },
  },
  {
    id: "google/gemini-2.5-flash",
    name: "Google: Gemini 2.5 Flash",
    contextLength: 1_048_576,
    supportsImages: true,
    inputModalities: ["text", "image", "audio", "video", "file"],
    reasoning: {
      mandatory: false,
      defaultEnabled: true,
      defaultEffort: "medium",
      supportedEfforts: ["none", "minimal", "low", "medium", "high"],
    },
  },
  {
    id: "deepseek/deepseek-r1",
    name: "DeepSeek: DeepSeek R1",
    contextLength: 163_840,
    supportsImages: false,
    inputModalities: ["text"],
    reasoning: {
      mandatory: true,
      defaultEnabled: true,
      defaultEffort: "high",
      supportedEfforts: ["low", "high", "max"],
    },
  },
  {
    id: "x-ai/grok-4",
    name: "xAI: Grok 4",
    contextLength: 256_000,
    supportsImages: true,
    inputModalities: ["text", "image"],
    reasoning: {
      mandatory: true,
      defaultEnabled: true,
      defaultEffort: "high",
      supportedEfforts: null,
    },
  },
  {
    id: "meta-llama/llama-4-maverick",
    name: "Meta: Llama 4 Maverick",
    contextLength: 1_048_576,
    supportsImages: true,
    inputModalities: ["text", "image"],
    reasoning: null,
  },
  {
    id: "qwen/qwen3-235b-a22b",
    name: "Qwen: Qwen3 235B A22B",
    contextLength: 131_072,
    supportsImages: false,
    inputModalities: ["text"],
    reasoning: {
      mandatory: false,
      defaultEnabled: true,
      defaultEffort: "medium",
      supportedEfforts: null,
    },
  },
  {
    id: "mistralai/mistral-medium-3",
    name: "Mistral: Mistral Medium 3",
    contextLength: 131_072,
    supportsImages: true,
    inputModalities: ["text", "image"],
    reasoning: null,
  },
];

export const DEMO_OPENROUTER_DECISION_MODELS: readonly AdminModelInfo[] = [
  {
    id: "google/gemini-decision-2",
    name: "Google: Gemini Decision 2",
    contextLength: 128_000,
    supportsImages: false,
  },
  {
    id: "typesafe/jev-1.16",
    name: "TypeSafe: JEV 1.16",
    contextLength: 64_000,
    supportsImages: false,
  },
  {
    id: "openai/gpt-6-luna-decisions",
    name: "OpenAI: GPT-6 Luna Decisions",
    contextLength: 128_000,
    supportsImages: false,
  },
  {
    id: "perplexity/pplx-decider-flash-v1.3:free",
    name: "Perplexity: Decider Flash v1.3 (Free)",
    contextLength: 64_000,
    supportsImages: false,
  },
  {
    id: "liquid/d1.3",
    name: "Liquid: D1.3",
    contextLength: 32_768,
    supportsImages: false,
  },
];

export const DEMO_OPENROUTER_TRANSCRIPTION_MODELS: readonly AdminModelInfo[] = [
  {
    id: "openai/gpt-4o-mini-transcribe",
    name: "OpenAI: GPT-4o Mini Transcribe",
    contextLength: 16_000,
    supportsImages: false,
    inputModalities: ["audio"],
  },
  {
    id: "mistralai/voxtral-mini-transcribe-3-0",
    name: "Mistral: Voxtral Mini Transcribe 3.0",
    contextLength: 32_000,
    supportsImages: false,
    inputModalities: ["audio"],
  },
  {
    id: "google/gemini-3.5-transcribe",
    name: "Google: Gemini 3.5 Transcribe",
    contextLength: 128_000,
    supportsImages: false,
    inputModalities: ["audio"],
  },
];

export const DEMO_OPENROUTER_ENDPOINTS: Readonly<
  Record<string, readonly AdminModelEndpointInfo[]>
> = {
  "deepseek/deepseek-v4.1-flash": [
    {
      tag: "modelrun/fp8",
      providerName: "ModelRun",
      quantization: "fp8",
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.14,
      completionPricePerMillion: 0.42,
      latencyMsP50: 450,
      throughputTpsP50: 148,
      uptimePercent: 100,
      status: 0,
    },
    {
      tag: "parasail/fast",
      providerName: "Parasail",
      quantization: "fp8",
      serviceTier: "priority",
      contextLength: 1_048_576,
      promptPricePerMillion: 0.45,
      completionPricePerMillion: 1.8,
      latencyMsP50: 550,
      throughputTpsP50: 162,
      uptimePercent: 100,
      status: 0,
    },
    {
      tag: "deepinfra/fp8",
      providerName: "DeepInfra",
      quantization: "fp8",
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.14,
      completionPricePerMillion: 0.42,
      latencyMsP50: 620,
      throughputTpsP50: 112,
      uptimePercent: 99.6,
      status: 0,
    },
    {
      tag: "modelrun/fp4",
      providerName: "ModelRun",
      quantization: "fp4",
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.12,
      completionPricePerMillion: 0.36,
      latencyMsP50: 740,
      throughputTpsP50: 134,
      uptimePercent: 99.8,
      status: 0,
    },
    {
      tag: "particle-ai",
      providerName: "Particle AI",
      quantization: "fp8",
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.15,
      completionPricePerMillion: 0.45,
      latencyMsP50: 4_000,
      throughputTpsP50: 44,
      uptimePercent: 98.2,
      status: 0,
    },
  ],
  "anthropic/claude-sonnet-4.6": [
    {
      tag: "anthropic",
      providerName: "Anthropic",
      quantization: null,
      serviceTier: null,
      contextLength: 1_000_000,
      promptPricePerMillion: 3,
      completionPricePerMillion: 15,
      latencyMsP50: 820,
      throughputTpsP50: 76,
      uptimePercent: 100,
      status: 0,
    },
    {
      tag: "google-vertex/global",
      providerName: "Google",
      quantization: null,
      serviceTier: null,
      contextLength: 1_000_000,
      promptPricePerMillion: 3,
      completionPricePerMillion: 15,
      latencyMsP50: 1_150,
      throughputTpsP50: 68,
      uptimePercent: 99.9,
      status: 0,
    },
    {
      tag: "amazon-bedrock",
      providerName: "Amazon Bedrock",
      quantization: null,
      serviceTier: null,
      contextLength: 1_000_000,
      promptPricePerMillion: 3,
      completionPricePerMillion: 15,
      latencyMsP50: 1_340,
      throughputTpsP50: 62,
      uptimePercent: 99.7,
      status: 0,
    },
  ],
  "google/gemini-2.5-flash": [
    {
      tag: "google-ai-studio",
      providerName: "Google AI Studio",
      quantization: null,
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.15,
      completionPricePerMillion: 0.6,
      latencyMsP50: 380,
      throughputTpsP50: 185,
      uptimePercent: 100,
      status: 0,
    },
    {
      tag: "google-vertex/global",
      providerName: "Google",
      quantization: null,
      serviceTier: null,
      contextLength: 1_048_576,
      promptPricePerMillion: 0.15,
      completionPricePerMillion: 0.6,
      latencyMsP50: 510,
      throughputTpsP50: 164,
      uptimePercent: 99.9,
      status: 0,
    },
  ],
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

  const backButtonHandlers = new Set();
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
        hide() {},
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
    allowedChatIds: [-1002145980112, -1002145980205],
    allowedUserIds: [201_100_001, 201_100_002, 201_100_003],
    proactiveMode: "shadow",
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
    voice?: {
      fileId: string;
      fileUniqueId: string;
      duration: number;
      fileSize?: number;
      mimeType?: string;
      transcriptStatus: "done";
      transcriptText: string;
    };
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
      content: "Maya:",
      minutesAgo: 18,
      voice: {
        fileId: "demo-voice-eng-1",
        fileUniqueId: "u-demo-voice-eng-1",
        duration: 24,
        fileSize: 38_400,
        mimeType: "audio/ogg",
        transcriptStatus: "done",
        transcriptText:
          "Looks super clean! Can we also add a one-tap toggle for group allowlists before we tag the release?",
      },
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
      voices: item.voice
        ? [
            {
              fileId: item.voice.fileId,
              fileUniqueId: item.voice.fileUniqueId,
              duration: item.voice.duration,
              fileSize: item.voice.fileSize,
              mimeType: item.voice.mimeType,
              sourceRole: "primary",
              originTelegramMessageId: 100 + idx,
              transcriptStatus: item.voice.transcriptStatus,
              transcriptText: item.voice.transcriptText,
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
      "Elena: Love how settings autosave immediately instead of needing a Save button.",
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

  // Seed realistic karma states across demo users
  const MINUTE_MS = 60_000;
  const HOUR_MS = 3_600_000;
  const DAY_MS = 86_400_000;
  const policy = DEFAULT_KARMA_POLICY;

  // Sam: blocked on strike 1 (3 offenses + cliff event)
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Sam,
      senderName: "Sam",
      threadKey: hikingKey,
      severity: "moderate",
      category: "insult",
      confidence: 0.86,
      excerpt: "@vesper_agent_bot stop pretending you know anything",
    },
    policy,
    now - 2 * DAY_MS - HOUR_MS,
  );
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Sam,
      senderName: "Sam",
      threadKey: hikingKey,
      severity: "severe",
      category: "harassment",
      confidence: 0.94,
      excerpt: "@vesper_agent_bot you're completely useless",
    },
    policy,
    now - 2 * DAY_MS - 30 * MINUTE_MS,
  );
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Sam,
      senderName: "Sam",
      threadKey: hikingKey,
      severity: "severe",
      category: "harassment",
      confidence: 0.97,
      excerpt: "@vesper_agent_bot shut up nobody asked you",
    },
    policy,
    now - DAY_MS,
  );

  // Elena: cooldown (~11.4)
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Elena,
      senderName: "Elena",
      threadKey: designKey,
      severity: "moderate",
      category: "provocation",
      confidence: 0.82,
      excerpt: "@vesper_agent_bot nice hallucination again",
    },
    policy,
    now - 4 * HOUR_MS,
  );
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Elena,
      senderName: "Elena",
      threadKey: designKey,
      severity: "moderate",
      category: "insult",
      confidence: 0.89,
      excerpt: "@vesper_agent_bot why are you so dense",
    },
    policy,
    now - 2 * HOUR_MS,
  );
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Elena,
      senderName: "Elena",
      threadKey: designKey,
      severity: "severe",
      category: "harassment",
      confidence: 0.95,
      excerpt: "@vesper_agent_bot quit wasting everyone's time",
    },
    policy,
    now - 35 * MINUTE_MS,
  );
  karmaStore.markReplySent(
    demoUserIds.Elena,
    policy,
    { warned: true, inCooldown: true, senderName: "Elena" },
    now - 5 * MINUTE_MS,
  );

  // Noah: warning (~26)
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Noah,
      senderName: "Noah",
      threadKey: engKey,
      severity: "moderate",
      category: "provocation",
      confidence: 0.81,
      excerpt: "@vesper_agent_bot that answer makes zero sense",
    },
    policy,
    now - 6 * HOUR_MS,
  );
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Noah,
      senderName: "Noah",
      threadKey: engKey,
      severity: "severe",
      category: "insult",
      confidence: 0.9,
      excerpt: "@vesper_agent_bot stop giving garbage replies",
    },
    policy,
    now - 3 * HOUR_MS,
  );
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Noah,
      senderName: "Noah",
      threadKey: engKey,
      severity: "mild",
      category: "insult",
      confidence: 0.79,
      excerpt: "@vesper_agent_bot lazy response",
    },
    policy,
    now - 45 * MINUTE_MS,
  );
  karmaStore.markReplySent(
    demoUserIds.Noah,
    policy,
    { warned: true, senderName: "Noah" },
    now - 20 * MINUTE_MS,
  );

  // Liam: normal after older mild offense recovered to 96
  karmaStore.recordOffense(
    {
      userId: demoUserIds.Liam,
      senderName: "Liam",
      threadKey: engKey,
      severity: "mild",
      category: "provocation",
      confidence: 0.78,
      excerpt: "@vesper_agent_bot try reading the thread first",
    },
    policy,
    now - 4 * DAY_MS,
  );

  // Seed realistic MCP servers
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
      {
        name: "list_issues",
        description: "List open issues in a repository.",
      },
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

  // Seed realistic pending reminders
  reminderStore.create({
    threadKey: engKey,
    chatId: -1002145980112,
    createdByUserId: demoUserIds.Maya,
    createdByName: "Maya",
    message: "Check Q3 deploy metrics with @alex",
    dueAt: now + 2 * HOUR_MS,
  });
  reminderStore.create({
    threadKey: designKey,
    chatId: -1002145980205,
    topicId: 17,
    createdByUserId: demoUserIds.Noah,
    createdByName: "Noah",
    message: "Follow up on design review notes",
    dueAt: now + 26 * HOUR_MS,
  });

  // Seed realistic proactive trigger log records across all 5 actions
  proactiveStore.record({
    threadKey: engKey,
    chatId: -1002145980112,
    chatTitle: "Core Engineering",
    telegramMessageId: 501,
    senderId: demoUserIds.Maya,
    senderName: "Maya",
    messageExcerpt:
      "Does SQLite WAL mode auto-checkpoint during long read transactions, or should we tune wal_autocheckpoint?",
    action: "reply_world",
    outcome: "shadow",
    probabilities: {
      react: 0.12,
      reply_world: 0.78,
      reply_memory: 0.18,
      reply_social: 0.09,
    },
    latencyMs: 41,
    modelVariant: "rumodernbert-base",
    createdAt: now - 3 * MINUTE_MS,
  });
  proactiveStore.record({
    threadKey: engKey,
    chatId: -1002145980112,
    chatTitle: "Core Engineering",
    telegramMessageId: 502,
    senderId: demoUserIds.Liam,
    senderName: "Liam",
    messageExcerpt:
      "Wait, what prompt cache key format did we settle on last week for compacted threads?",
    action: "reply_memory",
    outcome: "shadow",
    probabilities: {
      react: 0.08,
      reply_world: 0.22,
      reply_memory: 0.71,
      reply_social: 0.05,
    },
    latencyMs: 36,
    modelVariant: "rumodernbert-base",
    createdAt: now - 14 * MINUTE_MS,
  });
  proactiveStore.record({
    threadKey: designKey,
    chatId: -1002145980205,
    topicId: 17,
    chatTitle: "Product & Design",
    telegramMessageId: 503,
    senderId: demoUserIds.Elena,
    senderName: "Elena",
    messageExcerpt:
      "Just hit zero layout shift across all 12 screens in dark mode!",
    action: "react",
    outcome: "shadow",
    probabilities: {
      react: 0.64,
      reply_world: 0.06,
      reply_memory: 0.04,
      reply_social: 0.27,
    },
    latencyMs: 33,
    modelVariant: "rumodernbert-base",
    createdAt: now - 28 * MINUTE_MS,
  });
  proactiveStore.record({
    threadKey: designKey,
    chatId: -1002145980205,
    topicId: 17,
    chatTitle: "Product & Design",
    telegramMessageId: 504,
    senderId: demoUserIds.Noah,
    senderName: "Noah",
    messageExcerpt:
      "Deploying on a Friday evening with zero coffee left, wish me luck",
    action: "reply_social",
    outcome: "shadow",
    probabilities: {
      react: 0.34,
      reply_world: 0.09,
      reply_memory: 0.03,
      reply_social: 0.56,
    },
    latencyMs: 39,
    modelVariant: "rumodernbert-base",
    createdAt: now - 52 * MINUTE_MS,
  });
  proactiveStore.record({
    threadKey: opsKey,
    chatId: -1002145980112,
    topicId: 88,
    chatTitle: "Core Engineering",
    telegramMessageId: 505,
    senderId: demoUserIds.Maya,
    senderName: "Maya",
    messageExcerpt: "Sounds good, moving the ticket to Done.",
    action: "silent",
    outcome: "silent",
    probabilities: {
      react: 0.19,
      reply_world: 0.04,
      reply_memory: 0.07,
      reply_social: 0.11,
    },
    latencyMs: 29,
    modelVariant: "rumodernbert-base",
    createdAt: now - 95 * MINUTE_MS,
  });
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

  settingsStore = new RuntimeSettingsStore(store.getDatabase(), {
    maxContextChars: 120_000,
  });
  const karmaStore = new KarmaStore(store.getDatabase());
  const mcpStore = new McpServerStore(store.getDatabase());
  const reminderStore = new ReminderStore(store.getDatabase());
  const proactiveStore = new ProactiveTriggerStore(store.getDatabase());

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
          async predict() {
            return {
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
            };
          },
          async checkHealth() {
            return {
              configured: true,
              available: true,
              variant: "rumodernbert-base",
              latencyMs: 38,
              error: null,
            };
          },
        };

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

  const decisionModelCatalog = createOpenRouterDecisionModelCatalog({
    loader:
      options?.loadOpenRouterDecisionModels ??
      (async () => [...DEMO_OPENROUTER_DECISION_MODELS]),
  });
  const transcriptionModelCatalog = createOpenRouterTranscriptionModelCatalog({
    loader:
      options?.loadOpenRouterTranscriptionModels ??
      (async () => [...DEMO_OPENROUTER_TRANSCRIPTION_MODELS]),
  });

  const server = await createAdminServer({
    host,
    port,
    botToken: DEMO_BOT_TOKEN,
    ownerId: DEMO_OWNER_ID,
    webAppUrl: `https://demo.vesper.local`,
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
      if (!existing) {
        return null;
      }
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
      return mcpStore.recordDiscoveryResult(serverId, {
        ok: true,
        tools,
      });
    },
    decisionModelCatalog,
    transcriptionModelCatalog,
    agent: demoAgent,
    withThreadLock: createThreadLockRunner(),
    getBotInfo: () => botInfo,
    reapplyGroupSettings: async () => ({ updated: false, bot: botInfo }),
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
