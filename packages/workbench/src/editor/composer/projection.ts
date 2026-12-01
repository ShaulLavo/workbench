import type { TextReadSnapshot } from "@singapore-editor/core/document";
import type {
  EditorPlugin,
  EditorPluginContext,
  EditorViewContribution,
  EditorViewContributionContext,
  EditorViewContributionProvider,
} from "@singapore-editor/core/extensions";
import type { InlineReplacementSpec } from "@singapore-editor/core/rendering";
import { createMarkdownPreviewPlugin } from "@singapore-editor/markdown";
import { findMentionRanges, type ComposerMentionRange } from "./mentions";

const EMPTY_REPLACEMENT_SPECS: readonly InlineReplacementSpec[] = [];
const LINE_BREAK_RE = /[\r\n]/;

function isRenderableInlineMention(mention: ComposerMentionRange): boolean {
  return !LINE_BREAK_RE.test(mention.raw) && !LINE_BREAK_RE.test(mention.label);
}

type HeadingMap = NonNullable<ReturnType<NonNullable<EditorViewContribution["captureDocumentHeadings"]>>>;
type HeadingEntry = HeadingMap extends ReadonlyMap<number, infer Value> ? Value : never;

interface ProjectionSnapshotState {
  snapshot: TextReadSnapshot | null;
  nonConflicting: readonly InlineReplacementSpec[];
  mentions: readonly InlineReplacementSpec[];
  version: number;
}

export interface ComposerProjectionState {
  syncKnownPaths(paths: ReadonlySet<string> | undefined, version: number): void;
  getMentionSpecs(textSnapshot: TextReadSnapshot): readonly InlineReplacementSpec[];
}

export function buildMentionReplacementSpecs(
  text: string,
  knownPaths: ReadonlySet<string> | undefined,
): InlineReplacementSpec[] {
  const mentions = findMentionRanges(text, knownPaths).filter(isRenderableInlineMention);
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

function isSortedNonOverlapping(ranges: readonly InlineReplacementSpec[]): boolean {
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i]!.startIndex < ranges[i - 1]!.endIndex) return false;
  }
  return true;
}

function overlapsSortedSpan(
  startIndex: number,
  endIndex: number,
  sorted: readonly InlineReplacementSpec[],
): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]!.endIndex <= startIndex) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < sorted.length && sorted[lo]!.startIndex < endIndex;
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
  const useBinarySearch = isSortedNonOverlapping(mentions);
  const conflictingGroups = new Set<string>();
  const overlappingIndices = new Set<number>();
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const overlaps = useBinarySearch
      ? overlapsSortedSpan(spec.startIndex, spec.endIndex, mentions)
      : overlapsAnyRange(spec, mentions);
    if (!overlaps) continue;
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

function firstSpecAtOrAfter(sorted: readonly InlineReplacementSpec[], offset: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]!.startIndex < offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function formatDisplayedHeadingName(
  source: TextReadSnapshot,
  sortedSpecs: readonly InlineReplacementSpec[],
  start: number,
  end: number,
): string {
  const parts: string[] = [];
  let cursor = start;
  const firstIndex = firstSpecAtOrAfter(sortedSpecs, start);
  for (let i = firstIndex; i < sortedSpecs.length; i += 1) {
    const spec = sortedSpecs[i]!;
    if (spec.startIndex >= end) break;
    if (spec.startIndex < cursor || spec.endIndex > end) continue;
    if (spec.startIndex > cursor) parts.push(source.readRange(cursor, spec.startIndex));
    if (spec.text.length > 0) parts.push(spec.text);
    cursor = spec.endIndex;
  }
  if (cursor < end) parts.push(source.readRange(cursor, end));
  return parts.join("").replace(/\s+/g, " ").trim();
}

function buildUniqueHeadingId(
  name: string,
  usedIds: Set<string>,
  nextSuffixByBase: Map<string, number>,
): string {
  const slug = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_ -]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 128);
  const base = slug || "heading";
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  let suffix = nextSuffixByBase.get(base) ?? 1;
  let id = `${base}-${suffix}`;
  while (usedIds.has(id)) {
    suffix += 1;
    id = `${base}-${suffix}`;
  }
  nextSuffixByBase.set(base, suffix + 1);
  usedIds.add(id);
  return id;
}

