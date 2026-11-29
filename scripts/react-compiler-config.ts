import type { Options } from "@vitejs/plugin-react";
import type { ReactCompilerOptions } from "oxc-transform-react";

export const jsx = { runtime: "automatic", importSource: "react" } as const;

export const reactCompiler = {
  target: "19",
  panicThreshold: "all_errors",
  eslintSuppressionRules: [],
  flowSuppressions: false,
} satisfies ReactCompilerOptions;

export const reactOptions = {
  jsxRuntime: jsx.runtime,
  jsxImportSource: jsx.importSource,
  compiler: { ...reactCompiler, logDiagnostics: true },
} satisfies Options;
