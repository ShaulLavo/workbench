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

export interface SnapshotTextLike {
  readonly length: number;
  readRange(start: number, end: number): string;
}

export interface CachedMarkdownDocument {
  readonly text: string;
  readonly codeIntervals: readonly MarkdownCodeInterval[];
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

const NEEDS_BRACKET_RE = /[\s)\]},;!?\\[\]`]|[.,;:!?*_~]$/;
const MARKDOWN_INLINE_MARKER_RE = /[*_~]/;
const MENTION_LEAD_BOUNDARY_RE = /[\s([{]/;
const PLAIN_TOKEN_STOP_RE = /[\s)\]},;!?`]/;
const TRAILING_STRIP_CHAR_RE = /[.,;:!?)\]}*_~]/;
const HEURISTIC_PATH_RE = /^[^./][^/]*\.[A-Za-z][A-Za-z0-9_-]{0,9}$/;
const LINE_BREAK_RE = /[\r\n]/;
const EMPTY_REPLACEMENT_SPECS: readonly InlineReplacementSpec[] = [];
const snapshotDocumentCache = new WeakMap<object, CachedMarkdownDocument>();

interface ContainerLine {
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly nextLineStart: number;
  readonly quoteDepth: number;
  readonly listIndent: number;
  readonly hasListMarker: boolean;
  readonly contentStart: number;
}

interface OpeningFence {
  readonly start: number;
  readonly afterLine: number;
  readonly char: "`" | "~";
  readonly length: number;
  readonly quoteDepth: number;
  readonly listIndent: number;
}

interface BacktickRun {
  readonly start: number;
  readonly end: number;
  readonly length: number;
  readonly escaped: boolean;
}

function lineEndIndex(text: string, lineStart: number): number {
  const nl = text.indexOf("\n", lineStart);
  return nl >= 0 ? nl : text.length;
}

function isBlankSlice(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const ch = text[i];
    if (ch !== " " && ch !== "\t" && ch !== "\r") return false;
  }
  return true;
}

function skipUpToThreeSpaces(text: string, start: number, end: number): { pos: number; spaces: number } {
  let pos = start;
  let spaces = 0;
  while (pos < end && text[pos] === " " && spaces < 3) {
    pos += 1;
    spaces += 1;
  }
  return { pos, spaces };
}

function advanceColumns(
  text: string,
  start: number,
  end: number,
  targetCols: number,
): { pos: number; cols: number } {
  let pos = start;
  let cols = 0;
  while (pos < end && cols < targetCols) {
    const ch = text[pos];
    if (ch === " ") {
      cols += 1;
      pos += 1;
      continue;
    }
    if (ch === "\t") {
      cols += 4 - (cols % 4);
      pos += 1;
      continue;
    }
    break;
  }
  return { pos, cols };
}

function matchListMarkerEnd(text: string, start: number, end: number): number {
  const ch = text[start];
  if (ch === "-" || ch === "*" || ch === "+") {
    const next = start + 1;
    if (next === end || text[next] === " " || text[next] === "\t" || text[next] === "\r") {
      return next;
    }
    return -1;
  }
  let pos = start;
  while (pos < end && pos - start < 9) {
    const code = text.charCodeAt(pos);
    if (code < 48 || code > 57) break;
    pos += 1;
  }
  if (pos === start || pos >= end) return -1;
  const delim = text[pos];
  if (delim !== "." && delim !== ")") return -1;
  const after = pos + 1;
  if (after === end || text[after] === " " || text[after] === "\t" || text[after] === "\r") {
    return after;
  }
  return -1;
}

function peelBlockquotes(
  text: string,
  start: number,
  end: number,
  maxQuotes: number,
): { pos: number; count: number } {
  let pos = start;
  let count = 0;
  while (count < maxQuotes && pos < end) {
    const lead = skipUpToThreeSpaces(text, pos, end);
    if (text[lead.pos] !== ">") break;
    count += 1;
    pos = lead.pos + 1;
    if (pos < end && text[pos] === " ") pos += 1;
  }
  return { pos, count };
}

