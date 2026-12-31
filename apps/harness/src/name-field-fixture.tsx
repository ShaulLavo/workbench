import { useState } from 'react'
import { FileTreeModel, FileTreeView, prepareFileTreeInput } from '@shaulavo/workbench/tree'

const PATHS = ['src/child.txt', 'a.txt', 'c.txt', 'z.txt']

/** A host that renames only when told to. It refuses `taken.txt` before returning. */
function createSlowRenameHost() {
  const model = new FileTreeModel({ paths: PATHS })
  const replies: { readonly from: string; readonly to: string; settle(error?: Error): void }[] = []
  return {
    model,
    rename(from: string, to: string): Promise<void> {
      if (to === 'taken.txt') throw new Error('The name is taken')
      const reply = Promise.withResolvers<void>()
      replies.push({
        from,
        to,
        settle: (error) => (error ? reply.reject(error) : reply.resolve()),
      })
      return reply.promise
    },
    publish(): void {
      const names = new Map(replies.map(({ from, to }) => [from, to]))
      model.replacePreparedInput(prepareFileTreeInput(PATHS.map((path) => names.get(path) ?? path)))
    },
    accept: () => replies[0]?.settle(),
    refuse: () => replies[0]?.settle(new Error('The host refused')),
  }
}

export function NameFieldTree() {
  const [host] = useState(createSlowRenameHost)
  const [submitted, setSubmitted] = useState<readonly string[]>([])
  return (
    <>
      <button type='button' onClick={host.publish}>
        Publish renames
      </button>
      <button type='button' onClick={host.accept}>
        Accept first rename
      </button>
      <button type='button' onClick={host.refuse}>
        Refuse first rename
      </button>
      <output data-testid='submitted-names'>{submitted.join(' ')}</output>
      <FileTreeView
        label='Name fields'
        model={host.model}
        onRename={(from, to) => {
          setSubmitted((names) => names.concat(to))
          return host.rename(from, to)
        }}
        onCreate={(_parent, _kind, name) => setSubmitted((names) => names.concat(name))}
      />
    </>
  )
}
