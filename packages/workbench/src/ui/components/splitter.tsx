import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  DRAG_THRESHOLD_PX,
  dragPaneGeometry,
  isSplitterOpen,
  LAYOUT_LIMITS,
  setSplitterOpen,
  type GlobalPaneGeometry,
  type Space,
  type SplitterId,
} from "../../core/index";
import { cx } from "../utils/cx";

const GROWTH: Readonly<Record<SplitterId, 1 | -1>> = {
  explorer: 1,
  preview: -1,
  terminal: -1,
};

const MIN_PX: Readonly<Record<SplitterId, number>> = {
  explorer: LAYOUT_LIMITS.explorerMinPx,
  preview: LAYOUT_LIMITS.previewMinPx,
  terminal: LAYOUT_LIMITS.terminalMinPx,
};

const KEY_STEP_PX = 24;
const KEY_BIG_STEP_PX = 96;

interface DragGesture {
  readonly splitter: SplitterId;
  readonly pointerId: number;
  readonly startCoord: number;
  latestCoord: number;
  dragged: boolean;
  readonly startGeometry: GlobalPaneGeometry;
  readonly startPx: number;
  readonly space: Space;
  readonly onPreviewGeometry: SplitterProps["onPreviewGeometry"];
  readonly onCommitGeometry: SplitterProps["onCommitGeometry"];
  readonly onDraggingChange: SplitterProps["onDraggingChange"];
}

interface DragState {
  gesture: DragGesture | undefined;
  frameId: number;
}

type DragOutcome = { readonly kind: "cancel" } | { readonly kind: "commit"; readonly coordinate: number };

export type SplitterKeyAction = "grow" | "shrink" | "min" | "max" | "toggle";

export interface SplitterChangeMeta {
  /** What changed the geometry; `collapse-button` is a terminal header's collapse toggle. */
  readonly source: "drag" | "keyboard" | "double-click" | "collapse-button";
  /** Signed drag distance along the grow axis in CSS pixels when `source === "drag"`. */
  readonly dragGrowthPx?: number;
  /** Keyboard action when `source === "keyboard"`. */
  readonly keyAction?: SplitterKeyAction;
}

export interface SplitterProps {
  readonly splitter: SplitterId;
  readonly label: string;
  readonly controls: string;
  readonly geometry: GlobalPaneGeometry;
  readonly valueNow: number;
  readonly measureSpace: () => Space;
  readonly measurePaneSize: () => number;
  readonly onPreviewGeometry: (next: GlobalPaneGeometry, meta: SplitterChangeMeta) => void;
  readonly onCommitGeometry: (next: GlobalPaneGeometry, meta: SplitterChangeMeta) => void;
  readonly onDraggingChange?: (dragging: boolean) => void;
  readonly className?: string;
}

function keyDeltaPx(splitter: SplitterId, event: KeyboardEvent): number | "min" | "max" | "toggle" | null {
  if (event.key === "Enter" || event.key === " ") return "toggle";
  if (event.key === "Home") return "min";
  if (event.key === "End") return "max";
  const step = event.shiftKey ? KEY_BIG_STEP_PX : KEY_STEP_PX;
  const vertical = splitter !== "terminal";
  if (vertical) {
    if (event.key === "ArrowRight") return GROWTH[splitter] * step;
    if (event.key === "ArrowLeft") return -GROWTH[splitter] * step;
    return null;
  }
  if (event.key === "ArrowDown") return GROWTH[splitter] * step;
  if (event.key === "ArrowUp") return -GROWTH[splitter] * step;
  return null;
}

function computeKeyboardGeometry(
  splitter: SplitterId,
  geometry: GlobalPaneGeometry,
  action: number | "min" | "max" | "toggle",
  space: Space,
  currentPx: number,
): { readonly next: GlobalPaneGeometry; readonly keyAction: SplitterKeyAction } {
  const open = isSplitterOpen(geometry, splitter);
  if (action === "toggle") {
    return { next: setSplitterOpen(geometry, splitter, !open), keyAction: "toggle" };
  }
  const minPx = MIN_PX[splitter];
  if (action === "min") {
    const next = dragPaneGeometry(splitter, {
      startGeometry: geometry,
      startPx: minPx + DRAG_THRESHOLD_PX,
      growth: -DRAG_THRESHOLD_PX,
      space,
    });
    return { next, keyAction: "min" };
  }
  if (action === "max") {
    const next = dragPaneGeometry(splitter, {
      startGeometry: geometry,
      startPx: open ? currentPx : minPx,
      growth: Math.max(space.width, space.height),
      space,
    });
    return { next, keyAction: "max" };
  }
  const keyAction: SplitterKeyAction = action > 0 ? "grow" : "shrink";
  if (!open && action < 0) {
    return { next: setSplitterOpen(geometry, splitter, false), keyAction };
  }
  const next = dragPaneGeometry(splitter, {
    startGeometry: geometry,
    startPx: open ? currentPx : minPx,
    growth: action,
    space,
  });
  return { next, keyAction };
}

