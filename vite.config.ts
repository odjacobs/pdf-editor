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
    // The benchmark folder holds very large files and build output.
    watch: { ignored: ["**/src-tauri/**", "**/bench/corpus/**", "**/bench/.out/**"] },
  },
  // mupdf ships an ES module that loads its own .wasm via import.meta.url;
  // pre-bundling it breaks that lookup.
  optimizeDeps: {
    exclude: ["mupdf"],
    // Every Astryx entry point the app imports. Listing them makes Vite
    // pre-bundle them together at start-up; one discovered later is bundled
    // with its own copy of React, and the page fails until it is reloaded.
    // Add new entry points here as they come into use.
    include: [
      "AppShell", "Banner", "Button", "CheckboxInput", "Dialog", "Divider", "DropdownMenu",
      "EmptyState", "Popover", "ProgressBar", "RadioList", "Resizable", "Selector", "Slider",
      "TextInput", "ToggleButton", "Toolbar", "theme",
    ]
      .map((name) => `@astryxdesign/core/${name}`)
      .concat("@astryxdesign/theme-neutral/built", "lucide-react"),
  },
  worker: { format: "es" },
  build: { target: "esnext" },
});
