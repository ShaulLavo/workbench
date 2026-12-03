import { createContext, useContext } from "react";

/** The desktop terminal slot's collapse state, published by `DesktopSplitGrid` to its terminal. */
export interface TerminalPaneControl {
  /** True while the slot shows only a header strip; the terminal body must not take focus. */
  readonly collapsed: boolean;
  /** Switches the layout's terminal between open and collapsed. */
  toggleCollapsed(): void;
}

export const TerminalPaneContext = createContext<TerminalPaneControl | null>(null);

/**
 * The enclosing `DesktopSplitGrid` terminal slot's collapse control, or null outside a desktop
 * grid. Custom terminal content reads it to hide or disable its body while collapsed.
 */
export function useTerminalPaneControl(): TerminalPaneControl | null {
  return useContext(TerminalPaneContext);
}
