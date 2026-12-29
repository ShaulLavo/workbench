import { DRAG_THRESHOLD_PX } from '../../core/layout'

export type SplitAxis = 'horizontal' | 'vertical'
export type ResizeAction = number | 'min' | 'max' | 'toggle'

const KEY_STEP_PX = 24
const KEY_BIG_STEP_PX = 96
const NO_BUTTONS = 0

interface ResizeDrag {
  preview(delta: number): void
  commit(delta: number, previewed: boolean): void
  cancel(): void
  onDraggingChange?: (dragging: boolean) => void
}

interface ResizeInput {
  begin(): ResizeDrag | undefined
  key(action: ResizeAction): void
  doubleClick(): void
}

interface Gesture {
  readonly observer: MutationObserver
  readonly drag: ResizeDrag
  readonly id: number
  readonly start: number
  delta: number
  previewed: boolean
  frame?: number
}

function keyAction(axis: SplitAxis, event: KeyboardEvent): ResizeAction | null {
  if (event.key === 'Enter' || event.key === ' ') return 'toggle'
  if (event.key === 'Home') return 'min'
  if (event.key === 'End') return 'max'
  const step = event.shiftKey ? KEY_BIG_STEP_PX : KEY_STEP_PX
  if (axis === 'horizontal') {
    if (event.key === 'ArrowRight') return step
    if (event.key === 'ArrowLeft') return -step
    return null
  }
  if (event.key === 'ArrowDown') return step
  if (event.key === 'ArrowUp') return -step
  return null
}

/** Pointer capture keeps each gesture on its own handle, including nested splits. */
export function bindResizeHandle(handle: HTMLElement, axis: SplitAxis, input: ResizeInput) {
  let active: Gesture | undefined
  const coordinate = (event: PointerEvent) =>
    axis === 'horizontal' ? event.clientX : event.clientY

  function down(event: PointerEvent): void {
    if (event.button !== 0 || active) return
    try {
      handle.setPointerCapture?.(event.pointerId)
    } catch {
      return
    }
    event.preventDefault()
    const drag = input.begin()
    if (!drag) return
    // A detached capture target can lose capture at the document instead of the handle.
    const observer = new MutationObserver(() => {
      if (!handle.isConnected || !handle.hasPointerCapture?.(event.pointerId)) finish()
    })
    for (let parent = handle.parentNode; parent; parent = parent.parentNode) {
      observer.observe(parent, { childList: true })
    }
    active = {
      observer,
      drag,
      start: coordinate(event),
      id: event.pointerId,
      delta: 0,
      previewed: false,
    }
    handle.dataset.dragging = 'true'
    drag.onDraggingChange?.(true)
  }

  function flush(): void {
    if (!active) return
    active.frame = undefined
    if (!active.previewed && Math.abs(active.delta) < DRAG_THRESHOLD_PX) return
    active.previewed = true
    active.drag.preview(active.delta)
  }

  function move(event: PointerEvent): void {
    if (!active || event.pointerId !== active.id) return
    active.delta = coordinate(event) - active.start
    active.frame ??= requestAnimationFrame(flush)
  }

  function releaseDelta(gesture: Gesture, event?: PointerEvent): number {
    if (event?.type === 'pointerup') return coordinate(event) - gesture.start
    // Chromium can drop capture on a buttonless move before pointerup reaches another
    // element. Keep the last drag position, ignoring motion after the release.
    if (
      event?.type === 'lostpointercapture' &&
      event.pointerType === 'mouse' &&
      event.buttons === NO_BUTTONS &&
      handle.isConnected
    )
      return gesture.delta
    return 0
  }

  function finish(event?: PointerEvent): void {
    const gesture = active
    if (!gesture || (event && event.pointerId !== gesture.id)) return
    active = undefined
    gesture.observer.disconnect()
    if (gesture.frame !== undefined) cancelAnimationFrame(gesture.frame)
    delete handle.dataset.dragging
    const { drag, previewed } = gesture
    const delta = releaseDelta(gesture, event)
    try {
      if (Math.abs(delta) >= DRAG_THRESHOLD_PX) return drag.commit(delta, previewed)
      if (previewed) drag.cancel()
    } finally {
      drag.onDraggingChange?.(false)
    }
  }

  function key(event: KeyboardEvent): void {
    const action = keyAction(axis, event)
    if (action === null) return
    event.preventDefault()
    if (!active) input.key(action)
  }

  handle.addEventListener('pointerdown', down)
  handle.addEventListener('pointermove', move)
  handle.addEventListener('pointerup', finish)
  handle.addEventListener('pointercancel', finish)
  handle.addEventListener('lostpointercapture', finish)
  handle.addEventListener('keydown', key)
  handle.addEventListener('dblclick', input.doubleClick)
  return () => {
    handle.removeEventListener('pointerdown', down)
    handle.removeEventListener('pointermove', move)
    handle.removeEventListener('pointerup', finish)
    handle.removeEventListener('pointercancel', finish)
    handle.removeEventListener('lostpointercapture', finish)
    handle.removeEventListener('keydown', key)
    handle.removeEventListener('dblclick', input.doubleClick)
    finish()
  }
}
