import { isDetachedDocumentId, type LspHostAdapter } from '../../core'
import type {
  LanguageServerAdapterPluginOptions,
  LanguageServerDocumentSyncOptions,
  LanguageServerPlugin,
} from '@singapore-editor/lsp/editor'
import { createPathAwareLspPlugin } from './document-path'

export type WorkbenchLspBindings = Pick<
  LanguageServerAdapterPluginOptions,
  | 'capabilities'
  | 'semanticTokens'
  | 'documentSync'
  | 'onOpenDefinition'
  | 'onOpenReferences'
  | 'onApplyWorkspaceEdit'
>

export interface WorkbenchLspPluginOptions {
  readonly adapter: LspHostAdapter
  readonly documentSync?: LanguageServerDocumentSyncOptions
  /** Configure the Singapore plugin in the app. Constructing a plugin does not open a connection. */
  readonly plugin: (bindings: WorkbenchLspBindings) => LanguageServerPlugin
}

export function createWorkbenchLspPlugin(options: WorkbenchLspPluginOptions): LanguageServerPlugin {
  const { adapter, plugin, documentSync } = options
  return bindLanguagePlugin(
    plugin,
    () => ({
      documentSync,
      onOpenDefinition(target) {
        const path = adapter.uriToPath(target.uri)
        if (!path) return false
        return adapter.openLocation(
          { path, line: target.range.start.line + 1, column: target.range.start.character + 1 },
          { shouldFocusEditor: true, origin: 'keyboard' },
        )
      },
    }),
    (path) => {
      if (URL.canParse(path) && adapter.uriToPath(path) !== null) return path
      return adapter.pathToUri(path)
    },
  )
}

export function bindLanguagePlugin(
  plugin: WorkbenchLspPluginOptions['plugin'],
  createBindings: (sourceUri: (documentId: string) => string | null) => WorkbenchLspBindings,
  uriForPath: (path: string) => string | null,
): LanguageServerPlugin {
  return createPathAwareLspPlugin((resolvePath) => {
    const sourceUri = (id: string) => {
      if (isDetachedDocumentId(id)) return null
      return uriForPath(resolvePath?.(id) ?? id)
    }
    const bindings = createBindings(sourceUri)
    const { documentSync } = bindings
    return plugin({
      ...bindings,
      documentSync: {
        ...documentSync,
        uriForDocument(snapshot) {
          const { documentId } = snapshot
          if (!documentSync?.uriForDocument)
            return documentId === null ? null : sourceUri(documentId)
          if (documentId !== null && isDetachedDocumentId(documentId)) return null
          return documentSync.uriForDocument(snapshot)
        },
      },
    })
  })
}
