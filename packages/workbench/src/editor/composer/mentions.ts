import type {
  EditorInlineReplacementRegistration,
  EditorPlugin,
  InlineReplacementSpec,
} from "@singapore-editor/dom";

export interface ComposerMentionItem {
  readonly id: string;
  readonly path: string;
  readonly label?: string;
  readonly detail?: string;
}

export interface ComposerSlashCommand {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly insertText?: string;
}

export interface ComposerMentionRange {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly path: string;
  readonly label: string;
}

export interface ComposerTriggerMatch {
  readonly kind: "mention" | "slash";
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

export interface MarkdownCodeInterval {
  readonly start: number;
  readonly end: number;
  readonly unclosed?: boolean;
}

export interface MentionInlineReplacementPluginOptions {
  readonly getKnownPaths?: () => ReadonlySet<string> | undefined;
  readonly getKnownPathsVersion?: () => number;
  readonly isEnabled?: () => boolean;
  readonly priority?: number;
}

export interface MentionInlineReplacementPlugin extends EditorPlugin {
  refresh(): void;
}

const NEEDS_BRACKET_RE = /[\s)\]},;!?\\[\]]|[.,;:!?*_~]$/;
const MARKDOWN_INLINE_MARKER_RE = /[*_~]/;
const MENTION_LEAD_BOUNDARY_RE = /[\s([{]/;
const PLAIN_TOKEN_STOP_RE = /[\s)\]},;!?`]/;
const TRAILING_STRIP_CHAR_RE = /[.,;:!?)\]}*_~]/;
const HEURISTIC_PATH_RE = /^[^./][^/]*\.[A-Za-z][A-Za-z0-9_-]{0,9}$/;
const LINE_BREAK_RE = /[\r\n]/;
const EMPTY_REPLACEMENT_SPECS: readonly InlineReplacementSpec[] = [];

interface OpeningFence {
  readonly start: number;
  readonly afterLine: number;
  readonly char: "`" | "~";
  readonly length: number;
}

function lineEndIndex(text: string, lineStart: number): number {
  const nl = text.indexOf("\n", lineStart);
  return nl >= 0 ? nl : text.length;
}

function matchOpeningFence(text: string, lineStart: number): OpeningFence | null {
  const lineEnd = lineEndIndex(text, lineStart);
  let pos = lineStart;
  let spaces = 0;
  while (pos < lineEnd && text[pos] === " " && spaces < 3) {
    pos += 1;
    spaces += 1;
  }
  const ch = text[pos];
  if (ch !== "`" && ch !== "~") return null;
  let runEnd = pos;
  while (runEnd < lineEnd && text[runEnd] === ch) {
    runEnd += 1;
  }
  const length = runEnd - pos;
  if (length < 3) return null;
  if (ch === "`" && text.slice(runEnd, lineEnd).includes("`")) return null;
  const afterLine = lineEnd < text.length ? lineEnd + 1 : lineEnd;
  return { start: lineStart, afterLine, char: ch, length };
}

function isClosingFence(
  text: string,
  lineStart: number,
  lineEnd: number,
  char: "`" | "~",
  minLength: number,
): boolean {
  let pos = lineStart;
  let spaces = 0;
  while (pos < lineEnd && text[pos] === " " && spaces < 3) {
    pos += 1;
    spaces += 1;
  }
  let runEnd = pos;
  while (runEnd < lineEnd && text[runEnd] === char) {
    runEnd += 1;
  }
  if (runEnd - pos < minLength) return false;
  for (let i = runEnd; i < lineEnd; i += 1) {
    const rest = text[i];
    if (rest !== " " && rest !== "\t" && rest !== "\r") return false;
  }
  return true;
}

function consumeFencedBlock(text: string, fence: OpeningFence): MarkdownCodeInterval {
  let lineStart = fence.afterLine;
  while (lineStart < text.length) {
    const lineEnd = lineEndIndex(text, lineStart);
    const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
    if (isClosingFence(text, lineStart, lineEnd, fence.char, fence.length)) {
      return { start: fence.start, end: nextLineStart };
    }
    lineStart = nextLineStart;
  }
  return { start: fence.start, end: text.length, unclosed: true };
}

function countBacktickRun(text: string, start: number): number {
  let end = start;
  while (end < text.length && text[end] === "`") {
    end += 1;
  }
  return end;
}

function isBlankLine(text: string, lineStart: number, lineEnd: number): boolean {
  for (let i = lineStart; i < lineEnd; i += 1) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t" && ch !== "\r") return false;
  }
  return true;
}

