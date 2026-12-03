import type { DesktopSplitSlot } from "./components/desktop-split-grid";

const EDITOR_SURFACE = ".wb-editor-surface";
const EDITOR_TARGETS = ["textarea", "[contenteditable='true']", "[tabindex]"];

/** Where keyboard focus lands inside a pane: the main surface of the workbench component it holds. */
const PRIMARY_TARGETS: readonly string[] = [
  // The active editor group first, so split editors focus the group the user was working in.
  EDITOR_TARGETS.map((target) => `[data-active-group="true"] ${EDITOR_SURFACE} ${target}`).join(", "),
  EDITOR_TARGETS.map((target) => `${EDITOR_SURFACE} ${target}`).join(", "),
  '.wb-terminal-view:not([data-position="hidden"]) textarea',
  '.wb-terminal-stage button, [data-wb-term-session] button[role="tab"]',
  '[data-wb-tree-row][tabindex="0"]',
  "[data-wb-tree-row]",
];

const FALLBACK_TARGET = "button:not(:disabled), input:not(:disabled), iframe, [tabindex='0']";

function findFocusTarget(pane: Element): HTMLElement | null {
  for (const selector of PRIMARY_TARGETS) {
    const target = pane.querySelector<HTMLElement>(selector);
    if (target) return target;
  }
  return pane.querySelector<HTMLElement>(FALLBACK_TARGET);
}

/**
 * Moves keyboard focus into a `DesktopSplitGrid` pane: the editor surface, the visible terminal,
 * the focused tree row, or else the pane's first focusable control. Returns false when the pane or
 * a target is missing. Pass `root` to pick one grid when a page has several.
 */
export function focusPane(pane: DesktopSplitSlot, root: ParentNode = document): boolean {
  const element = root.querySelector(`[data-wb-pane="${pane}"]`);
  const target = element ? findFocusTarget(element) : null;
  if (!target) return false;
  target.focus();
  return true;
}
