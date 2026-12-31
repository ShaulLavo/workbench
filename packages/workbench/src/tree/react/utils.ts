import type { FileTreeModel, TreeEntryRow } from '../tree-model'

export function segmentPathAt(target: EventTarget): string | undefined {
  return (target as Element).closest<HTMLElement>('[data-wb-drop-segment]')?.dataset.wbDropSegment
}

export function rowForAction(row: TreeEntryRow, path: string | undefined): TreeEntryRow {
  if (!path || path === row.path) return row
  const segment = row.segments?.find((candidate) => candidate.path === path)
  if (!segment) return row

  // Compacted ancestors are loaded and open. The last folder owns the row's Git flags.
  const { type, key, kind, depth, ancestorPaths } = row
  return {
    ...segment,
    type,
    key,
    kind,
    depth,
    ancestorPaths,
    expanded: true,
    loading: false,
    editing: false,
  }
}

export function visibleDragSources(model: FileTreeModel, path: string): string[] {
  const { selected, projection } = model.getSnapshot()
  if (!selected.has(path)) return [path]
  return Array.from(selected).filter((source) => projection.rowIndexByPath.has(source))
}
