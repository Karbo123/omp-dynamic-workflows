/**
 * User-level settings for pi-dynamic-workflows.
 *
 * Stored separately from Pi's own settings.json so extension preferences remain
 * stable without depending on host-internal config shape.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MAX_AGENT_RETRIES, MAX_CONCURRENCY, normalizeKeywordTriggerWord } from "./config.js";
import { workflowHomeDir, workflowProjectPaths } from "./workflow-paths.js";

/**
 * How a message can arm "workflows mode":
 *  - "keyword": only the configured trigger words (the historical behavior).
 *  - "heuristic": a local, synchronous intent score (no model call).
 *  - "semantic": a bounded, fast-model JSON classification.
 *  - "hybrid": keyword first, then heuristic, then semantic.
 */
export type WorkflowTriggerMode = "keyword" | "heuristic" | "semantic" | "hybrid";

export interface WorkflowHeuristicTriggerSettings {
  /** Messages shorter than this are never armed by the heuristic (default 24). */
  minChars?: number;
  /** Distinct intent categories required before the heuristic arms (default 2). */
  minActionSignals?: number;
}

export interface WorkflowSemanticTriggerSettings {
  /** Explicit fast-model spec; null/omitted auto-picks the small tier or a light model. */
  model?: string | null;
  /** Minimum classifier confidence in [0.1, 0.95] (default 0.65). */
  threshold?: number;
  /** Hard bound on the classifier call in ms, [500, 15000] (default 4000). */
  timeoutMs?: number;
}

export const DEFAULT_WORKFLOW_TRIGGER_MODE: WorkflowTriggerMode = "keyword";
export const DEFAULT_HEURISTIC_TRIGGER_SETTINGS: Required<WorkflowHeuristicTriggerSettings> = {
  minChars: 24,
  minActionSignals: 2,
};
export const DEFAULT_SEMANTIC_TRIGGER_SETTINGS: Required<WorkflowSemanticTriggerSettings> = {
  model: null,
  threshold: 0.65,
  timeoutMs: 4000,
};

export interface WorkflowSettings {
  keywordTriggerEnabled?: boolean;
  /** Literal keyword that arms workflows mode from interactive input. */
  keywordTriggerWord?: string;
  /** All literal trigger words. The first word is mirrored onto `keywordTriggerWord`. */
  keywordTriggerWords?: string[];
  /** Which trigger paths may arm a turn (default "keyword", the historical behavior). */
  triggerMode?: WorkflowTriggerMode;
  /** Local heuristic thresholds used by the "heuristic"/"hybrid" modes. */
  heuristicTrigger?: WorkflowHeuristicTriggerSettings;
  /** Fast-model classifier used by the "semantic"/"hybrid" modes. */
  semanticTrigger?: WorkflowSemanticTriggerSettings;
  defaultAgentTimeoutMs?: number | null;
  /**
   * Default hard token budget applied to runs that don't pass their own
   * `tokenBudget` (#68). null explicitly means "no budget" (useful in a
   * project override to cancel a global budget); omitted also means no budget.
   */
  defaultTokenBudget?: number | null;
  /** Default max concurrent agents per run. Clamped to the runtime maximum. */
  defaultConcurrency?: number;
  /** Default retry attempts after recoverable agent failures. */
  defaultAgentRetries?: number;
  /** Bottom task-panel display mode: "compact" (default, one line per run) | "detailed". */
  progressPanelMode?: "compact" | "detailed";
  /** Max agents shown per phase in detailed progress mode (default 8). */
  progressPanelMaxAgents?: number;
  /**
   * Persist each workflow subagent transcript as a real pi session file under
   * the standard sessions directory (~/.omp/agent/sessions/<encoded-cwd>/),
   * keyed by the project cwd. Default false: subagent sessions stay in-memory
   * and only the compacted history embedded in the run JSON survives.
   */
  persistAgentSessions?: boolean;
  /**
   * Character cap on a delivered background-run result's JSON-dump fallback
   * before truncation (default 400). String results and `verdict`/`report`/
   * `summary`/`synthesis` fields are never truncated.
   */
  deliveredResultMaxChars?: number;
  /**
   * Extra tool names to deny in workflow subagent sessions, on top of the
   * always-on `workflow`/`workflow_control` defaults (#107). Use it to block
   * other recursive-orchestration tools you have installed (e.g. a pi-subagents
   * tool) so a subagent can't fan out through them.
   */
  excludeSubagentTools?: string[];
  /**
   * Local web console (see src/web-server.ts). On by default: the marginal
   * startup cost is ~3ms (module eval + loopback bind), which is inside the
   * noise of omp's own launch, and the server shares the live WorkflowManager
   * so the browser and the TUI navigator show the same runs.
   *
   * It still executes arbitrary workflow JS on request, so it binds loopback
   * only and mints a per-process token. Set `enabled: false` to turn it off.
   */
  web?: {
    enabled?: boolean;
    /** Fixed port; omitted picks an ephemeral one. */
    port?: number;
    /** Print the console URL on session start (default true). */
    announce?: boolean;
    /**
     * Open the console in the default browser when the session starts.
     * Default false: auto-launching a browser on every `omp` in every repo is
     * hostile, and it is plain wrong over SSH. `/workflows web` opens it on
     * demand instead.
     */
    open?: boolean;
  };
}

