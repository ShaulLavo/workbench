import type { SemanticTokenRangeRequest } from '@singapore-editor/core'
import type { SemanticTokenLayer } from '@singapore-editor/dom'
import {
  decodeSemanticTokens,
  offsetToLspPositionInSnapshot,
  semanticTokensClientCapability,
  SEMANTIC_TOKEN_MODIFIERS,
  SEMANTIC_TOKEN_TYPES,
  type lsp,
} from '@singapore-editor/lsp'
import type { LanguageServerSemanticTokensOptions } from '@singapore-editor/lsp/editor'
import type { ProjectFiles } from './files'
import { prepareOpenFiles, type ProjectClient } from './open-files'

const RangeMethod = 'textDocument/semanticTokens/range'
const viewportDelayMs = 120
const scopeAliases = { typeAlias: 'type' }

export const semanticCapabilities = semanticTokensClientCapability({
  requests: { range: true },
  augmentsSyntaxTokens: true,
  tokenTypes: SEMANTIC_TOKEN_TYPES.concat(Object.keys(scopeAliases)),
  tokenModifiers: SEMANTIC_TOKEN_MODIFIERS.concat('local'),
})

type Project = {
  connectedClient(): ProjectClient | undefined
  visible(): readonly string[]
  sourceUri(id: string): string | null
  files: Pick<ProjectFiles, 'changed' | 'reconciling'>
}

// A dependency edit changes the answer even when the caller's viewport is unchanged.
// Coalesce both causes on one timer per visible layer.
class View {
  private demand?: SemanticTokenRangeRequest
  private timer?: ReturnType<typeof setTimeout>
  private pending?: AbortController
  private readonly unsubscribe: () => void

  constructor(
    readonly project: Project,
    readonly layer: SemanticTokenLayer,
    readonly documentId: string,
    readonly uri: string,
  ) {
    this.unsubscribe = project.files.changed.subscribe(this.schedule)
  }

  show(demand: SemanticTokenRangeRequest) {
    if (demand.documentId !== this.documentId) return
    this.demand = demand
    this.schedule()
  }

  private cancel() {
    clearTimeout(this.timer)
    this.pending?.abort()
    this.pending = undefined
  }

  private readonly schedule = () => {
    this.cancel()
    if (!this.demand) return
    if (this.demand.start >= this.demand.end) return this.layer.clear()
    if (this.project.files.reconciling || !this.project.connectedClient()) return
    this.timer = setTimeout(this.request, viewportDelayMs)
  }

  private readonly request = () => {
    const client = this.project.connectedClient()
    if (!client || client.initialized === false || !this.demand) return
    const provider = client.serverCapabilities?.semanticTokensProvider
    if (!provider?.range || !provider.legend) return
    this.pending = new AbortController()
    void requestRange(client, provider.legend, this, this.demand, this.pending.signal)
  }

  dispose() {
    this.unsubscribe()
    this.cancel()
  }
}

export function semanticRanges(project: Project): LanguageServerSemanticTokensOptions {
  let view: View | undefined
  return {
    scopeAliases,
    onLayer(layer, { documentId, languageId }) {
      const uri = languageId && project.sourceUri(documentId)
      if (!uri) return
      const current = new View(project, layer, documentId, uri)
      view = current
      return {
        dispose() {
          current.dispose()
          if (view === current) view = undefined
        },
      }
    },
    onRangeNeeded(demand) {
      view?.show(demand)
    },
  }
}

async function requestRange(
  client: ProjectClient,
  legend: lsp.SemanticTokensLegend,
  { layer, uri, project }: View,
  { start, end, documentId, textVersion }: SemanticTokenRangeRequest,
  signal: AbortSignal,
) {
  try {
    const reads = await prepareOpenFiles(client, signal, project.visible())
    const read = reads.find((item) => item?.document.uri === uri)
    if (signal.aborted || !read?.isCurrent()) return
    const { document } = read
    const range = {
      start: offsetToLspPositionInSnapshot(document, start),
      end: offsetToLspPositionInSnapshot(document, end),
    }
    const result = await client.request<lsp.SemanticTokens | null, lsp.SemanticTokensRangeParams>(
      RangeMethod,
      { textDocument: { uri }, range },
      { signal },
    )
    if (signal.aborted || reads.some((item) => item && !item.isCurrent())) return
    if (!result?.data.length) return layer.clear()
    const { spans } = decodeSemanticTokens(result.data, legend, {
      lineStarts: document.lineStarts,
      textLength: document.textSnapshot.length,
    })
    // Singapore checks the editor's version, which is independent of the LSP version.
    layer.push({ documentId, textVersion, spans })
  } catch {
    // A failed optional request leaves syntax and the rest of the language service intact.
    if (!signal.aborted) layer.clear()
  }
}
