import { type EasyInputMessage, OpenRouter } from "@openrouter/agent";

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";

interface AgentMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AgentReplyRequest {
  sessionId: string;
  cacheKey: string;
  messages: AgentMessage[];
  botUsername?: string | undefined;
}

export interface Agent {
  reply(request: AgentReplyRequest): Promise<string>;
}

export interface AgentConfig {
  apiKey: string;
  model: string;
}

type AgentInputMessage =
  | (EasyInputMessage & { role: "user" })
  | (EasyInputMessage & { role: "assistant" });

export interface ModelCallRequest {
  model: string;
  instructions: string;
  input: AgentInputMessage[];
  sessionId: string;
  promptCacheKey: string;
  cacheControl: { type: "ephemeral" };
}

export interface ModelClient {
  callModel(request: ModelCallRequest): {
    getText(): Promise<string>;
  };
}

function buildInstructions(botUsername?: string): string {
  const identity = botUsername
    ? `You are @${botUsername}, a participant in a Telegram group chat.`
    : "You are a participant in a Telegram group chat.";

  return [
    identity,
    "User messages are formatted as `Name: text`, optionally with `(reply to ...)` or `(edited)`.",
    "Respond naturally and concisely in the same language as the conversation using prior context.",
    "Never prefix your reply with your own name, username, or labels like `Bot:`.",
  ].join(" ");
}

export function createAgent(
  config: AgentConfig,
  client: ModelClient = new OpenRouter({ apiKey: config.apiKey }),
): Agent {
  return {
    async reply(request: AgentReplyRequest): Promise<string> {
      const input: AgentInputMessage[] = request.messages.map((message) => ({
        type: "message",
        role: message.role,
        content: message.content,
      }));

      const result = client.callModel({
        model: config.model,
        instructions: buildInstructions(request.botUsername),
        input,
        sessionId: request.sessionId,
        promptCacheKey: request.cacheKey,
        cacheControl: { type: "ephemeral" },
      });

      const text = await result.getText();
      return text.trim();
    },
  };
}
