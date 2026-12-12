// Unit tests for the agent layer and the white-box engine: no network, no browser, no model.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { executedBytes, isAppScript, summarizeScript, totals } from "../dist/coverage.js";
import { Budget, runAgent, validateInput } from "../dist/agents/llm.js";
import { DESTRUCTIVE } from "../dist/agents/browser.js";
import { safeTestPath, summarizeRun } from "../dist/agents/team.js";

const usage = { input_tokens: 1_000_000, output_tokens: 0 };

/** A client that answers from a list of responses and records every request. */
const fake = (responses, sent = []) => ({
  beta: {
    messages: {
      async create(p) {
        sent.push(structuredClone(p));
        const r = responses.shift();
        if (!r) throw new Error("no scripted response left");
        return { usage, ...r };
      },
    },
  },
});
const base = (client, tools = [], over = {}) => ({
  client,
  name: "t",
  model: "claude-opus-5-5",
  system: "sys",
  task: "go",
  tools,
  maxTurns: 5,
  budget: new Budget(100),
  log: () => undefined,
  ...over,
});
const echo = {
  name: "echo",
  description: "",
  input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  run: async (i) => `echo:${i.text}`,
};

describe("tool input validation", () => {
  const schema = { type: "object", properties: { ref: { type: "string" }, n: { type: "integer" }, files: { type: "array" }, mode: { type: "string", enum: ["a", "b"] } }, required: ["ref"] };
  test("accepts valid input", () => assert.equal(validateInput(schema, { ref: "e1", n: 2, files: [], mode: "a" }), null));
  test("rejects missing, unknown, mistyped and out-of-enum fields", () => {
    assert.match(validateInput(schema, {}), /missing required field "ref"/);
    assert.match(validateInput(schema, { ref: "e1", extra: 1 }), /unknown field/);
    assert.match(validateInput(schema, { ref: 1 }), /must be string/);
    assert.match(validateInput(schema, { ref: "e1", n: 1.5 }), /must be integer/);
    assert.match(validateInput(schema, { ref: "e1", mode: "c" }), /one of a, b/);
    assert.match(validateInput(schema, "x"), /object/);
  });
});

describe("budget", () => {
  test("prices input, output, cache reads and writes per model", () => {
    const b = new Budget(100);
    b.add("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 });
    assert.equal(b.spentUsd.toFixed(2), (4 + 20 + 0.2 + 5).toFixed(2));
    assert.equal(b.exhausted, false);
    b.add("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 10_000_000 });
    assert.equal(b.exhausted, true);
  });
});

describe("agent loop", () => {
  test("runs tools, returns all results in one user turn, stops on end_turn", async () => {
    const sent = [];
    const client = fake(
      [
        { stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name: "echo", input: { text: "1" } }, { type: "tool_use", id: "b", name: "echo", input: { text: "2" } }] },
        { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
      ],
      sent,
    );
    const r = await runAgent(base(client, [echo]));
    assert.deepEqual(r, { text: "done", turns: 2, stopped: "done" });
    const results = sent[1].messages.at(-1).content;
    assert.deepEqual(results.map((x) => x.content), ["echo:1", "echo:2"]);
    assert.equal(sent[0].system[0].cache_control.type, "ephemeral");
    assert.equal(sent[0].fallbacks, "default");
  });
  test("invalid input and unknown tools come back as errors, the tool never runs", async () => {
    const sent = [];
    let ran = 0;
    const counting = { ...echo, run: async () => String(++ran) };
    const client = fake(
      [
        { stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name: "echo", input: {} }, { type: "tool_use", id: "b", name: "nope", input: {} }] },
        { stop_reason: "end_turn", content: [] },
      ],
      sent,
    );
    await runAgent(base(client, [counting]));
    const [a, b] = sent[1].messages.at(-1).content;
    assert.equal(ran, 0);
    assert.equal(a.is_error, true);
    assert.match(a.content, /missing required field/);
    assert.match(b.content, /unknown tool/);
  });
  test("a tool call cut off at max_tokens is never executed", async () => {
    let ran = 0;
    const client = fake([{ stop_reason: "max_tokens", content: [{ type: "tool_use", id: "a", name: "echo", input: { text: "partial" } }] }]);
    const r = await runAgent(base(client, [{ ...echo, run: async () => String(++ran) }]));
    assert.equal(r.stopped, "max-tokens");
    assert.equal(ran, 0);
  });
  test("refusal stops the agent", async () => {
    const r = await runAgent(base(fake([{ stop_reason: "refusal", content: [] }])));
    assert.equal(r.stopped, "refusal");
  });
  test("the shared budget stops the next request", async () => {
    const budget = new Budget(3);
    const client = fake([{ stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name: "echo", input: { text: "x" } }] }]);
    const r = await runAgent(base(client, [echo], { budget }));
    assert.equal(r.stopped, "budget");
    assert.equal(budget.requests, 1);
  });
  test("max turns is a hard cap", async () => {
    const loop = () => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name: "echo", input: { text: "x" } }] });
    const r = await runAgent(base(fake([loop(), loop(), loop()]), [echo], { maxTurns: 3 }));
    assert.equal(r.stopped, "max-turns");
  });
  test("context editing is requested only for browser-heavy agents", async () => {
    const sent = [];
    await runAgent(base(fake([{ stop_reason: "end_turn", content: [] }], sent), [], { clearOldToolResults: true }));
    assert.ok(sent[0].betas.includes("context-management-2025-06-27"));
    assert.equal(sent[0].context_management.edits[0].type, "clear_tool_uses_20250919");
  });
});