function findInlineParagraphEnd(text: string, from: number): number {
  let lineStart = lineEndIndex(text, from);
  while (lineStart < text.length) {
    lineStart += 1;
    const lineEnd = lineEndIndex(text, lineStart);
    if (isBlankLine(text, lineStart, lineEnd) || matchOpeningFence(text, lineStart)) {
      return lineStart;
    }
    lineStart = lineEnd;
  }
  return text.length;
}

function findClosingBackticks(text: string, searchStart: number, count: number, limit: number): number {
  let pos = searchStart;
  while (pos < limit) {
    const nextTick = text.indexOf("`", pos);
    if (nextTick < 0 || nextTick >= limit) return -1;
    const runEnd = countBacktickRun(text, nextTick);
    if (runEnd - nextTick === count) return runEnd;
    pos = runEnd;
  }
  return -1;
}

/**
 * Scans Markdown fenced code blocks (backtick and tilde) and balanced inline code spans (including
 * multiline inline code spans) in O(N) once per snapshot so mention scanning and trigger detection
 * share one document-wide code-exclusion map.
 */
export function computeMarkdownCodeIntervals(text: string): readonly MarkdownCodeInterval[] {
  const intervals: MarkdownCodeInterval[] = [];
  const noMatchBefore = new Map<number, number>();
  let cachedParagraphEnd = -1;
  let i = 0;
  let atLineStart = true;

  while (i < text.length) {
    if (atLineStart) {
      const fence = matchOpeningFence(text, i);
      if (fence) {
        const block = consumeFencedBlock(text, fence);
        intervals.push(block);
        i = block.end;
        atLineStart = true;
        continue;
      }
    }
    const ch = text[i];
    if (ch === "\n") {
      i += 1;
      atLineStart = true;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length && text[i + 1] !== "\n") {
      i += 2;
      atLineStart = false;
      continue;
    }
    if (ch === "`") {
      const runEnd = countBacktickRun(text, i);
      const count = runEnd - i;
      if (i >= cachedParagraphEnd) {
        cachedParagraphEnd = findInlineParagraphEnd(text, i);
      }
      const prevMiss = noMatchBefore.get(count) ?? -1;
      const closeEnd =
        prevMiss >= cachedParagraphEnd ? -1 : findClosingBackticks(text, runEnd, count, cachedParagraphEnd);
      if (closeEnd > 0) {
        intervals.push({ start: i, end: closeEnd });
        i = closeEnd;
        atLineStart = false;
        continue;
      }
      noMatchBefore.set(count, cachedParagraphEnd);
      i = runEnd;
      atLineStart = false;
      continue;
    }
    i += 1;
    atLineStart = false;
  }

  return intervals;
}

function findIntervalContaining(
  intervals: readonly MarkdownCodeInterval[],
  offset: number,
  forCursor: boolean,
): MarkdownCodeInterval | null {
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid]!.end <= offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const startIdx = Math.max(0, lo - 1);
  const endIdx = Math.min(intervals.length - 1, lo);
  for (let idx = startIdx; idx <= endIdx; idx += 1) {
    const interval = intervals[idx]!;
    if (forCursor) {
      const inside = interval.unclosed
        ? interval.start < offset && offset <= interval.end
        : interval.start < offset && offset < interval.end;
      if (inside) return interval;
      continue;
    }
    if (interval.start <= offset && offset < interval.end) return interval;
  }
  return null;
}

/**
 * Formats a workspace file path into its canonical `@`-mention text token.
 * Paths containing spaces, commas, brackets, backslashes, or trailing delimiters/punctuation use
 * reversible `@[...]` escaping (`\\` and `\]`) so round-trips stay lossless.
 */
export function formatMentionToken(filePath: string): string {
  if (filePath.length === 0) return "";
  if (!NEEDS_BRACKET_RE.test(filePath)) return `@${filePath}`;
  const escaped = filePath.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
  return `@[${escaped}]`;
}

function basenameLabel(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
}

/**
 * Returns true when `@` at `atIndex` sits at a valid mention lead boundary, walking backward across
 * contiguous Markdown inline openers (`*`, `_`, `~`) while still rejecting email addresses such as
 * `user@example.com` and `user_@example.com`.
 */
export function isMentionLeadBoundary(text: string, atIndex: number): boolean {
  let idx = atIndex - 1;
  while (idx >= 0 && MARKDOWN_INLINE_MARKER_RE.test(text[idx] ?? "")) {
    idx -= 1;
  }
  if (idx < 0) return true;
  return MENTION_LEAD_BOUNDARY_RE.test(text[idx] ?? "");
}

