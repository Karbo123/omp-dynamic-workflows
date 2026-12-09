import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverExtensionPaths, loadExtensions } from "@oh-my-pi/pi-coding-agent";
import { workflowAgentIdentity } from "../src/agent.js";
import { defineTool } from "../src/omp-api.js";
import { host, hostTypeBox, installHostRuntime } from "../src/omp-host.js";
import { languageFromPath, warmLanguageFromPath } from "../src/omp-lazy.js";
import { type CompatTheme, createMarkdownTheme, createSelectListTheme, createSymbolTheme } from "../src/omp-theme.js";
import { Type } from "../src/omp-typebox.js";
import { runWorkflow } from "../src/workflow.js";
import { workflowHomeDir, workflowProjectPaths, workflowWebConsolePath } from "../src/workflow-paths.js";
import { editSingleTier } from "../src/workflows-models-ui.js";
import { NavigatorModel, NavigatorState, openWorkflowNavigator, renderNavigator } from "../src/workflow-ui.js";

const ROOT = join(import.meta.dir, "..");

const BOX_GLYPHS = {
  topLeft: "┌",
  topRight: "┐",
  bottomLeft: "└",
  bottomRight: "┘",
  horizontal: "─",
  vertical: "│",
  teeDown: "┬",
  teeUp: "┴",
  teeLeft: "┤",
  teeRight: "├",
  cross: "┼",
};

const COMPAT_SYMBOLS: Record<string, string> = {
  "nav.cursor": ">",
  "md.quoteBorder": "|",
  "md.hrChar": "-",
  "md.colorSwatch": "[]",
};

/** Shape an OMP 19 ExtensionTheme: pi-tui facade symbols plus style helpers. */
function omp19Theme(): CompatTheme {
  const theme = {
    name: "compat",
    dark: true,
    depth: 24,
    style: (_tokens: string | undefined, text: string) => text,
    fg: (_color: string, text: string) => text,
    fgResolved: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    palette: (_slot: number, text: string) => text,
    has: () => false,
    fgSgr: () => "",
    hex: () => "#000000",
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
    inverse: (text: string) => text,
    symbols: {
      preset: "ascii" as const,
      box: BOX_GLYPHS,
      sharp: BOX_GLYPHS,
      symbol: (key: string) => COMPAT_SYMBOLS[key] ?? "",
      spinnerFrames: ["-", "\\", "|", "/"],
      activityFrames: ["|", "/"],
    },
  };
  return theme;
}

