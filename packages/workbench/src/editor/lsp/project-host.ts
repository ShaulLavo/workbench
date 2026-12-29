import type { EditorDocumentAdapter, LoadedDocument, LspLocation, Subscribable } from '../../core'
import type { EditorBufferSession } from '@singapore-editor/core'
import type { LanguageServerNavigationOptions } from '@singapore-editor/lsp/editor'

export const ProjectTreeState = {
  Reading: 'reading',
  Current: 'current',
  Incomplete: 'incomplete',
} as const
export type ProjectTreeState = (typeof ProjectTreeState)[keyof typeof ProjectTreeState]

/** The folder publishes a change after reconciling its retained drafts with a new listing. */
export interface ProjectDocuments {
  readonly adapter: EditorDocumentAdapter
  readonly paths: Subscribable<readonly string[]>
  readonly dirty: Subscribable<ReadonlySet<string>>
  readonly changed: Subscribable<number>
  readonly treeState: Subscribable<ProjectTreeState>
  readonly switching: Subscribable<boolean>
  readonly workspace: { read(path: string): Promise<LoadedDocument | undefined> }
  retain(path: string): void
  error(cause: unknown): void
}

export interface ProjectSourceFile {
  readonly path: string
  readonly text: string
}

/** Optional mirror for language services without direct access to the folder. */
export interface ProjectFileStore {
  setWorkspaceFiles(files: readonly ProjectSourceFile[]): void
  upsertWorkspaceFiles(files: readonly ProjectSourceFile[]): void
  deleteWorkspaceFiles(paths: readonly string[]): void
}

export interface ProjectReference extends LspLocation {
  readonly before: string
  readonly match: string
  readonly after: string
}

export interface LanguageProjectHost<View> {
  readonly docs: ProjectDocuments
  activeView(): View
  currentPath(): string | undefined
  visiblePaths(): Iterable<string>
  sessionFor(path: string): EditorBufferSession | undefined
  showDrafts(paths: readonly string[]): void
  openLocation(location: LspLocation, options?: LanguageServerNavigationOptions): void
  showReferences(entries: readonly ProjectReference[]): void
}
