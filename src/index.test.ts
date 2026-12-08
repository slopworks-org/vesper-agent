import { describe, expect, test } from "bun:test";
import { APP_NAME } from "./index.ts";

describe("vesper-agent", () => {
  test("exports application name", () => {
    expect(APP_NAME).toBe("vesper-agent");
  });
});
