import type { FileUploadItem } from "../core/index";

// Dropped folders need the (prefixed but universally shipped) FileSystemEntry API. A file picker
// with `webkitdirectory` reports each file's folder in `webkitRelativePath`.

/** macOS and Windows leave these in folders; nobody wants them in a project. */
const JUNK_NAMES: ReadonlySet<string> = new Set([".DS_Store", "Thumbs.db"]);

function readEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function directoryChildren(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = entry.createReader();
  const children: FileSystemEntry[] = [];
  // readEntries returns at most about 100 entries per call; an empty batch is the end.
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop
    const batch = await readEntries(reader);
    if (batch.length === 0) return children;
    // Each batch is bounded (about 100), so appending in place keeps wide folders linear.
    children.push(...batch);
  }
}

async function collectEntry(entry: FileSystemEntry, prefix: string, items: FileUploadItem[]): Promise<void> {
  if (JUNK_NAMES.has(entry.name)) return;
  const path = prefix + entry.name;
  if (entry.isFile) {
    items.push({ path, data: await fileOf(entry as FileSystemFileEntry) });
    return;
  }
  items.push({ path });
  const children = await directoryChildren(entry as FileSystemDirectoryEntry);
  await Promise.all(children.map((child) => collectEntry(child, `${path}/`, items)));
}

function plainFileItems(files: readonly File[]): FileUploadItem[] {
  return files.filter((file) => !JUNK_NAMES.has(file.name)).map((file) => ({ path: file.name, data: file }));
}

/**
 * Upload items for the files and folders of a drop, such as the `DataTransfer` that
 * `FileTreeView`'s `onExternalDrop` receives. Folders come before their contents. Call it inside
 * the drop event: the browser empties the transfer once the handler returns, so the entries are
 * taken before anything is awaited.
 */
export function uploadItemsFromDrop(transfer: DataTransfer): Promise<FileUploadItem[]> {
  const entries = Array.from(transfer.items, (item) => item.webkitGetAsEntry());
  const plainFiles = Array.from(transfer.files);
  const known = entries.filter((entry) => entry !== null);
  if (known.length === 0) return Promise.resolve(plainFileItems(plainFiles));
  const items: FileUploadItem[] = [];
  const walked = Promise.all(known.map((entry) => collectEntry(entry, "", items))).then(() => items);
  // Some transfers (a synthetic drop, a few mobile browsers) list entries that cannot be read.
  // When every dropped item is a plain file, the File objects taken above are just as good.
  if (!known.every((entry) => entry.isFile)) return walked;
  return walked.catch(() => plainFileItems(plainFiles));
}

/** Upload items for a file picker's files; with `webkitdirectory` they keep their folders. */
export function uploadItemsFromFiles(files: FileList | readonly File[] | null): FileUploadItem[] {
  return Array.from(files ?? [], (file) => ({
    path: file.webkitRelativePath || file.name,
    data: file,
  })).filter((item) => !JUNK_NAMES.has(item.path.slice(item.path.lastIndexOf("/") + 1)));
}
