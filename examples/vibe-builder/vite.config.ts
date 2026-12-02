import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { reactOptions, workbenchAppViteShared } from "../../scripts/react-compiler-config.ts";

export default defineConfig({
  plugins: [react(reactOptions)],
  ...workbenchAppViteShared,
  build: {
    target: "esnext",
  },
});
