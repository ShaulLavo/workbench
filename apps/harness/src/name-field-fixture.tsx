import { useState } from 'react'
import { createPortal } from 'react-dom'
import { FileTreeModel, FileTreeView, prepareFileTreeInput } from '@shaulavo/workbench/tree'

const PATHS = ['deep/nested/file.txt', 'src/child.txt', 'a.txt', 'c.txt', 'z.txt']

/** A host that renames only when told to. It refuses `taken.txt` before returning. */
function createSlowRenameHost() {
  const model = new FileTreeModel({ paths: PATHS, initialExpanded: ['deep', 'deep/nested'] })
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
    publish(paths: readonly string[] = PATHS): void {
      const renamed = (path: string) => {
        const reply = replies.find(({ from }) => `${path}/`.startsWith(`${from}/`))
        return reply ? reply.to + path.slice(reply.from.length) : path
      }
      model.replacePreparedInput(prepareFileTreeInput(paths.map(renamed)))
    },
    filter: (text: string) => model.setFilter(text),
    accept: () => replies[0]?.settle(),
    refuse: () => replies[0]?.settle(new Error('The host refused')),
  }
}

export function NameFieldTree() {
  const [host] = useState(createSlowRenameHost)
  const [submitted, setSubmitted] = useState<readonly string[]>([])
  return (
    <>
      <button type='button' onClick={() => host.publish()}>
        Publish renames
      </button>
      <button type='button' onClick={() => host.publish(PATHS.concat('deep/other.txt'))}>
        Publish with sibling
      </button>
      <button type='button' onClick={host.accept}>
        Accept first rename
      </button>
      <button type='button' onClick={host.refuse}>
        Refuse first rename
      </button>
      <button type='button' onClick={() => host.filter('c.txt')}>
        Show only c.txt
      </button>
      <button type='button' onClick={() => host.filter('')}>
        Show every file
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

/** The same tree where the document reports only the shadow host as focused. */
export function ShadowNameFieldTree() {
  const [root, setRoot] = useState<ShadowRoot | null>(null)
  function attach(host: HTMLDivElement | null): void {
    if (host) setRoot(host.shadowRoot ?? host.attachShadow({ mode: 'open' }))
  }
  return (
    <div ref={attach} tabIndex={-1}>
      {root ? createPortal(<NameFieldTree />, root) : null}
    </div>
  )
}
