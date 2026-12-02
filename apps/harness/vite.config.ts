import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { reactOptions, workbenchAppViteShared } from "../../scripts/react-compiler-config.ts";

export default defineConfig({
  plugins: [react(reactOptions), tailwindcss()],
  ...workbenchAppViteShared,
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