export interface WorkflowSettingsStore {
  load(): WorkflowSettings;
  save(settings: WorkflowSettings): void;
}

export interface WorkflowSettingsOptions {
  /** Explicit settings path, primarily for tests and migrations. */
  settingsPath?: string;
  /** Project cwd whose project-level settings should override global settings. */
  cwd?: string;
  /** Explicit project settings path, primarily for tests. */
  projectSettingsPath?: string;
  /** Save destination when using saveWorkflowSettings with cwd. Default: global. */
  scope?: "global" | "project";
}

/** Resolved launch decision for the web console. */
export interface WebConsoleConfig {
  enabled: boolean;
  /** 0 asks the OS for an ephemeral port. */
  port: number;
  announce: boolean;
  /** Launch the default browser once the console is up. */
  open: boolean;
}

/**
 * Decide whether (and where) to start the web console.
 *
 * Precedence: `OMP_WORKFLOW_WEB` wins over settings, because it is what a user
 * reaches for to flip the behaviour of one launch. `0`/`false`/`off` disable;
 * an integer above 1 pins that port; anything else (`1`, `true`, empty) just
 * enables with an ephemeral port. Absent the variable, the console is on unless
 * `web.enabled` is explicitly false — see the cost note on WorkflowSettings.web.
 */
export function resolveWebConsoleConfig(
  settings: WorkflowSettings,
  env: Record<string, string | undefined> = process.env,
): WebConsoleConfig {
  const web = settings.web ?? {};
  const announce = web.announce !== false;
  const open = web.open === true;
  const override = env.OMP_WORKFLOW_WEB;
  if (override === undefined) {
    return { enabled: web.enabled !== false, port: web.port ?? 0, announce, open };
  }
  const flag = override.trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off") return { enabled: false, port: 0, announce, open };
  const pinned = Number(flag);
  const port = Number.isInteger(pinned) && pinned > 1 && pinned <= 65_535 ? pinned : (web.port ?? 0);
  return { enabled: true, port, announce, open };
}

/** Path to the user-level workflow settings JSON file (~/.omp/workflows/settings.json). */
export function getWorkflowSettingsPath(): string {
  return join(workflowHomeDir(), "settings.json");
}

/** Path to this project's optional workflow settings override. */
export function getWorkflowProjectSettingsPath(cwd: string): string {
  return workflowProjectPaths(cwd).settingsPath;
}

/** Load settings from disk. Missing, corrupt, or invalid files resolve to {}. */
export function loadWorkflowSettings(settingsPathOrOptions?: string | WorkflowSettingsOptions): WorkflowSettings {
  const options = normalizeOptions(settingsPathOrOptions);
  const globalSettings = readSettings(options.settingsPath ?? getWorkflowSettingsPath());
  const projectPath =
    options.projectSettingsPath ?? (options.cwd ? getWorkflowProjectSettingsPath(options.cwd) : undefined);
  if (!projectPath) return globalSettings;
  return { ...globalSettings, ...readSettings(projectPath) };
}

