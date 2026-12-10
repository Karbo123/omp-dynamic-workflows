import { describe, expect, test } from "bun:test";
import { compactAgentHistory } from "../src/agent-history.js";

describe("compactAgentHistory", () => {
  test("preserves thinking, toolCallId, structured arguments, and details", () => {
    const entries = compactAgentHistory([
      { role: "user", content: "please edit the file", timestamp: 1 },
      {
        role: "assistant",
        timestamp: 2,
        content: [
          { type: "thinking", thinking: "plan the edit first" },
          { type: "text", text: "working on it" },
          {
            type: "toolCall",
            id: "call-1",
            name: "edit",
            arguments: { path: "src/a.ts", old: "x", new: "y" },
          },
        ],
      },
      {
        role: "toolResult",
        toolName: "edit",
        toolCallId: "call-1",
        isError: false,
        timestamp: 3,
        content: [{ type: "text", text: "applied" }],
        details: {
          diff: "--- a/src/a.ts\n+++ b/src/a.ts",
          filePath: "src/a.ts",
          exitCode: 0,
          totalLines: 2,
          truncated: false,
        },
      },
    ]);

    const thinking = entries.find((entry) => entry.kind === "thinking");
    expect(thinking).toBeDefined();
    expect(thinking?.role).toBe("assistant");
    expect(thinking?.text).toBe("plan the edit first");
    expect(thinking?.timestamp).toBe(2);

    const call = entries.find((entry) => entry.kind === "toolCall");
    expect(call?.toolCallId).toBe("call-1");
    expect(call?.arguments).toEqual({ path: "src/a.ts", old: "x", new: "y" });

    const result = entries.find((entry) => entry.kind === "toolResult");
    expect(result?.toolCallId).toBe("call-1");
    expect(result?.details?.diff).toContain("+++ b/src/a.ts");
    expect(result?.details?.filePath).toBe("src/a.ts");
    expect(result?.details?.exitCode).toBe(0);
    expect(result?.details?.totalLines).toBe(2);
    expect(result?.details?.truncated).toBe(false);
    expect(result?.diff).toContain("+++ b/src/a.ts");
  });

  test("caps long strings inside structured arguments", () => {
    const long = "x".repeat(5000);
    const entries = compactAgentHistory(
      [
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "call-write", name: "write", arguments: { path: "big.txt", content: long } },
          ],
        },
      ],
      { maxTextChars: 10_000, maxTotalChars: 60_000 },
    );
    const call = entries[0];
    expect(call.kind).toBe("toolCall");
    expect(typeof call.arguments?.content).toBe("string");
    expect((call.arguments?.content as string).length).toBeLessThanOrEqual(1200);
    expect(call.arguments?.path).toBe("big.txt");
  });

  test("respects entry and character limits", () => {
    const messages = Array.from({ length: 10 }, (_, index) => ({
      role: "user",
      content: `message ${index} `.repeat(100),
      timestamp: index,
    }));
    const entries = compactAgentHistory(messages, {
      maxEntries: 3,
      maxTextChars: 50,
      maxTotalChars: 120,
    });
    expect(entries.length).toBeLessThanOrEqual(3);
    expect(entries.every((entry) => entry.text.length <= 50)).toBe(true);
    expect(entries.reduce((total, entry) => total + entry.text.length, 0)).toBeLessThanOrEqual(120);
  });

  test("counts structured payloads against the total budget", () => {
    const messages = Array.from({ length: 4 }, (_, index) => ({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: `call-${index}`,
          name: "bash",
          arguments: { command: `echo ${"x".repeat(400)}` },
        },
      ],
    }));
    const entries = compactAgentHistory(messages, { maxEntries: 4, maxTextChars: 200, maxTotalChars: 900 });
    const total =
      entries.reduce((sum, entry) => sum + entry.text.length, 0) +
      entries.reduce((sum, entry) => sum + (entry.arguments ? JSON.stringify(entry.arguments).length : 0), 0);
    expect(total).toBeLessThanOrEqual(900);
  });

  test("parses old records without the new optional fields", () => {
    const entries = compactAgentHistory([
      { role: "assistant", content: [{ type: "text", text: "old answer" }] },
      { role: "toolResult", toolName: "read", content: "old result" },
    ]);
    expect(entries[0].text).toBe("old answer");
    expect(entries[1].toolName).toBe("read");
    expect(entries[1].toolCallId).toBeUndefined();
    expect(entries[1].arguments).toBeUndefined();
    expect(entries[1].details).toBeUndefined();
  });
});
