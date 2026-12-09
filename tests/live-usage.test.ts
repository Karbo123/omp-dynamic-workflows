import { afterEach, describe, expect, test, vi } from "bun:test";
import { once } from "node:events";
import type { AgentRunOptions, AgentUsage } from "../src/agent.js";
import { usageFromMessages } from "../src/agent.js";
import { runWorkflow } from "../src/workflow.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunPersistence } from "../src/run-persistence.js";
import type { WorkflowManagerOptions } from "../src/workflow-manager.js";
import { WorkflowManager } from "../src/workflow-manager.js";
import { workflowProjectPaths } from "../src/workflow-paths.js";

const cwds: string[] = [];

function tempProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), "omp-live-usage-"));
  cwds.push(cwd);
  return cwd;
}

afterEach(() => {
  for (const cwd of cwds.splice(0)) {
    // Run records live under the machine-local workflow home, keyed by cwd —
    // deleting the temp project alone would leave them behind in the real home.
    rmSync(workflowProjectPaths(cwd).rootDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

const usage = (total: number, cost = 0): AgentUsage => ({
  input: total,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total,
  cost,
});

const META = (name: string) =>
  `export const meta = { name: "${name}", description: "probe", phases: [{ title: "work" }] };\n`;

interface TestGate {
  promise: Promise<void>;
  resolve: (value: void | PromiseLike<void>) => void;
}

describe("live token usage", () => {
  test("usageFromMessages sums assistant usage and ignores everything else", () => {
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        usage: { input: 10, output: 2, cacheRead: 100, cacheWrite: 5, totalTokens: 17, cost: { total: 0.5 } },
      },
      { role: "toolResult", toolName: "read" },
      {
        role: "assistant",
        usage: { input: 4, output: 3, cacheRead: 50, cacheWrite: 0, totalTokens: 7, cost: { total: 0.25 } },
      },
    ];
    expect(usageFromMessages(messages)).toEqual({
      input: 14,
      output: 5,
      cacheRead: 150,
      cacheWrite: 5,
      total: 24,
      cost: 0.75,
    });
  });

  test("usageFromMessages reports nothing when the provider reported nothing", () => {
    expect(usageFromMessages([{ role: "assistant", usage: { input: 0, output: 0, totalTokens: 0 } }])).toBeUndefined();
  });

  test("onAgentUsage fires mid-run and onAgentEnd still settles the final figure", async () => {
    const live: { id: string; label: string; total: number }[] = [];
    const ended: { tokens?: number; total?: number }[] = [];

    const result = await runWorkflow(
      `${META("live-usage")}const out = await agent("do work", { label: "worker" }); return out;`,
      {
        agent: {
          async run(_prompt: string, options?: AgentRunOptions<never>) {
            // Two provider round-trips, then the terminal usage read.
            options?.onUsageProgress?.(usage(100));
            options?.onUsageProgress?.(usage(250));
            options?.onUsage?.(usage(300, 1.5));
            return "done";
          },
        },
        onAgentUsage: (event) => {
          live.push({ id: event.id, label: event.label, total: event.tokenUsage.total });
        },
        onAgentEnd: (event) => {
          ended.push({ tokens: event.tokens, total: event.tokenUsage?.total });
        },
      },
    );

    expect(result.result).toBe("done");
    expect(live.map((e) => e.total)).toEqual([100, 250]);
    expect(live.every((e) => e.label === "worker")).toBe(true);
    expect(new Set(live.map((e) => e.id)).size).toBe(1);
    // Live ticks are display-only: the run's accounting still comes from the
    // single terminal usage read, not the sum of the progress snapshots.
    expect(ended).toEqual([{ tokens: 300, total: 300 }]);
    expect(result.tokenUsage?.total).toBe(300);
    expect(result.tokenUsage?.cost).toBe(1.5);
  });

  test("no onAgentUsage consumer means no live sampling is requested", async () => {
    let progressRequested = true;
    await runWorkflow(`${META("no-usage")}return await agent("x");`, {
      agent: {
        async run(_prompt: string, options?: AgentRunOptions<never>) {
          progressRequested = options?.onUsageProgress !== undefined;
          options?.onUsage?.(usage(10));
          return "ok";
        },
      },
    });
    expect(progressRequested).toBe(false);
  });

  test("the manager updates the running agent's snapshot and emits agentUsage", async () => {
    const cwd = tempProject();
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(_prompt: string, options?: AgentRunOptions<never>) {
          options?.onUsageProgress?.(usage(1000, 0.25));
          // The snapshot must already show this agent's live figures while it
          // is still running — that is the whole point of the progress path.
          const running = manager.listRuns()[0];
          expect(running?.status).toBe("running");
          const live = manager.getRun(running.runId)?.snapshot.agents[0];
          expect(live?.status).toBe("running");
          expect(live?.tokenUsage?.total).toBe(1000);
          options?.onUsage?.(usage(1200, 0.3));
          return "done";
        },
      } as unknown as WorkflowManagerOptions["agent"],
    });
    const events: { agentId?: number; total: number }[] = [];
    manager.on("agentUsage", (e: { agentId?: number; tokenUsage: AgentUsage }) => {
      events.push({ agentId: e.agentId, total: e.tokenUsage.total });
    });

    const result = await manager.runSync(`${META("manager-live")}return await agent("go", { label: "w" });`);

    expect(result.result).toBe("done");
    expect(events).toEqual([{ agentId: 1, total: 1000 }]);
    expect(result.tokenUsage?.total).toBe(1200);
  });
});

