import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";
import { FILE_ICON_MANIFEST } from "../packages/workbench/src/icons/manifest";

interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly license?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

export interface InstalledPackage {
  readonly root: string;
  readonly manifest: PackageManifest;
}

const WORKBENCH_DIR = path.resolve(import.meta.dirname, "../packages/workbench");
const NOTICE_FILE = "THIRD_PARTY_NOTICES.txt";
const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:\.|$)/i;
const NOTICE_FILES = /^(?:licen[cs]e|copying|notice)(?:\.|$)/i;
const ASSET_LICENSES = new Set(["MIT", "ISC", "0BSD", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0"]);
const DEPENDENCY_LICENSES = new Set(ASSET_LICENSES).add("Apache-2.0");
const ICON_INPUTS = {
  "vscode-icons": "@pierre/vscode-icons",
  catppuccin: "@iconify-json/catppuccin",
  "simple-icons": "simple-icons",
} as const;

export function readPackage(root: string): InstalledPackage {
  return {
    root: realpathSync(root),
    manifest: JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as PackageManifest,
  };
}

function findDependency(from: string, name: string): string | undefined {
  let directory = from;
  while (true) {
    const candidate = path.join(directory, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function dependencyEdges(manifest: PackageManifest): Map<string, boolean> {
  const edges = new Map(Object.keys(manifest.dependencies ?? {}).map((name) => [name, false]));
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) edges.set(name, true);
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    const optional = manifest.peerDependenciesMeta?.[name]?.optional === true;
    if (!edges.has(name)) edges.set(name, optional);
  }
  return edges;
}

function enqueueDependencies(
  parent: InstalledPackage,
  visited: Set<string>,
  packages: InstalledPackage[],
): void {
  for (const [name, optional] of dependencyEdges(parent.manifest)) {
    const resolved = findDependency(parent.root, name);
    if (!resolved && optional) continue;
    if (!resolved) throw new Error(`${parent.manifest.name} has an unresolved dependency: ${name}`);
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    packages.push(readPackage(resolved));
  }
}

function dependencyGraph(root: string): readonly InstalledPackage[] {
  const visited = new Set([realpathSync(root)]);
  const entry = readPackage(root);
  const packages = [entry];
  for (const parent of packages) {
    enqueueDependencies(parent, visited, packages);
  }
  return packages.slice(1);
}

function packageFiles(pkg: InstalledPackage, pattern: RegExp): string[] {
  return readdirSync(pkg.root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function normalizeNotice(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function validateLicense(pkg: InstalledPackage, allowed: ReadonlySet<string>): void {
  const { name, version, license } = pkg.manifest;
  if (!license || !allowed.has(license)) {
    throw new Error(`${name}@${version} has an unapproved license: ${license ?? "<missing>"}`);
  }
}

export function verifyDependencyLicenses(root: string): number {
  const packages = dependencyGraph(root);
  for (const pkg of packages) {
    validateLicense(pkg, DEPENDENCY_LICENSES);
    const files = packageFiles(pkg, LICENSE_FILE);
    if (!files.some((file) => readFileSync(path.join(pkg.root, file), "utf8").trim())) {
      throw new Error(`${pkg.manifest.name}@${pkg.manifest.version} does not ship a license file`);
    }
  }
  return packages.length;
}

function iconPackages(): readonly InstalledPackage[] {
  const packages = new Map<string, InstalledPackage>();
  for (const glyph of Object.values(FILE_ICON_MANIFEST)) {
    const name = ICON_INPUTS[glyph.source];
    const pkg = packages.get(name) ?? readPackage(path.join(WORKBENCH_DIR, "node_modules", name));
    if (pkg.manifest.license !== glyph.license) {
      throw new Error(
        `${name}: icon manifest differs from the input package's ${pkg.manifest.license} license`,
      );
    }
    validateLicense(pkg, ASSET_LICENSES);
    packages.set(name, pkg);
  }
  return Array.from(packages.values());
}

function chunkSources(file: string): readonly string[] {
  const mapFile = `${file}.map`;
  if (existsSync(mapFile)) {
    const map = JSON.parse(readFileSync(mapFile, "utf8")) as { readonly sources: readonly string[] };
    return map.sources;
  }
  const parsed = parseSync(file, readFileSync(file, "utf8"));
  const onlyReexports =
    parsed.errors.length === 0 &&
    parsed.program.body.every(
      (node) =>
        node.type === "ImportDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        (node.type === "ExportNamedDeclaration" && !node.declaration),
    );
  if (!onlyReexports) throw new Error(`Missing source map for ${file}`);
  return [];
}

function collectChunkPackagePaths(dist: string, chunk: string, paths: Set<string>): void {
  for (const source of chunkSources(path.join(dist, chunk))) {
    const match = source.match(/^(.*(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match?.[1]) paths.add(path.resolve(WORKBENCH_DIR, "dist", path.dirname(chunk), match[1]));
  }
}

function bundlePackages(packedDir: string): readonly InstalledPackage[] {
  const dist = path.join(packedDir, "dist");
  const paths = new Set<string>();
  for (const chunk of new Bun.Glob("**/*.js").scanSync({ cwd: dist })) {
    collectChunkPackagePaths(dist, chunk, paths);
  }
  return Array.from(paths, readPackage);
}

function noticeTexts(pkg: InstalledPackage): readonly string[] {
  // Iconify publishes the glyphs and a link to the upstream license, without the text.
  if (pkg.manifest.name === "@iconify-json/catppuccin") {
    return [readFileSync(path.join(import.meta.dirname, "licenses/catppuccin.txt"), "utf8")];
  }
  const files = packageFiles(pkg, NOTICE_FILES);
  if (!files.some((file) => LICENSE_FILE.test(file))) {
    throw new Error(`${pkg.manifest.name} is missing its upstream license text`);
  }
  return files.map((file) => readFileSync(path.join(pkg.root, file), "utf8"));
}

function verifyPackageNoticeTexts(pkg: InstalledPackage, header: string, actual: string): void {
  for (const text of noticeTexts(pkg)) {
    if (!text.trim() || !actual.includes(normalizeNotice(text))) {
      throw new Error(`${NOTICE_FILE} is missing upstream license or notice text for ${header}`);
    }
  }
}

export function verifyNoticeContents(packedDir: string, bundled: readonly InstalledPackage[]): void {
  const repo = path.resolve(WORKBENCH_DIR, "../..");
  for (const file of ["LICENSE", "NOTICE"]) {
    const expected = readFileSync(path.join(repo, file));
    if (!expected.length || !expected.equals(readFileSync(path.join(packedDir, file)))) {
      throw new Error(`Workbench ${file} differs from the repository notice`);
    }
  }
  const notice = readFileSync(path.join(packedDir, NOTICE_FILE), "utf8");
  const sections = notice.split(/^## (?=@?[\w.-]+(?:\/[\w.-]+)?@\d)/m);
  for (const pkg of iconPackages().concat(bundled)) {
    validateLicense(pkg, DEPENDENCY_LICENSES);
    const header = `${pkg.manifest.name}@${pkg.manifest.version}`;
    const section = sections.find((item) => item.startsWith(`${header}\n`));
    if (!section) throw new Error(`${NOTICE_FILE} is missing the section for ${header}`);
    verifyPackageNoticeTexts(pkg, header, normalizeNotice(section.slice(header.length)));
  }
}

export function verifyPackedNotices(packedDir: string): void {
  const file = path.join(packedDir, NOTICE_FILE);
  if (!readFileSync(file).equals(readFileSync(path.join(WORKBENCH_DIR, NOTICE_FILE)))) {
    throw new Error(`Packed ${NOTICE_FILE} differs from the repository copy`);
  }
  verifyNoticeContents(packedDir, bundlePackages(packedDir));
}
