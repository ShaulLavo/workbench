import type { FileTreeModel } from '../tree-model'

export function visibleDragSources(model: FileTreeModel, path: string): string[] {
  const { selected, projection } = model.getSnapshot()
  if (!selected.has(path)) return [path]
  return Array.from(selected).filter((source) => projection.rowIndexByPath.has(source))
}