describe("workflow graph runtime", () => {
  test("persists meta.graph and the agent graph id", async () => {
    const cwd = tempProject();
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run() {
          return "done";
        },
      } as unknown as WorkflowManagerOptions["agent"],
    });
    const script = `export const meta = {
      name: "graph_runtime",
      description: "graph",
      graph: {
        nodes: [
          { id: "scan", label: "Scan", kind: "work" },
          { id: "gate", label: "Enough?", kind: "decision" },
        ],
        edges: [{ from: "scan", to: "gate", label: "next" }],
      },
    };
    return await agent("scan", { label: "Scan", graph: " scan " });`;
    const result = await manager.runSync(script);
    expect(result.logs).not.toContain('graph id "scan" is not declared in meta.graph');
    const runId = manager.listRuns()[0]?.runId;
    expect(runId).toBeDefined();
    const persisted = createRunPersistence(cwd).load(runId as string);
    expect(persisted?.graph?.nodes.map((node) => node.id)).toEqual(["scan", "gate"]);
    // Call-site ids are trimmed, so the padded option binds the declared node.
    expect(persisted?.agents[0]?.graphId).toBe("scan");
    expect(result.result).toBe("done");
  });
});

describe("live run records", () => {
  test("persists the running agent, phase, history and usage before the result", async () => {
    const cwd = tempProject();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(_prompt: string, options?: AgentRunOptions<never>) {
          options?.onUsageProgress?.(usage(120, 0.2));
          options?.onHistory?.([{ role: "assistant", kind: "text", text: "working" }]);
          started.resolve();
          await gate.promise;
          options?.onUsage?.(usage(240, 0.4));
          return "done";
        },
      } as unknown as WorkflowManagerOptions["agent"],
    });
    const script = `export const meta = {
      name: "live_record",
      description: "live record",
      phases: [{ title: "work" }],
      graph: { nodes: [{ id: "scan", label: "Scan" }], edges: [] },
    };
    phase("review");
    return await agent("go", { label: "worker", graph: "scan" });`;

    vi.useFakeTimers();
    const { runId, promise } = manager.startInBackground(script);
    try {
      await started.promise;
      // The only thing between those callbacks and the record is the 400ms
      // progress throttle — advance it deterministically instead of sleeping.
      vi.advanceTimersByTime(400);

      const persisted = createRunPersistence(cwd).load(runId);
      expect(persisted?.status).toBe("running");
      expect(persisted?.currentPhase).toBe("review");
      expect(persisted?.phases).toEqual(["work", "review"]);
      expect(persisted?.result).toBeUndefined();
      const agent = persisted?.agents[0];
      expect(agent?.status).toBe("running");
      expect(agent?.label).toBe("worker");
      expect(agent?.graphId).toBe("scan");
      expect(agent?.history?.map((entry) => entry.text)).toEqual(["working"]);
      expect(agent?.tokenUsage?.total).toBe(120);
      expect(agent?.endedAt).toBeUndefined();

      gate.resolve();
      await promise;
    } finally {
      gate.resolve();
      await promise.catch(() => {});
      vi.useRealTimers();
    }

    const finished = createRunPersistence(cwd).load(runId);
    expect(finished?.status).toBe("completed");
    expect(finished?.result).toBe("done");
    expect(finished?.agents[0]?.status).toBe("done");
  });

  test("keeps the run's owning session when the manager switches sessions", async () => {
    const cwd = tempProject();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const manager = new WorkflowManager({
      cwd,
      sessionId: "session-a",
      agent: {
        async run() {
          started.resolve();
          await gate.promise;
          return "done";
        },
      } as unknown as WorkflowManagerOptions["agent"],
    });
    const { runId, promise } = manager.startInBackground(`${META("owner")}return await agent("go");`);
    await started.promise;

    // Initial write already carries the owner, not a later-bound session.
    expect(createRunPersistence(cwd).load(runId)?.sessionId).toBe("session-a");

    manager.setSessionId("session-b");
    // The in-memory run is filtered exactly like its on-disk row, even though
    // getRun()/the live map still holds it for internal control.
    expect(manager.getRun(runId)?.sessionId).toBe("session-a");
    expect(manager.listRuns().some((run) => run.runId === runId)).toBe(false);

    gate.resolve();
    await promise;

    expect(createRunPersistence(cwd).load(runId)?.sessionId).toBe("session-a");
    expect(manager.listRuns()).toEqual([]);

    manager.setSessionId("session-a");
    expect(manager.listRuns().find((run) => run.runId === runId)?.sessionId).toBe("session-a");
  });
});

