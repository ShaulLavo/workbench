import { createSubscribable, ProjectTreeState } from '@shaulavo/workbench/core'
import {
  getDirtyDocumentSnapshots,
  getDocumentDraft,
  getOpenDocumentDraftIds,
  subscribeDocumentDraft,
  type CodeEditorProps,
} from '@shaulavo/workbench/editor'
import {
  LanguageProject,
  typeScriptProjectPolicy,
  type ProjectClient,
} from '@shaulavo/workbench/editor/lsp'
import { pieceTableDocumentText, type EditorBufferSession } from '@singapore-editor/core'
import type { Editor } from '@singapore-editor/dom'
import {
  createTypeScriptLspPlugin,
  isTypeScriptLspSourceFileName,
  TypeScript7Engine,
  TypeScriptLspWorkspace,
  TypeScriptVersion,
} from '@singapore-editor/typescript-lsp'
import { createHarnessEditorBundle } from '../editor-fixture'

const main = 'main.ts'
const caller = 'calls.ts'
const config = 'tsconfig.json'
const declaration = 'export function old() { return 1 }\n'
const renameCommand = 'editor.action.rename'
const ready = 'ready'

export function createRenameProject(
  version: number,
  setReady: (value: boolean) => void,
  report: (text: string) => void,
) {
  if (version !== TypeScriptVersion.Six && version !== TypeScriptVersion.Seven)
    throw new Error('Expected TypeScript 6 or 7')
  const { documents: adapter, setDiskText } = createHarnessEditorBundle()
  setDiskText(main, declaration)
  // The first mark is the file signature. The second takes one column in the editor.
  setDiskText(caller, '\uFEFF\uFEFFimport { old } from "./main"\r\nold()\r\n')
  setDiskText(config, JSON.stringify({ files: [main, caller] }))

  const workspace = new TypeScriptLspWorkspace()
  const releases = new Map<string, () => void>()
  const dirty = createSubscribable<ReadonlySet<string>>(new Set())
  let session: EditorBufferSession | undefined
  let editor: Editor | undefined
  let client: ProjectClient | undefined
  const error = (cause: unknown) => report(JSON.stringify({ error: String(cause) }))
  const project = new LanguageProject({
    root: '/src',
    policy: typeScriptProjectPolicy(isTypeScriptLspSourceFileName),
    store: workspace,
    host: {
      docs: {
        adapter,
        paths: createSubscribable([main, caller, config]),
        treeState: createSubscribable(ProjectTreeState.Current),
        changed: createSubscribable(0),
        switching: createSubscribable(false),
        workspace: { read: adapter.loadDocument },
        dirty,
        error,
        retain(path) {
          if (releases.has(path)) return
          releases.set(path, subscribeDocumentDraft(adapter, path, updateDirty))
        },
      },
      activeView: () => main,
      currentPath: () => main,
      visiblePaths: () => [main],
      sessionFor: (path) => (path === main ? session : undefined),
      openLocation() {},
      showReferences() {},
      showDrafts() {
        const drafts = getDirtyDocumentSnapshots(adapter)
        const buffer = getDocumentDraft(adapter, caller)?.buffer
        report(
          JSON.stringify({
            text: Object.fromEntries(drafts.map(({ documentId, text }) => [documentId, text])),
            file: buffer && pieceTableDocumentText(buffer.getSnapshot()),
          }),
        )
      },
    },
  })

  function updateDirty() {
    dirty.set(new Set(getDirtyDocumentSnapshots(adapter).map((draft) => draft.documentId)))
  }

  const plugin = project.plugin(main, (bindings) =>
    createTypeScriptLspPlugin({
      ...bindings,
      ...(version === TypeScriptVersion.Six
        ? { version }
        : { version, engine: TypeScript7Engine.TsRust }),
      workspace,
      rootUri: 'file:///src',
      onConnectionCreated(context) {
        client = context.client
      },
      onStatusChange(status) {
        project.setClient(status === ready ? client : undefined)
        setReady(status === ready)
      },
      onRequestError: (_, cause) => error(cause),
      onError: error,
    }),
  )
  const props: CodeEditorProps = {
    adapter,
    documentId: main,
    path: main,
    highlighting: false,
    extraPlugins: [plugin],
    onAttached(view, attachment) {
      editor = view
      session = attachment.session
      project.files.attachmentChanged(attachment.path)
    },
    onBeforeDetach(attachment) {
      project.files.attachmentChanged(attachment.path)
      session = undefined
      editor = undefined
    },
  }
  return {
    props,
    start: () => project.files.start(),
    rename() {
      if (!editor || !client) throw new Error('Editor not attached')
      const open = {
        drafts: getOpenDocumentDraftIds(adapter),
        documents: client.workspace.documents.map(({ uri }) => project.files.path(uri)),
      }
      editor.focus()
      editor.setSelection(declaration.indexOf('old') + 1)
      if (!project.beginRename() || !editor.dispatchCommand(renameCommand))
        throw new Error('Rename unavailable')
      return JSON.stringify(open)
    },
    dispose() {
      project.dispose()
      for (const release of releases.values()) release()
    },
  }
}
