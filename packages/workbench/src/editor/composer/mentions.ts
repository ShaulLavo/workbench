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

interface LineCursor {
  readonly pos: number;
  readonly col: number;
  readonly partialSpaces: number;
}

interface OpeningFence {
  readonly start: number;
  readonly afterLine: number;
  readonly char: "`" | "~";
  readonly length: number;
  readonly containers: readonly ContainerFrame[];
  readonly quoteIndices: readonly number[];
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

function findLastNonWhitespace(text: string, start: number, end: number): number {
  let pos = end;
  while (pos > start) {
    const ch = text[pos - 1];
    if (ch !== " " && ch !== "\t" && ch !== "\r") return pos;
    pos -= 1;
  }
  return start;
}

function consumeWhitespaceCols(
  text: string,
  cursor: LineCursor,
  end: number,
  maxCols: number,
): { readonly cursor: LineCursor; readonly consumed: number } {
  let pos = cursor.pos;
  let col = cursor.col;
  let partialSpaces = cursor.partialSpaces;
  let consumed = 0;

  if (partialSpaces > 0) {
    const take = Math.min(partialSpaces, maxCols);
    partialSpaces -= take;
    col += take;
    consumed += take;
  }

  while (consumed < maxCols && pos < end) {
    const ch = text[pos];
    if (ch === " ") {
      col += 1;
      consumed += 1;
      pos += 1;
      continue;
    }
    if (ch !== "\t") break;
    const width = 4 - (col % 4);
    const take = Math.min(width, maxCols - consumed);
    partialSpaces = width - take;
    col += take;
    consumed += take;
    pos += 1;
  }

  return { cursor: { pos, col, partialSpaces }, consumed };
}

function skipOptionalQuoteSpace(text: string, pos: number, end: number, col: number): LineCursor {
  if (pos >= end) return { pos, col, partialSpaces: 0 };
  if (text[pos] === " ") return { pos: pos + 1, col: col + 1, partialSpaces: 0 };
  if (text[pos] === "\t") {
    const width = 4 - (col % 4);
    return { pos: pos + 1, col: col + 1, partialSpaces: width - 1 };
  }
  return { pos, col, partialSpaces: 0 };
}

function findNextQuoteIndex(quoteIndices: readonly number[], minIndex: number): number {
  let lo = 0;
  let hi = quoteIndices.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (quoteIndices[mid]! < minIndex) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < quoteIndices.length ? quoteIndices[lo]! : -1;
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
): { readonly wsEnd: number; readonly padCols: number; readonly endCol: number } {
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
  return { wsEnd: pos, padCols: col - startCol, endCol: col };
}

function matchContainerFrame(
  text: string,
  cursor: LineCursor,
  end: number,
  frame: ContainerFrame,
): LineCursor | null {
  if (frame.kind === "quote") {
    const lead = consumeWhitespaceCols(text, cursor, end, 3);
    if (lead.cursor.partialSpaces > 0 || text[lead.cursor.pos] !== ">") return null;
    return skipOptionalQuoteSpace(text, lead.cursor.pos + 1, end, lead.cursor.col + 1);
  }
  const indented = consumeWhitespaceCols(text, cursor, end, frame.indent);
  return indented.consumed < frame.indent ? null : indented.cursor;
}

function matchContainerStack(
  text: string,
  lineStart: number,
  lineEnd: number,
  contentEnd: number,
  stack: readonly ContainerFrame[],
  quoteIndices: readonly number[],
): { readonly matched: number; readonly cursor: LineCursor } {
  let cursor: LineCursor = { pos: lineStart, col: 0, partialSpaces: 0 };
  let matched = 0;
  while (matched < stack.length) {
    if (cursor.pos >= contentEnd) {
      const nextQuote = findNextQuoteIndex(quoteIndices, matched);
      return { matched: nextQuote >= 0 ? nextQuote : stack.length, cursor };
    }
    const nextCursor = matchContainerFrame(text, cursor, lineEnd, stack[matched]!);
    if (!nextCursor) break;
    cursor = nextCursor;
    matched += 1;
  }
  return { matched, cursor };
}

function peelOneContainer(
  text: string,
  cursor: LineCursor,
  end: number,
  contentEnd: number,
): { readonly frame: ContainerFrame; readonly cursor: LineCursor } | null {
  const lead = consumeWhitespaceCols(text, cursor, end, 3);
  if (lead.cursor.partialSpaces > 0) return null;
  if (text[lead.cursor.pos] === ">") {
    const next = skipOptionalQuoteSpace(text, lead.cursor.pos + 1, end, lead.cursor.col + 1);
    return { frame: { kind: "quote" }, cursor: next };
  }
  const markerEnd = matchListMarkerEnd(text, lead.cursor.pos, end);
  if (markerEnd < 0) return null;
  const markerWidth = markerEnd - lead.cursor.pos;
  const afterMarkerCol = lead.cursor.col + markerWidth;
  const pad = measureListPadding(text, markerEnd, end, afterMarkerCol);
  const blankAfterMarker = pad.wsEnd >= contentEnd;
  if (blankAfterMarker || pad.padCols >= 5) {
    const next = skipOptionalQuoteSpace(text, markerEnd, end, afterMarkerCol);
    return { frame: { kind: "list", indent: lead.consumed + markerWidth + 1 }, cursor: next };
  }
  return {
    frame: { kind: "list", indent: lead.consumed + markerWidth + pad.padCols },
    cursor: { pos: pad.wsEnd, col: pad.endCol, partialSpaces: 0 },
  };
}

function peelNewContainers(
  text: string,
  initial: LineCursor,
  end: number,
  contentEnd: number,
  openContainers: ContainerFrame[],
  quoteIndices: number[],
): { readonly addedCount: number; readonly cursor: LineCursor } {
  let cursor = initial;
  let addedCount = 0;
  while (cursor.pos < contentEnd) {
    const step = peelOneContainer(text, cursor, end, contentEnd);
    if (!step) break;
    if (step.frame.kind === "quote") quoteIndices.push(openContainers.length);
    openContainers.push(step.frame);
    addedCount += 1;
    cursor = step.cursor;
  }
  return { addedCount, cursor };
}

function matchOpeningFence(
  text: string,
  lineStart: number,
  nextLineStart: number,
  lineEnd: number,
  cursor: LineCursor,
  containers: readonly ContainerFrame[],
  quoteIndices: readonly number[],
): OpeningFence | null {
  const lead = consumeWhitespaceCols(text, cursor, lineEnd, 3);
  if (lead.cursor.partialSpaces > 0) return null;
  const ch = text[lead.cursor.pos];
  if (ch !== "`" && ch !== "~") return null;
  let runEnd = lead.cursor.pos;
  while (runEnd < lineEnd && text[runEnd] === ch) {
    runEnd += 1;
  }
  const length = runEnd - lead.cursor.pos;
  if (length < 3) return null;
  if (ch === "`" && text.slice(runEnd, lineEnd).includes("`")) return null;
  return {
    start: lineStart,
    afterLine: nextLineStart,
    char: ch,
    length,
    containers: containers.slice(),
    quoteIndices: quoteIndices.slice(),
  };
}

function isClosingFenceSlice(
  text: string,
  cursor: LineCursor,
  end: number,
  contentEnd: number,
  char: "`" | "~",
  minLength: number,
): boolean {
  const lead = consumeWhitespaceCols(text, cursor, end, 3);
  if (lead.cursor.partialSpaces > 0) return false;
  let runEnd = lead.cursor.pos;
  while (runEnd < end && text[runEnd] === char) {
    runEnd += 1;
  }
  if (runEnd - lead.cursor.pos < minLength) return false;
  return runEnd >= contentEnd;
}

function consumeFencedBlock(text: string, fence: OpeningFence): MarkdownCodeInterval {
  let lineStart = fence.afterLine;
  while (lineStart < text.length) {
    const lineEnd = lineEndIndex(text, lineStart);
    const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
    const contentEnd = findLastNonWhitespace(text, lineStart, lineEnd);
    const container = matchContainerStack(
      text,
      lineStart,
      lineEnd,
      contentEnd,
      fence.containers,
      fence.quoteIndices,
    );
    if (container.matched < fence.containers.length) {
      return { start: fence.start, end: lineStart };
    }
    if (
      container.cursor.pos < contentEnd &&
      isClosingFenceSlice(text, container.cursor, lineEnd, contentEnd, fence.char, fence.length)
    ) {
      return { start: fence.start, end: nextLineStart };
    }
    lineStart = nextLineStart;
  }
  return { start: fence.start, end: text.length, unclosed: true };
}

function isAtxHeading(text: string, cursor: LineCursor, end: number): boolean {
  const lead = consumeWhitespaceCols(text, cursor, end, 3);
  if (lead.cursor.partialSpaces > 0) return false;
  let hashes = lead.cursor.pos;
  while (hashes < end && text[hashes] === "#") {
    hashes += 1;
  }
  const count = hashes - lead.cursor.pos;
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

function trimQuoteIndices(quoteIndices: number[], maxCount: number): void {
  while (quoteIndices.length > 0 && quoteIndices[quoteIndices.length - 1]! >= maxCount) {
    quoteIndices.pop();
  }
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
  const quoteIndices: number[] = [];
  let lineStart = 0;
  let paraStart = -1;

  while (lineStart < text.length) {
    const lineEnd = lineEndIndex(text, lineStart);
    const nextLineStart = lineEnd < text.length ? lineEnd + 1 : lineEnd;
    const contentEnd = findLastNonWhitespace(text, lineStart, lineEnd);

    const prevCount = openContainers.length;
    const kept = matchContainerStack(text, lineStart, lineEnd, contentEnd, openContainers, quoteIndices);
    openContainers.length = kept.matched;
    trimQuoteIndices(quoteIndices, kept.matched);

    if (kept.cursor.pos >= contentEnd) {
      flushInlineParagraph(text, paraStart, lineStart, intervals);
      paraStart = -1;
      lineStart = nextLineStart;
      continue;
    }

    const added = peelNewContainers(text, kept.cursor, lineEnd, contentEnd, openContainers, quoteIndices);
    if (added.cursor.pos >= contentEnd) {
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
      added.cursor,
      openContainers,
      quoteIndices,
    );
    if (fence) {
      flushInlineParagraph(text, paraStart, lineStart, intervals);
      paraStart = -1;
      const block = consumeFencedBlock(text, fence);
      intervals.push(block);
      lineStart = block.end;
      continue;
    }
    if (isAtxHeading(text, added.cursor, lineEnd)) {
      flushInlineParagraph(text, paraStart, lineStart, intervals);
      paraStart = -1;
      collectInlineBacktickSpans(text, added.cursor.pos, lineEnd, intervals);
      lineStart = nextLineStart;
      continue;
    }
    if (paraStart >= 0 && (kept.matched < prevCount || added.addedCount > 0)) {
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
