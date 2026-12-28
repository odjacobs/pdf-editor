import { defineConfig } from "@playwright/test";

/** Browser checks of the running app; `npm run test:ui`. They use the dev server, starting it if it is not up. */
/** The dev server's address; PORT names another port than the usual one (see vite.config.ts). */
const address = `http://localhost:${Number(process.env.PORT) || 1420}`;

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: address, viewport: { width: 1400, height: 900 } },
  webServer: { command: "npm run dev", url: address, reuseExistingServer: true, timeout: 60_000 },
});
