import { useEffectEvent, useLayoutEffect, useRef } from 'react'
import { bindResizeHandle, type ResizeAction } from './resize-handle'

import {
  DRAG_THRESHOLD_PX,
  dragPaneGeometry,
  isSplitterOpen,
  LAYOUT_LIMITS,
  setSplitterOpen,
  type GlobalPaneGeometry,
  type Space,
  type SplitterId,
} from '../../core/index'
import { cx } from '../utils/cx'

const GROWTH: Readonly<Record<SplitterId, 1 | -1>> = {
  explorer: 1,
  preview: -1,
  terminal: -1,
}

const MIN_PX: Readonly<Record<SplitterId, number>> = {
  explorer: LAYOUT_LIMITS.explorerMinPx,
  preview: LAYOUT_LIMITS.previewMinPx,
  terminal: LAYOUT_LIMITS.terminalMinPx,
}

export type SplitterKeyAction = 'grow' | 'shrink' | 'min' | 'max' | 'toggle'

export interface SplitterChangeMeta {
  /** What changed the geometry; `collapse-button` is a terminal header's collapse toggle. */
  readonly source: 'drag' | 'keyboard' | 'double-click' | 'collapse-button'
  /** Signed drag distance along the grow axis in CSS pixels when `source === "drag"`. */
  readonly dragGrowthPx?: number
  /** Keyboard action when `source === "keyboard"`. */
  readonly keyAction?: SplitterKeyAction
}

export interface SplitterProps {
  readonly splitter: SplitterId
  readonly label: string
  readonly controls: string
  readonly geometry: GlobalPaneGeometry
  readonly valueNow: number
  readonly measureSpace: () => Space
  readonly measurePaneSize: () => number
  readonly onPreviewGeometry: (next: GlobalPaneGeometry, meta: SplitterChangeMeta) => void
  readonly onCommitGeometry: (next: GlobalPaneGeometry, meta: SplitterChangeMeta) => void
  readonly onDraggingChange?: (dragging: boolean) => void
  readonly className?: string
}

function computeKeyboardGeometry(
  splitter: SplitterId,
  geometry: GlobalPaneGeometry,
  action: number | 'min' | 'max' | 'toggle',
  space: Space,
  currentPx: number,
): { readonly next: GlobalPaneGeometry; readonly keyAction: SplitterKeyAction } {
  const open = isSplitterOpen(geometry, splitter)
  if (action === 'toggle') {
    return { next: setSplitterOpen(geometry, splitter, !open), keyAction: 'toggle' }
  }
  const minPx = MIN_PX[splitter]
  if (action === 'min') {
    const next = dragPaneGeometry(splitter, {
      startGeometry: geometry,
      startPx: minPx + DRAG_THRESHOLD_PX,
      growth: -DRAG_THRESHOLD_PX,
      space,
    })
    return { next, keyAction: 'min' }
  }
  if (action === 'max') {
    const next = dragPaneGeometry(splitter, {
      startGeometry: geometry,
      startPx: open ? currentPx : minPx,
      growth: Math.max(space.width, space.height),
      space,
    })
    return { next, keyAction: 'max' }
  }
  const keyAction: SplitterKeyAction = action > 0 ? 'grow' : 'shrink'
  if (!open && action < 0) {
    return { next: setSplitterOpen(geometry, splitter, false), keyAction }
  }
  const next = dragPaneGeometry(splitter, {
    startGeometry: geometry,
    startPx: open ? currentPx : minPx,
    growth: action,
    space,
  })
  return { next, keyAction }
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
  const ref = useRef<HTMLDivElement>(null)
  const vertical = splitter !== 'terminal'
  const closed = !isSplitterOpen(geometry, splitter)

  const begin = useEffectEvent(() => {
    const startPx = closed ? 0 : measurePaneSize()
    const space = measureSpace()
    function change(delta: number, send: SplitterProps['onCommitGeometry']) {
      const growth = delta * GROWTH[splitter]
      const next = dragPaneGeometry(splitter, { startGeometry: geometry, startPx, growth, space })
      send(next, { source: 'drag', dragGrowthPx: growth })
    }
    return {
      preview: (delta: number) => change(delta, onPreviewGeometry),
      commit(delta: number, previewed: boolean) {
        if (previewed) change(delta, onPreviewGeometry)
        change(delta, onCommitGeometry)
      },
      cancel: () => onPreviewGeometry(geometry, { source: 'drag', dragGrowthPx: 0 }),
      onDraggingChange,
    }
  })
  const doubleClick = useEffectEvent(() => {
    onCommitGeometry(setSplitterOpen(geometry, splitter, closed), { source: 'double-click' })
  })
  const key = useEffectEvent((action: ResizeAction) => {
    const { next, keyAction } = computeKeyboardGeometry(
      splitter,
      geometry,
      typeof action === 'number' ? action * GROWTH[splitter] : action,
      measureSpace(),
      closed ? 0 : measurePaneSize(),
    )
    onCommitGeometry(next, { source: 'keyboard', keyAction })
  })
  useLayoutEffect(() => {
    const handle = ref.current
    if (!handle) return
    return bindResizeHandle(handle, vertical ? 'horizontal' : 'vertical', {
      begin,
      key,
      doubleClick,
    })
  }, [vertical, splitter])

  return (
    <div
      ref={ref}
      role='separator'
      tabIndex={0}
      aria-label={label}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-controls={controls}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.max(0, Math.min(100, valueNow)))}
      data-wb-splitter={splitter}
      data-orientation={vertical ? 'vertical' : 'horizontal'}
      data-closed={closed ? 'true' : undefined}
      className={cx('wb-splitter', className)}
    />
  )
}
