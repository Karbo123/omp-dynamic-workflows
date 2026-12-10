/**
 * Multi-mode "workflows mode" intent detection.
 *
 * Three detection paths decide whether a submitted message should arm the
 * workflow tool, plus a mode that composes them:
 *  - keyword:  bounded literal trigger words (the historical behavior).
 *  - heuristic: a pure, synchronous score over intent categories and structure.
 *  - semantic: a bounded call to a fast model that returns one line of JSON.
 *  - hybrid:   keyword first, then heuristic, then semantic.
 *
 * The model path is deliberately tiny and fail-closed: a short system prompt,
 * `maxTokens: 80`, reasoning disabled, an `AbortSignal.timeout`, and a hard
 * Promise.race bound. Any auth/network/timeout/parse failure degrades to "not
 * armed" and must never block or fail the surrounding conversation.
 */

import type { Api, Model } from "@oh-my-pi/pi-ai";
import { DEFAULT_KEYWORD_TRIGGER_WORD, normalizeKeywordTriggerWord } from "./config.js";
import { canonicalModelSpec, resolveModelSpecWithThinking } from "./model-spec.js";
import { host, isHostRuntimeInstalled } from "./omp-host.js";
import {
  DEFAULT_HEURISTIC_TRIGGER_SETTINGS,
  DEFAULT_SEMANTIC_TRIGGER_SETTINGS,
  DEFAULT_WORKFLOW_TRIGGER_MODE,
  type WorkflowHeuristicTriggerSettings,
  type WorkflowSemanticTriggerSettings,
  type WorkflowSettings,
  type WorkflowTriggerMode,
} from "./workflow-settings.js";

// ---------------------------------------------------------------------------
// Settings resolvers (shared by the editor hooks and the commands)
// ---------------------------------------------------------------------------

/** All configured trigger words, defaulting to the historical `workflow`. */
export function resolveTriggerWords(
  settings: Pick<WorkflowSettings, "keywordTriggerWord" | "keywordTriggerWords">,
): string[] {
  const words: string[] = [];
  const seen = new Set<string>();
  for (const candidate of settings.keywordTriggerWords ?? []) {
    const word = normalizeKeywordTriggerWord(candidate);
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(word);
  }
  if (words.length > 0) return words;
  return [normalizeKeywordTriggerWord(settings.keywordTriggerWord) ?? DEFAULT_KEYWORD_TRIGGER_WORD];
}

export function resolveTriggerMode(settings: Pick<WorkflowSettings, "triggerMode">): WorkflowTriggerMode {
  return settings.triggerMode ?? DEFAULT_WORKFLOW_TRIGGER_MODE;
}

export function resolveHeuristicSettings(
  settings: Pick<WorkflowSettings, "heuristicTrigger">,
): Required<WorkflowHeuristicTriggerSettings> {
  const configured = settings.heuristicTrigger ?? {};
  return {
    minChars: clampInteger(configured.minChars, 1, 2000, DEFAULT_HEURISTIC_TRIGGER_SETTINGS.minChars),
    minActionSignals: clampInteger(
      configured.minActionSignals,
      1,
      10,
      DEFAULT_HEURISTIC_TRIGGER_SETTINGS.minActionSignals,
    ),
  };
}