/** Merge known settings into the user-level settings file. */
export function saveWorkflowSettings(
  settings: WorkflowSettings,
  settingsPathOrOptions?: string | WorkflowSettingsOptions,
): void {
  const options = normalizeOptions(settingsPathOrOptions);
  const projectPath =
    options.projectSettingsPath ?? (options.cwd ? getWorkflowProjectSettingsPath(options.cwd) : undefined);
  const path =
    options.scope === "project" && projectPath ? projectPath : (options.settingsPath ?? getWorkflowSettingsPath());
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const existing = readObject(path);
  writeFileSync(path, `${JSON.stringify({ ...existing, ...normalizeSettings(settings) }, null, 2)}\n`, "utf-8");
  settingsFileCache.delete(path);
}

/** Save a global preference and update an existing project override if one is present. */
export function saveWorkflowSettingsForCwd(settings: WorkflowSettings, cwd: string): void {
  saveWorkflowSettings(settings);
  const projectPath = getWorkflowProjectSettingsPath(cwd);
  if (existsSync(projectPath)) {
    saveWorkflowSettings(settings, { projectSettingsPath: projectPath, scope: "project" });
  }
}

function normalizeOptions(settingsPathOrOptions?: string | WorkflowSettingsOptions): WorkflowSettingsOptions {
  return typeof settingsPathOrOptions === "string"
    ? { settingsPath: settingsPathOrOptions }
    : (settingsPathOrOptions ?? {});
}

interface CachedSettingsFile {
  mtimeMs: number;
  size: number;
  value: WorkflowSettings;
}

/**
 * Parsed-settings cache keyed by absolute path and validated against the
 * file's mtime + size. Interactive arming re-reads settings on every keystroke
 * (`input`) and every turn (`before_agent_start`), so an unchanged file must
 * not pay a JSON parse; an external write (Studio panel, editor) changes the
 * mtime and is picked up on the very next hook. `saveWorkflowSettings` also
 * invalidates its own entry so a same-tick save/load round-trip is correct even
 * on filesystems with coarse mtime resolution.
 */
const settingsFileCache = new Map<string, CachedSettingsFile>();

function readSettings(path: string): WorkflowSettings {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    settingsFileCache.delete(path);
    return {};
  }
  if (!stat.isFile()) return {};
  const cached = settingsFileCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }
  try {
    const value = normalizeSettings(JSON.parse(readFileSync(path, "utf-8")));
    settingsFileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch {
    settingsFileCache.delete(path);
    return {};
  }
}

function normalizeSettings(value: unknown): WorkflowSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const settings: WorkflowSettings = {};
  if (typeof raw.keywordTriggerEnabled === "boolean") {
    settings.keywordTriggerEnabled = raw.keywordTriggerEnabled;
  }
  const keywordTriggerWord = normalizeKeywordTriggerWord(raw.keywordTriggerWord);
  const keywordTriggerWords = normalizeTriggerWords(raw.keywordTriggerWords);
  if (keywordTriggerWords) {
    // The first word is mirrored onto the legacy singular field so older
    // readers (and older omp builds) keep arming on the same token.
    settings.keywordTriggerWords = keywordTriggerWords;
    settings.keywordTriggerWord = keywordTriggerWords[0];
  } else if (keywordTriggerWord !== undefined) {
    settings.keywordTriggerWord = keywordTriggerWord;
    settings.keywordTriggerWords = [keywordTriggerWord];
  }
  if (isTriggerMode(raw.triggerMode)) settings.triggerMode = raw.triggerMode;
  const heuristicTrigger = normalizeHeuristicTrigger(raw.heuristicTrigger);
  if (heuristicTrigger) settings.heuristicTrigger = heuristicTrigger;
  const semanticTrigger = normalizeSemanticTrigger(raw.semanticTrigger);
  if (semanticTrigger) settings.semanticTrigger = semanticTrigger;
  if (raw.defaultAgentTimeoutMs === null) {
    settings.defaultAgentTimeoutMs = null;
  } else if (
    typeof raw.defaultAgentTimeoutMs === "number" &&
    Number.isFinite(raw.defaultAgentTimeoutMs) &&
    raw.defaultAgentTimeoutMs > 0
  ) {
    settings.defaultAgentTimeoutMs = raw.defaultAgentTimeoutMs;
  }
  if (raw.defaultTokenBudget === null) {
    settings.defaultTokenBudget = null;
  } else {
    const defaultTokenBudget = normalizeInteger(raw.defaultTokenBudget, 1, Number.MAX_SAFE_INTEGER);
    if (defaultTokenBudget !== undefined) settings.defaultTokenBudget = defaultTokenBudget;
  }
  const defaultConcurrency = normalizeInteger(raw.defaultConcurrency, 1, MAX_CONCURRENCY);
  if (defaultConcurrency !== undefined) settings.defaultConcurrency = defaultConcurrency;
  const defaultAgentRetries = normalizeInteger(raw.defaultAgentRetries, 0, MAX_AGENT_RETRIES);
  if (defaultAgentRetries !== undefined) settings.defaultAgentRetries = defaultAgentRetries;
  if (raw.progressPanelMode === "compact" || raw.progressPanelMode === "detailed") {
    settings.progressPanelMode = raw.progressPanelMode;
  }
  if (
    typeof raw.progressPanelMaxAgents === "number" &&
    Number.isFinite(raw.progressPanelMaxAgents) &&
    raw.progressPanelMaxAgents >= 1
  ) {
    settings.progressPanelMaxAgents = Math.min(1000, Math.floor(raw.progressPanelMaxAgents));
  }
  if (typeof raw.persistAgentSessions === "boolean") {
    settings.persistAgentSessions = raw.persistAgentSessions;
  }
  const deliveredResultMaxChars = normalizeInteger(raw.deliveredResultMaxChars, 1, 1_000_000);
  if (deliveredResultMaxChars !== undefined) settings.deliveredResultMaxChars = deliveredResultMaxChars;
  if (Array.isArray(raw.excludeSubagentTools)) {
    const names = raw.excludeSubagentTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
    if (names.length) settings.excludeSubagentTools = names;
  }
  const web = normalizeWebSettings(raw.web);
  if (web) settings.web = web;
  return settings;
}

