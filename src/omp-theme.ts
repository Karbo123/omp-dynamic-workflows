import type { MarkdownTheme, SelectListTheme } from "./pi-tui-compat.js";

/**
 * Build TUI themes from the Theme instance supplied by ExtensionUIContext.
 *
 * OMP plugins can be linked with their own SDK dependency tree. Calling the
 * SDK's global get*Theme() helpers from that second module instance observes an
 * uninitialized theme singleton, while the Theme passed into ui.custom() is
 * always the active host theme.
 *
 * OMP 19 hands extension renderers the pi-tui theme facade (`fg`/`bg`/`symbols`)
 * instead of the pre-19 Theme class (`nav`/`md`/`getSymbolPreset`). Accept both
 * structurally: the legacy pi-tui components this extension draws with still
 * need the old SymbolTheme shape, so map the facade's symbol table onto it.
 *
 * The legacy component theme types live in `pi-tui-legacy` (the runtime this
 * extension actually renders with), not `@oh-my-pi/pi-tui`: OMP 19 removed the
 * pre-reactive component API and its `MarkdownTheme`/`SelectListTheme`/
 * `SymbolTheme` exports, so importing them from the host package would make the
 * package fail to typecheck against a current SDK while providing nothing at
 * runtime.
 */

/** Box-drawing glyphs of one legacy pi-tui border style. */
export interface LegacyBoxSymbols {
  topLeft: string;
  topRight: string;
  bottomLeft: string;
  bottomRight: string;
  horizontal: string;
  vertical: string;
  teeDown: string;
  teeUp: string;
  teeLeft: string;
  teeRight: string;
  cross: string;
}

/** The legacy pi-tui SymbolTheme the pre-reactive components consume. */
export interface CompatSymbolTheme {
  cursor: string;
  inputCursor: string;
  boxRound: Omit<LegacyBoxSymbols, "teeDown" | "teeUp" | "teeLeft" | "teeRight" | "cross">;
  boxSharp: LegacyBoxSymbols;
  table: LegacyBoxSymbols;
  quoteBorder: string;
  hrChar: string;
  colorSwatch?: string;
  spinnerFrames: string[];
}

/** Text styling shared by both host theme shapes. */
export interface ThemeStyler {
  fg(color: string, text: string): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
  italic(text: string): string;
  underline(text: string): string;
  strikethrough(text: string): string;
}

/** The pi-tui symbol table OMP 19's theme facade exposes. */
export interface ThemeSymbolsFacade {
  readonly symbols: {
    readonly preset: "unicode" | "nerd" | "ascii";
    readonly box: CompatSymbolTheme["boxRound"];
    readonly sharp: CompatSymbolTheme["boxSharp"];
    symbol(key: string): string;
    readonly spinnerFrames: readonly string[];
    readonly activityFrames: readonly string[];
  };
}

/** The pre-19 host Theme surface the legacy components read directly. */
export interface LegacyThemeSurface {
  readonly nav: { readonly cursor: string };
  readonly boxRound: CompatSymbolTheme["boxRound"];
  readonly boxSharp: CompatSymbolTheme["boxSharp"];
  readonly md: { readonly quoteBorder: string; readonly hrChar: string; readonly colorSwatch: string };
  getSymbolPreset(): string;
  getSpinnerFrames(type?: string): readonly string[];
}

/** A host theme from OMP ≤18 (`Theme`) or OMP 19 (`ExtensionTheme`). */
export type CompatTheme = ThemeStyler & (LegacyThemeSurface | ThemeSymbolsFacade);

/** The legacy MarkdownTheme plus the symbol table createMarkdownTheme adds. */
export type CompatMarkdownTheme = MarkdownTheme & { symbols: CompatSymbolTheme };

/** The legacy SelectListTheme plus the symbols/hover fields the host map adds. */
export type CompatSelectListTheme = SelectListTheme & {
  symbols: CompatSymbolTheme;
  hovered: (text: string) => string;
};

/** The symbol preset a theme draws with, when it exposes one. */
export function symbolPreset(theme: CompatTheme): string | undefined {
  return "symbols" in theme ? theme.symbols.preset : theme.getSymbolPreset?.();
}

export function createSymbolTheme(theme: CompatTheme): CompatSymbolTheme {
  if ("symbols" in theme) {
    const symbols = theme.symbols;
    return {
      cursor: symbols.symbol("nav.cursor") || "›",
      inputCursor: symbols.preset === "ascii" ? "|" : "▏",
      boxRound: symbols.box,
      boxSharp: symbols.sharp,
      table: symbols.sharp,
      quoteBorder: symbols.symbol("md.quoteBorder") || "│",
      hrChar: symbols.symbol("md.hrChar") || "─",
      colorSwatch: symbols.symbol("md.colorSwatch") || "■",
      spinnerFrames: [...symbols.activityFrames],
    };
  }
  return {
    cursor: theme.nav.cursor,
    inputCursor: theme.getSymbolPreset() === "ascii" ? "|" : "▏",
    boxRound: theme.boxRound,
    boxSharp: theme.boxSharp,
    table: theme.boxSharp,
    quoteBorder: theme.md.quoteBorder,
    hrChar: theme.md.hrChar,
    colorSwatch: theme.md.colorSwatch,
    spinnerFrames: [...theme.getSpinnerFrames("activity")],
  };
}

export function createMarkdownTheme(theme: CompatTheme): CompatMarkdownTheme {
  return {
    heading: (text) => theme.fg("mdHeading", text),
    link: (text) => theme.fg("mdLink", text),
    linkUrl: (text) => theme.fg("mdLinkUrl", text),
    code: (text) => theme.fg("mdCode", text),
    codeBlock: (text) => theme.fg("mdCodeBlock", text),
    codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
    quote: (text) => theme.fg("mdQuote", text),
    quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
    hr: (text) => theme.fg("mdHr", text),
    listBullet: (text) => theme.fg("mdListBullet", text),
    bold: (text) => theme.bold(text),
    italic: (text) => theme.italic(text),
    strikethrough: (text) => theme.strikethrough(text),
    underline: (text) => theme.underline(text),
    highlightCode: (code) => code.split("\n").map((line) => theme.fg("mdCodeBlock", line)),
    symbols: createSymbolTheme(theme),
  };
}

export function createSelectListTheme(theme: CompatTheme): CompatSelectListTheme {
  return {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("muted", text),
    noMatch: (text) => theme.fg("muted", text),
    symbols: createSymbolTheme(theme),
    hovered: (text) => theme.bg("selectedBg", text),
  };
}
