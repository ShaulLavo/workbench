import type { LspClient } from '@singapore-editor/lsp'

export type ProjectClient = Pick<LspClient, 'workspace' | 'request'> &
  Partial<Pick<LspClient, 'serverCapabilities' | 'initialized'>>

export const Source = { Pending: 'pending', Ready: 'ready' } as const

// A closed caller can depend on a pending edit in any pane, even before its first snapshot.
export async function prepareOpenFiles(
  { workspace }: Pick<LspClient, 'workspace'>,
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
    throw new DOMException('An open file changed during the request.', 'AbortError')
  return reads
}
