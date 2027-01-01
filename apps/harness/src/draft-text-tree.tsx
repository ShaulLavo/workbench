import { useRef, useState } from 'react'
import { FileTreeModel, FileTreeView, type FileTreeViewHandle } from '@shaulavo/workbench/tree'

export function DraftTextTree() {
  const [model] = useState(
    () => new FileTreeModel({ paths: ['src/old.ts', 'other.ts'], initialExpanded: ['src'] }),
  )
  const view = useRef<FileTreeViewHandle>(null)
  const [submitted, setSubmitted] = useState('')
  return (
    <>
      <div>
        <button type='button' onClick={() => view.current?.startRename('src/old.ts')}>
          Rename file
        </button>
        <button type='button' onClick={() => view.current?.startCreate('src', 'file')}>
          New file
        </button>
        <button type='button' onClick={() => view.current?.startCreate('src', 'directory')}>
          New folder
        </button>
        <button type='button' onClick={() => model.setFilter('other')}>
          Hide source
        </button>
        <button type='button' onClick={() => model.setFilter('')}>
          Show source
        </button>
        <button type='button' onClick={() => model.collapseAll()}>
          Close folders
        </button>
        <button type='button' onClick={() => model.setExpanded('src', true)}>
          Open source
        </button>
        <textarea aria-label='Editor buffer' />
        <output data-testid='submitted-name'>{submitted}</output>
      </div>
      <FileTreeView
        model={model}
        ref={view}
        onRename={(_, to) => setSubmitted(to)}
        onCreate={(parent, _, name) => setSubmitted(parent + '/' + name)}
      />
    </>
  )
}
