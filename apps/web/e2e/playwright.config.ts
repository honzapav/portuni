// Browser suite for the web app: Chromium against the Vite dev server and a
// throwaway personal-workspace backend (scripts/e2e/web-backend.ts). Never
// Tauri, never a real database: the backend creates its own temp db and
// workspace folder and removes them on exit.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const webRoot = join(import.meta.dirname, "..");
const repoRoot = join(webRoot, "..", "..");

// The config is evaluated again in every worker; `??=` keeps the ports and
// the token the main process picked, which the workers inherit via env.
// 4010/4011 are the developer's own Vite and backend, so the suite never
// takes them.
function freePort(): string {
  return execFileSync(process.execPath, [
    "-e",
    "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close();});",
  ]).toString();
}
process.env.PORTUNI_E2E_BACKEND_PORT ??= freePort();
process.env.PORTUNI_E2E_WEB_PORT ??= freePort();
process.env.PORTUNI_E2E_TOKEN ??= randomBytes(16).toString("hex");
const backendPort = process.env.PORTUNI_E2E_BACKEND_PORT;
const webPort = process.env.PORTUNI_E2E_WEB_PORT;
const token = process.env.PORTUNI_E2E_TOKEN;

// A Chromium the developer already has (e.g. on a machine Playwright has no
// browser build for); unset uses the one `playwright install chromium` put
// in place.
const executablePath = process.env.PORTUNI_E2E_CHROMIUM || undefined;

export default defineConfig({
  testDir: ".",
  outputDir: "./test-results",
  // One backend and one db for the whole run: tests share it, so they run
  // one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // A retry would hide exactly the flakiness this suite must not have.
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI
    ? [["list"], ["html", { outputFolder: "./report", open: "never" }]]
    : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${webPort}`,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "Europe/Prague",
    colorScheme: "light",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        launchOptions: executablePath ? { executablePath } : {},
      },
    },
  ],
  webServer: [
    {
      command: "node --import tsx scripts/e2e/web-backend.ts",
      cwd: repoRoot,
      url: `http://127.0.0.1:${backendPort}/health`,
      env: {
        PORT: backendPort,
        PORTUNI_AUTH_TOKEN: token,
        // The default list names the developer's Vite on 4010 only.
        PORTUNI_ALLOWED_ORIGINS: `http://127.0.0.1:${webPort}`,
      },
      reuseExistingServer: false,
      timeout: 120_000,
      // The default teardown is SIGKILL, which would leave the backend's
      // temp db and workspace folder behind.
      gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    },
    {
      // Vite refuses a second dev server per project (its lock file) unless
      // told otherwise; this one runs on its own port next to the
      // developer's `npm run dev`.
      command: `npx vite --port ${webPort} --strictPort --host 127.0.0.1 --bypass-lock`,
      cwd: webRoot,
      url: `http://127.0.0.1:${webPort}/`,
      env: { PORTUNI_DEV_BACKEND_PORT: backendPort, PORTUNI_AUTH_TOKEN: token },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
