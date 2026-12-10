import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "../src/omp-api.js";
import { loadWorkflowSettings, saveWorkflowSettings, type WorkflowSettings } from "../src/workflow-settings.js";
import {
  classifySemanticWorkflowIntent,
  matchesKeywordTriggers,
  scoreHeuristicWorkflowIntent,
} from "../src/workflow-trigger.js";
import {
  installWorkflowKeywordArming,
  registerWorkflowTriggerCommand,
  WORKFLOW_ARMED_MESSAGE_TYPE,
  type WorkflowModeState,
} from "../src/workflow-editor.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempSettingsPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "omp-workflow-settings-"));
  tempDirs.push(dir);
  return join(dir, "settings.json");
}

function fakeModel(provider = "test", id = "fast-model") {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4096,
  };
}

function fakeRegistry(model = fakeModel()) {
  return {
    getAll: () => [model],
    getAvailable: () => [model],
    getApiKey: async () => "test-key",
  };
}

interface FakePi {
  pi: ExtensionAPI;
  handlers: Map<string, ((event: unknown) => unknown)[]>;
  activeTools: () => string[];
}

function fakePi(): FakePi {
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
    sendMessage() {},
  } as unknown as ExtensionAPI;
  return { pi, handlers, activeTools: () => [...activeTools] };
}

describe("keyword trigger matching", () => {
  test("matches whole words, the default plural, and every configured word", () => {
    expect(matchesKeywordTriggers("please run the workflow now", ["workflow"])).toBe("workflow");
    expect(matchesKeywordTriggers("run all workflows", ["workflow"])).toBe("workflow");
    expect(matchesKeywordTriggers("please audit this repo", ["workflow", "audit"])).toBe("audit");
    expect(matchesKeywordTriggers("Workflow", ["workflow"])).toBe("workflow");
  });

  test("does not match slash commands, paths, or identifier fragments", () => {
    expect(matchesKeywordTriggers("/workflows run audit", ["workflow"])).toBeNull();
    expect(matchesKeywordTriggers("open ~/dev/workflows/settings.json", ["workflow"])).toBeNull();
    expect(matchesKeywordTriggers("my-workflow-helper", ["workflow"])).toBeNull();
    expect(matchesKeywordTriggers("workflow_runner", ["workflow"])).toBeNull();
    expect(matchesKeywordTriggers("auditing the repo", ["audit"])).toBeNull();
  });
});

describe("heuristic workflow intent", () => {
  test("matches multi-goal English and Chinese requests", () => {
    const english = scoreHeuristicWorkflowIntent(
      "Please audit the entire repository, then refactor the auth module and add regression tests for each package.",
    );
    expect(english.matched).toBe(true);
    expect(english.reasons).toContain("signal:audit");
    expect(english.reasons).toContain("signal:refactor");
    expect(english.score).toBeGreaterThan(0);

    const chinese = scoreHeuristicWorkflowIntent(
      "请对比这三个方案的优缺点，然后分别给出重构建议和分阶段实施计划。",
    );
    expect(chinese.matched).toBe(true);
    expect(chinese.reasons).toContain("signal:comparison");
  });

  test("matches a numbered multi-stage checklist even without feature words", () => {
    const result = scoreHeuristicWorkflowIntent(
      "1. inspect the API\n2. fix the failing cases\n3. write the report",
    );
    expect(result.matched).toBe(true);
    expect(result.reasons).toContain("structure:list");
  });

  test("rejects greetings, slash commands, tiny questions, and simple asks", () => {
    expect(scoreHeuristicWorkflowIntent("hello there").matched).toBe(false);
    expect(scoreHeuristicWorkflowIntent("/workflows run the full audit").matched).toBe(false);
    expect(scoreHeuristicWorkflowIntent("What does this function do?").matched).toBe(false);
    expect(
      scoreHeuristicWorkflowIntent("How do I rename a variable in TypeScript?").matched,
    ).toBe(false);
    expect(
      scoreHeuristicWorkflowIntent("Please fix the typo in the foo.ts file.").matched,
    ).toBe(false);
  });
});

