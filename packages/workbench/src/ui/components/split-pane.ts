import { bindResizeHandle, type ResizeAction, type SplitAxis } from './resize-handle'

const MIN_SHARE = 0.15
const MAX_SHARE = 1 - MIN_SHARE
const BALANCED = 0.5

export interface SplitPaneLayoutOptions {
  readonly label: string
  readonly axis?: SplitAxis
  readonly className?: string
}

export interface DomSplitPaneOptions extends SplitPaneLayoutOptions {
  readonly first: HTMLElement
  readonly second: HTMLElement
}

export interface DomSplitPane extends HTMLDivElement {
  setAxis(axis: SplitAxis): void
}

function weight(pane: HTMLElement): number {
  return Number(pane.style.flexGrow) || 1
}

function pairShare(first: HTMLElement, second: HTMLElement): number {
  return weight(first) / (weight(first) + weight(second))
}

function shareFor(action: ResizeAction, start: number, extent: number): number {
  if (action === 'toggle') return BALANCED
  if (action === 'min') return MIN_SHARE
  if (action === 'max') return MAX_SHARE
  if (!extent || !action) return start
  return Math.max(MIN_SHARE, Math.min(MAX_SHARE, start + action / extent))
}

function startPairDrag(
  first: HTMLElement,
  second: HTMLElement,
  dimension: 'width' | 'height',
  updateValues: () => void,
  save: () => void,
  onDraggingChange: (active: boolean) => void,
) {
  const total = weight(first) + weight(second)
  const start = pairShare(first, second)
  const extent =
    first.getBoundingClientRect()[dimension] + second.getBoundingClientRect()[dimension]
  function apply(action: ResizeAction) {
    const next = shareFor(action, start, extent)
    first.style.flexGrow = String(total * next)
    second.style.flexGrow = String(total * (1 - next))
    updateValues()
  }
  return {
    preview: apply,
    cancel: () => apply(0),
    commit(action: ResizeAction) {
      apply(action)
      save()
    },
    onDraggingChange,
  }
}

export interface PanelSizes {
  weights?: number[]
}

/** Both mount paths use alternating panels and handles. Keep layout reads at gesture start. */
export function bindPanels(
  root: HTMLElement,
  axis: SplitAxis,
  sizes: PanelSizes,
  commit?: (weights: number[]) => void,
) {
  const panels = Array.from(root.querySelectorAll<HTMLElement>(':scope > .wb-split-panel'))
  const handles = Array.from(root.querySelectorAll<HTMLElement>(':scope > .wb-splitter'))
  const dimension = axis === 'horizontal' ? 'width' : 'height'
  const orientation = axis === 'horizontal' ? 'vertical' : 'horizontal'
  let dragging = false
  for (const [index, panel] of panels.entries()) {
    panel.style.flexGrow = String(sizes.weights?.[index] ?? panel.dataset.size ?? 1)
  }

  function setDragging(active: boolean) {
    dragging = active
  }

  function save() {
    sizes.weights = panels.map(weight)
    commit?.(sizes.weights)
  }

  function updateValues(): void {
    for (const [i, handle] of handles.entries()) {
      const value = pairShare(panels[i]!, panels[i + 1]!)
      handle.setAttribute('aria-valuenow', String(Math.round(value * 100)))
    }
  }

  function connect(handle: HTMLElement, index: number) {
    const first = panels[index]!
    const second = panels[index + 1]!
    handle.dataset.orientation = orientation
    handle.setAttribute('aria-orientation', orientation)
    handle.setAttribute('aria-valuemin', String(MIN_SHARE * 100))
    handle.setAttribute('aria-valuemax', String(MAX_SHARE * 100))
    handle.setAttribute('aria-controls', first.id)

    const begin = () => startPairDrag(first, second, dimension, updateValues, save, setDragging)

    function key(action: ResizeAction) {
      if (!dragging) begin().commit(action)
    }
    return bindResizeHandle(handle, axis, {
      begin: () => (dragging ? undefined : begin()),
      key,
      doubleClick: () => key('toggle'),
    })
  }

  const cleanups = handles.map(connect)
  updateValues()
  return () => {
    for (const cleanup of cleanups) cleanup()
    for (const panel of panels) panel.style.removeProperty('flex-grow')
  }
}

let nextId = 0

/** Mount two existing elements synchronously, including inside a diff renderPanes callback. */
export function createSplitPane({ first, second, ...options }: DomSplitPaneOptions): DomSplitPane {
  return createSplitPaneLayout(options)(first, second)
}

/** Keep committed proportions while a host replaces the two content elements. */
export function createSplitPaneLayout(options: SplitPaneLayoutOptions) {
  const sizes: PanelSizes = {}
  return (first: HTMLElement, second: HTMLElement) => mountPair(options, sizes, first, second)
}

function mountPair(
  { label, axis = 'horizontal', className }: SplitPaneLayoutOptions,
  sizes: PanelSizes,
  first: HTMLElement,
  second: HTMLElement,
): DomSplitPane {
  const doc = first.ownerDocument
  const root = doc.createElement('div')
  root.className = className ? 'wb-split-panes ' + className : 'wb-split-panes'
  root.dataset.axis = axis
  const left = doc.createElement('div')
  left.className = 'wb-split-panel'
  left.id = 'wb-split-panel-' + ++nextId
  const right = doc.createElement('div')
  right.className = 'wb-split-panel'
  const handle = doc.createElement('div')
  handle.className = 'wb-splitter'
  handle.setAttribute('role', 'separator')
  handle.tabIndex = 0
  handle.setAttribute('aria-label', label)
  left.append(first)
  right.append(second)
  root.append(left, handle, right)
  let unbind = bindPanels(root, axis, sizes)
  return Object.assign(root, {
    setAxis(next: SplitAxis) {
      if (root.dataset.axis === next) return
      unbind()
      root.dataset.axis = next
      unbind = bindPanels(root, next, sizes)
    },
  })
}
