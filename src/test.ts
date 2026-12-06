/**
 * Drop-in replacement for `@playwright/test`:
 *
 *   import { test, expect } from "pyrite-e2e/test";
 *
 * Without the pyrite CLI (PYRITE_MODE unset) it behaves exactly like `@playwright/test`.
 * The CLI also redirects plain `@playwright/test` imports here, so most suites need no change.
 */
import { test as base } from "@playwright/test";
import { instrument, mutantTimeout, scheduledMutant } from "./fixture.js";

export * from "@playwright/test";

export const test = base.extend<{ _pyriteGate: void }>({
  // Batch mode runs every test `--repeat-each` times; repetitions without a mutant are skipped
  // before any browser context is created.
  _pyriteGate: [
    async ({}, use, testInfo) => {
      if (process.env.PYRITE_MODE === "mutate") {
        if (!scheduledMutant(testInfo)) testInfo.skip(true, "pyrite: no mutant scheduled");
        const budget = mutantTimeout(testInfo);
        if (budget && testInfo.timeout > 0 && budget < testInfo.timeout) testInfo.setTimeout(budget);
      }
      await use();
    },
    { auto: true },
  ],
  context: async ({ context }, use, testInfo) => {
    const finish = await instrument(context, testInfo);
    await use(context);
    await finish();
  },
});

export default test;