describe("semantic workflow classifier", () => {
  const prompt = "Please audit the whole repository and then refactor the auth module and add tests.";

  test("arms when the fast model returns workflow=true above threshold", async () => {
    let calls = 0;
    const result = await classifySemanticWorkflowIntent(prompt, {
      settings: { model: "test/fast-model", threshold: 0.6, timeoutMs: 1000 },
      modelRegistry: fakeRegistry(),
      complete: async () => {
        calls += 1;
        return '{"workflow":true,"confidence":0.92,"reason":"multi-step refactor"}';
      },
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ shouldArm: true, confidence: 0.92, reason: "multi-step refactor" });
  });

  test("does not arm when the fast model returns workflow=false", async () => {
    const result = await classifySemanticWorkflowIntent(prompt, {
      settings: { model: "test/fast-model", threshold: 0.6, timeoutMs: 1000 },
      modelRegistry: fakeRegistry(),
      complete: async () => '{"workflow":false,"confidence":0.9,"reason":"single question"}',
    });
    expect(result.shouldArm).toBe(false);
    expect(result.confidence).toBe(0.9);
    expect(result.reason).toBe("single question");
  });

  test("degrades to fallback when the model call times out", async () => {
    const started = Date.now();
    const result = await classifySemanticWorkflowIntent(prompt, {
      settings: { model: "test/fast-model", threshold: 0.6, timeoutMs: 500 },
      modelRegistry: fakeRegistry(),
      complete: (request) =>
        new Promise<string>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });
    expect(result).toEqual({ shouldArm: false, confidence: 0, reason: "fallback" });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("rejects short messages and greetings without calling the model", async () => {
    let calls = 0;
    const complete = async () => {
      calls += 1;
      return '{"workflow":true,"confidence":1,"reason":"should not run"}';
    };
    const short = await classifySemanticWorkflowIntent("do it", {
      settings: {},
      modelRegistry: fakeRegistry(),
      complete,
    });
    const greeting = await classifySemanticWorkflowIntent("hello there!", {
      settings: {},
      modelRegistry: fakeRegistry(),
      complete,
    });
    expect(short.shouldArm).toBe(false);
    expect(greeting.shouldArm).toBe(false);
    expect(calls).toBe(0);
  });
});

describe("workflow settings normalization", () => {
  test("normalizes trigger words, modes, and numeric bounds while preserving unknown fields", () => {
    const path = tempSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({
        keywordTriggerWords: [" workflow ", "workflow", "", "/bad", "ship it", "review"],
        triggerMode: "hybrid",
        heuristicTrigger: { minChars: -2, minActionSignals: 99 },
        semanticTrigger: { model: "   ", threshold: 5, timeoutMs: 1 },
        unknownField: { keep: true },
      }),
      "utf-8",
    );

    const settings = loadWorkflowSettings({ settingsPath: path });
    expect(settings.keywordTriggerWords).toEqual(["workflow", "review"]);
    expect(settings.keywordTriggerWord).toBe("workflow");
    expect(settings.triggerMode).toBe("hybrid");
    expect(settings.heuristicTrigger).toEqual({ minChars: 1, minActionSignals: 10 });
    expect(settings.semanticTrigger).toEqual({ model: null, threshold: 0.95, timeoutMs: 500 });

    saveWorkflowSettings({ triggerMode: "semantic" }, { settingsPath: path });
    const saved = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    expect(saved.unknownField).toEqual({ keep: true });
    expect(saved.triggerMode).toBe("semantic");
  });

  test("picks up external writes and same-tick saves through the mtime cache", () => {
    const path = tempSettingsPath();
    writeFileSync(path, JSON.stringify({ triggerMode: "keyword" }), "utf-8");
    expect(loadWorkflowSettings({ settingsPath: path }).triggerMode).toBe("keyword");

    // External write (e.g. the Studio panel): different content, different size.
    writeFileSync(path, JSON.stringify({ triggerMode: "heuristic", keywordTriggerWord: "ship" }), "utf-8");
    const external = loadWorkflowSettings({ settingsPath: path });
    expect(external.triggerMode).toBe("heuristic");
    expect(external.keywordTriggerWord).toBe("ship");

    // Same-tick save must invalidate the parsed cache even on coarse mtimes.
    saveWorkflowSettings({ triggerMode: "semantic" }, { settingsPath: path });
    expect(loadWorkflowSettings({ settingsPath: path }).triggerMode).toBe("semantic");
  });
});

describe("trigger settings take effect without a restart", () => {
  test("a Studio-side write flips keyword arming on in the current session", async () => {
    const { pi, handlers, activeTools } = fakePi();
    let settings: WorkflowSettings = { keywordTriggerEnabled: false };
    const state = installWorkflowKeywordArming(pi, undefined, {
      settingsStore: {
        load: () => settings,
        save: (patch) => {
          settings = { ...settings, ...patch };
        },
      },
    });
    expect(state.keywordTriggerEnabled).toBe(false);

    const input = handlers.get("input")?.[0];
    expect(input).toBeDefined();
    await input!({ type: "input", source: "interactive", text: "please run the workflow now" });
    expect(activeTools()).toEqual(["read"]);

    // Simulate the Studio panel writing settings.json while the session is live.
    settings = { ...settings, keywordTriggerEnabled: true };
    await input!({ type: "input", source: "interactive", text: "please run the workflow now" });
    expect(activeTools()).toContain("workflow");
  });

  test("switching to heuristic mode arms a multi-step request without the keyword", async () => {
    const { pi, handlers, activeTools } = fakePi();
    let settings: WorkflowSettings = { keywordTriggerEnabled: true, triggerMode: "keyword" };
    installWorkflowKeywordArming(pi, undefined, {
      settingsStore: {
        load: () => settings,
        save: (patch) => {
          settings = { ...settings, ...patch };
        },
      },
    });
    const input = handlers.get("input")?.[0];
    const request = "Please audit the entire repository, then refactor the auth module and add tests.";

    await input!({ type: "input", source: "interactive", text: request });
    expect(activeTools()).toEqual(["read"]);

    settings = { ...settings, triggerMode: "heuristic" };
    await input!({ type: "input", source: "interactive", text: request });
    expect(activeTools()).toContain("workflow");
  });
});

describe("semantic before_agent_start arming", () => {
  test("injects a hidden workflow-armed message and restores tools on turn_end", async () => {
    const { pi, handlers, activeTools } = fakePi();
    const settings: WorkflowSettings = {
      keywordTriggerEnabled: true,
      triggerMode: "semantic",
      semanticTrigger: { model: "test/fast-model", timeoutMs: 1000 },
    };
    installWorkflowKeywordArming(pi, undefined, {
      settingsStore: { load: () => settings, save: () => {} },
      modelRegistry: fakeRegistry(),
      semanticComplete: async () => '{"workflow":true,"confidence":0.9,"reason":"multi-step"}',
    });

    const request = "Please audit the whole repository and then refactor the auth module and add tests.";
    const input = handlers.get("input")?.[0];
    await input!({ type: "input", source: "interactive", text: request });
    // Semantic arming is deferred: the input hook must not touch tools/network.
    expect(activeTools()).toEqual(["read"]);

    const beforeStart = handlers.get("before_agent_start")?.[0];
    expect(beforeStart).toBeDefined();
    const armed = (await beforeStart!({
      type: "before_agent_start",
      prompt: request,
      systemPrompt: [],
    })) as { message: { customType: string; content: string; display: boolean } };
    expect(armed.message.customType).toBe(WORKFLOW_ARMED_MESSAGE_TYPE);
    expect(armed.message.display).toBe(false);
    expect(armed.message.content).toContain("semantic");
    expect(activeTools()).toContain("workflow");

    handlers.get("turn_end")?.[0]?.({});
    expect(activeTools()).toEqual(["read"]);
  });

  test("leaves the turn unarmed when the classifier declines", async () => {
    const { pi, handlers, activeTools } = fakePi();
    const settings: WorkflowSettings = {
      keywordTriggerEnabled: true,
      triggerMode: "semantic",
      semanticTrigger: { model: "test/fast-model", timeoutMs: 1000 },
    };
    installWorkflowKeywordArming(pi, undefined, {
      settingsStore: { load: () => settings, save: () => {} },
      modelRegistry: fakeRegistry(),
      semanticComplete: async () => '{"workflow":false,"confidence":0.8,"reason":"question"}',
    });
    const request = "Please explain how the event loop schedules callbacks in detail.";
    await handlers.get("input")?.[0]?.({ type: "input", source: "interactive", text: request });
    const result = await handlers.get("before_agent_start")?.[0]?.({
      type: "before_agent_start",
      prompt: request,
      systemPrompt: [],
    });
    expect(result).toBeUndefined();
    expect(activeTools()).toEqual(["read"]);
  });

  test("keyword matching short-circuits semantic classification in hybrid mode", async () => {
    const { pi, handlers, activeTools } = fakePi();
    let calls = 0;
    const settings: WorkflowSettings = {
      keywordTriggerEnabled: true,
      triggerMode: "hybrid",
      semanticTrigger: { model: "test/fast-model", timeoutMs: 1000 },
    };
    installWorkflowKeywordArming(pi, undefined, {
      settingsStore: { load: () => settings, save: () => {} },
      modelRegistry: fakeRegistry(),
      semanticComplete: async () => {
        calls += 1;
        return '{"workflow":true,"confidence":0.9,"reason":"multi-step"}';
      },
    });
    const request = "workflow: please audit the whole repository and then refactor the auth module.";
    await handlers.get("input")?.[0]?.({ type: "input", source: "interactive", text: request });
    expect(activeTools()).toContain("workflow");
    const armed = (await handlers.get("before_agent_start")?.[0]?.({
      type: "before_agent_start",
      prompt: request,
      systemPrompt: [],
    })) as { message: { content: string } };
    expect(armed.message.content).toContain("typed the workflow trigger word");
    expect(calls).toBe(0);
  });

  test("a typed keyword still arms in pure semantic mode", async () => {
    const { pi, handlers, activeTools } = fakePi();
    let calls = 0;
    const settings: WorkflowSettings = {
      keywordTriggerEnabled: true,
      triggerMode: "semantic",
      semanticTrigger: { model: "test/fast-model", timeoutMs: 1000 },
    };
    installWorkflowKeywordArming(pi, undefined, {
      settingsStore: { load: () => settings, save: () => {} },
      modelRegistry: fakeRegistry(),
      semanticComplete: async () => {
        calls += 1;
        return '{"workflow":false,"confidence":0.9,"reason":"question"}';
      },
    });
    const request = "workflow: please audit the whole repository and then refactor the auth module.";
    await handlers.get("input")?.[0]?.({ type: "input", source: "interactive", text: request });
    expect(activeTools()).toContain("workflow");
    const armed = (await handlers.get("before_agent_start")?.[0]?.({
      type: "before_agent_start",
      prompt: request,
      systemPrompt: [],
    })) as { message: { content: string } };
    expect(armed.message.content).toContain("typed the workflow trigger word");
    expect(calls).toBe(0);
  });
});

describe("/workflows-trigger command", () => {
  /** 只读 stub：记录每次保存的 patch，state 由被测命令自己改。 */
  function harness() {
    const saved: Record<string, unknown>[] = [];
    const messages: string[] = [];
    let spec: { handler(args: string, ctx: unknown): Promise<void> } | null = null;
    const pi = {
      registerCommand(name: string, value: { handler(args: string, ctx: unknown): Promise<void> }) {
        if (name === "workflows-trigger") spec = value;
      },
      sendMessage(message: { content: string }) {
        messages.push(message.content);
      },
    } as unknown as ExtensionAPI;
    const store = {
      load: () => ({}) as WorkflowSettings,
      save: (patch: Partial<WorkflowSettings>) => {
        saved.push(patch as Record<string, unknown>);
        return true;
      },
    };
    const state: WorkflowModeState = {
      active: false,
      keywordTriggerEnabled: true,
      keywordTriggerWord: "workflow",
      keywordTriggerWords: ["workflow"],
      triggerMode: "keyword",
    };
    registerWorkflowTriggerCommand(pi, state, store);
    if (spec === null) throw new Error("workflows-trigger command was not registered");
    return { state, saved, messages, run: (args: string) => spec!.handler(args, {}) };
  }

  test("mode switches the trigger path and persists it; an unknown mode is rejected", async () => {
    const h = harness();
    await h.run("mode heuristic");
    expect(h.state.triggerMode).toBe("heuristic");
    expect(h.saved.at(-1)).toMatchObject({ triggerMode: "heuristic" });
    await h.run("mode nope");
    expect(h.state.triggerMode).toBe("heuristic");
    expect(h.messages.at(-1)).toContain('Invalid mode "nope"');
  });

  test("add/remove maintain the word list and mirror the first word", async () => {
    const h = harness();
    await h.run("add ship");
    expect(h.state.keywordTriggerWords).toEqual(["workflow", "ship"]);
    expect(h.saved.at(-1)).toMatchObject({ keywordTriggerWords: ["workflow", "ship"], keywordTriggerWord: "workflow" });
    await h.run("add ship");
    expect(h.messages.at(-1)).toContain("already a workflow trigger word");
    await h.run("remove ship");
    expect(h.state.keywordTriggerWords).toEqual(["workflow"]);
    await h.run("remove ship");
    expect(h.messages.at(-1)).toContain("is not a workflow trigger word");
  });

  test("on/off flip the keyword switch and persist it", async () => {
    const h = harness();
    await h.run("off");
    expect(h.state.keywordTriggerEnabled).toBe(false);
    expect(h.saved.at(-1)).toMatchObject({ keywordTriggerEnabled: false });
    await h.run("on");
    expect(h.state.keywordTriggerEnabled).toBe(true);
    expect(h.saved.at(-1)).toMatchObject({ keywordTriggerEnabled: true });
  });
});

describe("heuristic bounds and semantic request shape", () => {
  test("honours custom minChars / minActionSignals", () => {
    const request = "compare the two approaches in parallel";
    // 默认阈值（2 类动作）命中；抬高 minChars 同一句变成"太短"。
    expect(scoreHeuristicWorkflowIntent(request).matched).toBe(true);
    expect(scoreHeuristicWorkflowIntent(request, { minChars: 200 }).reasons).toContain("too-short");
    // 把动作信号要求抬到 3：只有 2 类动作、没有结构信号的请求被拒。
    expect(scoreHeuristicWorkflowIntent(request, { minActionSignals: 3 }).matched).toBe(false);
  });

  test("caps the classifier at 80 tokens and sends the trimmed prompt", async () => {
    const model = fakeModel("test", "heavy");
    const seen: { maxTokens: number; prompt: string; systemPrompt: string; model: unknown }[] = [];
    const result = await classifySemanticWorkflowIntent("  Refactor every package and add tests across the repo  ", {
      settings: { model: "test/heavy" },
      modelRegistry: fakeRegistry(model),
      complete: async (request) => {
        seen.push(request);
        return '{"workflow":true,"confidence":0.9,"reason":"multi-step"}';
      },
    });
    expect(result.shouldArm).toBe(true);
    expect(seen[0]!.maxTokens).toBe(80);
    expect(seen[0]!.prompt).toBe("Refactor every package and add tests across the repo");
    expect(seen[0]!.systemPrompt).toContain('"workflow":true');
    expect((seen[0]!.model as { id: string }).id).toBe("heavy");
  });

  test("falls back to the lightest available model when no spec resolves", async () => {
    const heavy = { ...fakeModel("test", "heavy"), cost: { input: 1, output: 50, cacheRead: 0, cacheWrite: 0 } };
    const light = { ...fakeModel("test", "light"), cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
    const registry = {
      getAll: () => [heavy, light],
      getAvailable: () => [heavy, light],
      getApiKey: async () => "k",
      hasConfiguredAuth: () => true,
    };
    const seen: unknown[] = [];
    await classifySemanticWorkflowIntent("Refactor every package and add tests across the repo", {
      settings: {},
      modelRegistry: registry,
      complete: async (request) => {
        seen.push(request.model);
        return '{"workflow":false,"confidence":0.1,"reason":"single"}';
      },
    });
    expect((seen[0] as { id: string }).id).toBe("light");
  });
});