describe("guards", () => {
  test("generated tests stay inside the tests directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pyrite-"));
    try {
      assert.equal(safeTestPath(dir, "checkout.spec.ts"), join(dir, "checkout.spec.ts"));
      assert.equal(safeTestPath(dir, "area/cart.spec.ts"), join(dir, "area", "cart.spec.ts"));
      assert.throws(() => safeTestPath(dir, "../escape.spec.ts"), /escapes/);
      assert.throws(() => safeTestPath(dir, "notes.md"), /spec\.ts/);
      assert.throws(() => safeTestPath(dir, "C:/x.spec.ts"), /spec\.ts|escapes/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("destructive controls are recognised", () => {
    for (const t of ["Delete account", "Log out", "Sign out", "Pay now", "Unsubscribe"]) assert.ok(DESTRUCTIVE.test(t), t);
    for (const t of ["Add to cart", "Checkout", "Place order", "Search"]) assert.ok(!DESTRUCTIVE.test(t), t);
  });
  test("a run summary lists only unexpected results", () => {
    const r = (status, expectedStatus = "passed") => ({ status, expectedStatus, file: "/x/a.spec.ts", line: 3, title: `t ${status}`, error: "Error: boom\nline2" });
    const s = summarizeRun([r("passed"), r("failed"), r("failed", "failed")], "");
    assert.match(s, /^2\/3 as expected/);
    assert.match(s, /FAIL .*t failed/);
    assert.match(summarizeRun([], "no tests found"), /No test ran/);
  });
});

describe("coverage", () => {
  test("inner ranges override outer ones", () => {
    const fns = [
      { functionName: "", ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] },
      { functionName: "f", ranges: [{ startOffset: 2, endOffset: 8, count: 1 }, { startOffset: 4, endOffset: 6, count: 0 }] },
    ];
    assert.deepEqual([...executedBytes(10, fns)], [1, 1, 1, 1, 0, 0, 1, 1, 1, 1]);
  });
  test("merges runs: a function entered by any test is covered", () => {
    const src = "function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\na();\n";
    const aStart = 0;
    const bStart = src.indexOf("function b");
    const top = { functionName: "", ranges: [{ startOffset: 0, endOffset: src.length, count: 1 }] };
    const fa = (count) => ({ functionName: "a", ranges: [{ startOffset: aStart, endOffset: bStart - 1, count }] });
    const fb = { functionName: "b", ranges: [{ startOffset: bStart, endOffset: src.indexOf("a();") - 1, count: 0 }] };
    const f = summarizeScript("x.js", "server", src, [[top, fa(0), fb], [top, fa(1), fb]]);
    assert.deepEqual(f.functions, { total: 2, covered: 1 });
    assert.deepEqual(f.uncoveredFunctions, [{ name: "b", line: 4 }]);
    assert.deepEqual(f.uncoveredRanges, [{ from: 4, to: 5 }]);
    assert.equal(f.lines.total, 5); // closing braces are not code lines
    assert.equal(f.lines.covered, 3);
    assert.deepEqual(totals([f]).functions, { total: 2, covered: 1, pct: 50 });
  });
  test("only the app's own scripts count", () => {
    assert.ok(isAppScript("http://localhost:3000/app.js", "http://localhost:3000"));
    assert.ok(!isAppScript("https://cdn.example.com/app.js", "http://localhost:3000"));
    assert.ok(!isAppScript("http://localhost:3000/node_modules/react/index.js"));
    assert.ok(!isAppScript("chrome-extension://abc/x.js"));
  });
});
