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

type ContainerFrame = { readonly kind: "quote" } | { readonly kind: "list"; readonly indent: number };

interface OpeningFence {
  readonly start: number;
  readonly afterLine: number;
  readonly char: "`" | "~";
  readonly length: number;
  readonly containers: readonly ContainerFrame[];
  readonly hasQuote: boolean;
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

function findFirstNonWhitespace(text: string, start: number, end: number): number {
  let pos = start;
  while (pos < end) {
    const ch = text[pos];
    if (ch !== " " && ch !== "\t" && ch !== "\r") return pos;
    pos += 1;
  }
  return end;
}

function isBlankSlice(text: string, start: number, end: number): boolean {
  return findFirstNonWhitespace(text, start, end) === end;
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

function measureListPadding(
  text: string,
  markerEnd: number,
  lineEnd: number,
  startCol: number,
): { readonly wsEnd: number; readonly padCols: number } {
  let pos = markerEnd;
  let col = startCol;
  while (pos < lineEnd) {
    const ch = text[pos];
    if (ch === " ") {
      col += 1;
      pos += 1;
      continue;
    }
    if (ch === "\t") {
      col += 4 - (col % 4);
      pos += 1;
      continue;
    }
    break;
  }
  return { wsEnd: pos, padCols: col - startCol };
}

function matchContainerFrame(text: string, pos: number, end: number, frame: ContainerFrame): number {
  if (frame.kind === "quote") {
    const lead = skipUpToThreeSpaces(text, pos, end);
    if (text[lead.pos] !== ">") return -1;
    const after = lead.pos + 1;
    return after < end && text[after] === " " ? after + 1 : after;
  }
  const indented = advanceColumns(text, pos, end, frame.indent);
  return indented.cols < frame.indent ? -1 : indented.pos;
}

function matchContainerStack(
  text: string,
  start: number,
  end: number,
  stack: readonly ContainerFrame[],
): { readonly matched: number; readonly pos: number } {
  let pos = start;
  let matched = 0;
  for (const frame of stack) {
    const nextPos = matchContainerFrame(text, pos, end, frame);
    if (nextPos < 0) break;
    pos = nextPos;
    matched += 1;
  }
  return { matched, pos };
}

function peelOneContainer(
  text: string,
  pos: number,
  end: number,
): { readonly frame: ContainerFrame; readonly nextPos: number } | null {
  const lead = skipUpToThreeSpaces(text, pos, end);
  if (text[lead.pos] === ">") {
    const after = lead.pos + 1;
    const nextPos = after < end && text[after] === " " ? after + 1 : after;
    return { frame: { kind: "quote" }, nextPos };
  }
  const markerEnd = matchListMarkerEnd(text, lead.pos, end);
  if (markerEnd < 0) return null;
  const markerCols = markerEnd - pos;
  const pad = measureListPadding(text, markerEnd, end, markerCols);
  const blankAfterMarker = pad.wsEnd === end || text[pad.wsEnd] === "\r";
  if (blankAfterMarker || pad.padCols >= 5) {
    const nextPos = markerEnd < end ? markerEnd + 1 : markerEnd;
    return { frame: { kind: "list", indent: markerCols + 1 }, nextPos };
  }
  return { frame: { kind: "list", indent: markerCols + pad.padCols }, nextPos: pad.wsEnd };
}

function peelNewContainers(
  text: string,
  start: number,
  end: number,
  target: ContainerFrame[],
): { readonly addedCount: number; readonly pos: number; readonly addedQuote: boolean } {
  let pos = start;
  let addedCount = 0;
  let addedQuote = false;
  while (pos < end) {
    const step = peelOneContainer(text, pos, end);
    if (!step) break;
    target.push(step.frame);
    addedCount += 1;
    if (step.frame.kind === "quote") addedQuote = true;
    pos = step.nextPos;
  }
  return { addedCount, pos, addedQuote };
}

function matchOpeningFence(
  text: string,
  lineStart: number,
  nextLineStart: number,
  lineEnd: number,
  contentStart: number,
  containers: readonly ContainerFrame[],
  hasQuote: boolean,
): OpeningFence | null {
  const lead = skipUpToThreeSpaces(text, contentStart, lineEnd);
  const ch = text[lead.pos];
  if (ch !== "`" && ch !== "~") return null;
  let runEnd = lead.pos;
  while (runEnd < lineEnd && text[runEnd] === ch) {
    runEnd += 1;
  }
  const length = runEnd - lead.pos;
  if (length < 3) return null;
  if (ch === "`" && text.slice(runEnd, lineEnd).includes("`")) return null;
  return {
    start: lineStart,
    afterLine: nextLineStart,
    char: ch,
    length,
    containers: containers.slice(),
    hasQuote,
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

function consumeFencedBlock(text: string, fence: OpeningFence): MarkdownCodeInterval {
  let lineStart = fence.afterLine;
  while (lineStart < text.length) {
    const lineEnd = lineEndIndex(text, lineStart);
    const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
    const isBlank = findFirstNonWhitespace(text, lineStart, lineEnd) === lineEnd;
    if (isBlank && fence.hasQuote) return { start: fence.start, end: lineStart };
    if (isBlank) {
      lineStart = nextLineStart;
      continue;
    }
    const container = matchContainerStack(text, lineStart, lineEnd, fence.containers);
    if (container.matched < fence.containers.length) {
      return { start: fence.start, end: lineStart };
    }
    if (isClosingFenceSlice(text, container.pos, lineEnd, fence.char, fence.length)) {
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
    if (run.start < activeEnd) continue;
    const openerStart = run.escaped ? run.start + 1 : run.start;
    const openerLen = run.escaped ? run.length - 1 : run.length;
    if (openerLen === 0) continue;
    const bucket = runsByLength.get(openerLen);
    if (!bucket) continue;
    let cursor = cursorByLength.get(openerLen) ?? 0;
    while (cursor < bucket.length && bucket[cursor]! <= idx) {
      cursor += 1;
    }
    cursorByLength.set(openerLen, cursor);
    if (cursor >= bucket.length) continue;
    const closeRun = runs[bucket[cursor]!]!;
    out.push({ start: openerStart, end: closeRun.end });
    activeEnd = closeRun.end;
    cursorByLength.set(openerLen, cursor + 1);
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

function findFirstQuoteIndex(containers: readonly ContainerFrame[]): number {
  for (let i = 0; i < containers.length; i += 1) {
    if (containers[i]!.kind === "quote") return i;
  }
  return -1;
}

function truncateAtQuote(openContainers: ContainerFrame[], firstQuoteIndex: number): number {
  if (firstQuoteIndex < 0) return -1;
  openContainers.length = firstQuoteIndex;
  return -1;
}

/**
 * Scans Markdown fenced code blocks (backtick and tilde, including nested blockquote/list
 * container fences and list continuation fences) and balanced inline code spans (including
 * multiline inline code spans within a block) in strict O(N) time so mention scanning and trigger
 * detection share one document-wide map.
 */
export function computeMarkdownCodeIntervals(text: string): readonly MarkdownCodeInterval[] {
  const intervals: MarkdownCodeInterval[] = [];
  const openContainers: ContainerFrame[] = [];
  let firstQuoteIndex = -1;
  let lineStart = 0;
  let paraStart = -1;

  while (lineStart < text.length) {
    const lineEnd = lineEndIndex(text, lineStart);
    const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
    const nonSpace = findFirstNonWhitespace(text, lineStart, lineEnd);

    if (nonSpace === lineEnd) {
      flushInlineParagraph(text, paraStart, lineStart, intervals);
      paraStart = -1;
      firstQuoteIndex = truncateAtQuote(openContainers, firstQuoteIndex);
      lineStart = nextLineStart;
      continue;
    }

    const prevCount = openContainers.length;
    const kept = matchContainerStack(text, lineStart, lineEnd, openContainers);
    openContainers.length = kept.matched;
    if (firstQuoteIndex >= openContainers.length) firstQuoteIndex = -1;

    const beforeAdd = openContainers.length;
    const added = peelNewContainers(text, kept.pos, lineEnd, openContainers);
    if (firstQuoteIndex < 0 && added.addedQuote) {
      firstQuoteIndex = findFirstQuoteIndex(openContainers);
    }
    if (added.pos === lineEnd || findFirstNonWhitespace(text, added.pos, lineEnd) === lineEnd) {
      flushInlineParagraph(text, paraStart, lineStart, intervals);
      paraStart = -1;
      lineStart = nextLineStart;
      continue;
    }

    const fence = matchOpeningFence(
      text,
      lineStart,
      nextLineStart,
      lineEnd,
      added.pos,
      openContainers,
      firstQuoteIndex >= 0,
    );
    if (fence) {
      flushInlineParagraph(text, paraStart, lineStart, intervals);
      paraStart = -1;
      const block = consumeFencedBlock(text, fence);
      intervals.push(block);
      lineStart = block.end;
      continue;
    }
    if (isAtxHeading(text, added.pos, lineEnd)) {
      flushInlineParagraph(text, paraStart, lineStart, intervals);
      paraStart = -1;
      collectInlineBacktickSpans(text, added.pos, lineEnd, intervals);
      lineStart = nextLineStart;
      continue;
    }
    if (paraStart >= 0 && (kept.matched < prevCount || beforeAdd < openContainers.length)) {
      collectInlineBacktickSpans(text, paraStart, lineStart, intervals);
      paraStart = -1;
    }
    if (paraStart < 0) paraStart = lineStart;
    lineStart = nextLineStart;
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

interface MentionProviderState {
  snapshot: unknown;
  version: number;
  enabled: boolean;
  specs: readonly InlineReplacementSpec[];
}

function evaluateMentionProvider(
  state: MentionProviderState,
  options: MentionInlineReplacementPluginOptions | undefined,
  textSnapshot: SnapshotTextLike,
): readonly InlineReplacementSpec[] {
  const enabled = options?.isEnabled ? options.isEnabled() : true;
  if (!enabled) {
    state.snapshot = textSnapshot;
    state.enabled = false;
    state.specs = EMPTY_REPLACEMENT_SPECS;
    return EMPTY_REPLACEMENT_SPECS;
  }
  const hasExplicitVersion = options?.getKnownPathsVersion !== undefined;
  const version = hasExplicitVersion ? options.getKnownPathsVersion() : -1;
  if (hasExplicitVersion && state.snapshot === textSnapshot && state.version === version && state.enabled) {
    return state.specs;
  }
  const doc = getCachedMarkdownDocument(textSnapshot);
  const specs = buildMentionReplacementSpecs(doc.text, options?.getKnownPaths?.(), doc.codeIntervals);
  state.snapshot = textSnapshot;
  state.version = version;
  state.enabled = true;
  state.specs = specs;
  return specs;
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
  const state: MentionProviderState = {
    snapshot: null,
    version: -1,
    enabled: false,
    specs: EMPTY_REPLACEMENT_SPECS,
  };
  const provider = ({ textSnapshot }: { readonly textSnapshot: SnapshotTextLike }) =>
    evaluateMentionProvider(state, options, textSnapshot);

  return {
    name: "workbench.composer-mentions",
    refresh() {
      for (const registration of Array.from(registrations)) {
        registration.invalidate();
      }
    },
    activate(context) {
      const registration = context.registerInlineReplacementProvider(provider, {
        trigger: "edit",
        priority: options?.priority ?? 10,
      });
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
