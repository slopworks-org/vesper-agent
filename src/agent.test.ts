import { describe, expect, test } from "bun:test";
import { createAgent, type ModelClient } from "./agent.ts";

describe("createAgent", () => {
  test("calls OpenRouter model with prompt and returns trimmed text", async () => {
    const requests: Array<{ model: string; input: string }> = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "  42 is the answer.  \n";
          },
        };
      },
    };

    const agent = createAgent(
      { apiKey: "test-key", model: "deepseek/deepseek-v4.1-flash" },
      client,
    );

    const answer = await agent.ask("What is the answer?");

    expect(answer).toBe("42 is the answer.");
    expect(requests).toEqual([
      {
        model: "deepseek/deepseek-v4.1-flash",
        input: "What is the answer?",
      },
    ]);
  });

  test("does not retain conversation state across calls", async () => {
    const requests: Array<{ model: string; input: string }> = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return `Reply to: ${request.input}`;
          },
        };
      },
    };

    const agent = createAgent(
      { apiKey: "test-key", model: "deepseek/deepseek-v4.1-flash" },
      client,
    );

    expect(await agent.ask("First question")).toBe("Reply to: First question");
    expect(await agent.ask("Second question")).toBe(
      "Reply to: Second question",
    );
    expect(requests).toEqual([
      { model: "deepseek/deepseek-v4.1-flash", input: "First question" },
      { model: "deepseek/deepseek-v4.1-flash", input: "Second question" },
    ]);
  });
});
