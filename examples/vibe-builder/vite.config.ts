import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { reactOptions } from "../../scripts/react-compiler-config.ts";

export default defineConfig({
  plugins: [react(reactOptions)],
  resolve: {
    dedupe: [
      "react",
      "react-dom",
      "@shaulavo/hotkeys",
      "@base-ui/react",
      "ghostty-webgpu",
      "@singapore-editor/core",
      "@singapore-editor/react",
    ],
  },
  optimizeDeps: {
    exclude: ["ghostty-webgpu"],
  },
  build: {
    target: "esnext",
  },
});
