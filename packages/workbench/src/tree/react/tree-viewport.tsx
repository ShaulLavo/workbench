import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  DEFAULT_WORKBENCH_ROW_HEIGHT,
  observeWorkbenchTheme,
  readWorkbenchRowHeight,
} from "../../tokens/theme";
import {
  computeStickyAncestors,
  type StickyAncestorsState,
  type TreeProjection,
  type TreeRow,
} from "../tree-model";
import { StickyAncestorsOverlay } from "./sticky-ancestors";

const SCROLL_IDLE_MS = 60;
const DRAG_EDGE_PX = 40;
const DRAG_MAX_SPEED_PX = 16;

function makeKeyReader(rows: readonly TreeRow[]) {
  return (index: number): string => rows[index]?.key ?? String(index);
}

function stickyStackKey(rows: StickyAncestorsState["rows"]): string {
  return rows.map((row) => `${row.depth}:${row.path}:${row.name}`).join("\0");
}

function applyStickyPushUp(overlay: HTMLDivElement | null, pushUpPx: number): void {
  if (!overlay) return;
  overlay.style.transform = pushUpPx > 0 ? `translateY(${-pushUpPx}px)` : "";
}

interface StickyAncestorsStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => StickyAncestorsState;
  readonly getPushUpPx: () => number;
  readonly sync: (
    projection: TreeProjection,
    scrollTop: number,
    rowHeight: number,
    overlay: HTMLDivElement | null,
  ) => void;
}

