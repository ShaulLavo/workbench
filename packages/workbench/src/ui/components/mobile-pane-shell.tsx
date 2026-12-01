import { useId, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import {
  dismissSoftKeyboardOnTouchActivation,
  resolveActivationFocus,
  type WorkbenchPaneId,
} from "../../core/index";
import { cx } from "../utils/cx";

export interface MobilePaneTab {
  readonly id: WorkbenchPaneId;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly badge?: string | number;
}

export interface MobilePaneItem extends MobilePaneTab {
  readonly content: ReactNode;
  /** When true, keeps inactive pane mounted (`hidden`) so terminals or webviews survive switches. */
  readonly keepMounted?: boolean;
}

export interface PaneSwitcherBarProps {
  readonly baseId: string;
  readonly tabs: readonly MobilePaneTab[];
  readonly activePane: WorkbenchPaneId;
  readonly onSelectPane: (pane: WorkbenchPaneId) => void;
  readonly getPanelId?: (tab: MobilePaneTab) => string | undefined;
  readonly hidden?: boolean;
  readonly switcherLabel?: string;
}

/** Shared WAI-ARIA bottom tablist switcher used by `MobilePaneShell` and responsive `DesktopSplitGrid`. */
export function PaneSwitcherBar({
  baseId,
  tabs,
  activePane,
  onSelectPane,
  getPanelId,
  hidden = false,
  switcherLabel = "Switch workbench pane",
}: PaneSwitcherBarProps) {
  function handleSwitch(paneId: WorkbenchPaneId, event: MouseEvent<HTMLButtonElement>): void {
    const decision = resolveActivationFocus(event, "never");
    dismissSoftKeyboardOnTouchActivation(decision, event.currentTarget);
    onSelectPane(paneId);
  }

  function handleTabKeyDown(index: number, event: KeyboardEvent<HTMLButtonElement>): void {
    if (tabs.length === 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex < 0) return;

    event.preventDefault();
    const target = tabs[nextIndex];
    if (!target) return;
    onSelectPane(target.id);
    document.getElementById(`${baseId}-tab-${target.id}`)?.focus();
  }

  return (
    <nav
      role="tablist"
      aria-label={switcherLabel}
      data-wb-pane-switcher=""
      className="wb-pane-switcher"
      hidden={hidden}
    >
      {tabs.map((pane, index) => {
        const isActive = pane.id === activePane;
        const controls = getPanelId ? getPanelId(pane) : `${baseId}-panel-${pane.id}`;
        return (
          <button
            key={pane.id}
            id={`${baseId}-tab-${pane.id}`}
            type="button"
            role="tab"
            tabIndex={isActive ? 0 : -1}
            aria-selected={isActive}
            aria-controls={controls}
            data-active={isActive ? "true" : "false"}
            data-testid={`mobile-pane-${pane.id}`}
            className="wb-pane-switcher-btn"
            onKeyDown={(event) => handleTabKeyDown(index, event)}
            onClick={(event) => handleSwitch(pane.id, event)}
          >
            {pane.icon ? (
              <span className="wb-pane-switcher-icon" aria-hidden="true">
                {pane.icon}
              </span>
            ) : null}
            <span className="wb-pane-switcher-label">{pane.label}</span>
            {pane.badge !== undefined ? <span className="wb-pane-switcher-badge">{pane.badge}</span> : null}
          </button>
        );
      })}
    </nav>
  );
}

export interface MobilePaneShellProps {
  readonly panes: readonly MobilePaneItem[];
  readonly activePane: WorkbenchPaneId;
  readonly onSelectPane: (pane: WorkbenchPaneId) => void;
  /** Collapses the bottom pane switcher while the mobile soft keyboard is visible. */
  readonly keyboardOpen?: boolean;
  readonly switcherLabel?: string;
  readonly className?: string;
}

/**
 * Single-pane phone shell respecting `--wb-keyboard-inset` and `env(safe-area-inset-bottom)`.
 * Collapses the bottom switcher while the soft keyboard is open, dismisses open touch keyboards
 * when switching panes, and implements WAI-ARIA tablist keyboard navigation.
 */
export function MobilePaneShell({
  panes,
  activePane,
  onSelectPane,
  keyboardOpen = false,
  switcherLabel = "Switch workbench pane",
  className,
}: MobilePaneShellProps) {
  const baseId = useId();

  return (
    <div
      data-wb-mobile-shell=""
      data-keyboard-open={keyboardOpen ? "true" : "false"}
      className={cx("wb-mobile-shell", className)}
    >
      <div className="wb-mobile-viewport">
        {panes.map((pane) => {
          const isActive = pane.id === activePane;
          if (!isActive && !pane.keepMounted) return null;
          return (
            <div
              key={pane.id}
              id={`${baseId}-panel-${pane.id}`}
              role="tabpanel"
              aria-labelledby={`${baseId}-tab-${pane.id}`}
              data-wb-mobile-pane={pane.id}
              data-active={isActive ? "true" : "false"}
              className="wb-mobile-pane"
              hidden={!isActive}
            >
              {pane.content}
            </div>
          );
        })}
      </div>

      <PaneSwitcherBar
        baseId={baseId}
        tabs={panes}
        activePane={activePane}
        onSelectPane={onSelectPane}
        getPanelId={(pane) => {
          const item = panes.find((entry) => entry.id === pane.id);
          const mounted = pane.id === activePane || Boolean(item?.keepMounted);
          return mounted ? `${baseId}-panel-${pane.id}` : undefined;
        }}
        hidden={keyboardOpen}
        switcherLabel={switcherLabel}
      />
    </div>
  );
}
