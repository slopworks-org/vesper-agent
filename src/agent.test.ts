import { describe, expect, test } from "bun:test";
import {
  createAgent,
  DEFAULT_MODEL,
  type ModelCallRequest,
  type ModelClient,
} from "./agent.ts";

describe("createAgent", () => {
  test("calls OpenRouter model with static instructions, cache parameters, and EasyInputMessage array", async () => {
    const requests: ModelCallRequest[] = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "  Привет! Всё отлично.  \n";
          },
        };
      },
    };

    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      client,
    );

    const answer = await agent.reply({
      sessionId: "tg:-1001",
      cacheKey: "tg:-1001:e1",
      botUsername: "vesper_bot",
      messages: [
        { role: "user", content: "Андрей: Привет\nБорис: Прив, @vesper_bot" },
      ],
    });

    expect(answer).toBe("Привет! Всё отлично.");
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.model).toBe(DEFAULT_MODEL);
    expect(req.sessionId).toBe("tg:-1001");
    expect(req.promptCacheKey).toBe("tg:-1001:e1");
    expect(req.cacheControl).toEqual({ type: "ephemeral" });
    expect(req.instructions).toContain("@vesper_bot");
    expect(req.instructions).toContain("Name: text");
    expect(req.instructions).toContain("Never prefix your reply");
    expect(req.input).toEqual([
      {
        type: "message",
        role: "user",
        content: "Андрей: Привет\nБорис: Прив, @vesper_bot",
      },
    ]);
  });

  test("keeps instructions deterministic across turns and maps multi-turn messages", async () => {
    const requests: ModelCallRequest[] = [];
    const client: ModelClient = {
      callModel(request) {
        requests.push(request);
        return {
          async getText() {
            return "42";
          },
        };
      },
    };

    const agent = createAgent(
      { apiKey: "test-key", model: DEFAULT_MODEL },
      client,
    );

    await agent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: [{ role: "user", content: "Alice: First question" }],
    });
    await agent.reply({
      sessionId: "tg:-1002",
      cacheKey: "tg:-1002:e1",
      messages: [
        { role: "user", content: "Alice: First question" },
        { role: "assistant", content: "42" },
        { role: "user", content: "Bob: Second question" },
      ],
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.instructions).toBe(requests[1]!.instructions);
    expect(requests[0]!.instructions).not.toContain("@");
    expect(requests[1]!.input).toEqual([
      { type: "message", role: "user", content: "Alice: First question" },
      { type: "message", role: "assistant", content: "42" },
      { type: "message", role: "user", content: "Bob: Second question" },
    ]);
  });
});
