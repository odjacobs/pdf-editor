import { defineConfig } from "@playwright/test";

/** Browser checks of the running app; `npm run test:ui`. They use the dev server, starting it if it is not up. */
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:1420", viewport: { width: 1400, height: 900 } },
  webServer: { command: "npm run dev", url: "http://localhost:1420", reuseExistingServer: true, timeout: 60_000 },
});
