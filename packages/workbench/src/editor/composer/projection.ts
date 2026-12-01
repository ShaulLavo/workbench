import type { TextReadSnapshot } from "@singapore-editor/core/document";
import type { EditorPlugin, EditorPluginContext } from "@singapore-editor/core/extensions";
import type { InlineReplacementSpec } from "@singapore-editor/core/rendering";
import { createMarkdownPreviewPlugin } from "@singapore-editor/markdown";
import { findMentionRanges } from "./mentions";

const EMPTY_REPLACEMENT_SPECS: readonly InlineReplacementSpec[] = [];

export interface VisualDeletePlan {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly selectionAnchor: number;
}

export interface ComposerProjectionState {
  syncKnownPaths(paths: ReadonlySet<string> | undefined, version: number): void;
  getMentionSpecs(textSnapshot: TextReadSnapshot): readonly InlineReplacementSpec[];
  recordVisualSpecs(textSnapshot: unknown, specs: readonly InlineReplacementSpec[]): void;
  getVisualSpecs(textSnapshot: unknown): readonly InlineReplacementSpec[];
}

interface PairedHiddenGroup {
  readonly opening: InlineReplacementSpec;
  readonly closing: InlineReplacementSpec;
}

export function buildMentionReplacementSpecs(
  text: string,
  knownPaths: ReadonlySet<string> | undefined,
): InlineReplacementSpec[] {
  const mentions = findMentionRanges(text, knownPaths);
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
      const chip = document.createElement("span");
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

export function createComposerProjectionState(): ComposerProjectionState {
  let knownPaths: ReadonlySet<string> | undefined;
  let knownPathsVersion = -1;
  let mentionCacheSnapshot: unknown = null;
  let mentionCacheVersion = -1;
  let mentionCacheSpecs: readonly InlineReplacementSpec[] = EMPTY_REPLACEMENT_SPECS;
  let visualSnapshot: unknown = null;
  let visualSpecs: readonly InlineReplacementSpec[] = EMPTY_REPLACEMENT_SPECS;

  return {
    syncKnownPaths(paths, version) {
      knownPaths = paths;
      knownPathsVersion = version;
    },
    getMentionSpecs(textSnapshot) {
      if (mentionCacheSnapshot === textSnapshot && mentionCacheVersion === knownPathsVersion) {
        return mentionCacheSpecs;
      }
      const text = textSnapshot.readRange(0, textSnapshot.length);
      const specs = buildMentionReplacementSpecs(text, knownPaths);
      mentionCacheSnapshot = textSnapshot;
      mentionCacheVersion = knownPathsVersion;
      mentionCacheSpecs = specs;
      return specs;
    },
    recordVisualSpecs(textSnapshot, specs) {
      visualSnapshot = textSnapshot;
      visualSpecs = specs;
    },
    getVisualSpecs(textSnapshot) {
      return visualSnapshot === textSnapshot ? visualSpecs : EMPTY_REPLACEMENT_SPECS;
    },
  };
}

function overlapsAnyRange(spec: InlineReplacementSpec, ranges: readonly InlineReplacementSpec[]): boolean {
  for (const range of ranges) {
    if (spec.startIndex < range.endIndex && spec.endIndex > range.startIndex) return true;
  }
  return false;
}

/**
 * Keeps `@file` mention chips atomic and visible whenever a Markdown projection (such as a link
 * label or destination) overlaps a mention range, dropping the conflicting Markdown group as a whole.
 */
export function excludeOverlappingMarkdownGroups(
  specs: readonly InlineReplacementSpec[],
  mentions: readonly InlineReplacementSpec[],
): InlineReplacementSpec[] {
  if (specs.length === 0 || mentions.length === 0) return specs.slice();
  const conflictingGroups = new Set<string>();
  const overlappingIndices = new Set<number>();
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    if (!overlapsAnyRange(spec, mentions)) continue;
    overlappingIndices.add(i);
    if (spec.groupId !== undefined) conflictingGroups.add(spec.groupId);
  }
  if (overlappingIndices.size === 0) return specs.slice();
  return specs.filter(
    (spec, index) =>
      !overlappingIndices.has(index) && (spec.groupId === undefined || !conflictingGroups.has(spec.groupId)),
  );
}

