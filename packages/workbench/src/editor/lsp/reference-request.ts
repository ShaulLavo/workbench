import type { EditorPluginContext } from '@singapore-editor/dom'
import type { LspClientWorkspace } from '@singapore-editor/lsp'
import type { LanguageServerPlugin } from '@singapore-editor/lsp/editor'
import { Source } from './open-files'

const findReferences = 'editor.action.goToReferences'

/** Singapore reports the reply without saying when it asked, so watch its command. */
export function onReferenceRequest(
  plugin: LanguageServerPlugin,
  requested: () => void,
): LanguageServerPlugin {
  type Provider = Parameters<EditorPluginContext['registerCommandContribution']>[0]
  type Commands = Parameters<Provider['createContribution']>[0]
  const watch = (commands: Commands): Commands => ({
    registerCommand(id, run) {
      if (id !== findReferences) return commands.registerCommand(id, run)
      return commands.registerCommand(id, (context) => {
        const accepted = run(context)
        if (accepted) requested()
        return accepted
      })
    },
  })
  return {
    ...plugin,
    activate: (context) =>
      plugin.activate({
        ...context,
        registerCommandContribution: (provider) =>
          context.registerCommandContribution({
            createContribution: (commands) => provider.createContribution(watch(commands)),
          }),
      }),
  }
}

/** The client holds a request about a file until that file's last edit has reached the server. */
export function whenRequestSent(
  workspace: LspClientWorkspace | undefined,
  uri: string,
  sent: () => void,
) {
  // With a signal, as the client passes one, this wait settles right behind the client's own.
  const source = workspace?.prepareDocumentRequest(uri, new AbortController().signal)
  if (source?.kind !== Source.Pending) return sent()
  // A rejected wait means the client never sends the request.
  source.ready.then(sent, () => {})
}