describe("resume records", () => {
  test("validates an edited script before leasing, replaces the graph, and keeps the owner", async () => {
    const cwd = tempProject();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const manager = new WorkflowManager({
      cwd,
      sessionId: "session-a",
      agent: {
        async run(_prompt: string, options?: AgentRunOptions<never>) {
          calls++;
          if (calls === 1) {
            started.resolve();
            await new Promise<never>((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          return "done";
        },
      } as unknown as WorkflowManagerOptions["agent"],
    });
    const original = `export const meta = {
      name: "edited_resume",
      description: "original",
      graph: { nodes: [{ id: "stale", label: "Stale" }], edges: [] },
    };
    return await agent("first", { label: "worker", graph: "stale" });`;
    const { runId, promise } = manager.startInBackground(original);
    await started.promise;
    expect(manager.pause(runId)).toBe(true);
    await promise.catch(() => {});
    expect(createRunPersistence(cwd).load(runId)?.status).toBe("paused");

    // Invalid edit: rejected before the lease is taken, so the paused record is
    // untouched and the run can still be resumed/retried afterwards.
    const invalid = `export const meta = { name: "broken" }; return 1;`;
    await expect(manager.resume(runId, { script: invalid })).rejects.toThrow(/description/);
    expect(createRunPersistence(cwd).load(runId)?.status).toBe("paused");
    const probeLease = manager.getPersistence().acquireRunLease(runId);
    expect(probeLease).not.toBeNull();
    if (probeLease) manager.getPersistence().releaseRunLease(probeLease);

    manager.setSessionId("session-b");
    const edited = `export const meta = {
      name: "edited_resume",
      description: "edited",
      graph: { nodes: [{ id: "fresh", label: "Fresh" }], edges: [] },
    };
    return await agent("second", { label: "fresh worker", graph: "fresh" });`;
    const completed = once(manager, "complete");
    expect(await manager.resume(runId, { script: edited })).toBe(true);
    await completed;

    const resumed = createRunPersistence(cwd).load(runId);
    expect(resumed?.status).toBe("completed");
    expect(resumed?.graph?.nodes.map((node) => node.id)).toEqual(["fresh"]);
    expect(resumed?.agents[0]?.graphId).toBe("fresh");
    // Persisted boss is the original owner even though resume() ran from B.
    expect(resumed?.sessionId).toBe("session-a");
  });

  test("an edited resume can add or remove meta.graph", async () => {
    const cwd = tempProject();
    const blocked = new Map<string, TestGate>();
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(prompt: string, options?: AgentRunOptions<never>) {
          if (prompt.startsWith("block:")) {
            blocked.get(prompt)?.resolve();
            await new Promise<never>((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          return `done:${prompt}`;
        },
      } as unknown as WorkflowManagerOptions["agent"],
    });

    const startPaused = async (name: string) => {
      const started = Promise.withResolvers<void>();
      blocked.set(`block:${name}`, started);
      const script = `export const meta = { name: "${name}", description: "${name}" };
        return await agent("block:${name}");`;
      const { runId, promise } = manager.startInBackground(script);
      await started.promise;
      manager.pause(runId);
      await promise.catch(() => {});
      return runId;
    };

    const addId = await startPaused("add_graph");
    const addCompleted = once(manager, "complete");
    expect(
      await manager.resume(addId, {
        script: `export const meta = {
          name: "add_graph",
          description: "add graph",
          graph: { nodes: [{ id: "added", label: "Added" }], edges: [] },
        };
        return await agent("finish:add");`,
      }),
    ).toBe(true);
    await addCompleted;
    expect(createRunPersistence(cwd).load(addId)?.graph?.nodes.map((node) => node.id)).toEqual(["added"]);

    const started = Promise.withResolvers<void>();
    blocked.set("block:remove", started);
    const removeOriginal = `export const meta = {
      name: "remove_graph",
      description: "remove graph",
      graph: { nodes: [{ id: "old", label: "Old" }], edges: [] },
    };
    return await agent("block:remove");`;
    const { runId: removeId, promise: removePromise } = manager.startInBackground(removeOriginal);
    await started.promise;
    manager.pause(removeId);
    await removePromise.catch(() => {});

    const removeCompleted = once(manager, "complete");
    expect(
      await manager.resume(removeId, {
        script: `export const meta = { name: "remove_graph", description: "no graph" };
          return await agent("finish:remove");`,
      }),
    ).toBe(true);
    await removeCompleted;
    expect(createRunPersistence(cwd).load(removeId)?.graph).toBeUndefined();
  });
});

describe("nested graph runtime", () => {
  test("scopes child graph ids to their own frame and keeps their sessions", async () => {
    const cwd = tempProject();
    const childScript = `export const meta = {
      name: "child",
      description: "child",
      graph: { nodes: [{ id: "scan", label: "Scan" }], edges: [] },
    };
    const bound = await agent("child graph", { label: "Scan", graph: "scan" });
    const unbound = await agent("child unbound", { label: "Scan" });
    return [bound, unbound];`;
    const manager = new WorkflowManager({
      cwd,
      loadSavedWorkflow: (name: string) => (name === "child" ? childScript : undefined),
      agent: {
        async run(prompt: string, options?: AgentRunOptions<never>) {
          options?.onHistory?.([{ role: "assistant", kind: "text", text: `history:${prompt}` }]);
          return `result:${prompt}`;
        },
      } as unknown as WorkflowManagerOptions["agent"],
    });
    const parentScript = `export const meta = {
      name: "parent",
      description: "parent",
      graph: { nodes: [{ id: "scan", label: "Scan" }], edges: [] },
    };
    const first = await agent("parent", { label: "Scan", graph: "scan" });
    const nested = await workflow("child");
    return [first, nested];`;
    const result = await manager.runSync(parentScript);
    const runId = result.runId as string;
    const persisted = createRunPersistence(cwd).load(runId);
    const agents = persisted?.agents ?? [];

    expect(persisted?.graph?.nodes.map((node) => node.id)).toEqual(["scan"]);
    expect(agents.map((agent) => agent.label)).toEqual(["Scan", "Scan", "Scan"]);
    // The parent's own reference still binds its declared node.
    expect(agents[0]?.graphId).toBe("scan");
    // Child ids are scoped to `${childRunId}/…`, so a same-named ancestor node
    // (or Studio's unambiguous-label fallback, which requires graphId null)
    // can never claim the child's agents.
    expect(agents[1]?.graphId).toBe(`${runId}-nested1/scan`);
    expect(agents[2]?.graphId).toBe(`${runId}-nested1/`);
    expect(agents.slice(1).every((agent) => agent.graphId !== "scan")).toBe(true);
    // Child agents stay in the run/sessions record with their histories.
    expect(agents[1]?.history?.[0]?.text).toBe("history:child graph");
    expect(agents[2]?.history?.[0]?.text).toBe("history:child unbound");
  });
});