function matchBracketMention(
  text: string,
  start: number,
  knownPaths?: ReadonlySet<string>,
): ComposerMentionRange | null {
  if (text[start + 1] !== "[") return null;
  let decoded = "";
  let i = start + 2;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      decoded += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "]") {
      if (!decoded) return null;
      if (knownPaths && !knownPaths.has(decoded)) return null;
      const end = i + 1;
      return { start, end, raw: text.slice(start, end), path: decoded, label: `@${basenameLabel(decoded)}` };
    }
    decoded += ch;
    i += 1;
  }
  return null;
}

function resolvePlainMention(
  text: string,
  start: number,
  rawEnd: number,
  knownPaths?: ReadonlySet<string>,
): ComposerMentionRange | null {
  const rawPath = text.slice(start + 1, rawEnd);
  if (!rawPath) return null;

  if (knownPaths) {
    let end = rawEnd;
    while (end > start + 1) {
      const candidate = text.slice(start + 1, end);
      if (knownPaths.has(candidate)) {
        return {
          start,
          end,
          raw: text.slice(start, end),
          path: candidate,
          label: `@${basenameLabel(candidate)}`,
        };
      }
      if (!TRAILING_STRIP_CHAR_RE.test(text[end - 1] ?? "")) break;
      end -= 1;
    }
    return null;
  }

  let end = rawEnd;
  while (end > start + 1 && TRAILING_STRIP_CHAR_RE.test(text[end - 1] ?? "")) {
    end -= 1;
  }
  const candidate = text.slice(start + 1, end);
  const qualifies = candidate.length > 0 && (candidate.includes("/") || HEURISTIC_PATH_RE.test(candidate));
  if (!qualifies) return null;
  return {
    start,
    end,
    raw: text.slice(start, end),
    path: candidate,
    label: `@${basenameLabel(candidate)}`,
  };
}

/**
 * Scans prompt text for canonical `@path` / `@[path with spaces]` file mentions while ignoring
 * email addresses (`user@example.com`, `user_@example.com`) and Markdown code spans/fenced blocks.
 * When `knownPaths` is supplied, only matching paths become chips; otherwise any path containing
 * `/` or a file extension (`name.ext`) qualifies.
 */
export function findMentionRanges(
  text: string,
  knownPaths?: ReadonlySet<string>,
  codeIntervals?: readonly MarkdownCodeInterval[],
): readonly ComposerMentionRange[] {
  const intervals = codeIntervals ?? computeMarkdownCodeIntervals(text);
  const out: ComposerMentionRange[] = [];
  let i = 0;
  let intervalIdx = 0;

  while (i < text.length) {
    while (intervalIdx < intervals.length && intervals[intervalIdx]!.end <= i) {
      intervalIdx += 1;
    }
    const activeCode = intervals[intervalIdx];
    if (activeCode && activeCode.start <= i && i < activeCode.end) {
      i = activeCode.end;
      continue;
    }

    if (text[i] !== "@" || !isMentionLeadBoundary(text, i)) {
      i += 1;
      continue;
    }

    if (text[i + 1] === "[") {
      const bracketMatch = matchBracketMention(text, i, knownPaths);
      if (bracketMatch) {
        out.push(bracketMatch);
        i = bracketMatch.end;
        continue;
      }
      i += 1;
      continue;
    }

    let rawEnd = i + 1;
    while (rawEnd < text.length && !PLAIN_TOKEN_STOP_RE.test(text[rawEnd] ?? "")) {
      rawEnd += 1;
    }
    const plainMatch = resolvePlainMention(text, i, rawEnd, knownPaths);
    if (plainMatch) {
      out.push(plainMatch);
      i = plainMatch.end;
      continue;
    }
    i += 1;
  }

  return out;
}

/**
 * Detects an active `@query` mention trigger or `/query` slash-command trigger ending at
 * document-absolute `cursorOffset`, respecting Markdown inline openers (`**@App|`) and suppressing
 * triggers inside backtick/tilde fenced blocks and inline code spans.
 */
