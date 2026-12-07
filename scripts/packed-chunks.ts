import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync, Visitor } from "oxc-parser";

interface Chunk {
  readonly specifiers: Set<string>;
  readonly sources: readonly string[];
}

export function readChunkGraph(dist: string) {
  const chunks = new Map<string, Chunk>();

  function chunk(file: string): Chunk {
    const cached = chunks.get(file);
    if (cached) return cached;
    const parsed = parseSync(file, readFileSync(file, "utf8"));
    if (parsed.errors.length) throw new Error(`${file}: ${parsed.errors[0]?.message}`);
    const specifiers = new Set<string>();
    new Visitor({
      ImportDeclaration: (node) => specifiers.add(node.source.value),
      ExportNamedDeclaration: (node) => {
        if (node.source) specifiers.add(node.source.value);
      },
      ExportAllDeclaration: (node) => specifiers.add(node.source.value),
      ImportExpression: (node) => {
        if (node.source.type === "Literal" && typeof node.source.value === "string") {
          specifiers.add(node.source.value);
        }
      },
    }).visit(parsed.program);

    const map = `${file}.map`;
    const sources = existsSync(map)
      ? (JSON.parse(readFileSync(map, "utf8")) as { readonly sources: readonly string[] }).sources
      : [];
    const result = { specifiers, sources };
    chunks.set(file, result);
    return result;
  }

  function addLocalImports(file: string, files: Set<string>): void {
    for (const specifier of chunk(file).specifiers) {
      if (!specifier.startsWith(".")) continue;
      const target = packedTarget(dist, file, specifier);
      if (!target.endsWith(".css")) files.add(target);
    }
  }

  return (entry: string): readonly Chunk[] => {
    const files = new Set([path.join(dist, entry)]);
    for (const file of files) {
      addLocalImports(file, files);
    }
    return Array.from(files, chunk);
  };
}

function packedTarget(dist: string, file: string, specifier: string): string {
  const target = path.resolve(path.dirname(file), specifier);
  if (path.relative(dist, target).startsWith("..") || !existsSync(target)) {
    throw new Error(`Invalid packed import ${specifier} from ${file}`);
  }
  return target;
}
