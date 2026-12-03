import { createContext, useContext } from "react";

/** A terminal's collapse state and the one way to change it. */
export interface TerminalCollapseControl {
  /** True while only the terminal's header shows; its body is hidden and cannot take focus. */
  readonly collapsed: boolean;
  toggle(): void;
}

/**
 * Published by a desktop `DesktopSplitGrid` around its terminal slot. Inside one, the grid's
 * geometry is the only collapse state: it wins over any collapse control a terminal was given.
 */
export const TerminalPaneContext = createContext<TerminalCollapseControl | null>(null);

export function useTerminalPaneCollapse(): TerminalCollapseControl | null {
  return useContext(TerminalPaneContext);
}
