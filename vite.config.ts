import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  // Port 1420 is what the Tauri shell will expect for its dev URL.
  server: {
    port: 1420,
    strictPort: true,
    // Rust's build output changes constantly and holds file locks while
    // compiling, which crashes the watcher on Windows.
    watch: { ignored: ["**/src-tauri/**"] },
  },
  // mupdf ships an ES module that loads its own .wasm via import.meta.url;
  // pre-bundling it breaks that lookup.
  optimizeDeps: { exclude: ["mupdf"] },
  worker: { format: "es" },
  build: { target: "esnext" },
});
