// End-to-end test of `pyrite auto` on the demo shop with a scripted model in place of Claude:
// it exercises the real browser explorer, the real Playwright runs, the real mutation testing
// and the real V8 coverage, at no API cost. Needs Chromium: npx playwright install chromium.
// Run with: npm run build && node --test test/auto.e2e.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { auto } from "../dist/auto.js";
import { PROMPTS } from "../dist/agents/team.js";

const shop = fileURLToPath(new URL("../examples/shop/", import.meta.url));
const out = join(shop, ".pyrite-auto-test");

const WEAK_SPEC = `import { test, expect } from "@playwright/test";
test("home lists products", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".product").first()).toBeVisible();
});
`;
const STRONG_SPEC = `import { test, expect } from "@playwright/test";
test("catalogue shows names and prices", async ({ page }) => {
  await page.goto("/");
  const shirt = page.getByTestId("product-p1");
  await expect(shirt.getByRole("heading")).toHaveText("Linen Shirt");
  await expect(shirt.locator(".price")).toHaveText("$49.50");
});
`;

/** A stand-in for the Messages API: per role, a fixed script of tool calls, reading tool results where needed. */
function scriptedClient(seen) {
  const step = new Map();
  let id = 0;
  const call = (name, input) => ({ type: "tool_use", id: `tu_${++id}`, name, input });
  const reply = (content, stop_reason = "tool_use") => ({ content, stop_reason, usage: { input_tokens: 1000, output_tokens: 200 } });
  const lastResult = (messages) => {
    const m = messages.at(-1);
    return Array.isArray(m.content) ? m.content.map((b) => b.content ?? "").join("\n") : String(m.content);
  };
  return {
    beta: {
      messages: {
        async create(params) {
          const role = Object.keys(PROMPTS).find((k) => params.system[0].text === PROMPTS[k]);
          const n = (step.get(role) ?? 0) + 1;
          step.set(role, n);
          seen.push({ role, n, tools: params.tools.map((t) => t.name), betas: params.betas, last: lastResult(params.messages) });
          const last = lastResult(params.messages);
          if (role === "explorer") {
            if (n === 1) return reply([call("start_journey", { name: "add a product to the cart", goal: "the badge counts 1" })]);
            if (n === 2) {
              const ref = last.match(/(e\d+) button "Add to cart"/)?.[1];
              assert.ok(ref, `explorer saw no Add to cart button:\n${last}`);
              return reply([call("click", { ref })]);
            }
            if (n === 3) return reply([call("start_journey", { name: "open the cart", goal: "cart page loads", path: "/cart" })]);
            return reply([{ type: "text", text: "Explored the catalogue and the cart." }], "end_turn");
          }
          if (role === "testAuthor") {
            if (n === 1) return reply([call("read_journeys", {})]);
            if (n === 2) return reply([call("write_test", { file: "catalog.spec.ts", contents: WEAK_SPEC })]);
            if (n === 3) return reply([call("run_tests", {})]);
            return reply([{ type: "text", text: "Wrote catalog.spec.ts." }], "end_turn");
          }
          if (role === "assertionEngineer") {
            if (n === 1) return reply([call("list_survivors", {})]);
            if (n === 2) return reply([call("write_test", { file: "catalog-values.spec.ts", contents: STRONG_SPEC })]);
            if (n === 3) return reply([call("run_tests", { files: ["catalog-values.spec.ts"] })]);
            return reply([{ type: "text", text: "Added value assertions." }], "end_turn");
          }
          if (role === "coverageHunter") {
            if (n === 1) return reply([call("read_coverage", {})]);
            if (n === 2) {
              const url = last.match(/browser (http\S+app\.js)/)?.[1];
              assert.ok(url, `no app.js in coverage:\n${last}`);
              return reply([call("read_source", { file: url, from: 1, to: 20 })]);
            }
            return reply([{ type: "text", text: "The toast timeout and the escape callback need their own tests." }], "end_turn");
          }
          throw new Error(`unknown role for system prompt: ${params.system[0].text.slice(0, 60)}`);
        },
      },
    },
  };
}

test("pyrite auto runs explore -> author -> mutate -> cover on the demo shop", { timeout: 600_000 }, async () => {
  rmSync(out, { recursive: true, force: true });
  const seen = [];
  const lines = [];
  const result = await auto({
    cwd: shop,
    url: "http://localhost:4173",
    outDir: out,
    phases: ["explore", "author", "mutate", "cover"],
    budgetUsd: 5,
    server: "node server.mjs",
    src: shop,
    runTimeoutMs: 300_000,
    client: scriptedClient(seen),
    log: (l) => lines.push(l),
  });

  // explore: two journeys recorded through the real browser, with the API traffic they caused
  assert.equal(result.journeys, 2);
  const journeys = JSON.parse(readFileSync(join(out, "journeys.json"), "utf8"));
  const click = journeys[0].steps.find((s) => s.action === "click");
  assert.match(click.locator, /Add to cart/);
  assert.match(readFileSync(join(out, "app-map.md"), "utf8"), /GET \/api\/products/);

  // author + harden: the suite is green and the stronger assertions raised the mutation score
  assert.equal(result.tests.passed, result.tests.total);
  assert.ok(result.tests.total >= 2);
  assert.ok(result.mutation, "mutation phase ran");
  assert.ok(result.mutation.after > result.mutation.before, `score went ${result.mutation.before} -> ${result.mutation.after}`);

  // cover: browser and server code measured, and the hunter could read the gaps and the source
  assert.ok(result.coverage.before.total > 0);
  const hunter = seen.filter((s) => s.role === "coverageHunter");
  assert.match(hunter[1].last, /server server\.mjs/);
  assert.match(hunter[2].last, /^\s+1\s+\/\/ Atelier demo shop front end/m);

  // guards were on: refusal fallback and context editing for the explorer
  assert.ok(seen[0].betas.includes("server-side-fallback-2026-07-01"));
  assert.ok(seen[0].betas.includes("context-management-2025-06-27"));
  assert.ok(existsSync(result.reportPath));
  if (!process.env.PYRITE_KEEP) rmSync(out, { recursive: true, force: true });
});
