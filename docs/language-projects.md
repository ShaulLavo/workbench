# Language projects

Use one `LanguageProject` per folder and service. Give each pane its own plugin. The application owns the Singapore connection, its transport and its lifetime.

```ts
import { LanguageProject } from '@shaulavo/workbench/editor/lsp'
import { createLanguageServerAdapterPlugin } from '@singapore-editor/lsp/editor'

const project = new LanguageProject({
  host,
  root: '/workspace',
  policy: { isSource: (path) => path.endsWith('.py') },
})
await project.files.start()

const plugin = project.plugin(paneId, (bindings) =>
  createLanguageServerAdapterPlugin({
    ...connectionOptions,
    ...bindings,
    onConnected: ({ client }) => project.setClient(client),
  }),
)
```

Supply the configured Singapore options in the app. Share the connection across panes and pass the plugin in `CodeEditor.extraPlugins`. The plugin factory can run again when a view binds its document paths. Keep it free of side effects. Clear the borrowed client with `project.setClient(undefined)` when the connection drops, even if the pool reuses the same object. When closing the folder, call `project.dispose()` and release the app's connection.

## Files and views

The host supplies a Workbench document adapter keyed by folder-relative paths, the current listing and dirty paths, and the active pane and buffer sessions. Import `ProjectTreeState` from `@shaulavo/workbench/core`. Set `treeState` to `ProjectTreeState.Reading` before refreshing the listing. After reconciling retained drafts, publish `Current` or `Incomplete` and increment `changed`. Call `project.files.attachmentChanged(path)` on attach and before detach. The host decides where to open a location, which pane receives an aside request, and how to present reference excerpts and newly dirty drafts.

For a service that receives a copy of the folder, supply a `ProjectFileStore` as `store`. It receives absolute paths and normalized text. Workbench publishes unsaved source text at handoff and sends metadata edits after a short delay. A service that reads disk directly uses the disk index for closed files. Workbench rejects an unversioned edit if the draft differs from that index.

For Singapore's TypeScript service, pass `typeScriptProjectPolicy(isTypeScriptLspSourceFileName)` and the same `TypeScriptLspWorkspace` used by the plugin. The policy includes configuration files and dependency declarations. Synthetic stylesheet declarations stay in the service copy. Following their definitions opens the real CSS file.

When the server supports semantic token ranges, the project requests colors for each visible viewport. Editing a dependency refreshes the other pane even when its text and scroll position stay unchanged. The client must expose its negotiated server capabilities to enable these requests.

## Commands and diagnostics

Call `project.beginRename()` before dispatching Singapore's rename command. Dispatch only if it returns true. Workbench validates the returned text edits, commits the drafts together and keeps undo history in each changed buffer. Saving is separate.

Find References leaves out a file whose text is newer than the one the server searched, because the reply still points at the old text. Run the command again to include it.

Mount `Problems` with the ready project, labels, and callbacks for opening a problem and returning focus to the editor. For a custom panel, call `project.check(signal, progress)` and cancel the previous check when `project.files.changed` fires. Wait until `project.files.reconciling` is false before checking again.

The application watches files and checks which paths still exist. Pass the resulting batch to `notifyProjectFileChanges(client, root, changes)`. Each entry takes an absolute path, a `change` or `rename` event and the final `exists` value. Workbench sends one notification, ignoring paths outside the folder and Git metadata.

## Single-document hosts

Use `createWorkbenchLspPlugin({ adapter, plugin })` for document sync and definition navigation alone. Pass the Workbench bindings to the Singapore plugin as above. Transport creation, connection pooling, reconnect options and connection callbacks now go directly into the Singapore options.
