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

export const workbenchAppViteShared = {
  resolve: {
    dedupe: [
      "react",
      "react-dom",
      "@shaulavo/hotkeys",
      "@base-ui/react",
      "ghostty-webgpu",
      "@singapore-editor/core",
      "@singapore-editor/dom",
      "@singapore-editor/react",
    ],
  },
  optimizeDeps: {
    include: ["@singapore-editor/core/internals"],
    exclude: [
      "ghostty-webgpu",
      "@singapore-editor/markdown",
      "@singapore-editor/tree-sitter",
      "@singapore-editor/tree-sitter-languages",
    ],
  },
};
