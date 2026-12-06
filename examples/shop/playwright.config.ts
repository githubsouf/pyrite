import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.PORT ?? 4173);

export default defineConfig({
  timeout: 15_000,
  expect: { timeout: 3_000 },
  fullyParallel: true,
  reporter: "list",
  use: { ...devices["Desktop Chrome"], baseURL: `http://localhost:${PORT}` },
  webServer: {
    command: "node server.mjs",
    url: `http://localhost:${PORT}/api/products`,
    reuseExistingServer: true,
    env: { PORT: String(PORT) },
  },
  projects: [
    // What a test generator typically writes: every test is green, few assertions prove anything.
    { name: "weak", testDir: "tests/weak" },
    // The same journeys with assertions on the values the user actually sees.
    { name: "strong", testDir: "tests/strong" },
  ],
});