function collectHeadingRanges(
  source: TextReadSnapshot,
  specs: readonly InlineReplacementSpec[],
): Map<number, { readonly start: number; readonly end: number }> {
  const ranges = new Map<number, { readonly start: number; readonly end: number }>();
  for (const spec of specs) {
    if (!spec.kind?.startsWith("heading-marker-") || !spec.revealRange) continue;
    const { start, end } = spec.revealRange;
    const row = source.lineAt(start);
    const existing = ranges.get(row);
    if (!existing || end - start > existing.end - existing.start) {
      ranges.set(row, { start, end });
    }
  }
  return ranges;
}

function reconcileMentionHeadings(
  source: TextReadSnapshot,
  baseRows: HeadingMap,
  latest: ProjectionSnapshotState,
): HeadingMap {
  if (baseRows.size === 0 || latest.snapshot !== source || latest.mentions.length === 0) {
    return baseRows;
  }
  const headingRanges = collectHeadingRanges(source, latest.nonConflicting);
  const affectedRanges = new Map<number, { readonly start: number; readonly end: number }>();
  for (const bufferRow of baseRows.keys()) {
    const range = headingRanges.get(bufferRow) ?? source.lineRange(bufferRow);
    if (overlapsSortedSpan(range.start, range.end, latest.mentions)) {
      affectedRanges.set(bufferRow, range);
    }
  }
  if (affectedRanges.size === 0) return baseRows;

  const sortedEffective = latest.nonConflicting
    .concat(latest.mentions)
    .sort((left, right) => left.startIndex - right.startIndex || left.endIndex - right.endIndex);
  const patched = new Map<number, HeadingEntry>();
  const usedIds = new Set<string>();
  const nextSuffixByBase = new Map<string, number>();
  for (const [bufferRow, heading] of baseRows) {
    const affected = affectedRanges.get(bufferRow);
    const name = affected
      ? formatDisplayedHeadingName(source, sortedEffective, affected.start, affected.end)
      : heading.name;
    const id = buildUniqueHeadingId(name, usedIds, nextSuffixByBase);
    patched.set(bufferRow, { ...heading, name, id });
  }
  return patched;
}

interface HeadingRowOverride {
  readonly base: HeadingEntry;
  readonly patched: HeadingEntry;
}

function readProxiedHeadingProperty(
  target: HTMLElement,
  prop: string | symbol,
  override: HeadingRowOverride | undefined,
): unknown {
  if (prop === "id" && override) {
    return target.id === override.patched.id ? override.base.id : target.id;
  }
  if (prop === "getAttribute" && override) {
    return (name: string): string | null => {
      const current = target.getAttribute(name);
      return name === "aria-label" && current === override.patched.name ? override.base.name : current;
    };
  }
  if (prop === "setAttribute" && override) {
    return (name: string, value: string): void => {
      const effective = name === "aria-label" ? override.patched.name : value;
      if (target.getAttribute(name) !== effective) target.setAttribute(name, effective);
    };
  }
  const value: unknown = Reflect.get(target, prop, target);
  return typeof value === "function" ? value.bind(target) : value;
}

function createHeadingElementProxy(
  element: HTMLElement,
  getOverride: () => HeadingRowOverride | undefined,
): HTMLElement {
  return new Proxy(element, {
    get(target, prop) {
      return readProxiedHeadingProperty(target, prop, getOverride());
    },
    set(target, prop, value) {
      const override = getOverride();
      if (prop === "id" && override) {
        if (target.id !== override.patched.id) target.id = override.patched.id;
        return true;
      }
      return Reflect.set(target, prop, value, target);
    },
  });
}

function trackHeadingRowElements(
  view: EditorViewContributionContext,
  elements: Map<number, HTMLElement>,
  activeOverrides: Map<number, HeadingRowOverride>,
): EditorViewContributionContext {
  return {
    ...view,
    getRowPresentation(rowIndex) {
      const presentation = view.getRowPresentation(rowIndex);
      if (!presentation) return null;
      const realElement = presentation.element;
      elements.set(rowIndex, realElement);
      const release = (): void => {
        if (elements.get(rowIndex) === realElement) elements.delete(rowIndex);
      };
      presentation.signal.addEventListener("abort", release, { once: true });
      const proxiedElement = createHeadingElementProxy(realElement, () => activeOverrides.get(rowIndex));
      return {
        ...presentation,
        element: proxiedElement,
        dispose() {
          release();
          presentation.dispose();
        },
      };
    },
  };
}

