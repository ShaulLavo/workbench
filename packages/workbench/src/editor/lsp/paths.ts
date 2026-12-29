import { fileUriToPath, pathToFileUri } from '@singapore-editor/lsp'

export function isProjectPath(path: string): boolean {
  if (path.includes('\0') || path.includes('\\') || !path.isWellFormed()) return false
  return path
    .split('/')
    .every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
}

/** Resolve only canonical local files within one absolute POSIX folder. */
export class ProjectPaths {
  private readonly prefix: string

  constructor(root: string) {
    this.prefix = root.endsWith('/') ? root : root + '/'
    if (
      this.prefix !== '/' &&
      (!root.startsWith('/') || !isProjectPath(this.prefix.slice(1, -1)))
    ) {
      throw new Error('Choose an absolute project folder.')
    }
    if (!root) throw new Error('Choose a project folder.')
  }

  absolute(path: string): string {
    if (!isProjectPath(path)) throw new Error('Choose a file inside this folder.')
    return this.prefix + path
  }

  uri(path: string): string {
    return pathToFileUri(this.absolute(path))
  }

  relative(path: string): string | undefined {
    if (!path.startsWith(this.prefix)) return
    const relative = path.slice(this.prefix.length)
    if (isProjectPath(relative)) return relative
  }

  path(uri: string): string | undefined {
    const absolute = fileUriToPath(uri)
    if (!absolute) return
    const path = this.relative(absolute)
    if (path && this.uri(path) === uri) return path
  }
}