function geometryAt(gesture: DragGesture, growth: number): GlobalPaneGeometry {
  return dragPaneGeometry(gesture.splitter, {
    startGeometry: gesture.startGeometry,
    startPx: gesture.startPx,
    growth,
    space: gesture.space,
  });
}

function finishDrag(state: DragState, outcome: DragOutcome): void {
  const gesture = state.gesture;
  if (!gesture) return;
  state.gesture = undefined;
  if (state.frameId) cancelAnimationFrame(state.frameId);
  state.frameId = 0;
  try {
    if (outcome.kind === "cancel" && gesture.dragged) {
      gesture.onPreviewGeometry(gesture.startGeometry, { source: "drag", dragGrowthPx: 0 });
      return;
    }
    if (outcome.kind === "cancel") return;
    const growth = GROWTH[gesture.splitter] * (outcome.coordinate - gesture.startCoord);
    const next = geometryAt(gesture, growth);
    if (gesture.dragged) gesture.onPreviewGeometry(next, { source: "drag", dragGrowthPx: growth });
    if (next !== gesture.startGeometry)
      gesture.onCommitGeometry(next, { source: "drag", dragGrowthPx: growth });
  } finally {
    gesture.onDraggingChange?.(false);
  }
}

/**
 * Accessible WAI-ARIA resize handle supporting pointer drag (RAF-throttled, pointer capture),
 * double-click collapse/reopen, and keyboard arrows, Shift+arrows, Home, End, and Enter.
 */
export function Splitter({
  splitter,
  label,
  controls,
  geometry,
  valueNow,
  measureSpace,
  measurePaneSize,
  onPreviewGeometry,
  onCommitGeometry,
  onDraggingChange,
  className,
}: SplitterProps) {
  const [dragging, setDragging] = useState(false);
  const stateRef = useRef<DragState>({ gesture: undefined, frameId: 0 });

  const vertical = splitter !== "terminal";
  const closed = !isSplitterOpen(geometry, splitter);

  useLayoutEffect(() => {
    const state = stateRef.current;
    return () => finishDrag(state, { kind: "cancel" });
  }, []);

  function readCoord(event: PointerEvent<HTMLDivElement>): number {
    return vertical ? event.clientX : event.clientY;
  }

  function flushFrame(): void {
    const state = stateRef.current;
    state.frameId = 0;
    const gesture = state.gesture;
    if (!gesture) return;
    const growth = GROWTH[gesture.splitter] * (gesture.latestCoord - gesture.startCoord);
    if (!gesture.dragged && Math.abs(growth) < DRAG_THRESHOLD_PX) return;
    gesture.dragged = true;
    gesture.onPreviewGeometry(geometryAt(gesture, growth), { source: "drag", dragGrowthPx: growth });
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>): void {
    const state = stateRef.current;
    if (event.button !== 0 || state.gesture) return;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // An uncapturable or already-cancelled pointer cannot reliably deliver pointerup/cancel.
      return;
    }
    event.preventDefault();
    const startCoord = readCoord(event);
    const startPx = isSplitterOpen(geometry, splitter) ? measurePaneSize() : 0;
    state.gesture = {
      splitter,
      pointerId: event.pointerId,
      startCoord,
      latestCoord: startCoord,
      dragged: false,
      startGeometry: geometry,
      startPx,
      space: measureSpace(),
      onPreviewGeometry,
      onCommitGeometry,
      onDraggingChange,
    };
    setDragging(true);
    onDraggingChange?.(true);
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>): void {
    const state = stateRef.current;
    const gesture = state.gesture;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    gesture.latestCoord = readCoord(event);
    if (!state.frameId) state.frameId = requestAnimationFrame(flushFrame);
  }

  function handlePointerUp(event: PointerEvent<HTMLDivElement>): void {
    if (event.pointerId !== stateRef.current.gesture?.pointerId) return;
    setDragging(false);
    finishDrag(stateRef.current, { kind: "commit", coordinate: readCoord(event) });
  }

  function handlePointerAbort(event: PointerEvent<HTMLDivElement>): void {
    if (event.pointerId !== stateRef.current.gesture?.pointerId) return;
    setDragging(false);
    finishDrag(stateRef.current, { kind: "cancel" });
  }

  function handleDoubleClick(): void {
    const next = setSplitterOpen(geometry, splitter, !isSplitterOpen(geometry, splitter));
    onCommitGeometry(next, { source: "double-click" });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const action = keyDeltaPx(splitter, event);
    if (action === null) return;
    event.preventDefault();
    const space = measureSpace();
    const currentPx = isSplitterOpen(geometry, splitter) ? measurePaneSize() : 0;
    const { next, keyAction } = computeKeyboardGeometry(splitter, geometry, action, space, currentPx);
    onCommitGeometry(next, { source: "keyboard", keyAction });
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-controls={controls}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.max(0, Math.min(100, valueNow)))}
      data-wb-splitter={splitter}
      data-orientation={vertical ? "vertical" : "horizontal"}
      data-dragging={dragging ? "true" : undefined}
      data-closed={closed ? "true" : undefined}
      className={cx("wb-splitter", className)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerAbort}
      onLostPointerCapture={handlePointerAbort}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
    />
  );
}
