import { resolveColorScheme } from "./theme";

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface TerminalTokenColors {
  readonly background: RgbColor;
  readonly foreground: RgbColor;
  readonly cursor: RgbColor;
  readonly cursorAccent: RgbColor;
  readonly selectionBackground: RgbColor;
  readonly selectionForeground: RgbColor;
  readonly ansi: readonly RgbColor[];
}

const NUMBER = String.raw`[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?`;
const CHANNEL = `(${NUMBER}|none)`;
const SPACE_RGB = new RegExp(
  String.raw`^rgba?\(\s*${CHANNEL}\s+${CHANNEL}\s+${CHANNEL}(?:\s*/\s*${CHANNEL}%?)?\s*\)$`,
  "i",
);
const LEGACY_RGB = new RegExp(
  String.raw`^rgba?\(\s*(${NUMBER})\s*,\s*(${NUMBER})\s*,\s*(${NUMBER})(?:\s*,\s*(${NUMBER})%?)?\s*\)$`,
  "i",
);
const SRGB = new RegExp(
  String.raw`^color\(\s*srgb\s+${CHANNEL}\s+${CHANNEL}\s+${CHANNEL}(?:\s*/\s*${CHANNEL}%?)?\s*\)$`,
  "i",
);
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

interface TerminalColorToken {
  readonly name: string;
  readonly light: number;
  readonly dark: number;
}

const SURFACE = {
  background: { name: "--wb-term-bg", light: 0xffffff, dark: 0x0f1117 },
  foreground: { name: "--wb-term-fg", light: 0x111318, dark: 0xeef1f6 },
  cursor: { name: "--wb-term-cursor", light: 0x1a4be0, dark: 0x5ab9fc },
  cursorAccent: { name: "--wb-term-cursor-accent", light: 0xffffff, dark: 0x0f1117 },
  selectionBackground: { name: "--wb-term-selection", light: 0xcfe0ff, dark: 0x1f3b5c },
  selectionForeground: { name: "--wb-term-selection-fg", light: 0x111318, dark: 0xeef1f6 },
} satisfies Record<string, TerminalColorToken>;

const ANSI_DEFAULTS = [
  [0x181b20, 0x1e2430],
  [0xc81e2b, 0xf87171],
  [0x15803d, 0x4ade80],
  [0x9a5b00, 0xf2c779],
  [0x1a4be0, 0x5ab9fc],
  [0x7e22ce, 0xc084fc],
  [0x0f766e, 0x5eead4],
  [0x4a4e57, 0xcbd5e1],
  [0x646973, 0x64748b],
  [0xdc2626, 0xfca5a5],
  [0x16a34a, 0x86efac],
  [0xb45309, 0xfde68a],
  [0x2563eb, 0x93c5fd],
  [0x9333ea, 0xd8b4fe],
  [0x0d9488, 0x99f6e4],
  [0x111111, 0xf8fafc],
] as const;

const ANSI = ANSI_DEFAULTS.map(([light, dark], index): TerminalColorToken => ({
  name: `--wb-term-ansi-${index}`,
  light,
  dark,
}));
const TERMINAL_TOKEN_NAMES = Object.values(SURFACE)
  .concat(ANSI)
  .map(({ name }) => name);

function byte(value: string | undefined, scale: number): number {
  if (!value || value.toLowerCase() === "none") return 0;
  return Math.max(0, Math.min(255, Math.round(Number(value) * scale)));
}

function rgbFromMatch(match: RegExpExecArray, scale: number): RgbColor {
  return { r: byte(match[1], scale), g: byte(match[2], scale), b: byte(match[3], scale) };
}

function rgbFromHex(value: number): RgbColor {
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

/** Parses serialized sRGB channels into 8-bit RGB. RGB alpha is discarded. */
export function parseCssColor(value: string): RgbColor | undefined {
  const trimmed = value.trim();
  const rgb = LEGACY_RGB.exec(trimmed) ?? SPACE_RGB.exec(trimmed);
  if (rgb) return rgbFromMatch(rgb, 1);

  const srgb = SRGB.exec(trimmed);
  if (srgb) return rgbFromMatch(srgb, 255);

  const hex = HEX.exec(trimmed)?.[1];
  if (!hex) return undefined;
  const expanded = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
  return rgbFromHex(Number.parseInt(expanded, 16));
}

function readColors(host: Element, tokens: readonly string[]): readonly (RgbColor | undefined)[] {
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  if (!view) return tokens.map(() => undefined);

  const style = view.getComputedStyle(host);
  const values = tokens.map((token) => style.getPropertyValue(token).trim());
  const { color, colorScheme } = style;
  const group = doc.createElement("span");
  group.style.setProperty("display", "none", "important");
  const probes = values.map((value) => {
    const probe = doc.createElement("span");
    probe.style.setProperty("color", color, "important");
    probe.style.setProperty("color-scheme", colorScheme, "important");
    probe.style.setProperty(
      "background-color",
      value ? `color(from ${value} srgb r g b / 1)` : "transparent",
      "important",
    );
    return group.appendChild(probe);
  });

  host.appendChild(group);
  try {
    return probes.map((probe) => {
      // An unresolved value computes to the non-inherited transparent initial background.
      const match = SRGB.exec(view.getComputedStyle(probe).backgroundColor);
      return match ? rgbFromMatch(match, 255) : undefined;
    });
  } finally {
    group.remove();
  }
}

/** Resolves a CSS color token to opaque 8-bit sRGB, or undefined when it is missing or invalid. */
export function resolveTokenRgb(host: Element, tokenName: string): RgbColor | undefined {
  return readColors(host, [tokenName])[0];
}

const reportedTokens = new WeakMap<Element, Set<string>>();

function reportFallback(host: Element, token: string): void {
  let reported = reportedTokens.get(host);
  if (!reported) {
    reported = new Set();
    reportedTokens.set(host, reported);
  }
  if (reported.has(token)) return;
  reported.add(token);
  host.ownerDocument.defaultView?.console.warn(
    `Workbench could not resolve terminal color ${token}. Using the default.`,
  );
}

/**
 * Resolves CSS colors in the host and clips their sRGB channels to 8-bit. Terminal colors
 * are opaque. Configure canvas opacity separately. Missing or invalid tokens use the
 * Workbench default palette for the effective light/dark scheme.
 */
export function readTerminalTokenColors(host: Element): TerminalTokenColors {
  const resolved = readColors(host, TERMINAL_TOKEN_NAMES);
  const palette = new Map(TERMINAL_TOKEN_NAMES.map((name, index) => [name, resolved[index]]));
  let scheme: ReturnType<typeof resolveColorScheme> | undefined;
  const read = (token: TerminalColorToken): RgbColor => {
    const color = palette.get(token.name);
    if (color) return color;
    reportFallback(host, token.name);
    scheme ??= resolveColorScheme(host);
    return rgbFromHex(token[scheme]);
  };

  return {
    background: read(SURFACE.background),
    foreground: read(SURFACE.foreground),
    cursor: read(SURFACE.cursor),
    cursorAccent: read(SURFACE.cursorAccent),
    selectionBackground: read(SURFACE.selectionBackground),
    selectionForeground: read(SURFACE.selectionForeground),
    ansi: ANSI.map(read),
  };
}