function markReplacementNeverReveal(spec: InlineReplacementSpec): InlineReplacementSpec {
  if (spec.reveal === "never") return spec;
  return { ...spec, reveal: "never" };
}

function createProjectionPluginContext(
  context: EditorPluginContext,
  mode: "reveal" | "visual",
  state: ComposerProjectionState,
): EditorPluginContext {
  return {
    ...context,
    registerInlineReplacementProvider(provider, options) {
      return context.registerInlineReplacementProvider((replacementContext) => {
        const raw = provider(replacementContext);
        const mentions = state.getMentionSpecs(replacementContext.textSnapshot);
        const nonConflicting = excludeOverlappingMarkdownGroups(raw, mentions);
        if (mode === "reveal") return nonConflicting;
        const visualSpecs = nonConflicting.map(markReplacementNeverReveal);
        state.recordVisualSpecs(replacementContext.textSnapshot, visualSpecs);
        return visualSpecs;
      }, options);
    },
  };
}

export function createMarkdownProjectionPlugin(
  mode: "reveal" | "visual",
  state: ComposerProjectionState,
): EditorPlugin {
  const preview = createMarkdownPreviewPlugin({ languageIds: ["markdown"] });
  return {
    name: mode === "visual" ? "workbench.composer.markdown-visual" : "workbench.composer.markdown-reveal",
    activate(context) {
      return preview.activate(createProjectionPluginContext(context, mode, state));
    },
  };
}

function previousCharStart(textSnapshot: TextReadSnapshot, offset: number): number {
  if (offset <= 0) return 0;
  if (offset < 2) return offset - 1;
  const pair = textSnapshot.readRange(offset - 2, offset);
  const high = pair.charCodeAt(0);
  const low = pair.charCodeAt(1);
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return offset - 2;
  return offset - 1;
}

function nextCharEnd(textSnapshot: TextReadSnapshot, offset: number): number {
  if (offset >= textSnapshot.length) return textSnapshot.length;
  if (offset + 2 > textSnapshot.length) return offset + 1;
  const pair = textSnapshot.readRange(offset, offset + 2);
  const high = pair.charCodeAt(0);
  const low = pair.charCodeAt(1);
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return offset + 2;
  return offset + 1;
}

function isPairedHiddenKind(kind: string | undefined): boolean {
  return kind === "marker" || kind === "link-marker" || kind === "link-target";
}

function collectPairedGroups(specs: readonly InlineReplacementSpec[]): readonly PairedHiddenGroup[] {
  const bounds = new Map<string, { opening: InlineReplacementSpec; closing: InlineReplacementSpec }>();
  for (const spec of specs) {
    if (!isPairedHiddenKind(spec.kind) || spec.text.length !== 0 || spec.groupId === undefined) continue;
    const existing = bounds.get(spec.groupId);
    if (!existing) {
      bounds.set(spec.groupId, { opening: spec, closing: spec });
      continue;
    }
    if (spec.startIndex < existing.opening.startIndex) existing.opening = spec;
    if (spec.endIndex > existing.closing.endIndex) existing.closing = spec;
  }
  const result: PairedHiddenGroup[] = [];
  for (const pair of bounds.values()) {
    if (pair.opening !== pair.closing) result.push(pair);
  }
  return result;
}

function expandOverEmptiedPairs(
  groups: readonly PairedHiddenGroup[],
  initialFrom: number,
  initialTo: number,
): { readonly from: number; readonly to: number } {
  let from = initialFrom;
  let to = initialTo;
  let changed = true;
  while (changed) {
    changed = false;
    for (const { opening, closing } of groups) {
      if (from > opening.endIndex || to < closing.startIndex) continue;
      const nextFrom = Math.min(from, opening.startIndex);
      const nextTo = Math.max(to, closing.endIndex);
      if (nextFrom === from && nextTo === to) continue;
      from = nextFrom;
      to = nextTo;
      changed = true;
    }
  }
  return { from, to };
}

