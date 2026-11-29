import type { EditorPlugin } from "@singapore-editor/core/extensions";

type ResolveDocumentPath = (documentId: string) => string | undefined;
type PathAwarePluginFactory = (resolvePath?: ResolveDocumentPath) => EditorPlugin;

const factories = new WeakMap<EditorPlugin, PathAwarePluginFactory>();

export function createPathAwareLspPlugin(factory: PathAwarePluginFactory): EditorPlugin {
  const plugin = factory();
  factories.set(plugin, factory);
  return plugin;
}

export function bindLspDocumentPaths(
  plugins: readonly EditorPlugin[] | undefined,
  resolvePath: ResolveDocumentPath,
): readonly EditorPlugin[] | undefined {
  return plugins?.map((plugin) => factories.get(plugin)?.(resolvePath) ?? plugin);
}
