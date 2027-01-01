import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  createSubscribable,
  type DirectoryLoadState,
  type FileSystemAdapter,
} from '@shaulavo/workbench/core'
import { FileTreeModel, FileTreeView } from '@shaulavo/workbench/tree'

/** Where the document reports only the shadow host as focused. */
function InShadowRoot({ children }: { readonly children: ReactNode }) {
  const [root, setRoot] = useState<ShadowRoot | null>(null)
  function attach(host: HTMLDivElement | null): void {
    if (host) setRoot(host.shadowRoot ?? host.attachShadow({ mode: 'open' }))
  }
  return <div ref={attach}>{root ? createPortal(children, root) : null}</div>
}

/** A closed folder whose listing finishes only when told to. */
function createSlowListing() {
  const listing = Promise.withResolvers<void>()
  const root = createSubscribable<DirectoryLoadState>({
    status: 'loaded',
    entries: [
      { kind: 'directory', name: 'src' },
      { kind: 'file', name: 'z.txt' },
    ],
  })
  const src = createSubscribable<DirectoryLoadState>({ status: 'idle' })
  const adapter: FileSystemAdapter = {
    workspaceId: 'tree-audit-slow-listing',
    writable: createSubscribable(true),
    listFiles: async () => ['src/a.txt', 'z.txt'],
    readText: async () => undefined,
    createFile: async () => {},
    createDirectory: async () => {},
    move: async () => ({ status: 'completed' }),
    remove: async () => {},
    lazy: {
      getDirectoryState: (dir) => (dir === '' ? root : src),
      async loadDirectory() {
        await listing.promise
        src.set({ status: 'loaded', entries: [{ kind: 'file', name: 'a.txt' }] })
      },
      subscribeInvalidation: () => () => {},
    },
  }
  return { adapter, model: new FileTreeModel(), finish: listing.resolve }
}

function SlowListing() {
  const [host] = useState(createSlowListing)
  return (
    <>
      <button type='button' onClick={() => host.finish()}>
        Finish listing
      </button>
      <textarea aria-label='Notes' />
      <FileTreeView label='Slow listing' model={host.model} adapter={host.adapter} />
    </>
  )
}

export function SlowListingTree({ shadow }: { readonly shadow: boolean }) {
  if (!shadow) return <SlowListing />
  return (
    <InShadowRoot>
      <SlowListing />
    </InShadowRoot>
  )
}