describe("OMP plugin contract", () => {
  test("manifest exposes the native extension and bundled skills", async () => {
    const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
    expect(manifest.pi).toBeUndefined();
    expect(manifest.omp).toEqual({
      extensions: ["extensions/workflow.ts"],
      skills: ["skills/workflow-authoring", "skills/workflow-patterns"],
    });
  });

  test("OMP discovers the package manifest and registers the workflow surface", async () => {
    const paths = await discoverExtensionPaths([ROOT], ROOT, undefined, { ambient: false });
    expect(paths).toEqual([join(ROOT, "extensions/workflow.ts")]);
    const loaded = await loadExtensions(paths, ROOT);
    expect(loaded.errors).toEqual([]);
    expect(loaded.extensions).toHaveLength(1);

    const extension = loaded.extensions[0]!;
    expect([...extension.tools.keys()]).toEqual(["workflow", "workflow_control"]);
    expect([...extension.commands.keys()]).toEqual(
      expect.arrayContaining(["workflows", "workflows-models", "deep-research", "code-review", "effort"]),
    );
    expect(extension.tools.get("workflow")?.definition.description).toContain("ONLY call it when the user explicitly opts in");
  });

  test("Pi-only tool hooks are translated into OMP description and execution", async () => {
    let received: unknown;
    const tool = defineTool({
      name: "adapter_probe",
      label: "Adapter probe",
      description: "Base description",
      promptSnippet: "Short prompt",
      promptGuidelines: ["Required guidance"],
      parameters: Type.Object({ value: Type.Number() }),
      prepareArguments: (params) => ({ value: Number(params.value) }),
      async execute(_id, params) {
        received = params;
        return { content: [{ type: "text", text: "ok" }], details: params };
      },
    });

    await tool.execute("call", { value: "7" } as never, undefined, undefined, {} as never);
    expect(tool.description).toBe("Base description\n\nShort prompt\n\nRequired guidance");
    expect(received).toEqual({ value: 7 });
  });

  test("parallel workflow execution preserves result order", async () => {
    const calls: string[] = [];
    const result = await runWorkflow(
      `export const meta = { name: "omp_parallel", description: "parallel contract" }
const values = await parallel(["alpha", "beta"].map(label => () => agent("work:" + label, { label })))
return values`,
      {
        agent: {
          async run(prompt, options) {
            calls.push(prompt);
            return `done:${options?.label}`;
          },
        },
        persistLogs: false,
      },
    );

    expect(calls).toEqual(["work:alpha", "work:beta"]);
    expect(result.agentCount).toBe(2);
    expect(result.result).toEqual(["done:alpha", "done:beta"]);
  });

  test("all workflow state paths use the .omp namespace", () => {
    const paths = workflowProjectPaths(ROOT);
    expect(workflowHomeDir()).toContain(`${join(".omp", "workflows")}`);
    expect(paths.runsDir).toContain(`${join(".omp", "workflows")}`);
    // Project-scoped saved workflows live inside the project, not the home namespace.
    expect(paths.projectSavedDir).toBe(join(ROOT, ".omp", "workflows", "saved"));
    expect(paths.homeSavedDir).toContain(`${join(".omp", "workflows")}`);
    // Runs are machine-local only: never written into the project tree.
    expect(paths.runsDir).toContain(join(".omp", "workflows", "projects"));
    expect(paths.runsDir.startsWith(ROOT)).toBe(false);
    // Studio reads one console handle per pi session; unsafe characters in an
    // id can never escape the web directory.
    expect(workflowWebConsolePath(ROOT, "session-1")).toBe(
      join(paths.rootDir, "web", "session-1.json"),
    );
    expect(workflowWebConsolePath(ROOT, "a/b\\c")).toBe(join(paths.rootDir, "web", "a_b_c.json"));
  });

  test("every subagent gets its own registry identity, never the host's Main slot", () => {
    // createAgentSession derives its registry id as agentId ?? parentTaskPrefix
    // ?? "Main", and registering an id evicts the previous holder — so two
    // concurrent subagents sharing "Main" made the loser throw
    // `Agent "Main" was replaced during session initialization.`
    const ids = [
      workflowAgentIdentity("recon-A"),
      workflowAgentIdentity("recon-A"),
      workflowAgentIdentity("judge · small"),
      workflowAgentIdentity(),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).not.toBe("Main");
      expect(id).toMatch(/^wf-[\w.-]+$/);
    }
  });

  test("workflow navigator uses the host-provided theme without SDK singleton state", async () => {
    const boxSharp = {
      topLeft: "┌",
      topRight: "┐",
      bottomLeft: "└",
      bottomRight: "┘",
      horizontal: "─",
      vertical: "│",
      teeDown: "┬",
      teeUp: "┴",
      teeLeft: "┤",
      teeRight: "├",
      cross: "┼",
    };
    const theme = {
      nav: { cursor: "›" },
      boxRound: {
        topLeft: "╭",
        topRight: "╮",
        bottomLeft: "╰",
        bottomRight: "╯",
        horizontal: "─",
        vertical: "│",
      },
      boxSharp,
      md: { quoteBorder: "│", hrChar: "─", colorSwatch: "■" },
      getSymbolPreset: () => "unicode",
      getSpinnerFrames: () => ["-", "\\", "|", "/"],
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      italic: (text: string) => text,
      strikethrough: (text: string) => text,
      underline: (text: string) => text,
    };
    const manager = {
      listRuns: () => [],
      getRun: () => undefined,
      on() {},
      off() {},
    };
    let rendered: string[] = [];
    const ui = {
      custom(
        factory: (
          tui: never,
          theme: never,
          keybindings: never,
          done: (result: undefined) => void,
        ) => { render(width: number): string[]; dispose?(): void },
      ): Promise<void> {
        const component = factory(
          { requestRender() {}, terminal: { rows: 30 } } as never,
          theme as never,
          {} as never,
          () => {},
        );
        rendered = component.render(80);
        component.dispose?.();
        return Promise.resolve();
      },
      notify() {},
    };

    await openWorkflowNavigator({} as never, manager as never, ui as never);
    expect(rendered.length).toBeGreaterThan(2);
    expect(rendered[0]).toContain("workflows");
  });

  test("OMP 19 facade theme builds the legacy navigator and editor themes", () => {
    const theme = omp19Theme();
    const symbols = createSymbolTheme(theme);
    expect(symbols.cursor).toBe(">");
    expect(symbols.inputCursor).toBe("|");
    expect(symbols.boxSharp).toEqual(BOX_GLYPHS);
    expect(symbols.quoteBorder).toBe("|");
    expect(symbols.hrChar).toBe("-");
    expect(symbols.colorSwatch).toBe("[]");
    expect(symbols.spinnerFrames).toEqual(["|", "/"]);

    const markdown = createMarkdownTheme(theme);
    expect(markdown.heading("heading")).toBe("heading");
    expect(markdown.symbols.cursor).toBe(">");

    const select = createSelectListTheme(theme);
    expect(select.symbols.cursor).toBe(">");
    expect(select.selectedText("model")).toBe("model");
  });

  test("OMP 19 navigator reads the overlay height from host size()", async () => {
    const theme = omp19Theme();
    const runs = Array.from({ length: 40 }, (_, index) => ({
      runId: `run-${index}`,
      workflowName: `flow-${index}`,
      status: "completed",
      agents: [],
    }));
    const manager = {
      listRuns: () => runs,
      getRun: () => undefined,
      on() {},
      off() {},
    };
    let rendered: string[] = [];
    const ui = {
      custom(
        factory: (
          tui: never,
          theme: never,
          keybindings: never,
          done: (result: undefined) => void,
        ) => { render(width: number): string[]; dispose?(): void },
      ): Promise<void> {
        const component = factory(
          { requestRender() {}, size: () => ({ columns: 120, rows: 46 }) } as never,
          theme as never,
          {} as never,
          () => {},
        );
        rendered = component.render(100);
        component.dispose?.();
        return Promise.resolve();
      },
      notify() {},
    };

    await openWorkflowNavigator({} as never, manager as never, ui as never);
    // 46 terminal rows gives the runs pane a 37-row body; the old fixed 24-row
    // fallback would have stopped around 22 rows.
    expect(rendered.length).toBeGreaterThan(35);
    expect(rendered[0]).toContain("workflows");
    expect(rendered.join("\n")).toContain("flow-36");
  });

  test("OMP 19 host without renderDiff/getLanguageFromPath still renders agent history", async () => {
    const snapshot = {
      name: "compat_flow",
      phases: ["work"],
      agents: [
        {
          id: 7,
          label: "reader",
          status: "running",
          phase: "work",
          history: [
            { kind: "toolCall", role: "assistant", toolName: "read", text: '{"path":"src/a.ts"}' },
            { kind: "toolResult", role: "tool", toolName: "read", text: "const a = 1;" },
            {
              kind: "toolResult",
              role: "tool",
              toolName: "edit",
              diff: "+1|const a = 2;\n-1|const a = 1;",
            },
          ],
        },
      ],
    };
    const manager = {
      listRuns: () => [
        { runId: "run-1", workflowName: "compat_flow", status: "running", agents: snapshot.agents },
      ],
      getRun: (runId: string) => (runId === "run-1" ? { snapshot, status: "running" } : undefined),
      on() {},
      off() {},
    };
    const model = new NavigatorModel(manager as never);
    const state = new NavigatorState();
    state.drill(model);
    state.drill(model);
    state.drill(model);
    state.openPager();
    expect(state.kind).toBe("detail");

    const realPi = host();
    const realTypebox = hostTypeBox();
    installHostRuntime({
      pi: { ...realPi, renderDiff: undefined, getLanguageFromPath: undefined },
      typebox: realTypebox,
    } as never);
    try {
      await warmLanguageFromPath();
      expect(languageFromPath("src/a.ts")).toBe("typescript");
      const rendered = renderNavigator(state, model, 100, omp19Theme(), 40).join("\n");
      expect(rendered).toContain("History:");
      expect(rendered).toContain("const a = 1;");
      expect(rendered).toContain("+1|const a = 2;");
    } finally {
      installHostRuntime({ pi: realPi, typebox: realTypebox } as never);
    }
  });

  test("OMP 19 model tier editor builds its select list from the facade theme", async () => {
    let picker: string[] = [];
    const ctx = {
      modelRegistry: {
        getAvailable: () => [{ provider: "test", id: "model", cost: { output: 1 }, contextWindow: 1000 }],
      },
      ui: {
        custom(
          factory: (
            tui: never,
            theme: never,
            keybindings: never,
            done: (result: string | null) => void,
          ) => { render(width: number): string[] },
        ): Promise<string | null> {
          const component = factory({ requestRender() {} } as never, omp19Theme() as never, {} as never, () => {});
          picker = component.render(80);
          return Promise.resolve(null);
        },
        select: async () => undefined,
        notify() {},
      },
    };

    const result = await editSingleTier(ctx as never, { small: "test/model" }, "small");
    expect(result).toBeNull();
    expect(picker.join("\n")).toContain('Pick a model for "small"');
  });
});
