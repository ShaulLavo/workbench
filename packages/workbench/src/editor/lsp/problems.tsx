import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { resolveListboxKeyAction, VirtualList } from '../../ui'
import {
  releaseFocus,
  status,
  subscribeToChecks,
  type ProblemsProps,
  type Scan,
} from './utils/problems'

export type { ProblemsProps } from './utils/problems'

const Move = 'move'
const Escape = 'Escape'

/** Mount while the language service is ready. The host owns startup and retry controls. */
export function Problems({
  project,
  labels,
  onOpen,
  onFocusEditor,
  renderIcon,
  className,
  statusClassName,
  itemClassName,
}: ProblemsProps) {
  const [scan, setScan] = useState<Scan>()
  useEffect(() => subscribeToChecks(project, setScan), [project])
  const current = scan?.project === project ? scan : undefined
  const items = current?.items ?? []
  const [selected, select] = useState(0)
  const index = Math.min(selected, items.length - 1)
  const moving = useRef(false)

  const active = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!button) return
      if (moving.current) {
        moving.current = false
        button.focus({ preventScroll: true })
      }
      return () => releaseFocus(button, onFocusEditor)
    },
    [onFocusEditor],
  )

  function key(event: KeyboardEvent) {
    if (event.key === Escape) return onFocusEditor()
    const action = resolveListboxKeyAction({
      key: event.key,
      count: items.length,
      activeIndex: index,
      loop: false,
    })
    if (action.kind !== Move) return
    event.preventDefault()
    if (action.index === index) return
    moving.current = true
    select(action.index)
  }

  return (
    <div className={className}>
      <div className={statusClassName} role='status'>
        {status(current, labels)}
      </div>
      <VirtualList
        role='group'
        aria-label={labels.group}
        measureItems
        items={items}
        activeIndex={index}
        getKey={(_, i) => i}
        onKeyDown={key}
        renderRow={(problem, i) => (
          <button
            type='button'
            className={itemClassName}
            ref={index === i ? active : undefined}
            tabIndex={index === i ? 0 : -1}
            onFocus={() => select(i)}
            title={problem.path}
            onClick={() => onOpen(problem)}
          >
            {renderIcon?.(problem)}
            <span>{problem.message}</span>
            <small>
              {problem.code !== undefined && (labels.code?.(problem.code) ?? problem.code) + ' · '}
              {problem.path}:{problem.line}:{problem.column}
            </small>
          </button>
        )}
      />
    </div>
  )
}
