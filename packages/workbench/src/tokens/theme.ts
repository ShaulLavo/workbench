export type WorkbenchColorScheme = "light" | "dark";

const SYSTEM_SCHEME = "(prefers-color-scheme: dark)";
const COARSE_POINTER = "(pointer: coarse)";

const DOCUMENT_ATTRS = [
  "class",
  "style",
  "data-theme",
  "data-wb-theme",
  "data-wb-color-scheme",
  "data-wb-density",
];

/** Marked `[data-wb-theme-scope]` elements explicitly exclude `style` so splitter/layout drags never trigger theme rebuilds. */
const SCOPE_ATTRS = ["class", "data-theme", "data-wb-theme", "data-wb-color-scheme", "data-wb-density"];

/** Reads the effective light/dark scheme from the host document's CSS cascade. */
export function resolveColorScheme(
  element: Element | null = typeof document === "undefined" ? null : document.documentElement,
): WorkbenchColorScheme {
  const view = element?.ownerDocument.defaultView;
  if (!element || !view) return "light";

  const schemes = view.getComputedStyle(element).colorScheme.split(/\s+/);
  if (!schemes.includes("dark")) return "light";
  if (!schemes.includes("light")) return "dark";
  return view.matchMedia(SYSTEM_SCHEME).matches ? "dark" : "light";
}

export const DEFAULT_WORKBENCH_ROW_HEIGHT = 26;

export function readWorkbenchRowHeight(host: Element): number {
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  if (!view) return DEFAULT_WORKBENCH_ROW_HEIGHT;

  const raw = view.getComputedStyle(host).getPropertyValue("--wb-tree-row-height").trim();
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_WORKBENCH_ROW_HEIGHT;
  if (!raw.endsWith("rem")) return Math.round(value);

  const rootFont = Number.parseFloat(view.getComputedStyle(doc.documentElement).fontSize) || 16;
  return Math.round(value * rootFont);
}

export interface ThemeVersionSource {
  subscribe(listener: () => void): () => void;
}

export interface ThemeObserverOptions {
  /** Signal CSSOM edits or application theme changes outside documentElement and `[data-wb-theme-scope]` attributes. */
  readonly themeVersion?: ThemeVersionSource;
}

function attributeChanged(record: MutationRecord): boolean {
  const { target, attributeName, attributeNamespace, oldValue } = record;
  if (!attributeName || !("getAttributeNS" in target) || typeof target.getAttributeNS !== "function") {
    return false;
  }
  return target.getAttributeNS(attributeNamespace, attributeName) !== oldValue;
}

function hasChangedAttribute(records: readonly MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === "attributes" && attributeChanged(record)) return true;
  }
  return false;
}

interface ThemeTarget {
  readonly host: Element;
  readonly scope: Element | null;
  readonly listeners: Set<() => void>;
}

interface ScopeEntry {
  readonly observer: MutationObserver;
  readonly targets: Set<ThemeTarget>;
}

function resolveFrameScheduler(view: Window & typeof globalThis): Window & typeof globalThis {
  let current: Window & typeof globalThis = view;
  while (current.frameElement) {
    const parentView = current.frameElement.ownerDocument.defaultView;
    if (!parentView || parentView === current) break;
    current = parentView as Window & typeof globalThis;
  }
  return current;
}

