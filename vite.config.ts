import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** The languages text can be recognized in. Each needs its @tesseract.js-data package; keep in step with LANGUAGES in src/ocr/reader.ts. */
const OCR_LANGUAGES = ["eng"];

/**
 * Tesseract's own files, served under /ocr/ and copied into the build, so
 * that recognizing text needs no network. Tesseract fetches them by name at
 * run time, which is why they cannot be imported like other code.
 */
function ocrFiles(): Plugin {
  const modules = path.resolve(import.meta.dirname, "node_modules");
  const files = new Map<string, string>([
    ["worker.min.js", path.join(modules, "tesseract.js/dist/worker.min.js")],
    // One build of the program for each kind of processor support; the worker picks.
    ...["", "-simd", "-relaxedsimd"].map((kind): [string, string] => [`tesseract-core${kind}-lstm.wasm.js`, path.join(modules, `tesseract.js-core/tesseract-core${kind}-lstm.wasm.js`)]),
    ...OCR_LANGUAGES.map((code): [string, string] => [`${code}.traineddata.gz`, path.join(modules, `@tesseract.js-data/${code}/4.0.0/${code}.traineddata.gz`)]),
  ]);
  return {
    name: "ocr-files",
    configureServer(server) {
      server.middlewares.use("/ocr", (request, response, next) => {
        const file = files.get((request.url ?? "").split("?")[0].replace(/^\//, ""));
        if (!file) return next();
        // The language data is sent as the file it is, not as a page to be unpacked on the way.
        response.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        fs.createReadStream(file).pipe(response);
      });
    },
    generateBundle() {
      for (const [name, file] of files) this.emitFile({ type: "asset", fileName: `ocr/${name}`, source: fs.readFileSync(file) });
    },
  };
}

export default defineConfig({
  plugins: [react(), ocrFiles()],
  clearScreen: false,
  // Port 1420 is what the Tauri shell will expect for its dev URL. PORT names another, for a second copy of the tree tested beside this one.
  server: {
    port: Number(process.env.PORT) || 1420,
    strictPort: true,
    // Rust's build output changes constantly and holds file locks while
    // compiling, which crashes the watcher on Windows.
    // The benchmark folder holds very large files and build output.
    watch: { ignored: ["**/src-tauri/**", "**/bench/corpus/**", "**/bench/.out/**"] },
  },
  // mupdf ships an ES module that loads its own .wasm via import.meta.url;
  // pre-bundling it breaks that lookup.
  optimizeDeps: {
    // The script sandbox is met only inside the engine's worker: found there while running, it would be
    // bundled then and the page reloaded. Its packages are ES modules as they are.
    exclude: ["mupdf", "quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync"],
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
      // three.js is asked for only when a 3D model is first turned on; found that late, Vite would reload the page.
      .concat("@astryxdesign/theme-neutral/built", "lucide-react", "three"),
  },
  worker: { format: "es" },
  build: { target: "esnext" },
});
