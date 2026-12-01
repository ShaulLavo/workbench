import type { TextReadSnapshot } from "@singapore-editor/core/document";
import type { EditorPlugin, EditorPluginContext } from "@singapore-editor/core/extensions";
import type { InlineReplacementSpec } from "@singapore-editor/core/rendering";
import { createMarkdownPreviewPlugin } from "@singapore-editor/markdown";
import { findMentionRanges } from "./mentions";

const EMPTY_REPLACEMENT_SPECS: readonly InlineReplacementSpec[] = [];

export interface VisualDeletePlan {
  readonly from: number;
  readonly to: number;
  readonly selectionAnchor: number;
}

export interface ComposerProjectionState {
  syncKnownPaths(paths: ReadonlySet<string> | undefined, version: number): void;
  getMentionSpecs(textSnapshot: TextReadSnapshot): readonly InlineReplacementSpec[];
  recordVisualSpecs(textSnapshot: unknown, specs: readonly InlineReplacementSpec[]): void;
  getVisualSpecs(textSnapshot: unknown): readonly InlineReplacementSpec[];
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

function findPairedGroupBounds(
  specs: readonly InlineReplacementSpec[],
  groupId: string,
): { readonly opening: InlineReplacementSpec; readonly closing: InlineReplacementSpec } | null {
  let opening: InlineReplacementSpec | null = null;
  let closing: InlineReplacementSpec | null = null;
  for (const candidate of specs) {
    if (candidate.groupId !== groupId || candidate.text.length !== 0) continue;
    if (!opening || candidate.startIndex < opening.startIndex) opening = candidate;
    if (!closing || candidate.endIndex > closing.endIndex) closing = candidate;
  }
  if (!opening || !closing || opening === closing) return null;
  return { opening, closing };
}

function planBackwardPairedDelete(
  textSnapshot: TextReadSnapshot,
  opening: InlineReplacementSpec,
  closing: InlineReplacementSpec,
): VisualDeletePlan {
  if (closing.startIndex <= opening.endIndex) {
    return { from: opening.startIndex, to: closing.endIndex, selectionAnchor: opening.startIndex };
  }
  const deleteFrom = previousCharStart(textSnapshot, closing.startIndex);
  if (deleteFrom <= opening.endIndex) {
    return { from: opening.startIndex, to: closing.endIndex, selectionAnchor: opening.startIndex };
  }
  return { from: deleteFrom, to: closing.startIndex, selectionAnchor: deleteFrom };
}

function planForwardPairedDelete(
  textSnapshot: TextReadSnapshot,
  opening: InlineReplacementSpec,
  closing: InlineReplacementSpec,
): VisualDeletePlan {
  if (closing.startIndex <= opening.endIndex) {
    return { from: opening.startIndex, to: closing.endIndex, selectionAnchor: opening.startIndex };
  }
  const deleteTo = nextCharEnd(textSnapshot, opening.endIndex);
  if (deleteTo >= closing.startIndex) {
    return { from: opening.startIndex, to: closing.endIndex, selectionAnchor: opening.startIndex };
  }
  return { from: opening.endIndex, to: deleteTo, selectionAnchor: opening.endIndex };
}

function findPairEmptiedByDelete(
  specs: readonly InlineReplacementSpec[],
  deleteFrom: number,
  deleteTo: number,
): VisualDeletePlan | null {
  for (const spec of specs) {
    if (!isPairedHiddenKind(spec.kind) || spec.text.length !== 0 || spec.groupId === undefined) continue;
    if (spec.startIndex !== deleteTo) continue;
    const pair = findPairedGroupBounds(specs, spec.groupId);
    if (!pair || pair.closing !== spec) continue;
    if (pair.opening.endIndex === deleteFrom) {
      return {
        from: pair.opening.startIndex,
        to: pair.closing.endIndex,
        selectionAnchor: pair.opening.startIndex,
      };
    }
  }
  return null;
}

function planBackwardPairedEdge(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  hiddenBefore: InlineReplacementSpec,
): VisualDeletePlan | null {
  if (!isPairedHiddenKind(hiddenBefore.kind) || hiddenBefore.groupId === undefined) return null;
  const pair = findPairedGroupBounds(specs, hiddenBefore.groupId);
  if (!pair) return null;
  if (pair.closing === hiddenBefore) {
    return planBackwardPairedDelete(textSnapshot, pair.opening, pair.closing);
  }
  if (pair.opening !== hiddenBefore) return null;
  if (pair.opening.startIndex <= 0) return { from: 0, to: 0, selectionAnchor: pair.opening.endIndex };
  const deleteFrom = previousCharStart(textSnapshot, pair.opening.startIndex);
  return { from: deleteFrom, to: pair.opening.startIndex, selectionAnchor: deleteFrom };
}

function planForwardPairedEdge(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  hiddenAfter: InlineReplacementSpec,
): VisualDeletePlan | null {
  if (!isPairedHiddenKind(hiddenAfter.kind) || hiddenAfter.groupId === undefined) return null;
  const pair = findPairedGroupBounds(specs, hiddenAfter.groupId);
  if (!pair) return null;
  if (pair.opening === hiddenAfter) {
    return planForwardPairedDelete(textSnapshot, pair.opening, pair.closing);
  }
  if (pair.closing !== hiddenAfter) return null;
  if (pair.closing.endIndex >= textSnapshot.length) {
    return {
      from: pair.closing.startIndex,
      to: pair.closing.startIndex,
      selectionAnchor: pair.closing.startIndex,
    };
  }
  const deleteTo = nextCharEnd(textSnapshot, pair.closing.endIndex);
  return { from: pair.closing.endIndex, to: deleteTo, selectionAnchor: pair.closing.endIndex };
}

function planVisualBackwardDelete(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  caret: number,
): VisualDeletePlan | null {
  if (caret <= 0) return null;
  const hiddenBefore = specs.find((spec) => spec.text.length === 0 && spec.endIndex === caret);
  if (!hiddenBefore) {
    const deleteFrom = previousCharStart(textSnapshot, caret);
    return findPairEmptiedByDelete(specs, deleteFrom, caret);
  }
  const pairedPlan = planBackwardPairedEdge(textSnapshot, specs, hiddenBefore);
  if (pairedPlan) return pairedPlan;
  return {
    from: hiddenBefore.startIndex,
    to: hiddenBefore.endIndex,
    selectionAnchor: hiddenBefore.startIndex,
  };
}

function planVisualForwardDelete(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  caret: number,
): VisualDeletePlan | null {
  if (caret >= textSnapshot.length) return null;
  const hiddenAfter = specs.find((spec) => spec.text.length === 0 && spec.startIndex === caret);
  if (!hiddenAfter) {
    const deleteTo = nextCharEnd(textSnapshot, caret);
    return findPairEmptiedByDelete(specs, caret, deleteTo);
  }
  const pairedPlan = planForwardPairedEdge(textSnapshot, specs, hiddenAfter);
  if (pairedPlan) return pairedPlan;
  return {
    from: hiddenAfter.startIndex,
    to: hiddenAfter.endIndex,
    selectionAnchor: hiddenAfter.startIndex,
  };
}

/**
 * Plans a Backspace/Delete edit in visual Markdown mode so deleting next to invisible delimiters
 * removes the adjacent visible character (or cleanly removes an emptied paired construct) instead
 * of corrupting hidden Markdown syntax.
 */
export function planVisualMarkerDelete(
  textSnapshot: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
  caret: number,
  direction: "backward" | "forward",
): VisualDeletePlan | null {
  if (specs.length === 0) return null;
  if (direction === "backward") return planVisualBackwardDelete(textSnapshot, specs, caret);
  return planVisualForwardDelete(textSnapshot, specs, caret);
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