function skipHiddenBackward(markers: readonly InlineReplacementSpec[], initialPos: number): number {
  let pos = initialPos;
  let moved = true;
  while (moved) {
    moved = false;
    for (const marker of markers) {
      if (marker.endIndex !== pos) continue;
      pos = marker.startIndex;
      moved = true;
    }
  }
  return pos;
}

function skipHiddenForward(markers: readonly InlineReplacementSpec[], initialPos: number): number {
  let pos = initialPos;
  let moved = true;
  while (moved) {
    moved = false;
    for (const marker of markers) {
      if (marker.startIndex !== pos) continue;
      pos = marker.endIndex;
      moved = true;
    }
  }
  return pos;
}

function atomicEndingAt(
  mentions: readonly InlineReplacementSpec[],
  offset: number,
): InlineReplacementSpec | undefined {
  return mentions.find((spec) => spec.atomic === true && spec.endIndex === offset);
}

function atomicStartingAt(
  mentions: readonly InlineReplacementSpec[],
  offset: number,
): InlineReplacementSpec | undefined {
  return mentions.find((spec) => spec.atomic === true && spec.startIndex === offset);
}

function visibleUnitBackward(
  textSnapshot: TextReadSnapshot,
  mentions: readonly InlineReplacementSpec[],
  endOffset: number,
): { readonly from: number; readonly to: number } {
  const atomic = atomicEndingAt(mentions, endOffset);
  if (atomic) return { from: atomic.startIndex, to: atomic.endIndex };
  return { from: previousCharStart(textSnapshot, endOffset), to: endOffset };
}

function visibleUnitForward(
  textSnapshot: TextReadSnapshot,
  mentions: readonly InlineReplacementSpec[],
  startOffset: number,
): { readonly from: number; readonly to: number } {
  const atomic = atomicStartingAt(mentions, startOffset);
  if (atomic) return { from: atomic.startIndex, to: atomic.endIndex };
  return { from: startOffset, to: nextCharEnd(textSnapshot, startOffset) };
}

function isFlankingDelimiterMarker(textSnapshot: TextReadSnapshot, opening: InlineReplacementSpec): boolean {
  if (opening.kind !== "marker" || opening.endIndex <= opening.startIndex) return false;
  const ch = textSnapshot.readRange(opening.startIndex, opening.startIndex + 1);
  return ch === "*" || ch === "_" || ch === "~";
}

function trimTrailingInlineSpace(textSnapshot: TextReadSnapshot, start: number, end: number): number {
  let pos = end;
  while (pos > start) {
    const ch = textSnapshot.readRange(pos - 1, pos);
    if (ch !== " " && ch !== "\t") break;
    pos -= 1;
  }
  return pos;
}

function preserveClosingFlankingDelimiter(
  textSnapshot: TextReadSnapshot,
  groups: readonly PairedHiddenGroup[],
  from: number,
  to: number,
): VisualDeletePlan | null {
  for (const { opening, closing } of groups) {
    if (closing.startIndex !== to || opening.endIndex >= from) continue;
    if (!isFlankingDelimiterMarker(textSnapshot, opening)) continue;
    const trimmedEnd = trimTrailingInlineSpace(textSnapshot, opening.endIndex, from);
    if (trimmedEnd === from) continue;
    if (trimmedEnd === opening.endIndex) {
      return {
        from: opening.startIndex,
        to: closing.endIndex,
        text: "",
        selectionAnchor: opening.startIndex,
      };
    }
    const trailingSpace = textSnapshot.readRange(trimmedEnd, from);
    const closingDelim = textSnapshot.readRange(closing.startIndex, closing.endIndex);
    const replacement = `${closingDelim}${trailingSpace}`;
    return {
      from: trimmedEnd,
      to: closing.endIndex,
      text: replacement,
      selectionAnchor: trimmedEnd + replacement.length,
    };
  }
  return null;
}

