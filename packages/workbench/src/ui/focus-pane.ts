import type { DesktopSplitSlot } from "./components/desktop-split-grid";

const EDITOR_SURFACE = ".wb-editor-surface";
const EDITOR_TARGETS = ["textarea", "[contenteditable='true']", "[tabindex]"];

/**
 * Where keyboard focus may land inside a pane, best first: the main surface of the workbench
 * component it holds, then any control. Each selector can match several elements; the first one
 * that is rendered and accepts focus wins.
 */
const FOCUS_TARGETS: readonly string[] = [
  // The active editor group first, so split editors focus the group the user was working in.
  EDITOR_TARGETS.map((target) => `[data-active-group="true"] ${EDITOR_SURFACE} ${target}`).join(", "),
  EDITOR_TARGETS.map((target) => `${EDITOR_SURFACE} ${target}`).join(", "),
  // The split half the user focused, then any visible terminal.
  '.wb-terminal-view[data-split-focused="true"] textarea',
  '.wb-terminal-view:not([data-position="hidden"]) textarea',
  // A collapsed terminal shows only its header: its selected session tab, then its other controls.
  '.wb-terminal-header [role="tab"][aria-selected="true"]',
  ".wb-terminal-header button:not(:disabled)",
  '[data-wb-tree-row][tabindex="0"]',
  "[data-wb-tree-row]",
  "button:not(:disabled), input:not(:disabled), iframe, [tabindex='0']",
];

/** Rendered and not inside a hidden or inert subtree, so the browser can focus it. */
function isFocusable(element: Element): boolean {
  if (element.closest("[hidden], [inert]")) return false;
  return element.checkVisibility?.() ?? true;
}

/**
 * Focuses `target` and reports whether focus actually landed there. The check reads the active
 * element of the target's own root, so a target inside a shadow root compares against that root
 * rather than the document, which only reports the shadow host.
 */
function focusLands(target: HTMLElement): boolean {
  if (!isFocusable(target)) return false;
  target.focus();
  const scope = target.getRootNode() as Document | ShadowRoot;
  return scope.activeElement === target;
}

/**
 * Moves keyboard focus into a `DesktopSplitGrid` pane: the active editor surface, the focused split
 * terminal, a collapsed terminal's selected tab, the focused tree row, or else the pane's first
 * control. Returns true only when focus lands; a closed or hidden pane returns false. Pass `root`
 * to pick one grid when a page has several.
 */
export function focusPane(pane: DesktopSplitSlot, root: ParentNode = document): boolean {
  const element = root.querySelector(`[data-wb-pane="${pane}"]`);
  if (!element || !isFocusable(element)) return false;
  for (const selector of FOCUS_TARGETS) {
    const candidates = Array.from(element.querySelectorAll<HTMLElement>(selector));
    if (candidates.some(focusLands)) return true;
  }
  return false;
}