function isTriggerMode(value: unknown): value is WorkflowTriggerMode {
  return value === "keyword" || value === "heuristic" || value === "semantic" || value === "hybrid";
}

function normalizeTriggerWords(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const words: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const word = normalizeKeywordTriggerWord(candidate);
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
    // A pathological list would make every keystroke test hundreds of regexes.
    if (words.length >= 32) break;
  }
  return words.length > 0 ? words : undefined;
}

function normalizeHeuristicTrigger(value: unknown): WorkflowHeuristicTriggerSettings | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const trigger: WorkflowHeuristicTriggerSettings = {};
  const minChars = clampNumber(raw.minChars, 1, 2000);
  if (minChars !== undefined) trigger.minChars = minChars;
  const minActionSignals = clampNumber(raw.minActionSignals, 1, 10);
  if (minActionSignals !== undefined) trigger.minActionSignals = minActionSignals;
  return Object.keys(trigger).length > 0 ? trigger : undefined;
}

function normalizeSemanticTrigger(value: unknown): WorkflowSemanticTriggerSettings | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const trigger: WorkflowSemanticTriggerSettings = {};
  if (raw.model === null) {
    trigger.model = null;
  } else if (typeof raw.model === "string") {
    const model = raw.model.trim();
    trigger.model = model.length > 0 ? model : null;
  }
  if (typeof raw.threshold === "number" && Number.isFinite(raw.threshold)) {
    trigger.threshold = Math.min(0.95, Math.max(0.1, raw.threshold));
  }
  const timeoutMs = clampNumber(raw.timeoutMs, 500, 15_000);
  if (timeoutMs !== undefined) trigger.timeoutMs = timeoutMs;
  return Object.keys(trigger).length > 0 ? trigger : undefined;
}

function normalizeWebSettings(value: unknown): WorkflowSettings["web"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const web: NonNullable<WorkflowSettings["web"]> = {};
  if (typeof raw.enabled === "boolean") web.enabled = raw.enabled;
  if (typeof raw.announce === "boolean") web.announce = raw.announce;
  if (typeof raw.open === "boolean") web.open = raw.open;
  const port = normalizeInteger(raw.port, 1, 65_535);
  if (port !== undefined) web.port = port;
  return Object.keys(web).length > 0 ? web : undefined;
}

function normalizeInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return undefined;
  return Math.min(max, Math.floor(value));
}

/** Clamp (rather than reject) numeric trigger settings to their documented range. */
function clampNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function readObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
