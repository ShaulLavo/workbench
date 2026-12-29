import { LspRequestTimeoutError, type LspClient, type lsp } from '@singapore-editor/lsp'
import type { LspLocation } from '../../core'

const Severity = { Error: 1, Warning: 2 } as const
const FullReport = 'full'
const DiagnosticMethod = 'textDocument/diagnostic'
const batchSize = 12
const Source = { Pending: 'pending', Ready: 'ready' } as const

/** Project-relative location with one-based line and column. Messages are plain text. */
export interface Problem extends LspLocation {
  readonly message: string
  readonly code?: string | number
  readonly warning: boolean
}

export interface ProjectDiagnostics {
  readonly items: readonly Problem[]
  readonly skipped: number
  readonly files: number
}

export type ProjectProgress = (completed: number, total: number) => void

interface DiagnosticFiles {
  uri(path: string): string
  sources(): readonly string[]
  readonly skipped: number
}

type DiagnosticClient = Pick<LspClient, 'workspace' | 'request'>

function problems(path: string, diagnostics: readonly lsp.Diagnostic[]): Problem[] {
  const items: Problem[] = []
  for (const item of diagnostics) {
    const severity = item.severity ?? Severity.Error
    if (severity !== Severity.Error && severity !== Severity.Warning) continue
    const { line, character } = item.range.start
    items.push({
      path,
      line: line + 1,
      column: character + 1,
      message: typeof item.message === 'string' ? item.message : item.message.value,
      code: item.code,
      warning: severity === Severity.Warning,
    })
  }
  return items
}

// A closed caller can depend on a pending edit in any pane, even before its first snapshot.
async function prepareOpenFiles(
  { workspace }: DiagnosticClient,
  signal: AbortSignal,
  visible: readonly string[],
) {
  signal.throwIfAborted()
  const sources = new Set(visible)
  for (const { uri } of workspace.documents) sources.add(uri)
  const reads = await Promise.all(
    Array.from(sources, (uri) => {
      const source = workspace.prepareDocumentRequest(uri, signal)
      if (source.kind === Source.Pending) return source.ready
      if (source.kind === Source.Ready) return source.read
    }),
  )
  signal.throwIfAborted()
  if (reads.some((read) => read && !read.isCurrent()))
    throw new DOMException('An open file changed during the project check.', 'AbortError')
}

/** Pull diagnostics in source order after synchronizing open files and visible document URIs. */
export async function checkProject(
  files: DiagnosticFiles,
  client: DiagnosticClient,
  signal: AbortSignal,
  progress?: ProjectProgress,
  visible: readonly string[] = [],
): Promise<ProjectDiagnostics> {
  await prepareOpenFiles(client, signal, visible)
  const paths = files.sources()
  const results: Problem[] = []
  let failed = 0
  async function check(path: string) {
    try {
      const report = await client.request<lsp.DocumentDiagnosticReport>(
        DiagnosticMethod,
        { textDocument: { uri: files.uri(path) } },
        { signal },
      )
      return report.kind === FullReport ? problems(path, report.items) : []
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof LspRequestTimeoutError) throw error
      failed++
      return []
    }
  }
  for (let i = 0; i < paths.length; i += batchSize) {
    signal.throwIfAborted()
    const entries = await Promise.all(paths.slice(i, i + batchSize).map(check))
    signal.throwIfAborted()
    for (const items of entries) results.push(...items)
    if (i + batchSize < paths.length) progress?.(i + batchSize, paths.length)
  }
  if (failed && failed === paths.length)
    throw new Error('The language server could not check any of the source files.')
  return { items: results, skipped: files.skipped + failed, files: paths.length - failed }
}
