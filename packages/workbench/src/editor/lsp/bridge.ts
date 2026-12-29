import { isDetachedDocumentId, type LspHostAdapter } from '../../core'
import type {
  LanguageServerAdapterPluginOptions,
  LanguageServerDocumentSyncOptions,
  LanguageServerPlugin,
} from '@singapore-editor/lsp/editor'
import { createPathAwareLspPlugin } from './document-path'

export type WorkbenchLspBindings = Pick<
  LanguageServerAdapterPluginOptions,
  'documentSync' | 'onOpenDefinition' | 'onOpenReferences' | 'onApplyWorkspaceEdit'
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
    {
      documentSync,
      onOpenDefinition(target) {
        const path = adapter.uriToPath(target.uri)
        if (!path) return false
        return adapter.openLocation(
          { path, line: target.range.start.line + 1, column: target.range.start.character + 1 },
          { shouldFocusEditor: true, origin: 'keyboard' },
        )
      },
    },
    (path) => {
      if (URL.canParse(path) && adapter.uriToPath(path) !== null) return path
      return adapter.pathToUri(path)
    },
  )
}

export function bindLanguagePlugin(
  plugin: WorkbenchLspPluginOptions['plugin'],
  bindings: WorkbenchLspBindings,
  uriForPath: (path: string) => string | null,
): LanguageServerPlugin {
  const { documentSync } = bindings
  return createPathAwareLspPlugin((resolvePath) =>
    plugin({
      ...bindings,
      documentSync: {
        ...documentSync,
        uriForDocument(snapshot) {
          const { documentId } = snapshot
          if (documentId !== null && isDetachedDocumentId(documentId)) return null
          if (documentSync?.uriForDocument) return documentSync.uriForDocument(snapshot)
          if (documentId === null) return null
          return uriForPath(resolvePath?.(documentId) ?? documentId)
        },
      },
    }),
  )
}
