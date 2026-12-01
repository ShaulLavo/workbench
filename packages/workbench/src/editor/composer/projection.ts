import type { TextReadSnapshot } from "@singapore-editor/core/document";
import type { EditorPlugin, EditorPluginContext } from "@singapore-editor/core/extensions";
import type { InlineReplacementSpec } from "@singapore-editor/core/rendering";
import { createMarkdownPreviewPlugin } from "@singapore-editor/markdown";
import { findMentionRanges } from "./mentions";

const EMPTY_REPLACEMENT_SPECS: readonly InlineReplacementSpec[] = [];

export interface ComposerProjectionState {
  syncKnownPaths(paths: ReadonlySet<string> | undefined, version: number): void;
  getMentionSpecs(textSnapshot: TextReadSnapshot): readonly InlineReplacementSpec[];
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

export function createComposerProjectionState(): ComposerProjectionState {
  let knownPaths: ReadonlySet<string> | undefined;
  let knownPathsVersion = -1;
  let mentionCacheSnapshot: unknown = null;
  let mentionCacheVersion = -1;
  let mentionCacheSpecs: readonly InlineReplacementSpec[] = EMPTY_REPLACEMENT_SPECS;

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
        return nonConflicting.map(markReplacementNeverReveal);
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

function asComposerElement(target: EventTarget | null, surface: HTMLElement | null): Element | null {
  if (typeof target !== "object" || target === null) return null;
  const ownerWindow = surface?.ownerDocument?.defaultView;
  if (ownerWindow && typeof ownerWindow.Element === "function") {
    return target instanceof ownerWindow.Element ? target : null;
  }
  if (typeof Element === "function" && target instanceof Element) return target;
  if (!("nodeType" in target) || target.nodeType !== 1) return null;
  if (!("closest" in target) || typeof target.closest !== "function") return null;
  if (surface && (!("ownerDocument" in target) || target.ownerDocument !== surface.ownerDocument)) {
    return null;
  }
  return target as Element;
}

/**
 * Returns true only when a key event originates inside the composer's editor surface and not on an
 * interactive embedded widget (such as a rendered Markdown link or popup option button).
 */
export function isComposerEditorKeyTarget(target: EventTarget | null, surface: HTMLElement | null): boolean {
  const element = asComposerElement(target, surface);
  if (!element) return false;
  if (surface && !surface.contains(element)) return false;
  return element.closest("a, button, select, [role='link'], [role='button'], [role='option']") === null;
}
