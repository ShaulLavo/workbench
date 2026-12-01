import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { reactOptions } from "../../scripts/react-compiler-config.ts";

export default defineConfig({
  plugins: [react(reactOptions), tailwindcss()],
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
  build: {
    target: "esnext",
    rollupOptions: {
      input: {
        plain: path.resolve(import.meta.dirname, "index.html"),
        tailwind: path.resolve(import.meta.dirname, "tailwind.html"),
      },
    },
  },
});