function populateHeadingRowOverrides(
  visibleRows: readonly {
    readonly index: number;
    readonly bufferRow: number;
    readonly primaryText: boolean;
    readonly firstWrapSegment: boolean;
  }[],
  baseRows: HeadingMap,
  patchedRows: HeadingMap,
  activeOverrides: Map<number, HeadingRowOverride>,
): void {
  activeOverrides.clear();
  if (patchedRows === baseRows) return;
  for (const row of visibleRows) {
    if (!row.primaryText || !row.firstWrapSegment) continue;
    const base = baseRows.get(row.bufferRow);
    const patched = patchedRows.get(row.bufferRow);
    if (!base || !patched) continue;
    if (base.id !== patched.id || base.name !== patched.name) {
      activeOverrides.set(row.index, { base, patched });
    }
  }
}

function applyHeadingRowAttributes(
  activeOverrides: ReadonlyMap<number, HeadingRowOverride>,
  elements: ReadonlyMap<number, HTMLElement>,
): void {
  for (const [rowIndex, { patched }] of activeOverrides) {
    const element = elements.get(rowIndex);
    if (!element) continue;
    if (element.id !== patched.id) element.id = patched.id;
    if (element.getAttribute("aria-label") !== patched.name) {
      element.setAttribute("aria-label", patched.name);
    }
  }
}

function createPatchedHeadingContribution(
  inner: EditorViewContribution,
  elements: Map<number, HTMLElement>,
  activeOverrides: Map<number, HeadingRowOverride>,
  latest: ProjectionSnapshotState,
): EditorViewContribution {
  let cachedSource: TextReadSnapshot | null = null;
  let cachedBase: HeadingMap | null = null;
  let cachedVersion = -1;
  let cachedRows: HeadingMap | null = null;

  const resolveHeadings = (source: TextReadSnapshot): HeadingMap | null => {
    const baseRows = inner.captureDocumentHeadings?.(source) ?? null;
    if (!baseRows) return null;
    if (cachedSource === source && cachedBase === baseRows && cachedVersion === latest.version) {
      return cachedRows;
    }
    cachedSource = source;
    cachedBase = baseRows;
    cachedVersion = latest.version;
    cachedRows = reconcileMentionHeadings(source, baseRows, latest);
    return cachedRows;
  };

  return {
    ...inner,
    captureDocumentHeadings: inner.captureDocumentHeadings ? resolveHeadings : undefined,
    update(snapshot, kind, change) {
      const rows = resolveHeadings(snapshot.textSnapshot);
      if (rows && cachedBase) {
        populateHeadingRowOverrides(snapshot.visibleRows, cachedBase, rows, activeOverrides);
      } else {
        activeOverrides.clear();
      }
      try {
        inner.update(snapshot, kind, change);
        if (activeOverrides.size > 0) {
          applyHeadingRowAttributes(activeOverrides, elements);
        }
      } finally {
        activeOverrides.clear();
      }
    },
    dispose() {
      activeOverrides.clear();
      elements.clear();
      inner.dispose();
    },
  };
}

function wrapHeadingContributionProvider(
  provider: EditorViewContributionProvider,
  latest: ProjectionSnapshotState,
): EditorViewContributionProvider {
  return {
    createContribution(view: EditorViewContributionContext): EditorViewContribution | null {
      const elements = new Map<number, HTMLElement>();
      const activeOverrides = new Map<number, HeadingRowOverride>();
      const inner = provider.createContribution(trackHeadingRowElements(view, elements, activeOverrides));
      if (!inner) return null;
      return createPatchedHeadingContribution(inner, elements, activeOverrides, latest);
    },
  };
}

function createProjectionPluginContext(
  context: EditorPluginContext,
  mode: "reveal" | "visual",
  state: ComposerProjectionState,
): EditorPluginContext {
  const latest: ProjectionSnapshotState = {
    snapshot: null,
    nonConflicting: EMPTY_REPLACEMENT_SPECS,
    mentions: EMPTY_REPLACEMENT_SPECS,
    version: 0,
  };
  return {
    ...context,
    registerInlineReplacementProvider(provider, options) {
      return context.registerInlineReplacementProvider((replacementContext) => {
        const raw = provider(replacementContext);
        const mentions = state.getMentionSpecs(replacementContext.textSnapshot);
        const nonConflicting = excludeOverlappingMarkdownGroups(raw, mentions);
        latest.snapshot = replacementContext.textSnapshot;
        latest.nonConflicting = nonConflicting;
        latest.mentions = mentions;
        latest.version += 1;
        if (mode === "reveal") return nonConflicting;
        return nonConflicting.map(markReplacementNeverReveal);
      }, options);
    },
    registerViewContribution(provider) {
      return context.registerViewContribution(wrapHeadingContributionProvider(provider, latest));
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
