/**
 * Zero-touch mode, loaded with `node --import`: redirects `@playwright/test` imports made by the
 * project's own files (tests, fixtures, config) to `pyrite-e2e/test`. Packages under node_modules
 * and pyrite itself keep the real module, so there is exactly one Playwright instance.
 */
import module from "node:module";

const self = new URL("./", import.meta.url).href;
const replacement = new URL("./test.js", import.meta.url).href;

const register = (module as { registerHooks?: typeof module.registerHooks }).registerHooks;
if (!register) {
  console.error("pyrite: zero-touch mode needs Node >= 22.15 (module.registerHooks). Import { test } from 'pyrite-e2e/test' instead.");
} else {
  register({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? "";
      if (specifier === "@playwright/test" && parent && !parent.startsWith(self) && !parent.includes("/node_modules/")) {
        return { url: replacement, format: "module", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
