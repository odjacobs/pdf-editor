// Fails when code outside the platform layers names an operating system.
// System-specific code belongs in src-tauri/src/platform (one module per
// system) and src/platform; everything else must work the same everywhere.
import fs from "node:fs";
import path from "node:path";

const RULES = [
  { root: "src-tauri/src", skip: "src-tauri/src/platform", ext: [".rs"], patterns: [/cfg\s*!?\s*\(\s*(target_os|windows|unix|target_family)/, /\bWINDIR\b|\bLOCALAPPDATA\b|\bAPPDATA\b/, /std::os::/, /["']C:\\/] },
  { root: "src", skip: "src/platform", ext: [".ts", ".tsx"], patterns: [/navigator\.(platform|userAgent)/, /__TAURI|@tauri-apps\//, /\bWINDIR\b|["'`]C:\\/, /\.(ttc|ttf|otf)["'`]/] },
];

const problems = [];
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
for (const rule of RULES) {
  for (const file of walk(rule.root)) {
    const rel = file.split(path.sep).join("/");
    if (rel.startsWith(rule.skip + "/") || !rule.ext.includes(path.extname(file))) continue;
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (rule.patterns.some((p) => p.test(line))) problems.push(rel + ":" + (i + 1) + ": " + line.trim());
    });
  }
}
if (problems.length) {
  console.error("System-specific code outside the platform layer:\n" + problems.join("\n"));
  process.exit(1);
}
console.log("Platform layer: no system-specific code outside src/platform and src-tauri/src/platform.");