function planVisualBackwardDelete(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  mentions: readonly InlineReplacementSpec[],
  caret: number,
): VisualDeletePlan | null {
  if (caret <= 0) return null;
  const groups = collectPairedGroups(specs);
  const openings = groups.map((group) => group.opening);
  const closings = groups.map((group) => group.closing);

  const afterSkipClosings = skipHiddenBackward(closings, caret);
  const afterSkipOpenings = skipHiddenBackward(openings, afterSkipClosings);
  if (afterSkipOpenings <= 0) {
    if (afterSkipOpenings === caret) return null;
    return { from: 0, to: 0, text: "", selectionAnchor: caret };
  }

  const standaloneHidden = specs.find(
    (spec) => spec.text.length === 0 && !isPairedHiddenKind(spec.kind) && spec.endIndex === afterSkipOpenings,
  );
  if (standaloneHidden) {
    return {
      from: standaloneHidden.startIndex,
      to: standaloneHidden.endIndex,
      text: "",
      selectionAnchor: standaloneHidden.startIndex,
    };
  }

  const unit = visibleUnitBackward(textSnapshot, mentions, afterSkipOpenings);
  const expanded = expandOverEmptiedPairs(groups, unit.from, unit.to);
  const flankingPlan = preserveClosingFlankingDelimiter(textSnapshot, groups, expanded.from, expanded.to);
  if (flankingPlan) return flankingPlan;
  if (afterSkipOpenings === caret && expanded.from === unit.from && expanded.to === unit.to) {
    return null;
  }
  return { from: expanded.from, to: expanded.to, text: "", selectionAnchor: expanded.from };
}

function planVisualForwardDelete(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  mentions: readonly InlineReplacementSpec[],
  caret: number,
): VisualDeletePlan | null {
  if (caret >= textSnapshot.length) return null;
  const groups = collectPairedGroups(specs);
  const openings = groups.map((group) => group.opening);
  const closings = groups.map((group) => group.closing);

  const afterSkipOpenings = skipHiddenForward(openings, caret);
  const afterSkipClosings = skipHiddenForward(closings, afterSkipOpenings);
  if (afterSkipClosings >= textSnapshot.length) {
    if (afterSkipClosings === caret) return null;
    return { from: caret, to: caret, text: "", selectionAnchor: caret };
  }

  const standaloneHidden = specs.find(
    (spec) =>
      spec.text.length === 0 && !isPairedHiddenKind(spec.kind) && spec.startIndex === afterSkipClosings,
  );
  if (standaloneHidden) {
    return {
      from: standaloneHidden.startIndex,
      to: standaloneHidden.endIndex,
      text: "",
      selectionAnchor: standaloneHidden.startIndex,
    };
  }

  const unit = visibleUnitForward(textSnapshot, mentions, afterSkipClosings);
  const expanded = expandOverEmptiedPairs(groups, unit.from, unit.to);
  if (afterSkipClosings === caret && expanded.from === unit.from && expanded.to === unit.to) {
    return null;
  }
  return { from: expanded.from, to: expanded.to, text: "", selectionAnchor: expanded.from };
}

/**
 * Plans a collapsed Backspace/Delete edit in visual Markdown mode so deleting next to invisible
 * delimiters walks past nested markers, preserves atomic `@file` mentions, and cleans up emptied
 * paired constructs instead of corrupting hidden Markdown syntax.
 */
export function planVisualMarkerDelete(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  mentions: readonly InlineReplacementSpec[],
  caret: number,
  direction: "backward" | "forward",
): VisualDeletePlan | null {
  if (specs.length === 0) return null;
  if (direction === "backward") return planVisualBackwardDelete(textSnapshot, specs, mentions, caret);
  return planVisualForwardDelete(textSnapshot, specs, mentions, caret);
}

function widenSelectionOverAtomics(
  mentions: readonly InlineReplacementSpec[],
  initialFrom: number,
  initialTo: number,
): { readonly from: number; readonly to: number } {
  let from = initialFrom;
  let to = initialTo;
  for (const mention of mentions) {
    if (mention.atomic !== true) continue;
    if (mention.startIndex >= to || mention.endIndex <= from) continue;
    from = Math.min(from, mention.startIndex);
    to = Math.max(to, mention.endIndex);
  }
  return { from, to };
}

