import type { Subscribable } from "../subscribable.js";

export type WorkbenchPaneId = string;

/**
 * Terminal pane visibility: `open` shows the sized body, `collapsed` keeps only the pane's header
 * strip, and `hidden` removes the pane.
 */
export type TerminalPaneState = "open" | "collapsed" | "hidden";

export interface GlobalPaneGeometry {
  readonly explorerWidthPx: number;
  readonly previewFraction: number;
  readonly terminalHeightPx: number;
  readonly explorerOpen: boolean;
  readonly previewOpen: boolean;
  readonly terminalState: TerminalPaneState;
}

export interface LayoutAdapter {
  readonly geometry: Subscribable<GlobalPaneGeometry>;
  setGeometry(next: GlobalPaneGeometry): void;
  /** Commits geometry to persistent global storage (never per-workspace). */
  commitGeometry(): void;
  readonly mobileActivePane: Subscribable<WorkbenchPaneId>;
  setMobileActivePane(pane: WorkbenchPaneId): void;
}
