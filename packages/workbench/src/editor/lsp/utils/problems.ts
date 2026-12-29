import type { ReactNode } from 'react'
import type { Subscribable } from '../../../core'
import type { Problem, ProjectDiagnostics, ProjectProgress } from '../diagnostics'

const afterEditMs = 240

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

export interface Scan {
  readonly project: ProblemsProject
  readonly items: readonly Problem[]
  readonly progress?: readonly [completed: number, total: number]
  readonly result?: ProjectDiagnostics
  readonly error?: string
}

export function subscribeToChecks(project: ProblemsProject, publish: (scan: Scan) => void) {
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

export function status(scan: Scan | undefined, labels: ProblemsProps['labels']) {
  if (scan?.result) return labels.summary(scan.result, scan.project.files.incomplete)
  if (scan?.progress) return labels.progress(...scan.progress)
  return scan?.error ?? labels.pending
}

export function releaseFocus(button: HTMLButtonElement, onFocusEditor: () => void) {
  const doc = button.ownerDocument
  if (doc.activeElement !== button) return
  // StrictMode also releases refs on mounted rows. Wait for the actual removal.
  queueMicrotask(() => {
    if (!button.isConnected && doc.activeElement === doc.body) onFocusEditor()
  })
}
