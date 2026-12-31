import type { EditorPluginContext } from '@singapore-editor/dom'
import type { LanguageServerPlugin } from '@singapore-editor/lsp/editor'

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
