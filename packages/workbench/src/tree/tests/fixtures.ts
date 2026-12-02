import type { FileSystemAdapter } from "../../core/index";
import { createSubscribable } from "../../core/subscribable";

/**
 * A writable `FileSystemAdapter` test double with an empty listing, empty file reads and edits that succeed
 * without doing anything. Tests pass the workspace and the members their scenario drives.
 */
export function createTestFileSystemAdapter(
  overrides: Partial<FileSystemAdapter> & Pick<FileSystemAdapter, "workspaceId">,
): FileSystemAdapter {
  return {
    writable: createSubscribable(true),
    listFiles: async () => [],
    readText: async () => "",
    createFile: async () => {},
    createDirectory: async () => {},
    move: async () => ({ status: "completed" }),
    remove: async () => {},
    ...overrides,
  };
}
