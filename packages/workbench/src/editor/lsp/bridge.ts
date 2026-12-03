import { isDetachedDocumentId, type ActivationFocusDecision, type LspHostAdapter } from "../../core/index";
import type { LspManagedTransport } from "@singapore-editor/lsp";
import {
  createLanguageServerAdapterPlugin,
  type LanguageServerAdapterPluginOptions,
  type LanguageServerConnectionContext,
  type LanguageServerDocumentSyncOptions,
  type LanguageServerPlugin,
  type LspConnectionProvider,
  type LspReconnectOptions,
} from "@singapore-editor/lsp/editor";
import { createPathAwareLspPlugin } from "./document-path";

/**
 * Typed Singapore LSP adapter extending `@shaulavo/workbench-core`'s backend-neutral
 * `LspHostAdapter` with Singapore's `LspManagedTransport` factory.
 */
export interface SingaporeLspAdapter extends LspHostAdapter {
  createTransport(languageId: string, rootUri: string): LspManagedTransport | null;
}

export interface WorkbenchLspPluginOptions {
  readonly adapter: SingaporeLspAdapter;
  readonly languageId: string;
  readonly rootUri: string;
  readonly name?: string;
  readonly reconnect?: LspReconnectOptions;
  readonly connectionProvider?: LspConnectionProvider;
  readonly documentSync?: LanguageServerDocumentSyncOptions;
  readonly onConnected?: (context: LanguageServerConnectionContext) => void;
  readonly onDiagnostics?: LanguageServerAdapterPluginOptions["onDiagnostics"];
  readonly onDidNavigateDiagnostic?: LanguageServerAdapterPluginOptions["onDidNavigateDiagnostic"];
  readonly onStatusChange?: LanguageServerAdapterPluginOptions["onStatusChange"];
}

/**
 * Bridges a `SingaporeLspAdapter` onto `@singapore-editor/lsp/editor`'s adapter plugin,
 * forwarding connection pooling, reconnect backoff, document sync, connection callbacks, and
 * definition navigation through `adapter.openLocation` with explicit focus policy.
 */
export function createWorkbenchLspPlugin(options: WorkbenchLspPluginOptions): LanguageServerPlugin {
  const { adapter, languageId, rootUri } = options;
  const config: LanguageServerAdapterPluginOptions = {
    name: options.name ?? `workbench.lsp.${languageId}`,
    rootUri,
    createTransport: () => {
      const transport = adapter.createTransport(languageId, rootUri);
      if (!transport) {
        throw new Error(`No LSP transport available for ${languageId}`);
      }
      return transport;
    },
    reconnect: options.reconnect,
    connectionProvider: options.connectionProvider,
    onConnected: (context) => {
      adapter.onConnected?.(languageId);
      options.onConnected?.(context);
    },
    onStatusChange: options.onStatusChange,
    onDiagnostics: options.onDiagnostics,
    onDidNavigateDiagnostic: options.onDidNavigateDiagnostic,
    onOpenDefinition: (target) => {
      const targetPath = adapter.uriToPath(target.uri);
      if (!targetPath) return false;
      const focus: ActivationFocusDecision = {
        shouldFocusEditor: true,
        origin: "keyboard",
      };
      return adapter.openLocation(
        {
          path: targetPath,
          line: target.range.start.line + 1,
          column: target.range.start.character + 1,
        },
        focus,
      );
    },
  };
  const documentSync = options.documentSync;
  if (documentSync?.uriForDocument) {
    return createLanguageServerAdapterPlugin({
      ...config,
      documentSync: {
        ...documentSync,
        // Called through `documentSync` so a method override keeps its receiver.
        uriForDocument: (snapshot) =>
          isDetachedDocument(snapshot.documentId) ? null : (documentSync.uriForDocument?.(snapshot) ?? null),
      },
    });
  }

  return createPathAwareLspPlugin((resolvePath) =>
    createLanguageServerAdapterPlugin({
      ...config,
      documentSync: {
        ...options.documentSync,
        uriForDocument: ({ documentId }) => {
          if (documentId === null || isDetachedDocumentId(documentId)) return null;
          const path = resolvePath?.(documentId) ?? documentId;
          if (URL.canParse(path) && adapter.uriToPath(path) !== null) return path;
          return adapter.pathToUri(path);
        },
      },
    }),
  );
}

/** Detached drafts have no file on disk, so language servers never see them. */
function isDetachedDocument(documentId: string | null): boolean {
  return documentId !== null && isDetachedDocumentId(documentId);
}
