import { Fragment, useEffectEvent, useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { cx } from '../utils/cx'
import { bindPanels } from './split-pane'
import type { SplitAxis } from './resize-handle'

interface Panel {
  readonly id: string
  readonly size: number
  readonly content: ReactNode
}

interface PanelGroupProps {
  readonly axis: SplitAxis
  readonly label: string
  readonly panels: readonly Panel[]
  readonly className?: string
  readonly splitId?: string
  readonly onResize?: (sizes: readonly { id: string; size: number }[]) => void
}

export function PanelGroup({ axis, label, panels, className, splitId, onResize }: PanelGroupProps) {
  const ref = useRef<HTMLDivElement>(null)
  const id = useId()
  const commit = useEffectEvent((sizes: number[]) => {
    onResize?.(panels.map((panel, index) => ({ id: panel.id, size: sizes[index]! })))
  })
  // A tab edit can publish a new tree with unchanged split IDs and weights.
  const layout = JSON.stringify(panels.map((panel) => [panel.id, panel.size]))
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    return bindPanels(element, axis, commit)
  }, [axis, layout, splitId])

  return (
    <div
      ref={ref}
      className={cx('wb-split-panes', className)}
      data-axis={axis}
      data-wb-editor-split={splitId}
    >
      {panels.map((panel, index) => (
        <Fragment key={panel.id}>
          {index > 0 ? (
            <div
              role='separator'
              tabIndex={0}
              aria-label={panels.length > 2 ? label + ' ' + index : label}
              className='wb-splitter'
            />
          ) : null}
          <div id={id + '-' + index} className='wb-split-panel' data-size={panel.size}>
            {panel.content}
          </div>
        </Fragment>
      ))}
    </div>
  )
}

export interface SplitPaneProps {
  readonly first: ReactNode
  readonly second?: ReactNode
  readonly label: string
  readonly axis?: SplitAxis
  readonly className?: string
}

/** Horizontal panels sit side by side. Omit the second panel to keep only the first mounted. */
export function SplitPane({
  first,
  second,
  axis = 'horizontal',
  label,
  className,
}: SplitPaneProps) {
  const panels = [{ id: 'first', size: 1, content: first }]
  if (second !== undefined && second !== null && second !== false)
    panels.push({ id: 'second', size: 1, content: second })
  return <PanelGroup panels={panels} axis={axis} label={label} className={className} />
}
