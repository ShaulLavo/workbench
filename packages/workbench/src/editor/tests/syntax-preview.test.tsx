import { editorColorValue } from '@singapore-editor/core'
import type {
  Editor,
  EditorPlugin,
  EditorPluginContext,
  EditorViewContributionContext,
} from '@singapore-editor/dom'
import { createHighlightingService } from '@singapore-editor/highlighting'
import { act } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { createSubscribable, type EditorDocumentAdapter } from '../../core'
import { cleanupMounted, mount, rerender } from '../../tests/mount'
import { CodeEditor } from '../code-editor'
import { seedDocumentDraft } from '../utils/draft-store'
import { buildWorkbenchEditorTheme } from '../utils/theme'

const sample = 'const total = 42'
const source = 'src/example.ts'
const preview = 'preview'

afterEach(cleanupMounted)

function codeFixture(maxAnalysisBytes = sample.length) {
  const doc = { text: sample, revision: '1', byteLength: sample.length }
  const adapter: EditorDocumentAdapter = {
    maxAnalysisBytes,
    getConflict: () => createSubscribable(undefined),
    loadDocument: async () => doc,
    saveDocument: async () => ({ written: true, nextRevision: '2' }),
  }
  const documentId = 'opaque'
  seedDocumentDraft(adapter, documentId, doc)
  let view: EditorViewContributionContext
  let host: EditorPluginContext
  let editor: Editor
  const observer: EditorPlugin = {
    activate: (context) =>
      context.registerViewContribution({
        createContribution(scope) {
          host = context
          view = scope
          return { update() {}, dispose() {} }
        },
      }),
  }
  const props = {
    documentId,
    adapter,
    path: source,
    extraPlugins: [observer],
    onAttached(instance: Editor) {
      editor = instance
    },
  }
  return {
    props,
    snapshot: () => view.getSnapshot(),
    editor: () => editor,
    provider: () => host.getEffectiveSyntaxRegistration()?.provider,
  }
}

test('the default service keeps the editor palette when given an imported theme ID', () => {
  const { props, provider, snapshot } = codeFixture()
  const theme = { current: () => ({ format: 'vscode', id: 'imported' }) as const }
  mount(<CodeEditor {...props} highlightingTheme={theme} />)
  expect(provider()).toBeDefined()
  expect(provider()?.themeId?.() ?? null).toBeNull()
  expect(snapshot().viewportHighlightMode).toBe(preview)
})

test('the first paint and local edits use provisional colors until the worker answers', () => {
  const { props, snapshot, editor } = codeFixture(128)
  mount(<CodeEditor {...props} />)
  expect(snapshot().viewportHighlightMode).toBe(preview)
  expect(snapshot().initialHighlightStatus).not.toBe('painted')
  expect(snapshot().tokens.toTokens()[0]).toMatchObject({
    start: 0,
    end: 5,
    style: { color: editorColorValue('syntax.keywordDeclaration') },
  })
  act(() => void editor().edit({ from: 0, to: 5, text: 'let' }))
  expect(snapshot().tokens.toTokens()[0]).toMatchObject({ start: 0, end: 3 })
  expect(snapshot().viewportHighlightMode).toBe(preview)
})

test('a file without a known language stays plain when it replaces source in the same pane', () => {
  const { props, snapshot } = codeFixture()
  mount(<CodeEditor {...props} />)
  expect(snapshot().viewportHighlightMode).toBe(preview)
  for (const path of ['README', 'notes.unknown', 'file.md']) {
    act(() => rerender(<CodeEditor {...props} path={path} />))
    expect(snapshot().viewportHighlightMode).toBeUndefined()
    expect(snapshot().tokens.length).toBe(0)
  }
  act(() => rerender(<CodeEditor {...props} />))
  expect(snapshot().viewportHighlightMode).toBe(preview)
})

test('disabled highlighting and oversized files do not install either syntax plugin', async () => {
  const service = createHighlightingService()
  const acquire = vi.spyOn(service, 'syntaxProvider')
  const normal = codeFixture()
  const large = codeFixture(sample.length - 1)
  try {
    mount(<CodeEditor {...normal.props} highlighting={false} />)
    expect(normal.snapshot().tokens.length).toBe(0)
    expect(normal.provider()).toBeUndefined()
    expect(normal.editor().inspect().plugins).not.toContain('lexical')
    mount(<CodeEditor {...large.props} highlighting={service} />)
    expect(large.snapshot().tokens.length).toBe(0)
    expect(large.provider()).toBeUndefined()
    expect(large.editor().inspect().plugins).not.toContain('lexical')
    expect(acquire).not.toHaveBeenCalled()
  } finally {
    cleanupMounted()
    await service.dispose()
  }
})

test('layout changes preserve the syntax service and apply the current palette to preview', async () => {
  const { props, snapshot } = codeFixture()
  const service = createHighlightingService()
  const acquire = vi.spyOn(service, 'syntaxProvider')
  const theme = buildWorkbenchEditorTheme(null)
  try {
    mount(<CodeEditor {...props} highlighting={service} />)
    const initial = snapshot().tokens
    expect(snapshot().viewportHighlightMode).toBe(preview)
    act(() =>
      rerender(
        <CodeEditor {...props} highlighting={service} narrowViewport themeOverride={theme} />,
      ),
    )
    expect(snapshot().tokens).toBe(initial)
    expect(snapshot().theme?.syntax?.namespace).toBe('var(--wb-syn-type)')
    expect(acquire).toHaveBeenCalledOnce()
    expect(service.inspect().disposed).toBe(false)
  } finally {
    cleanupMounted()
    await service.dispose()
  }
})
