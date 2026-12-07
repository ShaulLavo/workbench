import { expect, test } from 'vitest'
import { uploadItemsFromDrop, uploadItemsFromFiles } from '../upload-items'

type FakeEntry = FileSystemFileEntry | FileSystemDirectoryEntry

function fileEntry(name: string, text = name, failing = false): FileSystemFileEntry {
  return {
    name,
    isFile: true,
    isDirectory: false,
    file(resolve: (file: File) => void, reject?: (error: DOMException) => void) {
      if (failing) reject?.(new DOMException('unreadable', 'NotReadableError'))
      else resolve(new File([text], name))
    },
  } as unknown as FileSystemFileEntry
}

function directoryEntry(name: string, children: readonly FakeEntry[]): FileSystemDirectoryEntry {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader() {
      // Two batches, then the empty batch that ends the listing.
      const batches = [children.slice(0, 1), children.slice(1), []]
      return {
        readEntries: (resolve: (entries: FileSystemEntry[]) => void) =>
          resolve(batches.shift() ?? []),
      }
    },
  } as unknown as FileSystemDirectoryEntry
}

function transfer(
  entries: readonly (FakeEntry | null)[],
  files: readonly File[] = [],
): DataTransfer {
  return {
    items: entries.map((entry) => ({ webkitGetAsEntry: () => entry })),
    files,
  } as unknown as DataTransfer
}

test('a dropped folder becomes its directories and files, skipping OS junk', async () => {
  const drop = transfer([
    directoryEntry('site', [
      fileEntry('index.html', '<p>hi</p>'),
      directoryEntry('css', [fileEntry('main.css'), fileEntry('.DS_Store')]),
      fileEntry('Thumbs.db'),
    ]),
  ])
  const items = await uploadItemsFromDrop(drop)
  expect(items.map((item) => item.path).toSorted()).toEqual([
    'site',
    'site/css',
    'site/css/main.css',
    'site/index.html',
  ])
  expect(items.find((item) => item.path === 'site')?.data).toBeUndefined()
  expect(await items.find((item) => item.path === 'site/index.html')?.data?.text()).toBe(
    '<p>hi</p>',
  )
})

test('unreadable file entries fall back to the plain files of the drop', async () => {
  const plain = new File(['a'], 'a.txt')
  const items = await uploadItemsFromDrop(transfer([fileEntry('a.txt', 'a', true)], [plain]))
  expect(items).toEqual([{ path: 'a.txt', data: plain }])
})

test('a drop without entries uses its plain files', async () => {
  const plain = new File(['b'], 'b.txt')
  expect(await uploadItemsFromDrop(transfer([null], [plain]))).toEqual([
    { path: 'b.txt', data: plain },
  ])
})

test('picked files keep their folder from webkitRelativePath and drop OS junk', () => {
  const nested = new File(['x'], 'x.ts')
  Object.defineProperty(nested, 'webkitRelativePath', { value: 'proj/src/x.ts' })
  const junk = new File([''], '.DS_Store')
  Object.defineProperty(junk, 'webkitRelativePath', { value: 'proj/.DS_Store' })
  const loose = new File(['y'], 'y.ts')
  expect(uploadItemsFromFiles([nested, junk, loose])).toEqual([
    { path: 'proj/src/x.ts', data: nested },
    { path: 'y.ts', data: loose },
  ])
  expect(uploadItemsFromFiles(null)).toEqual([])
})
