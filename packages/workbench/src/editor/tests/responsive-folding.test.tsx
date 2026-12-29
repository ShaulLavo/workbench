import type { Editor } from '@singapore-editor/dom'
import { find } from '@singapore-editor/find'
import { act } from 'react'
import { afterEach, expect, test } from 'vitest'
import { createSubscribable, type EditorDocumentAdapter } from '../../core'
import { cleanupMounted, mount, rerender } from '../../tests/mount'
import { CodeEditor } from '../code-editor'
import { seedDocumentDraft } from '../utils/draft-store'

afterEach(cleanupMounted)

test('changing the viewport keeps the live session, Find and folding commands', () => {
  const documentId = 'fold.ts'
  const text = 'if (ok) {\n  run()\n}\n'
  const doc = { text, revision: '1', byteLength: text.length }
  const adapter: EditorDocumentAdapter = {
    getConflict: () => createSubscribable(undefined),
    loadDocument: async () => doc,
    saveDocument: async () => ({ written: true, nextRevision: '2' }),
  }
  seedDocumentDraft(adapter, documentId, doc)
  const live: { current: Editor | null } = { current: null }
  const pane = (narrowViewport: boolean) => (
    <CodeEditor
      adapter={adapter}
      documentId={documentId}
      highlighting={false}
      narrowViewport={narrowViewport}
      onEditorReady={(editor) => {
        live.current = editor
      }}
    />
  )
  mount(pane(false))
  const editor = live.current!
  const session = editor.getBufferSession()!
  const search = editor.get(find)
  const gutter = 'fold-gutter'
  expect(editor.inspect().plugins).toContain(gutter)
  expect(search).not.toBeNull()
  editor.setSyntaxFolds([
    { startIndex: 0, endIndex: text.length - 1, startLine: 0, endLine: 2, type: 'block' },
  ])

  act(() => rerender(pane(true)))
  expect(live.current).toBe(editor)
  expect(editor.getBufferSession()).toBe(session)
  expect(editor.get(find)).toBe(search)
  expect(editor.inspect().plugins).not.toContain(gutter)
  expect(editor.dispatchCommand('editor.foldAll')).toBe(true)
  expect(session.view.getFoldState().collapsedRegions).toHaveLength(1)

  act(() => rerender(pane(false)))
  expect(live.current).toBe(editor)
  expect(editor.getBufferSession()).toBe(session)
  expect(editor.get(find)).toBe(search)
  expect(editor.inspect().plugins).toContain(gutter)
  expect(editor.dispatchCommand('editor.unfoldAll')).toBe(true)
  expect(session.view.getFoldState().collapsedRegions).toHaveLength(0)
})
