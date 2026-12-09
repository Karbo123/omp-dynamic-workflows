/**
 * Host helpers that are *not* on the injected `ExtensionAPI.pi` namespace and so
 * can only come from a real `@oh-my-pi/*` import.
 *
 * Under omp's extension loader those imports are remapped to the host's bundled
 * copy and re-evaluated for this extension's graph, which is expensive: a static
 * `@oh-my-pi/pi-coding-agent/thinking` import alone measures ~385ms of
 * `loadExtensions` time, paid before the TUI paints on every launch. A dynamic
 * `import()` goes through the same shim but only when something actually needs
 * it, and most sessions never run a workflow at all.
 *
 * Each entry exposes `warm()` (async, idempotent, safe to call repeatedly) and a
 * synchronous getter for the call sites that cannot be made async. Every such
 * call site is reachable only from an async entry point that awaits `warm()`
 * first; the getter throws rather than silently degrading if that invariant is
 * ever broken.
 */

import type { CreateAgentSessionOptions } from "./omp-api.js";

interface LazyHostModule<T> {
  /** Load (once) and cache the module. */
  warm(): Promise<T>;
  /** The cached module. Throws when `warm()` has not resolved yet. */
  get(): T;
}

function lazyHostModule<T>(specifier: string, load: () => Promise<T>): LazyHostModule<T> {
  let loaded: T | undefined;
  let pending: Promise<T> | undefined;
  return {
    warm() {
      pending ??= load().then((module) => {
        loaded = module;
        return module;
      });
      return pending;
    },
    get() {
      if (!loaded) {
        throw new Error(
          `omp-dynamic-workflows: "${specifier}" was used before it was warmed. ` +
            "Await the corresponding warm*() call on the enclosing async entry point.",
        );
      }
      return loaded;
    },
  };
}

/**
 * The thinking selector the host's `createAgentSession()` accepts. Taken from
 * the stable SDK option type rather than the `thinking` subpath: OMP 19 removed
 * that entry's type surface along with the runtime module, while the option
 * field stayed source-compatible across 17–19.
 */
type ConfiguredThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>;

interface HostThinkingModule {
  parseConfiguredThinkingLevel(value: unknown): ConfiguredThinkingLevel | undefined;
}

/**
 * OMP ≤18 exports the level helpers from the `thinking` entry; OMP 19 moved
 * them to `thinking/levels` and no longer serves the old subpath. Both imports
 * are runtime-selected host layouts, so they must stay dynamic: a static import
 * of either one would fail extension loading on the host version that lacks it
 * and would pay the host-graph load cost up front.
 */
const thinkingModule = lazyHostModule<HostThinkingModule>(
  "@oh-my-pi/pi-coding-agent/thinking",
  async () => {
    try {
      return (await import("@oh-my-pi/pi-coding-agent/thinking")) as HostThinkingModule;
    } catch (legacyError) {
      try {
        // @ts-ignore -- OMP 19-only path; the 17 dev SDK has no file here, and the
        // 19 SDK resolves it (so an expected-error directive would be unused there).
        return (await import("@oh-my-pi/pi-coding-agent/thinking/levels")) as HostThinkingModule;
      } catch {
        throw legacyError;
      }
    }
  },
);
const frontmatterModule = lazyHostModule("@oh-my-pi/pi-utils/frontmatter", () =>
  import("@oh-my-pi/pi-utils/frontmatter"),
);
const schemaModule = lazyHostModule("@oh-my-pi/pi-ai/utils/schema", () => import("@oh-my-pi/pi-ai/utils/schema"));
const languageFromPathModule = lazyHostModule("@oh-my-pi/pi-coding-agent/utils/lang-from-path", () =>
  import("@oh-my-pi/pi-coding-agent/utils/lang-from-path"),
);

/** Resolve a configured thinking level. Loads the host `thinking` module on first use. */
export async function parseConfiguredThinkingLevel(
  value: unknown,
): Promise<ConfiguredThinkingLevel | undefined> {
  const module = await thinkingModule.warm();
  return module.parseConfiguredThinkingLevel(value as never);
}

/**
 * Preload the host's language-from-path helper. OMP 19 dropped it from the
 * injected `pi` namespace, but kept the `utils/lang-from-path` entry, so the
 * navigator loads it on first open to keep syntax highlighting.
 */
export function warmLanguageFromPath(): Promise<unknown> {
  return languageFromPathModule.warm();
}

/** Highlight language for a file path. Requires a prior `warmLanguageFromPath()`. */
export function languageFromPath(filePath: string): string | undefined {
  return languageFromPathModule.get().getLanguageFromPath(filePath);
}

/** Preload the frontmatter parser used by the synchronous agent-registry reader. */
export function warmFrontmatter(): Promise<unknown> {
  return frontmatterModule.warm();
}

/** Parse agent-definition frontmatter. Requires a prior `warmFrontmatter()`. */
export function parseFrontmatter(content: string): { frontmatter: Record<string, unknown>; body: string } {
  return frontmatterModule.get().parseFrontmatter(content) as {
    frontmatter: Record<string, unknown>;
    body: string;
  };
}

/** Preload the JSON-Schema validator used by the synchronous `Check()` fallback. */
export function warmSchemaValidator(): Promise<unknown> {
  return schemaModule.warm();
}

/**
 * JSON-Schema validation fallback for schemas that carry no `safeParse`.
 * Requires a prior `warmSchemaValidator()`.
 */
export function isJsonSchemaValueValid(schema: unknown, value: unknown): boolean {
  return schemaModule.get().isJsonSchemaValueValid(schema as never, value);
}