function parseContainerLine(text: string, lineStart: number): ContainerLine {
  const lineEnd = lineEndIndex(text, lineStart);
  const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
  const quotes = peelBlockquotes(text, lineStart, lineEnd, Number.MAX_SAFE_INTEGER);
  let pos = quotes.pos;
  let listIndent = 0;
  let hasListMarker = false;

  while (pos < lineEnd) {
    const lead = skipUpToThreeSpaces(text, pos, lineEnd);
    const markerEnd = matchListMarkerEnd(text, lead.pos, lineEnd);
    if (markerEnd < 0) break;
    hasListMarker = true;
    const afterSpace = markerEnd < lineEnd && text[markerEnd] === " " ? markerEnd + 1 : markerEnd;
    listIndent += afterSpace - pos;
    pos = afterSpace;
  }

  return {
    lineStart,
    lineEnd,
    nextLineStart,
    quoteDepth: quotes.count,
    listIndent,
    hasListMarker,
    contentStart: pos,
  };
}

function matchOpeningFence(text: string, line: ContainerLine): OpeningFence | null {
  const lead = skipUpToThreeSpaces(text, line.contentStart, line.lineEnd);
  const ch = text[lead.pos];
  if (ch !== "`" && ch !== "~") return null;
  let runEnd = lead.pos;
  while (runEnd < line.lineEnd && text[runEnd] === ch) {
    runEnd += 1;
  }
  const length = runEnd - lead.pos;
  if (length < 3) return null;
  if (ch === "`" && text.slice(runEnd, line.lineEnd).includes("`")) return null;
  return {
    start: line.lineStart,
    afterLine: line.nextLineStart,
    char: ch,
    length,
    quoteDepth: line.quoteDepth,
    listIndent: line.listIndent,
  };
}

function isClosingFenceSlice(
  text: string,
  start: number,
  end: number,
  char: "`" | "~",
  minLength: number,
): boolean {
  const lead = skipUpToThreeSpaces(text, start, end);
  let runEnd = lead.pos;
  while (runEnd < end && text[runEnd] === char) {
    runEnd += 1;
  }
  if (runEnd - lead.pos < minLength) return false;
  return isBlankSlice(text, runEnd, end);
}

function resolveFenceInnerStart(
  text: string,
  lineStart: number,
  lineEnd: number,
  fence: OpeningFence,
): number {
  const quotes = peelBlockquotes(text, lineStart, lineEnd, fence.quoteDepth);
  if (quotes.count < fence.quoteDepth) return -1;
  if (fence.listIndent === 0 || isBlankSlice(text, quotes.pos, lineEnd)) return quotes.pos;
  const indented = advanceColumns(text, quotes.pos, lineEnd, fence.listIndent);
  return indented.cols < fence.listIndent ? -1 : indented.pos;
}

function consumeFencedBlock(text: string, fence: OpeningFence): MarkdownCodeInterval {
  let lineStart = fence.afterLine;
  while (lineStart < text.length) {
    const lineEnd = lineEndIndex(text, lineStart);
    const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
    const innerStart = resolveFenceInnerStart(text, lineStart, lineEnd, fence);
    if (innerStart < 0) {
      return { start: fence.start, end: lineStart };
    }
    if (isClosingFenceSlice(text, innerStart, lineEnd, fence.char, fence.length)) {
      return { start: fence.start, end: nextLineStart };
    }
    lineStart = nextLineStart;
  }
  return { start: fence.start, end: text.length, unclosed: true };
}

function isAtxHeading(text: string, start: number, end: number): boolean {
  const lead = skipUpToThreeSpaces(text, start, end);
  let hashes = lead.pos;
  while (hashes < end && text[hashes] === "#") {
    hashes += 1;
  }
  const count = hashes - lead.pos;
  if (count < 1 || count > 6) return false;
  if (hashes === end) return true;
  const after = text[hashes];
  return after === " " || after === "\t" || after === "\r";
}

