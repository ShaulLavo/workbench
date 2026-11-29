export type WorkbenchColorScheme = "light" | "dark";

const SYSTEM_SCHEME = "(prefers-color-scheme: dark)";
const COARSE_POINTER = "(pointer: coarse)";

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

export interface ThemeVersionSource {
  subscribe(listener: () => void): () => void;
}

export interface ThemeObserverOptions {
  /** Signal CSSOM edits or application theme changes outside ancestor attributes and stylesheet DOM. */
  readonly themeVersion?: ThemeVersionSource;
}

const THEME_ATTRIBUTES = [
  "data-wb-color-scheme",
  "data-wb-theme-scope",
  "data-wb-theme",
  "data-theme",
  "data-wb-density",
  "data-density",
  "data-wb-shell",
  "data-shell",
  "class",
  "style",
  "media",
  "href",
  "rel",
  "disabled",
];

function isStylesheetNode(node: Node | null): boolean {
  return !!node && "localName" in node && (node.localName === "style" || node.localName === "link");
}

interface ThemeTarget {
  readonly host: Element;
  readonly ancestors: Set<Node>;
  readonly listeners: Set<() => void>;
}

function createDocumentThemeSource(doc: Document, view: Window & typeof globalThis) {
  const targets = new Map<Element, ThemeTarget>();
  const byAncestor = new WeakMap<Node, Set<ThemeTarget>>();

  function removeAncestors(target: ThemeTarget): void {
    for (const ancestor of target.ancestors) byAncestor.get(ancestor)?.delete(target);
    target.ancestors.clear();
  }

  function trackAncestors(target: ThemeTarget): void {
    removeAncestors(target);
    for (let node: Node | null = target.host; node; node = node.parentNode) {
      let registered = byAncestor.get(node);
      if (!registered) {
        registered = new Set();
        byAncestor.set(node, registered);
      }
      registered.add(target);
      target.ancestors.add(node);
    }
  }

  function notify(target: ThemeTarget): void {
    for (const listener of Array.from(target.listeners)) {
      if (target.listeners.has(listener)) listener();
    }
  }

  function notifyAll(): void {
    for (const target of Array.from(targets.values())) notify(target);
  }

  function collectChangedNode(node: Node, changed: Set<ThemeTarget>, stylesheetChanged: boolean): boolean {
    for (const target of byAncestor.get(node) ?? []) changed.add(target);
    return stylesheetChanged || isStylesheetNode(node);
  }

  const observer = new view.MutationObserver((records) => {
    const changed = new Set<ThemeTarget>();
    let stylesheetChanged = false;
    for (const record of records) {
      if (record.type === "attributes") {
        stylesheetChanged = collectChangedNode(record.target, changed, stylesheetChanged);
        continue;
      }
      stylesheetChanged ||= isStylesheetNode(record.target) || isStylesheetNode(record.target.parentNode);
      record.addedNodes.forEach((node) => {
        stylesheetChanged = collectChangedNode(node, changed, stylesheetChanged);
      });
      record.removedNodes.forEach((node) => {
        stylesheetChanged = collectChangedNode(node, changed, stylesheetChanged);
      });
    }

    for (const target of changed) trackAncestors(target);
    if (stylesheetChanged) notifyAll();
    else changed.forEach(notify);
  });
  observer.observe(doc, {
    subtree: true,
    attributes: true,
    attributeFilter: THEME_ATTRIBUTES,
    childList: true,
    characterData: true,
  });

  const media = [view.matchMedia(SYSTEM_SCHEME), view.matchMedia(COARSE_POINTER)];
  for (const query of media) query.addEventListener("change", notifyAll);
  view.addEventListener("resize", notifyAll);
  const onStylesheetLoad = (event: Event): void => {
    if (event.target instanceof view.Node && isStylesheetNode(event.target)) notifyAll();
  };
  doc.addEventListener("load", onStylesheetLoad, true);
  doc.addEventListener("error", onStylesheetLoad, true);

  return {
    subscribe(host: Element, listener: () => void) {
      let target = targets.get(host);
      if (!target) {
        target = { host, ancestors: new Set(), listeners: new Set() };
        targets.set(host, target);
        trackAncestors(target);
      }

      const notifyListener = () => listener();
      target.listeners.add(notifyListener);
      return () => {
        if (!target.listeners.delete(notifyListener) || target.listeners.size > 0) return;
        removeAncestors(target);
        targets.delete(host);
        if (targets.size > 0) return;
        observer.disconnect();
        for (const query of media) query.removeEventListener("change", notifyAll);
        view.removeEventListener("resize", notifyAll);
        doc.removeEventListener("load", onStylesheetLoad, true);
        doc.removeEventListener("error", onStylesheetLoad, true);
        documentThemeSources.delete(doc);
      };
    },
  };
}

const documentThemeSources = new WeakMap<Document, ReturnType<typeof createDocumentThemeSource>>();

/** Observes the host and its ancestors, reparenting, stylesheets and media in its own document. */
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
