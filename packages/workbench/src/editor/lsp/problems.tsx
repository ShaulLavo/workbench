import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { Subscribable } from '../../core'
import { resolveListboxKeyAction, VirtualList } from '../../ui'
import type { Problem, ProjectDiagnostics, ProjectProgress } from './diagnostics'

const afterEditMs = 240
const Move = 'move'
const Escape = 'Escape'

interface ProblemsProject {
  readonly files: {
    readonly changed: Subscribable<number>
    readonly incomplete: boolean
    readonly reconciling: boolean
  }
  check(signal: AbortSignal, progress: ProjectProgress): Promise<ProjectDiagnostics>
}

export interface ProblemsProps {
  readonly project: ProblemsProject
  readonly labels: {
    readonly group: string
    readonly pending: string
    progress(completed: number, total: number): string
    summary(result: ProjectDiagnostics, incomplete: boolean): string
    code?(code: string | number): string
  }
  onOpen(problem: Problem): void
  onFocusEditor(): void
  renderIcon?(problem: Problem): ReactNode
  readonly className?: string
  readonly statusClassName?: string
  readonly itemClassName?: string
}

interface Scan {
  readonly project: ProblemsProject
  readonly items: readonly Problem[]
  readonly progress?: readonly [completed: number, total: number]
  readonly result?: ProjectDiagnostics
  readonly error?: string
}

function subscribeToChecks(project: ProblemsProject, publish: (scan: Scan) => void) {
  let active: AbortController | undefined
  let timer: ReturnType<typeof setTimeout>
  // Keep the previous rows mounted during edits so a pending check doesn't take focus.
  let items: readonly Problem[] = []

  async function analyze(signal: AbortSignal) {
    const progress: ProjectProgress = (completed, total) => {
      if (!signal.aborted) publish({ project, items, progress: [completed, total] })
    }
    try {
      const result = await project.check(signal, progress)
      if (signal.aborted) return
      items = result.items
      publish({ project, items, result })
    } catch (error) {
      if (signal.aborted) return
      items = []
      publish({ project, items, error: error instanceof Error ? error.message : String(error) })
    }
  }

  function cancel() {
    clearTimeout(timer)
    active?.abort()
  }

  function schedule(delay = afterEditMs) {
    cancel()
    publish({ project, items })
    if (project.files.reconciling) return
    active = new AbortController()
    const { signal } = active
    timer = setTimeout(() => void analyze(signal), delay)
  }

  const off = project.files.changed.subscribe(() => schedule())
  schedule(0)
  return () => {
    off()
    cancel()
  }
}

function status(scan: Scan | undefined, labels: ProblemsProps['labels']) {
  if (scan?.result) return labels.summary(scan.result, scan.project.files.incomplete)
  if (scan?.progress) return labels.progress(...scan.progress)
  return scan?.error ?? labels.pending
}

function releaseFocus(button: HTMLButtonElement, onFocusEditor: () => void) {
  const doc = button.ownerDocument
  if (doc.activeElement !== button) return
  // StrictMode also releases refs on mounted rows. Wait for the actual removal.
  queueMicrotask(() => {
    if (!button.isConnected && doc.activeElement === doc.body) onFocusEditor()
  })
}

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
