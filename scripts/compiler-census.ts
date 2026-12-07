import { readFileSync } from "node:fs";
import { parseSync, Visitor, type FunctionBody, type Statement } from "oxc-parser";
import { transformSync } from "oxc-transform-react";
import { jsx, reactCompiler } from "./react-compiler-config";

interface OptOut {
  readonly symbol: string;
  readonly directive: string;
}

interface CompilerException extends OptOut {
  readonly file: string;
  readonly reason: string;
}

const EXCEPTIONS: readonly CompilerException[] = [
  {
    file: "packages/workbench/src/ui/components/virtual-list.tsx",
    symbol: "VirtualList",
    directive: "use no memo",
    reason: "TanStack's mutable virtualizer is read on every render.",
  },
  {
    file: "packages/workbench/src/tree/react/tree-viewport.tsx",
    symbol: "FileTreeViewport",
    directive: "use no memo",
    reason: "TanStack's mutable virtualizer is read on every render.",
  },
  {
    file: "packages/workbench/src/terminal/terminal-view.tsx",
    symbol: "TerminalView",
    directive: "use no memo",
    reason: "The Ghostty canvas wrapper retains terminal instances across async handovers.",
  },
];
const OPT_OUT_DIRECTIVES = new Set(["use no memo", "use no forget"]);
const SCAN_ROOTS = ["packages/workbench/src", "apps/harness/src", "examples/vibe-builder/src"];
const SOURCE_FILES = new Bun.Glob("**/!(*.test|*.spec).{ts,tsx}");

function collectOptOuts(file: string, source: string): readonly OptOut[] {
  const parsed = parseSync(file, source);
  const program = parsed.program;
  const topLevel = new Set(
    program.body.map((node) => (node.type === "ExportNamedDeclaration" ? node.declaration : node)),
  );
  const optOuts: OptOut[] = [];
  function checkDirectives(symbol: string, statements: FunctionBody["body"] | readonly Statement[]) {
    for (const node of statements) {
      if (node.type !== "ExpressionStatement" || !node.directive) break;
      if (OPT_OUT_DIRECTIVES.has(node.directive)) optOuts.push({ symbol, directive: node.directive });
    }
  }

  checkDirectives("<module>", program.body);
  new Visitor({
    FunctionDeclaration(node) {
      const symbol = topLevel.has(node) ? (node.id?.name ?? "<anonymous>") : "<nested function>";
      checkDirectives(symbol, node.body?.body ?? []);
    },
    FunctionExpression(node) {
      checkDirectives("<function expression>", node.body?.body ?? []);
    },
    ArrowFunctionExpression(node) {
      if (node.body.type === "BlockStatement") checkDirectives("<arrow function>", node.body.body);
    },
  }).visit(program);
  return optOuts;
}

export function compilerViolations(
  file: string,
  source: string,
  exceptions: readonly CompilerException[],
): string[] {
  const remaining = exceptions.filter((exception) => exception.file === file);
  const violations: string[] = [];
  for (const { symbol, directive } of collectOptOuts(file, source)) {
    const index = remaining.findIndex(
      (exception) => exception.symbol === symbol && exception.directive === directive,
    );
    if (index < 0) {
      violations.push(`${file}:${symbol}: unapproved '${directive}' directive`);
      continue;
    }
    remaining.splice(index, 1);
  }
  for (const exception of remaining) {
    violations.push(
      `${file}:${exception.symbol}: stale '${exception.directive}' exception (${exception.reason})`,
    );
  }
  const compiler = { ...reactCompiler, reportDiagnostics: true };
  const checked = transformSync(file, source, { jsx, reactCompiler: compiler });
  return violations.concat(
    checked.errors.map((error) => `${file}: React Compiler diagnostic: ${error.message}`),
  );
}

function scanRoot(root: string, scanned: Set<string>, violations: string[]): void {
  for (const name of SOURCE_FILES.scanSync({ cwd: root })) {
    if (name.split("/").includes("tests") || name.endsWith(".d.ts")) continue;
    const file = `${root}/${name}`;
    scanned.add(file);
    violations.push(...compilerViolations(file, readFileSync(file, "utf8"), EXCEPTIONS));
  }
}

function main(): void {
  const scanned = new Set<string>();
  const violations: string[] = [];
  for (const root of SCAN_ROOTS) {
    scanRoot(root, scanned, violations);
  }
  for (const { file, symbol } of EXCEPTIONS) {
    if (!scanned.has(file)) violations.push(`${file}:${symbol}: exception file is no longer scanned`);
  }

  if (violations.length) throw new Error(`compiler-census failed:\n${violations.join("\n")}`);
  console.log(
    `compiler-census: ok (${scanned.size} source files checked, ${EXCEPTIONS.length} function opt-outs)`,
  );
}

if (import.meta.main) main();