function createStickyAncestorsStore(): StickyAncestorsStore {
  const listeners = new Set<() => void>();
  let snapshot: StickyAncestorsState = { rows: [], pushUpPx: 0 };
  let key = "";
  let pushUpPx = 0;

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    getPushUpPx() {
      return pushUpPx;
    },
    sync(projection, scrollTop, rowHeight, overlay) {
      const next = computeStickyAncestors(projection, scrollTop, rowHeight, 3);
      pushUpPx = next.pushUpPx;
      applyStickyPushUp(overlay, next.pushUpPx);
      const nextKey = stickyStackKey(next.rows);
      if (nextKey === key) return;
      key = nextKey;
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

export interface FileTreeViewportProps {
  readonly projection: TreeProjection;
  readonly parkedIndices: readonly number[];
  readonly activeIndex: number;
  readonly scrollSeq: number;
  readonly scrollBehavior?: "auto" | "smooth";
  readonly scrollAlign?: "auto" | "start" | "center" | "end";
  readonly rowHeight?: number;
  readonly initialScrollTop?: number;
  /** When true, keep waiting for lazy root/restored folders before finalizing a clamped initialScrollTop. */
  readonly deferInitialScroll?: boolean;
  readonly onScrollTopChange?: (scrollTop: number) => void;
  readonly scrollerRef?: RefObject<HTMLDivElement | null>;
  readonly hasEntryTabStop: boolean;
  readonly label: string;
  readonly focusModality: "pointer" | "keyboard";
  readonly dragging: boolean;
  readonly touchDragging: boolean;
  readonly touchDragY: number | null;
  readonly directDomUpdates?: boolean;
  readonly renderRow: (row: TreeRow, index: number) => ReactNode;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onSelectStickyAncestor: (dirPath: string) => void;
  readonly onRootContextMenu?: (event: MouseEvent<HTMLDivElement>) => void;
  readonly onRootDragLeave?: (event: DragEvent<HTMLDivElement>) => void;
  readonly onRootDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  readonly onRootDrop?: (event: DragEvent<HTMLDivElement>) => void;
}

function assignRef<T>(ref: RefObject<T | null> | undefined, value: T | null): void {
  if (ref) ref.current = value;
}

/**
 * Windowed tree scroller wrapping `@tanstack/react-virtual` with parked focused/editing/dragged
 * rows, synchronous `data-is-scrolling` hover suppression, DOM-driven sticky ancestor push-up
 * (re-rendering React only when the sticky stack changes), and edge auto-scrolling during drags.
 */
export function FileTreeViewport({
  projection,
  parkedIndices,
  activeIndex,
  scrollSeq,
  scrollBehavior = "auto",
  scrollAlign = "auto",
  rowHeight: explicitRowHeight,
  initialScrollTop,
  deferInitialScroll = false,
  onScrollTopChange,
  scrollerRef: externalScrollerRef,
  hasEntryTabStop,
  label,
  focusModality,
  dragging,
  touchDragging,
  touchDragY,
  directDomUpdates = false,
  renderRow,
  onKeyDown,
  onSelectStickyAncestor,
  onRootContextMenu,
  onRootDragLeave,
  onRootDragOver,
  onRootDrop,
}: FileTreeViewportProps) {
  // TanStack useVirtualizer returns a mutable instance read on every render.
  "use no memo";

  const rows = projection.rows;

  const internalScrollerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const stickyOverlayRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledSeqRef = useRef(0);
  const pendingInitialScrollRef = useRef<number | null>(
    initialScrollTop !== undefined && initialScrollTop > 0 ? initialScrollTop : null,
  );
  const lastRestoredScrollTopRef = useRef<number | null>(null);
  const scrollTimerRef = useRef<number | undefined>(undefined);
  const dragPointerYRef = useRef<number | null>(null);
  const [measuredRowHeight, setMeasuredRowHeight] = useState(DEFAULT_WORKBENCH_ROW_HEIGHT);
  const rowHeight =
    explicitRowHeight !== undefined && explicitRowHeight > 0 ? explicitRowHeight : measuredRowHeight;
  const [stickyStore] = useState(createStickyAncestorsStore);
  const stickyState = useSyncExternalStore(
    stickyStore.subscribe,
    stickyStore.getSnapshot,
    stickyStore.getSnapshot,
  );

  const attachStickyOverlay = useCallback(
    (node: HTMLDivElement | null) => {
      stickyOverlayRef.current = node;
      applyStickyPushUp(node, stickyStore.getPushUpPx());
    },
    [stickyStore],
  );

  const attachScroller = useCallback(
    (node: HTMLDivElement | null) => {
      internalScrollerRef.current = node;
      assignRef(externalScrollerRef, node);
    },
    [externalScrollerRef],
  );

  const getItemKey = useMemo(() => makeKeyReader(rows), [rows]);
  const modeKey = directDomUpdates ? "direct" : "react";

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => internalScrollerRef.current,
    estimateSize: () => rowHeight,
    // Fixed-height rows: register in elementsCache without triggering getBoundingClientRect reads.
    measureElement: directDomUpdates ? () => rowHeight : undefined,
    getItemKey,
    overscan: 12,
    directDomUpdates,
    directDomUpdatesMode: "transform",
    rangeExtractor: (range) => {
      const base = defaultRangeExtractor(range);
      if (parkedIndices.length === 0) return base;
      const merged = new Set(base);
      for (const idx of parkedIndices) {
        if (idx >= 0 && idx < rows.length) merged.add(idx);
      }
      return Array.from(merged).sort((a, b) => a - b);
    },
  });

  const attachCanvas = useCallback(
    (node: HTMLDivElement | null) => {
      canvasRef.current = node;
      virtualizer.containerRef(directDomUpdates ? node : null);
    },
    [directDomUpdates, virtualizer],
  );

  useEffect(() => {
    const node = internalScrollerRef.current;
    if (!node) return;
    const sync = (): void => setMeasuredRowHeight(readWorkbenchRowHeight(node));
    sync();
    const stopTheme = observeWorkbenchTheme(node, sync);
    return () => {
      stopTheme();
      if (scrollTimerRef.current !== undefined) window.clearTimeout(scrollTimerRef.current);
    };
  }, []);

  useLayoutEffect(() => {
    // React runs ref cleanup before detaching slot nodes; sweep once committed so unmounted slots are unobserved.
    virtualizer.measureElement(null);
    virtualizer.containerRef(directDomUpdates ? canvasRef.current : null);
  }, [directDomUpdates, virtualizer]);

  useLayoutEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);

  function syncStickyFromScrollTop(scrollTop: number): void {
    stickyStore.sync(projection, scrollTop, rowHeight, stickyOverlayRef.current);
  }

  useLayoutEffect(() => {
    const pending = pendingInitialScrollRef.current;
    if (pending === null) return;
    const node = internalScrollerRef.current;
    if (!node) return;
    if (rows.length === 0) {
      if (deferInitialScroll) return;
      pendingInitialScrollRef.current = null;
      lastRestoredScrollTopRef.current = null;
      syncStickyFromScrollTop(node.scrollTop);
      onScrollTopChange?.(node.scrollTop);
      return;
    }
    const totalSize = virtualizer.getTotalSize();
    if (totalSize <= 0) return;
    const before = node.scrollTop;
    node.scrollTop = pending;
    const applied = node.scrollTop;
    if (applied !== before) lastRestoredScrollTopRef.current = applied;
    syncStickyFromScrollTop(applied);
    const scrollable = node.scrollHeight > 0 ? Math.max(0, node.scrollHeight - node.clientHeight) : totalSize;
    const reached = applied >= pending - 1 && scrollable >= pending - 1;
    if (reached || !deferInitialScroll) {
      pendingInitialScrollRef.current = null;
      onScrollTopChange?.(applied);
    }
    // oxlint-disable-next-line react/exhaustive-deps -- restore initial scroll only when scroll geometry or row count changes
  }, [initialScrollTop, rows.length, rowHeight, deferInitialScroll]);

  useLayoutEffect(() => {
    if (scrollSeq <= 0 || scrollSeq === lastScrolledSeqRef.current) return;
    if (activeIndex < 0 || activeIndex >= rows.length) return;
    pendingInitialScrollRef.current = null;
    lastRestoredScrollTopRef.current = null;
    lastScrolledSeqRef.current = scrollSeq;
    virtualizer.scrollToIndex(activeIndex, { align: scrollAlign, behavior: scrollBehavior });
  }, [activeIndex, scrollAlign, scrollBehavior, scrollSeq, rows.length, virtualizer]);

  useEffect(() => {
    if (touchDragY !== null) {
      dragPointerYRef.current = touchDragY;
    }
  }, [touchDragY]);

  // Edge auto-scroll animation loop while dragging over the top/bottom 40px edge zones.
  useEffect(() => {
    if (!dragging) {
      dragPointerYRef.current = null;
      return;
    }
    let frameId = 0;
    const step = (): void => {
      const node = internalScrollerRef.current;
      const y = dragPointerYRef.current;
      if (node && y !== null) {
        const rect = node.getBoundingClientRect();
        const topDist = y - rect.top;
        const bottomDist = rect.bottom - y;
        if (topDist >= 0 && topDist < DRAG_EDGE_PX) {
          const speed = Math.ceil(((DRAG_EDGE_PX - topDist) / DRAG_EDGE_PX) * DRAG_MAX_SPEED_PX);
          node.scrollTop = Math.max(0, node.scrollTop - speed);
        } else if (bottomDist >= 0 && bottomDist < DRAG_EDGE_PX) {
          const speed = Math.ceil(((DRAG_EDGE_PX - bottomDist) / DRAG_EDGE_PX) * DRAG_MAX_SPEED_PX);
          node.scrollTop += speed;
        }
      }
      frameId = requestAnimationFrame(step);
    };
    frameId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frameId);
  }, [dragging]);

  useLayoutEffect(() => {
    syncStickyFromScrollTop(internalScrollerRef.current?.scrollTop ?? 0);
    // oxlint-disable-next-line react/exhaustive-deps -- sync sticky headers only when projection or row height changes
  }, [projection, rowHeight]);

  function cancelPendingInitialScroll(): void {
    pendingInitialScrollRef.current = null;
    lastRestoredScrollTopRef.current = null;
  }

  function handleScroll(): void {
    const node = internalScrollerRef.current;
    if (!node) return;
    const restored = lastRestoredScrollTopRef.current;
    if (restored !== null && Math.abs(node.scrollTop - restored) <= 1) {
      lastRestoredScrollTopRef.current = null;
      syncStickyFromScrollTop(node.scrollTop);
      return;
    }
    cancelPendingInitialScroll();
    node.dataset.isScrolling = "true";
    if (scrollTimerRef.current !== undefined) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = undefined;
      delete node.dataset.isScrolling;
    }, SCROLL_IDLE_MS);
    syncStickyFromScrollTop(node.scrollTop);
    onScrollTopChange?.(node.scrollTop);
  }

  const virtualRows = virtualizer.getVirtualItems();

  const wrapStyle =
    explicitRowHeight !== undefined && explicitRowHeight > 0
      ? ({ "--wb-tree-row-height": `${explicitRowHeight}px` } as CSSProperties)
      : undefined;

  return (
    <div className="wb-tree-viewport-wrap" style={wrapStyle}>
      <StickyAncestorsOverlay
        rows={stickyState.rows}
        initialPushUpPx={stickyState.pushUpPx}
        overlayRef={attachStickyOverlay}
        onSelectAncestor={(dirPath) => {
          const idx = projection.rowIndexByPath.get(dirPath) ?? -1;
          if (idx >= 0) virtualizer.scrollToIndex(idx, { align: "start" });
          onSelectStickyAncestor(dirPath);
        }}
      />
      <div
        ref={attachScroller}
        role="tree"
        aria-label={label}
        aria-multiselectable="true"
        tabIndex={hasEntryTabStop ? -1 : 0}
        data-wb-tree-scroller=""
        data-focus-modality={focusModality}
        data-touch-dragging={touchDragging ? "true" : undefined}
        className="wb-tree-scroller"
        onScroll={handleScroll}
        onWheel={cancelPendingInitialScroll}
        onTouchStart={cancelPendingInitialScroll}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => {
          if (!onRootContextMenu) return;
          if ((event.target as HTMLElement | null)?.closest("[data-wb-tree-row]")) return;
          event.preventDefault();
          onRootContextMenu(event);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          dragPointerYRef.current = null;
          onRootDragLeave?.(event);
        }}
        onDragOverCapture={(event) => {
          dragPointerYRef.current = event.clientY;
        }}
        onDragOver={(event) => {
          dragPointerYRef.current = event.clientY;
          onRootDragOver?.(event);
        }}
        onDrop={(event) => {
          dragPointerYRef.current = null;
          onRootDrop?.(event);
        }}
      >
        <div
          ref={attachCanvas}
          className="wb-tree-canvas"
          style={directDomUpdates ? undefined : { height: `${virtualizer.getTotalSize()}px` }}
        >
          {virtualRows.map((vRow) => {
            const row = rows[vRow.index];
            if (!row) return null;
            return (
              <div
                key={`${modeKey}:${vRow.key}`}
                data-index={vRow.index}
                ref={directDomUpdates ? virtualizer.measureElement : undefined}
                className="wb-tree-slot"
                style={
                  directDomUpdates
                    ? { height: `${rowHeight}px` }
                    : { transform: `translateY(${vRow.start}px)`, height: `${rowHeight}px` }
                }
              >
                {renderRow(row, vRow.index)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