export function resolveSemanticSettings(
  settings: Pick<WorkflowSettings, "semanticTrigger">,
): Required<WorkflowSemanticTriggerSettings> {
  const configured = settings.semanticTrigger ?? {};
  const model =
    configured.model === null
      ? null
      : typeof configured.model === "string" && configured.model.trim().length > 0
        ? configured.model.trim()
        : DEFAULT_SEMANTIC_TRIGGER_SETTINGS.model;
  const threshold =
    typeof configured.threshold === "number" && Number.isFinite(configured.threshold)
      ? Math.min(0.95, Math.max(0.1, configured.threshold))
      : DEFAULT_SEMANTIC_TRIGGER_SETTINGS.threshold;
  return {
    model,
    threshold,
    timeoutMs: clampInteger(configured.timeoutMs, 500, 15_000, DEFAULT_SEMANTIC_TRIGGER_SETTINGS.timeoutMs),
  };
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// Keyword matching
// ---------------------------------------------------------------------------

// A keyword trigger is a configured literal term. All trigger words use token
// boundaries so slash commands, paths, and identifier-like text stay untouched.
// The default `workflow` trigger additionally supports the plural `workflows`.
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function triggerSource(triggerWord: string): string {
  const escaped = escapeRegExp(triggerWord);
  const plural = triggerWord.toLowerCase() === DEFAULT_KEYWORD_TRIGGER_WORD ? "s?" : "";
  return `(?<![/\\p{ID_Continue}$-])(?<!\\\\)${escaped}${plural}(?![/\\p{ID_Continue}$-])(?!\\\\)`;
}

function triggerRegex(triggerWord = DEFAULT_KEYWORD_TRIGGER_WORD, flags = "iu", atEnd = false): RegExp {
  const word = normalizeKeywordTriggerWord(triggerWord) ?? DEFAULT_KEYWORD_TRIGGER_WORD;
  return new RegExp(`${triggerSource(word)}${atEnd ? "$" : ""}`, flags);
}

export function hasTrigger(text: string, triggerWord = DEFAULT_KEYWORD_TRIGGER_WORD): boolean {
  return triggerRegex(triggerWord).test(text);
}

export function endsWithTrigger(textBeforeCursor: string, triggerWord = DEFAULT_KEYWORD_TRIGGER_WORD): boolean {
  return triggerRegex(triggerWord, "iu", true).test(textBeforeCursor);
}

/**
 * Test every configured word and return the first match (normalized), or null.
 * Matches the historical boundary semantics: the default `workflow` also
 * matches `workflows`, while `/workflows`, `my-workflow`, and `workflow_x` do
 * not match.
 */
export function matchesKeywordTriggers(text: string, words: readonly string[]): string | null {
  for (const candidate of words) {
    const word = normalizeKeywordTriggerWord(candidate);
    if (!word) continue;
    if (triggerRegex(word).test(text)) return word;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Local heuristic
// ---------------------------------------------------------------------------

export interface HeuristicWorkflowIntent {
  /** 0..1 confidence-like score; matched is the actionable boolean. */
  score: number;
  matched: boolean;
  /** Stable, machine-readable reasons for tests/diagnostics (e.g. "signal:audit"). */
  reasons: string[];
}

interface IntentCategory {
  id: string;
  pattern: RegExp;
}

// Feature words in both languages. Each category counts at most once so a
// single repeated word cannot fake a multi-step request.
const POSITIVE_SIGNALS: readonly IntentCategory[] = [
  {
    id: "multi-goal",
    pattern:
      /多(?:个|项|目标|任务)|分别|各自|逐一|逐个|每(?:一|个)|multi[- ]?(?:goal|step)|multiple (?:goals|tasks|steps)|several (?:goals|tasks)|each (?:of|one)|for each/iu,
  },
  {
    id: "batch",
    pattern:
      /批量|全部|所有|全量|遍历|整个(?:仓库|项目|代码库)|全仓|across (?:the )?(?:repo|repository|codebase|project)|all (?:files|modules|packages)|every (?:file|module)|whole repo|entire repo|\bbatch\b|\bbulk\b/iu,
  },
  {
    id: "parallel",
    pattern: /并行|同时(?:进行|处理|执行)?|并发|\bparallel\b|\bconcurrently\b|\bsimultaneously\b|in parallel/iu,
  },
  {
    id: "comparison",
    pattern: /对比|比较|差异|权衡|取舍|\bcompare\b|\bcomparison\b|trade-?offs?|\bversus\b|\bvs\.?\b/iu,
  },
  {
    id: "refactor",
    pattern: /重构|重写|迁移|改造|\brefactor\b|\brewrite\b|\bmigrat(?:e|ion)\b|\brestructure\b/iu,
  },
  {
    id: "audit",
    pattern:
      /审计|审查|排查|巡检|体检|代码审查|安全审查|漏洞|\bcode review\b|\baudit\b|review (?:the )?(?:code|codebase|repo|repository|project)|security review|inspect (?:the )?(?:code|codebase)/iu,
  },
  {
    id: "research",
    pattern: /调研|研究|综述|文献|深度(?:研究|调研)|\bresearch\b|\bsurvey\b|\binvestigate\b|deep dive|state of the art/iu,
  },
  {
    id: "planning",
    pattern:
      /规划|计划|方案|路线图|分阶段|里程碑|\broadmap\b|\bplan(?:ning)?\b|\bstrategy\b|\bphases?\b|\bmilestones?\b/iu,
  },
  {
    id: "implementation",
    pattern:
      /实现|开发|构建|搭建|新增|添加|接入|\bimplement\b|\bbuild\b|\bdevelop\b|\bintegrate\b|add support/iu,
  },
  {
    id: "verification",
    pattern: /测试|验证|校验|回归|用例|\btest(?:s|ing)?\b|\bverify\b|\bvalidate\b|\bregression\b/iu,
  },
  {
    id: "documentation",
    pattern: /文档|注释|说明|\breadme\b|\bdocs?\b|\bdocumentation\b/iu,
  },
];

const GREETING_ONLY =
  /^(?:(?:hi|hello|hey|yo|hiya|howdy)(?:\s+there)?|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|thanks|thank\s+you|thx|cheers|bye|goodbye|ok(?:ay)?|sure|cool|nice|great|你好|您好|嗨|哈喽|早上好|下午好|晚上好|谢谢|多谢|辛苦了|在吗|再见|拜拜)[\s!！。.,，?？~～…、：:;；'"“”‘’()（）\-—_]*$/iu;

const QUESTION_START =
  /^(?:what|why|how|where|which|who|when|is|are|does|do|can|could|should|would|为什么|怎么|如何|什么|哪里|哪个|是否|能否)/iu;

const SINGLE_FILE_REF =
  /[\w~./\\-]+\.(?:tsx?|jsx?|mjs|cjs|json|jsonc|md|mdx|css|scss|html|svg|py|go|rs|java|kt|rb|php|ya?ml|toml|sh|sql|txt)\b/giu;

const GENERIC_FILE_REF =
  /\b(?:this|the|that)\s+(?:file|function|class|method|module|component)\b|(?:这个|该|此)(?:文件|函数|类|方法|模块|组件)/iu;

const MULTI_STEP_CONNECTIVE =
  /(?:^|[\s,，;；])(?:then|after that|afterwards|finally|first|second|third|next|meanwhile|also)\b|然后|接着|之后|最后|首先|其次|再次|同时|并且|以及/giu;

function rejectHeuristic(reason: string): HeuristicWorkflowIntent {
  return { score: 0, matched: false, reasons: [reason] };
}

/**
 * True for a short question about one concrete file/symbol with no multi-step
 * connective — the canonical "just answer this, don't fan out" request.
 */
function isSingleFileTinyQuestion(text: string): boolean {
  if (text.length > 160) return false;
  const fileRefs = text.match(SINGLE_FILE_REF) ?? [];
  if (fileRefs.length > 1) return false;
  if (fileRefs.length === 0 && !GENERIC_FILE_REF.test(text)) return false;
  if (/(?:\band\b|\bthen\b|\balso\b|然后|接着|并且|同时|以及)/iu.test(text)) return false;
  return /[?？]\s*$/.test(text) || QUESTION_START.test(text);
}

function structuralSignals(text: string): string[] {
  const signals: string[] = [];
  const listItems = (
    text.match(/(?:^|\n)\s*(?:\d{1,2}[.)、]|[（(]\d{1,2}[）)]|[-*•])\s+/g) ?? []
  ).length;
  if (listItems >= 2) signals.push("list");
  const connectives = text.match(MULTI_STEP_CONNECTIVE) ?? [];
  if (connectives.length >= 2 || (connectives.length === 1 && listItems >= 1)) {
    signals.push("multi-step");
  }
  const nonEmptyLines = text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  if (nonEmptyLines >= 3) signals.push("multi-line");
  if (/(?:步骤|分步|step[- ]by[- ]step|\bsteps?\b)/iu.test(text)) signals.push("explicit-steps");
  return signals;
}

/**
 * Pure local intent score. Hard-rejects slash commands, greetings, messages
 * below `minChars`, and tiny single-file questions before counting any
 * positive signal.
 */
export function scoreHeuristicWorkflowIntent(
  text: string,
  opts: WorkflowHeuristicTriggerSettings = {},
): HeuristicWorkflowIntent {
  const minChars = clampInteger(opts.minChars, 1, 2000, DEFAULT_HEURISTIC_TRIGGER_SETTINGS.minChars);
  const minActionSignals = clampInteger(
    opts.minActionSignals,
    1,
    10,
    DEFAULT_HEURISTIC_TRIGGER_SETTINGS.minActionSignals,
  );
  const trimmed = text.trim();
  if (!trimmed) return rejectHeuristic("empty");
  if (trimmed.startsWith("/")) return rejectHeuristic("slash-command");
  if (trimmed.length < minChars) return rejectHeuristic("too-short");
  if (GREETING_ONLY.test(trimmed)) return rejectHeuristic("greeting");
  if (isSingleFileTinyQuestion(trimmed)) return rejectHeuristic("single-file-question");

  const categories = POSITIVE_SIGNALS.filter((signal) => signal.pattern.test(trimmed)).map(
    (signal) => signal.id,
  );
  const structure = structuralSignals(trimmed);
  const reasons = [...categories.map((id) => `signal:${id}`), ...structure.map((id) => `structure:${id}`)];
  const combined = categories.length + structure.length;
  const matched =
    categories.length >= minActionSignals ||
    structure.length >= 2 ||
    (structure.length >= 1 && combined >= 3);
  return {
    score: Math.min(1, combined / 4),
    matched,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// Semantic classifier (bounded fast-model call)
// ---------------------------------------------------------------------------

export interface SemanticWorkflowClassification {
  shouldArm: boolean;
  confidence: number;
  reason: string;
}

export interface SemanticCompletionRequest {
  /** The resolved fast model object (SDK `Model` in production). */
  model: unknown;
  systemPrompt: string;
  prompt: string;
  maxTokens: number;
  signal: AbortSignal;
  apiKey?: string;
}

/** Injectable model transport (tests pass a fake; production uses pi-ai). */
export type SemanticCompletion = (request: SemanticCompletionRequest) => Promise<string>;

export interface ClassifySemanticWorkflowIntentOptions {
  settings: WorkflowSemanticTriggerSettings;
  /** Host `ModelRegistry` (or a test double). Defaults to the disk-backed registry. */
  modelRegistry?: unknown;
  /** The session's main model spec, used after the small tier. */
  sessionModel?: unknown;
  /** Optional caller abort signal (combined with the timeout). */
  signal?: AbortSignal;
  /** Override the transport; production dynamically imports `completeSimple`. */
  complete?: SemanticCompletion;
}

const SEMANTIC_SYSTEM_PROMPT = [
  "You classify whether a coding request needs multi-agent workflow orchestration.",
  "Answer with ONE line of JSON only, no prose, no code fences:",
  '{"workflow":true|false,"confidence":0.0-1.0,"reason":"short"}',
  "Set workflow=true only when the request needs multiple independent steps or agents:",
  "multi-goal or batch work, parallel work, comparisons, refactors spanning files,",
  "repo-wide audits, deep research, or multi-stage plans. Use false for questions,",
  "greetings, explanations, single-file edits, and anything a direct answer handles.",
].join(" ");

const SEMANTIC_MAX_TOKENS = 80;
const SEMANTIC_PROMPT_MAX_CHARS = 4000;

interface ModelLike {
  provider: string;
  id: string;
  cost?: { output?: number };
  contextWindow?: number;
}

interface RegistryLike {
  getAll?: () => ModelLike[];
  getAvailable?: () => ModelLike[];
  getApiKey?: (
    model: ModelLike,
    sessionId?: string,
    options?: { signal?: AbortSignal },
  ) => Promise<string | undefined>;
  hasConfiguredAuth?: (model: ModelLike) => boolean;
}

function asRegistry(value: unknown): RegistryLike | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as RegistryLike;
  if (typeof candidate.getAll !== "function" && typeof candidate.getAvailable !== "function") {
    return undefined;
  }
  return candidate;
}

let fallbackRegistryPromise: Promise<RegistryLike | undefined> | undefined;

function loadFallbackRegistry(): Promise<RegistryLike | undefined> {
  if (!isHostRuntimeInstalled()) return Promise.resolve(undefined);
  fallbackRegistryPromise ??= (async () => {
    try {
      const { discoverAuthStorage, getAgentDir, ModelRegistry } = host();
      const authStorage = await discoverAuthStorage(getAgentDir());
      return new ModelRegistry(authStorage) as unknown as RegistryLike;
    } catch {
      return undefined;
    }
  })();
  return fallbackRegistryPromise;
}

async function resolveSemanticModel(
  registry: RegistryLike,
  settings: Required<WorkflowSemanticTriggerSettings>,
  sessionModel: unknown,
): Promise<ModelLike | undefined> {
  const available = registry.getAvailable?.() ?? registry.getAll?.() ?? [];
  const resolverRegistry = {
    getAll: () => (registry.getAll?.() ?? available) as Model<Api>[],
    hasConfiguredAuth: registry.hasConfiguredAuth?.bind(registry) as
      | ((model: Model<Api>) => boolean)
      | undefined,
  };
  const trySpec = (spec: string): ModelLike | undefined => {
    try {
      return resolveModelSpecWithThinking(spec, resolverRegistry).model as unknown as ModelLike | undefined;
    } catch {
      return undefined;
    }
  };

  if (settings.model) {
    const model = trySpec(settings.model);
    if (model) return model;
  }

  // Loaded lazily: model-tier-config pulls the agent/registry graph, which must
  // stay off omp's blocking extension-start path. Static import cannot work here
  // without paying that cost on every launch, even when semantic mode is unused.
  try {
    const tiers = await import("./model-tier-config.js");
    const config = tiers.loadModelTierConfig();
    if (config) {
      const spec = tiers.resolveTierModel("small", config);
      if (spec) {
        const model = trySpec(spec);
        if (model) return model;
      }
    }
  } catch {
    // fall through to the session model / lightest available model
  }

  if (typeof sessionModel === "string" && sessionModel.trim().length > 0) {
    const model = trySpec(sessionModel.trim());
    if (model) return model;
  }

  if (available.length === 0) return undefined;
  try {
    const tiers = await import("./model-tier-config.js");
    const ranked = tiers.rankByCapability(
      available.map((model) => ({
        spec: canonicalModelSpec(model as unknown as Model<Api>),
        costOutput: model.cost?.output,
        contextWindow: model.contextWindow,
      })),
    );
    const lightest = ranked[0]?.spec;
    if (lightest) {
      const match = available.find(
        (model) => canonicalModelSpec(model as unknown as Model<Api>) === lightest,
      );
      if (match) return match;
    }
  } catch {
    // fall through to the first available model
  }
  return available[0];
}

async function defaultSemanticCompletion(request: SemanticCompletionRequest): Promise<string> {
  // Lazy for the same startup-budget reason: pi-ai's provider graph is large and
  // is only needed once a semantic classification actually runs.
  const { completeSimple } = await import("@oh-my-pi/pi-ai");
  const message = await completeSimple(
    request.model as Model<Api>,
    {
      systemPrompt: [request.systemPrompt],
      messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
    },
    {
      maxTokens: request.maxTokens,
      apiKey: request.apiKey,
      signal: request.signal,
      disableReasoning: true,
    },
  );
  if (message.errorMessage) throw new Error(message.errorMessage);
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

interface ParsedSemanticVerdict {
  workflow: boolean;
  confidence: number;
  reason: string;
}

function parseSemanticVerdict(text: string): ParsedSemanticVerdict | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof value.workflow !== "boolean") return null;
    const rawConfidence = typeof value.confidence === "number" ? value.confidence : Number(value.confidence);
    const confidence = Number.isFinite(rawConfidence) ? Math.min(1, Math.max(0, rawConfidence)) : 0;
    const reason = typeof value.reason === "string" ? value.reason.slice(0, 200) : "";
    return { workflow: value.workflow, confidence, reason };
  } catch {
    return null;
  }
}

function fastRejectReason(text: string): string | null {
  if (text.startsWith("/")) return "slash-command";
  if (text.length < 12) return "too-short";
  if (GREETING_ONLY.test(text)) return "greeting";
  return null;
}

function combineSignals(timeout: AbortSignal, caller?: AbortSignal): AbortSignal {
  if (!caller) return timeout;
  if (caller.aborted || timeout.aborted) return timeout.aborted ? timeout : caller;
  const controller = new AbortController();
  const abort = () => controller.abort();
  caller.addEventListener("abort", abort, { once: true });
  timeout.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  const { promise: guarded, resolve, reject } = Promise.withResolvers<T>();
  let settled = false;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    fn();
  };
  const timer = setTimeout(() => finish(() => reject(new Error("semantic-timeout"))), timeoutMs);
  timer.unref?.();
  const onAbort = () => finish(() => reject(new Error("semantic-aborted")));
  if (signal.aborted) {
    onAbort();
    return guarded;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  promise.then(
    (value) => finish(() => resolve(value)),
    (error) => finish(() => reject(error)),
  );
  return guarded;
}

function fallbackClassification(): SemanticWorkflowClassification {
  return { shouldArm: false, confidence: 0, reason: "fallback" };
}

/**
 * Classify a prompt with a fast model. Local fast rejects (slash command,
 * <12 chars, pure greeting) never touch the network. Every failure mode —
 * missing model, missing auth, timeout, abort, malformed JSON — returns
 * `{ shouldArm: false, confidence: 0, reason: "fallback" }`.
 */
export async function classifySemanticWorkflowIntent(
  prompt: string,
  opts: ClassifySemanticWorkflowIntentOptions,
): Promise<SemanticWorkflowClassification> {
  const text = prompt.trim();
  const rejected = fastRejectReason(text);
  if (rejected) return { shouldArm: false, confidence: 0, reason: rejected };

  const settings = resolveSemanticSettings({ semanticTrigger: opts.settings });
  const registry = asRegistry(opts.modelRegistry) ?? (await loadFallbackRegistry());
  if (!registry) return fallbackClassification();

  const model = await resolveSemanticModel(registry, settings, opts.sessionModel);
  if (!model) return fallbackClassification();

  let apiKey: string | undefined;
  try {
    apiKey = await registry.getApiKey?.(model);
  } catch {
    // Providers that resolve auth from the environment need no key here.
  }

  const timeoutSignal = AbortSignal.timeout(settings.timeoutMs);
  const signal = combineSignals(timeoutSignal, opts.signal);
  const complete = opts.complete ?? defaultSemanticCompletion;
  let output: string;
  try {
    output = await withHardTimeout(
      complete({
        model,
        systemPrompt: SEMANTIC_SYSTEM_PROMPT,
        prompt: text.slice(0, SEMANTIC_PROMPT_MAX_CHARS),
        maxTokens: SEMANTIC_MAX_TOKENS,
        signal,
        apiKey,
      }),
      settings.timeoutMs,
      signal,
    );
  } catch {
    return fallbackClassification();
  }

  const verdict = parseSemanticVerdict(output);
  if (!verdict) return fallbackClassification();
  if (!verdict.workflow) {
    return { shouldArm: false, confidence: verdict.confidence, reason: verdict.reason || "not-workflow" };
  }
  if (verdict.confidence < settings.threshold) {
    return {
      shouldArm: false,
      confidence: verdict.confidence,
      reason: `below-threshold${verdict.reason ? `:${verdict.reason}` : ""}`,
    };
  }
  return { shouldArm: true, confidence: verdict.confidence, reason: verdict.reason || "semantic" };
}
