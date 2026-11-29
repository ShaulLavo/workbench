import { useEffect, useId, useState, type ReactNode } from "react";
import {
  fitPaneGeometry,
  type GlobalPaneGeometry,
  type LayoutAdapter,
  type Space,
  type SplitterId,
} from "../../core/index";
import { useSubscribable } from "../../core/react/index";
import { cx } from "../utils/cx";
import { Splitter } from "./splitter";

export interface DesktopSplitGridProps {
  readonly layout: LayoutAdapter;
  readonly explorer?: ReactNode;
  readonly editor: ReactNode;
  readonly preview?: ReactNode;
  readonly terminal?: ReactNode;
  readonly className?: string;
}

function measureElementSpace(el: HTMLElement | null): Space {
  if (!el) return { width: 1200, height: 800 };
  const rect = el.getBoundingClientRect();
  return {
    width: Math.max(320, Math.round(rect.width || 1200)),
    height: Math.max(240, Math.round(rect.height || 800)),
  };
}

function withPaneGeometry(
  geometry: GlobalPaneGeometry,
  pane: SplitterId,
  next: GlobalPaneGeometry,
): GlobalPaneGeometry {
  switch (pane) {
    case "explorer":
      return { ...geometry, explorerOpen: next.explorerOpen, explorerWidthPx: next.explorerWidthPx };
    case "preview":
      return { ...geometry, previewOpen: next.previewOpen, previewFraction: next.previewFraction };
    case "terminal":
      return { ...geometry, terminalOpen: next.terminalOpen, terminalHeightPx: next.terminalHeightPx };
  }
}

/**
 * Resizable desktop workbench grid managing explorer, editor, optional preview, and optional
 * terminal panes. Sets `data-wb-dragging="true"` while any splitter moves so embedded iframes
 * can disable pointer capture via CSS.
 */
export function DesktopSplitGrid({
  layout,
  explorer,
  editor,
  preview,
  terminal,
  className,
}: DesktopSplitGridProps) {
  const geometry = useSubscribable(layout.geometry);
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const [space, setSpace] = useState<Space>({ width: 1200, height: 800 });
  const [drafts, setDrafts] = useState<{
    readonly layout: LayoutAdapter;
    readonly generation: number;
    readonly panes: Partial<Record<SplitterId, GlobalPaneGeometry | null>>;
  }>({ layout, generation: 0, panes: {} });
  if (drafts.layout !== layout) {
    setDrafts({ layout, generation: drafts.generation + 1, panes: {} });
  }
  const drags = drafts.panes;

  const explorerId = useId();
  const previewId = useId();
  const terminalId = useId();

  useEffect(() => {
    if (!containerEl) return;
    const sync = (): void => setSpace(measureElementSpace(containerEl));
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(containerEl);
    return () => observer.disconnect();
  }, [containerEl]);

  let displayed = geometry;
  const panes: readonly SplitterId[] = ["explorer", "preview", "terminal"];
  for (const pane of panes) {
    const draft = drags[pane];
    if (draft) displayed = withPaneGeometry(displayed, pane, draft);
  }
  const effectiveGeometry: GlobalPaneGeometry = {
    ...displayed,
    explorerOpen: explorer !== undefined && displayed.explorerOpen,
    previewOpen: preview !== undefined && displayed.previewOpen,
    terminalOpen: terminal !== undefined && displayed.terminalOpen,
  };
  const fitted = fitPaneGeometry(effectiveGeometry, space);

  function setPaneDraft(pane: SplitterId, next: GlobalPaneGeometry | null | undefined): void {
    setDrafts((previous) => {
      if (previous.layout !== layout) return previous;
      return { ...previous, panes: { ...previous.panes, [pane]: next } };
    });
  }

  function splitterGeometryProps(pane: SplitterId) {
    return {
      geometry: effectiveGeometry,
      onDraggingChange(active: boolean) {
        setPaneDraft(pane, active ? null : undefined);
      },
      onPreviewGeometry(next: GlobalPaneGeometry) {
        setPaneDraft(pane, next);
      },
      onCommitGeometry(next: GlobalPaneGeometry) {
        layout.setGeometry(withPaneGeometry(layout.geometry.getSnapshot(), pane, next));
        layout.commitGeometry();
      },
    };
  }

  const measureSpace = (): Space => measureElementSpace(containerEl);
  const explorerPercent = space.width > 0 ? (fitted.explorerPx / space.width) * 100 : 0;
  const previewShared = Math.max(1, space.width - fitted.explorerPx);
  const previewPercent = (fitted.previewPx / previewShared) * 100;
  const terminalPercent = space.height > 0 ? (fitted.terminalPx / space.height) * 100 : 0;

  return (
    <div
      ref={setContainerEl}
      data-wb-split-grid=""
      data-wb-dragging={panes.some((pane) => drags[pane] !== undefined) ? "true" : undefined}
      className={cx("wb-split-grid", className)}
    >
      <div className="wb-split-main">
        {explorer !== undefined ? (
          <>
            <aside
              id={explorerId}
              data-wb-pane="explorer"
              data-open={effectiveGeometry.explorerOpen ? "true" : "false"}
              className="wb-pane wb-pane-explorer"
              style={{ width: `${fitted.explorerPx}px` }}
              hidden={!effectiveGeometry.explorerOpen}
            >
              {explorer}
            </aside>
            <Splitter
              key={drafts.generation}
              splitter="explorer"
              label="Resize explorer"
              controls={explorerId}
              {...splitterGeometryProps("explorer")}
              valueNow={explorerPercent}
              measureSpace={measureSpace}
              measurePaneSize={() => fitted.explorerPx}
            />
          </>
        ) : null}

        <div data-wb-pane="editor" className="wb-pane wb-pane-editor">
          {editor}
        </div>

        {preview !== undefined ? (
          <>
            <Splitter
              key={drafts.generation}
              splitter="preview"
              label="Resize preview"
              controls={previewId}
              {...splitterGeometryProps("preview")}
              valueNow={previewPercent}
              measureSpace={measureSpace}
              measurePaneSize={() => fitted.previewPx}
            />
            <section
              id={previewId}
              data-wb-pane="preview"
              data-open={effectiveGeometry.previewOpen ? "true" : "false"}
              className="wb-pane wb-pane-preview"
              style={{ width: `${fitted.previewPx}px` }}
              hidden={!effectiveGeometry.previewOpen}
            >
              {preview}
            </section>
          </>
        ) : null}
      </div>

      {terminal !== undefined ? (
        <>
          <Splitter
            key={drafts.generation}
            splitter="terminal"
            label="Resize terminal"
            controls={terminalId}
            {...splitterGeometryProps("terminal")}
            valueNow={terminalPercent}
            measureSpace={measureSpace}
            measurePaneSize={() => fitted.terminalPx}
          />
          <section
            id={terminalId}
            data-wb-pane="terminal"
            data-open={effectiveGeometry.terminalOpen ? "true" : "false"}
            className="wb-pane wb-pane-terminal"
            style={{ height: `${fitted.terminalPx}px` }}
            hidden={!effectiveGeometry.terminalOpen}
          >
            {terminal}
          </section>
        </>
      ) : null}
    </div>
  );
}
