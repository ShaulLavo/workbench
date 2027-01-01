import { FileTypeIcon } from '../../icons/react'
import type { TreeDraftRow } from '../tree-model'
import { TreeNameInput } from './tree-name-input'
import type { TreeDraftField } from './use-draft-field'

export interface FileTreeDraftRowProps {
  readonly row: TreeDraftRow
  readonly draftField: TreeDraftField
  readonly siblingNames: ReadonlySet<string>
  readonly onCommit: (parent: string, kind: 'file' | 'directory', name: string) => void
  readonly onCancel: () => void
}

export function FileTreeDraftRow({
  row,
  draftField,
  siblingNames,
  onCommit,
  onCancel,
}: FileTreeDraftRowProps) {
  return (
    <div
      data-wb-tree-draft=''
      className='wb-tree-row wb-tree-row-draft'
      style={{ paddingLeft: `calc(${row.depth} * var(--wb-tree-indent) + 0.375rem)` }}
    >
      <span className='wb-tree-chevron' aria-hidden='true' />
      <FileTypeIcon entry={{ name: '', type: row.kind }} sprite />
      <TreeNameInput
        field={draftField}
        siblingNames={siblingNames}
        ariaLabel={row.kind === 'directory' ? 'New folder name' : 'New file name'}
        onCommit={(name) => onCommit(row.parent, row.kind, name)}
        onCancel={onCancel}
      />
    </div>
  )
}
