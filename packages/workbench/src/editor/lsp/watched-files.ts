import type { LspClient, lsp } from '@singapore-editor/lsp'
import { ProjectPaths } from './paths'

const FileChange = { Created: 1, Changed: 2, Deleted: 3 } as const
const Rename = 'rename'
const WatchedFiles = 'workspace/didChangeWatchedFiles'

export interface ProjectFileChange {
  /** Absolute path, with existence checked by the host at the end of the batch. */
  readonly path: string
  readonly type: 'change' | typeof Rename
  readonly exists: boolean
}

function fileChangeType({ exists, type }: ProjectFileChange): lsp.FileChangeType {
  if (!exists) return FileChange.Deleted
  return type === Rename ? FileChange.Created : FileChange.Changed
}

export async function notifyProjectFileChanges(
  client: Pick<LspClient, 'notify'>,
  root: string,
  events: readonly ProjectFileChange[],
): Promise<void> {
  const paths = new ProjectPaths(root)
  const pending = new Map<string, ProjectFileChange>()
  for (const event of events) {
    const relative = paths.relative(event.path)
    if (!relative) continue
    const type = pending.get(relative)?.type === Rename ? Rename : event.type
    pending.set(relative, { ...event, type })
  }
  if (!pending.size) return
  const changes = Array.from(pending, ([path, event]) => ({
    uri: paths.uri(path),
    type: fileChangeType(event),
  }))
  await client.notify(WatchedFiles, { changes })
}
