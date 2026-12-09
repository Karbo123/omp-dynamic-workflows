import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "../src/omp-api.js";
import {
  installWorkflowKeywordArming,
  WORKFLOW_ARMED_MESSAGE_TYPE,
} from "../src/workflow-editor.js";

describe("workflows keyword arming", () => {
  test("never rewrites the user text; injects a hidden arming message for the turn", async () => {
    const handlers = new Map<string, ((event: unknown) => unknown)[]>();
    let activeTools = ["read"];
    const pi = {
      registerCommand() {},
      on(event: string, handler: (event: unknown) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      getActiveTools: () => [...activeTools],
      setActiveTools: (names: string[]) => {
        activeTools = [...names];
      },
    } as unknown as ExtensionAPI;

    const state = installWorkflowKeywordArming(pi, undefined, {
      settingsStore: {
        load: () => ({ keywordTriggerEnabled: true }),
        save: () => true,
      },
    });
    expect(state.keywordTriggerEnabled).toBe(true);

    const text = "please run the workflow now";
    const input = handlers.get("input")?.[0];
    expect(input).toBeDefined();
    const inputResult = await input!({
      type: "input",
      source: "interactive",
      text,
    });

    // The visible message is untouched; only the tool set changes here.
    expect(inputResult).toBeUndefined();
    expect(activeTools).toContain("workflow");

    const beforeStart = handlers.get("before_agent_start")?.[0];
    expect(beforeStart).toBeDefined();
    const armed = (await beforeStart!({ type: "before_agent_start" })) as {
      message: { customType: string; content: string; display: boolean };
    };
    expect(armed.message.customType).toBe(WORKFLOW_ARMED_MESSAGE_TYPE);
    expect(armed.message.display).toBe(false);
    expect(armed.message.content).toContain("workflows mode armed");
    expect(armed.message.content).not.toContain(text);

    handlers.get("turn_end")?.[0]?.({});
    expect(activeTools).toEqual(["read"]);
  });
});