function trimBoundaryGroup(
  group: PairedHiddenGroup,
  from: number,
  to: number,
): { readonly from: number; readonly to: number; readonly changed: boolean } {
  const { opening, closing } = group;
  let nextFrom = from;
  let nextTo = to;
  if (opening.endIndex < nextFrom && closing.startIndex < nextTo && closing.endIndex >= nextTo) {
    nextTo = Math.max(nextFrom, closing.startIndex);
  }
  if (closing.startIndex > nextTo && opening.startIndex <= nextFrom && opening.endIndex > nextFrom) {
    nextFrom = Math.min(nextTo, opening.endIndex);
  }
  return { from: nextFrom, to: nextTo, changed: nextFrom !== from || nextTo !== to };
}

function trimUnmatchedBoundaryMarkers(
  groups: readonly PairedHiddenGroup[],
  initialFrom: number,
  initialTo: number,
): { readonly from: number; readonly to: number } {
  let from = initialFrom;
  let to = initialTo;
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of groups) {
      const step = trimBoundaryGroup(group, from, to);
      if (!step.changed) continue;
      from = step.from;
      to = step.to;
      changed = true;
    }
  }
  return { from, to };
}

function collectCrossedUnmatchedMarkers(
  groups: readonly PairedHiddenGroup[],
  from: number,
  to: number,
): readonly InlineReplacementSpec[] {
  const surviving: InlineReplacementSpec[] = [];
  for (const { opening, closing } of groups) {
    const openingCrossed = opening.startIndex < to && opening.endIndex > from;
    const closingCrossed = closing.startIndex < to && closing.endIndex > from;
    if (openingCrossed === closingCrossed) continue;
    surviving.push(openingCrossed ? opening : closing);
  }
  surviving.sort((left, right) => left.startIndex - right.startIndex);
  return surviving;
}

/**
 * Plans a non-collapsed selection delete in visual Markdown mode so deleting visible selected text
 * (e.g. `Shift+ArrowLeft` at the end of `Done **bold**`) preserves unmatched hidden delimiters and
 * cleans up any paired construct whose visible contents are completely deleted.
 */
export function planVisualSelectionDelete(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  mentions: readonly InlineReplacementSpec[],
  anchor: number,
  head: number,
  direction: "backward" | "forward" = "backward",
): VisualDeletePlan | null {
  if (specs.length === 0 || anchor === head) return null;
  const rawFrom = Math.min(anchor, head);
  const rawTo = Math.max(anchor, head);
  const groups = collectPairedGroups(specs);
  if (groups.length === 0) return null;

  const atomicRange = widenSelectionOverAtomics(mentions, rawFrom, rawTo);
  const expanded = expandOverEmptiedPairs(groups, atomicRange.from, atomicRange.to);
  const trimmed = trimUnmatchedBoundaryMarkers(groups, expanded.from, expanded.to);
  if (trimmed.from >= trimmed.to) {
    const caret = direction === "backward" ? rawTo : rawFrom;
    return planVisualMarkerDelete(textSnapshot, specs, mentions, caret, direction);
  }
  const surviving = collectCrossedUnmatchedMarkers(groups, trimmed.from, trimmed.to);
  const replacementText = surviving
    .map((marker) => textSnapshot.readRange(marker.startIndex, marker.endIndex))
    .join("");

  if (replacementText.length === 0) {
    const flankingPlan = preserveClosingFlankingDelimiter(textSnapshot, groups, trimmed.from, trimmed.to);
    if (flankingPlan) return flankingPlan;
  }
  if (trimmed.from === rawFrom && trimmed.to === rawTo && replacementText.length === 0) {
    return null;
  }
  return {
    from: trimmed.from,
    to: trimmed.to,
    text: replacementText,
    selectionAnchor: trimmed.from,
  };
}

/**
 * Returns true only when a key event originates inside the composer's editor surface and not on an
 * interactive embedded widget (such as a rendered Markdown link or popup option button).
 */
export function isComposerEditorKeyTarget(target: EventTarget | null, surface: HTMLElement | null): boolean {
  if (!(target instanceof Element)) return false;
  if (surface && !surface.contains(target)) return false;
  return target.closest("a, button, select, [role='link'], [role='button'], [role='option']") === null;
}