function collectBacktickRuns(text: string, start: number, end: number): readonly BacktickRun[] {
  const runs: BacktickRun[] = [];
  let i = start;
  let trailingBackslashes = 0;

  while (i < end) {
    const ch = text[i];
    if (ch === "\\") {
      trailingBackslashes += 1;
      i += 1;
      continue;
    }
    if (ch !== "`") {
      trailingBackslashes = 0;
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < end && text[runEnd] === "`") {
      runEnd += 1;
    }
    runs.push({
      start: i,
      end: runEnd,
      length: runEnd - i,
      escaped: (trailingBackslashes & 1) === 1,
    });
    trailingBackslashes = 0;
    i = runEnd;
  }
  return runs;
}

function collectInlineBacktickSpans(
  text: string,
  start: number,
  end: number,
  out: MarkdownCodeInterval[],
): void {
  if (end <= start) return;
  const runs = collectBacktickRuns(text, start, end);
  if (runs.length < 2) return;

  const runsByLength = new Map<number, number[]>();
  for (let idx = 0; idx < runs.length; idx += 1) {
    const len = runs[idx]!.length;
    const bucket = runsByLength.get(len);
    if (bucket) {
      bucket.push(idx);
    } else {
      runsByLength.set(len, [idx]);
    }
  }

  const cursorByLength = new Map<number, number>();
  let activeEnd = -1;
  for (let idx = 0; idx < runs.length; idx += 1) {
    const run = runs[idx]!;
    if (run.escaped || run.start < activeEnd) continue;
    const bucket = runsByLength.get(run.length);
    if (!bucket) continue;
    let cursor = cursorByLength.get(run.length) ?? 0;
    while (cursor < bucket.length && bucket[cursor]! <= idx) {
      cursor += 1;
    }
    cursorByLength.set(run.length, cursor);
    if (cursor >= bucket.length) continue;
    const closeRun = runs[bucket[cursor]!]!;
    out.push({ start: run.start, end: closeRun.end });
    activeEnd = closeRun.end;
    cursorByLength.set(run.length, cursor + 1);
  }
}

function flushInlineParagraph(
  text: string,
  paraStart: number,
  end: number,
  intervals: MarkdownCodeInterval[],
): void {
  if (paraStart < 0) return;
  collectInlineBacktickSpans(text, paraStart, end, intervals);
}

/**
 * Scans Markdown fenced code blocks (backtick and tilde, including blockquote/list container
 * fences) and balanced inline code spans (including multiline inline code spans within a block)
 * in strict O(N) time so mention scanning and trigger detection share one document-wide map.
 */
export function computeMarkdownCodeIntervals(text: string): readonly MarkdownCodeInterval[] {
  const intervals: MarkdownCodeInterval[] = [];
  let lineStart = 0;
  let paraStart = -1;
  let paraQuoteDepth = -1;

  while (lineStart < text.length) {
    const line = parseContainerLine(text, lineStart);
    const fence = matchOpeningFence(text, line);
    if (fence) {
      flushInlineParagraph(text, paraStart, line.lineStart, intervals);
      paraStart = -1;
      const block = consumeFencedBlock(text, fence);
      intervals.push(block);
      lineStart = block.end;
      continue;
    }
    if (isBlankSlice(text, line.contentStart, line.lineEnd)) {
      flushInlineParagraph(text, paraStart, line.lineStart, intervals);
      paraStart = -1;
      lineStart = line.nextLineStart;
      continue;
    }
    if (isAtxHeading(text, line.contentStart, line.lineEnd)) {
      flushInlineParagraph(text, paraStart, line.lineStart, intervals);
      paraStart = -1;
      collectInlineBacktickSpans(text, line.contentStart, line.lineEnd, intervals);
      lineStart = line.nextLineStart;
      continue;
    }
    if (paraStart >= 0 && (line.quoteDepth !== paraQuoteDepth || line.hasListMarker)) {
      collectInlineBacktickSpans(text, paraStart, line.lineStart, intervals);
      paraStart = -1;
    }
    if (paraStart < 0) {
      paraStart = line.lineStart;
      paraQuoteDepth = line.quoteDepth;
    }
    lineStart = line.nextLineStart;
  }

  flushInlineParagraph(text, paraStart, text.length, intervals);
  return intervals;
}