export function findTriggerAtCursor(
  text: string,
  cursorOffset: number,
  codeIntervals?: readonly MarkdownCodeInterval[],
): ComposerTriggerMatch | null {
  const clamped = Math.max(0, Math.min(cursorOffset, text.length));
  if (clamped === 0) return null;
  const intervals = codeIntervals ?? computeMarkdownCodeIntervals(text);
  if (findIntervalContaining(intervals, clamped, true)) return null;

  let pos = clamped;
  while (pos > 0) {
    const ch = text[pos - 1] ?? "";
    if (/\s/.test(ch)) break;
    if (ch === "`") return null;
    if (ch === "@" && isMentionLeadBoundary(text, pos - 1)) {
      return { kind: "mention", start: pos - 1, end: clamped, query: text.slice(pos, clamped) };
    }
    if (ch === "(" || ch === "[" || ch === "{") break;
    pos -= 1;
  }

  if (pos < clamped && text[pos] === "/" && (pos === 0 || /\s/.test(text[pos - 1] ?? ""))) {
    return { kind: "slash", start: pos, end: clamped, query: text.slice(pos + 1, clamped) };
  }
  return null;
}

function isRenderableInlineMention(mention: ComposerMentionRange): boolean {
  return !LINE_BREAK_RE.test(mention.raw) && !LINE_BREAK_RE.test(mention.label);
}

export function buildMentionReplacementSpecs(
  text: string,
  knownPaths: ReadonlySet<string> | undefined,
  codeIntervals?: readonly MarkdownCodeInterval[],
): InlineReplacementSpec[] {
  const mentions = findMentionRanges(text, knownPaths, codeIntervals).filter(isRenderableInlineMention);
  if (mentions.length === 0) return [];
  return mentions.map((mention): InlineReplacementSpec => ({
    id: `mention:${mention.start}:${mention.end}`,
    key: `mention:${mention.path}:${mention.start}`,
    startIndex: mention.start,
    endIndex: mention.end,
    text: mention.label,
    kind: "mention",
    className: "wb-composer-mention-chip",
    reveal: "never",
    atomic: true,
    render(container, displayText) {
      const chip = (container.ownerDocument ?? document).createElement("span");
      chip.className = "wb-composer-mention-chip-inner";
      chip.dataset.wbMentionChip = mention.path;
      chip.textContent = displayText;
      chip.title = mention.path;
      container.replaceChildren(chip);
      return {
        dispose() {
          container.replaceChildren();
        },
      };
    },
  }));
}

/**
 * Singapore `EditorPlugin` rendering canonical `@file` mention spans as atomic inline replacement
 * chips (`reveal: "never"`, `atomic: true`, stable `key`) at high priority (`10` by default) so
 * mentions compose cleanly over Markdown links (`-5`) and Markdown formatting (`-10`) via
 * Singapore's document-wide group-atomic arbitration.
 */
export function createMentionInlineReplacementPlugin(
  options?: MentionInlineReplacementPluginOptions,
): MentionInlineReplacementPlugin {
  const registrations = new Set<EditorInlineReplacementRegistration>();
  let cacheSnapshot: unknown = null;
  let cacheVersion = -1;
  let cacheEnabled = false;
  let cacheSpecs: readonly InlineReplacementSpec[] = EMPTY_REPLACEMENT_SPECS;

  return {
    name: "workbench.composer-mentions",
    refresh() {
      for (const registration of Array.from(registrations)) {
        registration.invalidate();
      }
    },
    activate(context) {
      const registration = context.registerInlineReplacementProvider(
        ({ textSnapshot }) => {
          const enabled = options?.isEnabled ? options.isEnabled() : true;
          if (!enabled) {
            cacheSnapshot = textSnapshot;
            cacheEnabled = false;
            cacheSpecs = EMPTY_REPLACEMENT_SPECS;
            return EMPTY_REPLACEMENT_SPECS;
          }
          const hasExplicitVersion = options?.getKnownPathsVersion !== undefined;
          const version = hasExplicitVersion ? options.getKnownPathsVersion() : -1;
          if (
            hasExplicitVersion &&
            cacheSnapshot === textSnapshot &&
            cacheVersion === version &&
            cacheEnabled
          ) {
            return cacheSpecs;
          }
          const text = textSnapshot.readRange(0, textSnapshot.length);
          const specs = buildMentionReplacementSpecs(text, options?.getKnownPaths?.());
          cacheSnapshot = textSnapshot;
          cacheVersion = version;
          cacheEnabled = true;
          cacheSpecs = specs;
          return specs;
        },
        { trigger: "edit", priority: options?.priority ?? 10 },
      );
      registrations.add(registration);
      return {
        dispose() {
          registrations.delete(registration);
          registration.dispose();
        },
      };
    },
  };
}
