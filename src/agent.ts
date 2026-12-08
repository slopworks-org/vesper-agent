import { OpenRouter } from "@openrouter/agent";

export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";

export interface Agent {
  ask(prompt: string): Promise<string>;
}

export interface AgentConfig {
  apiKey: string;
  model: string;
}

export interface ModelClient {
  callModel(request: { model: string; input: string }): {
    getText(): Promise<string>;
  };
}

export function createAgent(
  config: AgentConfig,
  client: ModelClient = new OpenRouter({ apiKey: config.apiKey }),
): Agent {
  return {
    async ask(prompt: string): Promise<string> {
      const result = client.callModel({
        model: config.model,
        input: prompt,
      });
      const text = await result.getText();
      return text.trim();
    },
  };
}