/**
 * Reads and caches `(text, codeIntervals)` once per immutable snapshot so cursor triggers,
 * inline mention chips, and known-path refreshes share a single scan.
 */
export function getCachedMarkdownDocument(snapshot: SnapshotTextLike): CachedMarkdownDocument {
  const existing = snapshotDocumentCache.get(snapshot);
  if (existing) return existing;
  const text = snapshot.readRange(0, snapshot.length);
  const entry: CachedMarkdownDocument = {
    text,
    codeIntervals: computeMarkdownCodeIntervals(text),
  };
  snapshotDocumentCache.set(snapshot, entry);
  return entry;
}

function isOffsetInsideInterval(interval: MarkdownCodeInterval, offset: number, forCursor: boolean): boolean {
  if (!forCursor) return interval.start <= offset && offset < interval.end;
  if (interval.unclosed) return interval.start < offset && offset <= interval.end;
  return interval.start < offset && offset < interval.end;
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
    if (isOffsetInsideInterval(interval, offset, forCursor)) return interval;
  }
  return null;
}

/**
 * Formats a workspace file path into its canonical `@`-mention text token.
 * Paths containing spaces, commas, brackets, backslashes, backticks, or trailing delimiters/punctuation
 * use reversible `@[...]` escaping (`\\`, `\]`, `` \` ``) so round-trips stay lossless.
 */
export function formatMentionToken(filePath: string): string {
  if (filePath.length === 0) return "";
  if (!NEEDS_BRACKET_RE.test(filePath)) return `@${filePath}`;
  const escaped = filePath.replace(/\\/g, "\\\\").replace(/\]/g, "\\]").replace(/`/g, "\\`");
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

function finalizeBracketMention(
  text: string,
  start: number,
  end: number,
  decoded: string,
  knownPaths?: ReadonlySet<string>,
): ComposerMentionRange | null {
  if (!decoded) return null;
  if (knownPaths && !knownPaths.has(decoded)) return null;
  return { start, end, raw: text.slice(start, end), path: decoded, label: `@${basenameLabel(decoded)}` };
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
      return finalizeBracketMention(text, start, i + 1, decoded, knownPaths);
    }
    decoded += ch;
    i += 1;
  }
  return null;
}

function resolveKnownPlainMention(
  text: string,
  start: number,
  rawEnd: number,
  knownPaths: ReadonlySet<string>,
): ComposerMentionRange | null {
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

function resolvePlainMention(
  text: string,
  start: number,
  rawEnd: number,
  knownPaths?: ReadonlySet<string>,
): ComposerMentionRange | null {
  if (rawEnd <= start + 1) return null;
  if (knownPaths) return resolveKnownPlainMention(text, start, rawEnd, knownPaths);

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

function matchMentionAt(
  text: string,
  start: number,
  knownPaths?: ReadonlySet<string>,
): ComposerMentionRange | null {
  if (text[start + 1] === "[") {
    return matchBracketMention(text, start, knownPaths);
  }
  let rawEnd = start + 1;
  while (rawEnd < text.length && !PLAIN_TOKEN_STOP_RE.test(text[rawEnd] ?? "")) {
    rawEnd += 1;
  }
  return resolvePlainMention(text, start, rawEnd, knownPaths);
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

    const match = matchMentionAt(text, i, knownPaths);
    if (match) {
      out.push(match);
      i = match.end;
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
          const doc = getCachedMarkdownDocument(textSnapshot);
          const specs = buildMentionReplacementSpecs(doc.text, options?.getKnownPaths?.(), doc.codeIntervals);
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