function createDocumentThemeSource(doc: Document, view: Window & typeof globalThis) {
  const frameScheduler = resolveFrameScheduler(view);
  const targets = new Map<Element, ThemeTarget>();
  const scopes = new Map<Element, ScopeEntry>();
  const pendingTargets = new Set<ThemeTarget>();
  let pendingAll = false;
  let scheduled = false;
  let rafId: number | null = null;
  let disposed = false;

  function notify(target: ThemeTarget): void {
    for (const listener of Array.from(target.listeners)) {
      if (target.listeners.has(listener)) listener();
    }
  }

  function flush(): void {
    scheduled = false;
    rafId = null;
    if (disposed) return;
    const all = pendingAll;
    const batch = all ? Array.from(targets.values()) : Array.from(pendingTargets);
    pendingAll = false;
    pendingTargets.clear();
    for (const target of batch) {
      if (targets.get(target.host) === target) notify(target);
    }
  }

  function scheduleFlush(): void {
    if (disposed || scheduled) return;
    scheduled = true;
    if (typeof frameScheduler.requestAnimationFrame === "function") {
      rafId = frameScheduler.requestAnimationFrame(flush);
      return;
    }
    queueMicrotask(flush);
  }

  function queueAll(): void {
    pendingAll = true;
    scheduleFlush();
  }

  function queueScope(scope: Element): void {
    const entry = scopes.get(scope);
    if (!entry) return;
    for (const target of entry.targets) pendingTargets.add(target);
    scheduleFlush();
  }

  function attachScope(target: ThemeTarget): void {
    const scope = target.scope;
    if (!scope) return;
    let entry = scopes.get(scope);
    if (!entry) {
      const observer = new view.MutationObserver((records) => {
        if (hasChangedAttribute(records)) queueScope(scope);
      });
      observer.observe(scope, {
        subtree: false,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: SCOPE_ATTRS,
      });
      entry = { observer, targets: new Set() };
      scopes.set(scope, entry);
    }
    entry.targets.add(target);
  }

  function detachScope(target: ThemeTarget): void {
    const scope = target.scope;
    if (!scope) return;
    const entry = scopes.get(scope);
    if (!entry) return;
    entry.targets.delete(target);
    if (entry.targets.size > 0) return;
    entry.observer.disconnect();
    scopes.delete(scope);
  }

  const docObserver = new view.MutationObserver((records) => {
    if (hasChangedAttribute(records)) queueAll();
  });
  if (doc.documentElement) {
    docObserver.observe(doc.documentElement, {
      subtree: false,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: DOCUMENT_ATTRS,
    });
  }

  const media = [view.matchMedia(SYSTEM_SCHEME), view.matchMedia(COARSE_POINTER)];
  for (const query of media) query.addEventListener("change", queueAll);

  return {
    notifyScope(scope: Element): void {
      for (const target of Array.from(targets.values())) {
        if (scope.contains(target.host)) notify(target);
      }
    },
    subscribe(host: Element, listener: () => void) {
      let target = targets.get(host);
      if (!target) {
        const nearest = host.closest("[data-wb-theme-scope]");
        const scope = nearest && nearest !== doc.documentElement ? nearest : null;
        target = { host, scope, listeners: new Set() };
        targets.set(host, target);
        attachScope(target);
      }

      const notifyListener = () => listener();
      target.listeners.add(notifyListener);
      return () => {
        if (!target.listeners.delete(notifyListener) || target.listeners.size > 0) return;
        pendingTargets.delete(target);
        detachScope(target);
        targets.delete(host);
        if (targets.size > 0) return;
        disposed = true;
        if (rafId !== null && typeof frameScheduler.cancelAnimationFrame === "function") {
          frameScheduler.cancelAnimationFrame(rafId);
          rafId = null;
        }
        scheduled = false;
        pendingAll = false;
        pendingTargets.clear();
        docObserver.disconnect();
        for (const entry of scopes.values()) entry.observer.disconnect();
        scopes.clear();
        for (const query of media) query.removeEventListener("change", queueAll);
        documentThemeSources.delete(doc);
      };
    },
  };
}

const documentThemeSources = new WeakMap<Document, ReturnType<typeof createDocumentThemeSource>>();

/** Broadcasts an application revision synchronously to theme consumers inside this scope. */
export function bindWorkbenchThemeVersion(scope: Element, source: ThemeVersionSource): () => void {
  return source.subscribe(() => documentThemeSources.get(scope.ownerDocument)?.notifyScope(scope));
}

/**
 * Observes `document.documentElement` theme attributes, the host's nearest `[data-wb-theme-scope]`
 * (excluding inline `style`), system color-scheme/pointer media queries, and programmatic revisions.
 */
export function observeWorkbenchTheme(
  host: Element,
  onChange: () => void,
  options?: ThemeObserverOptions,
): () => void {
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  let source = documentThemeSources.get(doc);
  if (!source && view) {
    source = createDocumentThemeSource(doc, view);
    documentThemeSources.set(doc, source);
  }
  const stopObservation = source?.subscribe(host, onChange);
  const stopVersion = options?.themeVersion?.subscribe(onChange);
  return () => {
    stopObservation?.();
    stopVersion?.();
  };
}
