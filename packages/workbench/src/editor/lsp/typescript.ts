import type { ProjectFilePolicy, ProjectOverride, ProjectProjection } from './policy'
import { isProjectPath } from './paths'

function dependency(path: string) {
  return /(^|\/)node_modules\//.test(path)
}

function declaration(path: string) {
  return /\.d\.[cm]?ts$/i.test(path)
}

/** Pass Singapore's isTypeScriptLspSourceFileName so the plugin and index agree. */
export function typeScriptProjectPolicy(isSource: (path: string) => boolean): ProjectFilePolicy {
  function include(path: string) {
    if (dependency(path)) return declaration(path) || path.endsWith('/package.json')
    return isSource(path) || path.endsWith('.json')
  }

  return {
    isSource,
    include,
    canEdit: (path) => !dependency(path),
    shouldCheck: (path) => !dependency(path) && !declaration(path),
    createProjection: () => new ViteStyles(isSource),
  }
}

const rootConfig = 'tsconfig.json'
const rootManifest = 'package.json'
const noStyles: ReadonlyMap<string, ProjectOverride> = new Map()

function styleDeclaration(path: string) {
  return path.replace(/\.css$/, '.d.css.ts')
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function usesVite(text: string) {
  const pkg = JSON.parse(text)
  return (
    typeof pkg?.devDependencies?.vite === 'string' || typeof pkg?.dependencies?.vite === 'string'
  )
}

// Only the worker sees this copy. Don't reinterpret JSONC, inherited options,
// project references or an explicit choice made by the project.
function workerConfig(text: string, manifest: string) {
  try {
    if (!usesVite(manifest)) return
    const config: unknown = JSON.parse(text)
    if (!object(config) || 'extends' in config || 'references' in config) return
    const options = config.compilerOptions === undefined ? {} : config.compilerOptions
    if (!object(options)) return
    // Custom lookup paths can supply a source outside the default siblings.
    if ('moduleSuffixes' in options || 'rootDirs' in options) return
    if (options.allowArbitraryExtensions === true) return text
    if ('allowArbitraryExtensions' in options) return
    options.allowArbitraryExtensions = true
    config.compilerOptions = options
    return JSON.stringify(config)
  } catch {
    return
  }
}

class ViteStyles implements ProjectProjection {
  constructor(private readonly isSource: (path: string) => boolean) {}
  private previous?: {
    config: string
    manifest: string
    overrides: ReadonlyMap<string, ProjectOverride>
  }
  private candidates?: Map<string, string> = new Map()
  private readonly conflicts = new Set<string>()

  // Collect names during the existing scan. CSS contents never enter TypeScript.
  track(path: string) {
    if (!this.candidates) return
    this.previous = undefined
    const otherConfig =
      path !== rootConfig && /(^|\/)(?:js|ts)config(?:\.[^/]+)?\.json$/i.test(path)
    if (otherConfig || declaration(path) || /\.d\.[^/]+\.ts$/i.test(path)) {
      this.candidates = undefined
      return
    }
    // style.d.css.ts can win both ./style.css and ./style.d.css.js lookups.
    if (/\.css\.[jt]sx?$/.test(path)) {
      const stem = path.slice(0, path.lastIndexOf('.'))
      this.conflicts.add(styleDeclaration(stem))
      if (stem.endsWith('.d.css')) this.conflicts.add(stem + '.ts')
      return
    }
    if (!path.endsWith('.css') || path.endsWith('.module.css') || dependency(path)) return
    const target = styleDeclaration(path)
    if (isProjectPath(target) && this.isSource(target)) this.candidates.set(target, path)
  }

  project(text: ReadonlyMap<string, string>): ReadonlyMap<string, ProjectOverride> {
    // Either sibling can appear first. Resolve collisions after collecting both names.
    if (this.candidates && this.conflicts.size) {
      for (const path of this.conflicts) this.candidates.delete(path)
      this.conflicts.clear()
    }
    const config = text.get(rootConfig)
    const manifest = text.get(rootManifest)
    if (!this.candidates?.size || !config || !manifest) return noStyles
    if (this.previous?.config === config && this.previous.manifest === manifest)
      return this.previous.overrides
    const copy = workerConfig(config, manifest)
    if (copy === undefined) {
      this.previous = { config, manifest, overrides: noStyles }
      return noStyles
    }
    const overrides = new Map<string, ProjectOverride>()
    if (copy !== config) overrides.set(rootConfig, { text: copy })
    for (const [path, definitionPath] of this.candidates)
      overrides.set(path, { text: 'export {}', definitionPath })
    this.previous = { config, manifest, overrides }
    return overrides
  }
}
