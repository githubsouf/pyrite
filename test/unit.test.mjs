// Unit tests for the pure parts of pyrite. Run with `npm test` (builds first).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { shapeOf } from "../dist/appmap.js";
import { generate } from "../dist/operators.js";
import { applyPatch, reverseString, shiftNumber } from "../dist/patch.js";
import { findRendering, leaves, link, routeOf } from "../dist/provenance.js";
import { locatorOf, suggestion } from "../dist/report.js";
import { scoreOf, verdictOf } from "../dist/runner.js";

const T0 = 1_000_000;
const ex = (over) => ({ testId: "t1", method: "GET", url: "http://x/api/p", route: "/api/p", status: 200, body: {}, page: "/", at: T0, ...over });
const txt = (over) => ({ testId: "t1", page: "/", element: { selector: "#x", tag: "p" }, text: "", at: T0 + 10, ...over });

describe("routeOf", () => {
  test("templates numeric, uuid and long hex segments", () => {
    assert.equal(routeOf("http://h/api/orders/1042?x=1"), "/api/orders/:id");
    assert.equal(routeOf("http://h/u/3f2b8c1e-0000-4000-8000-123456789abc/edit"), "/u/:id/edit");
    assert.equal(routeOf("http://h/blob/0123456789abcdef0123"), "/blob/:id");
    assert.equal(routeOf("http://h/api/v2/products"), "/api/v2/products");
  });
});

describe("findRendering", () => {
  test("finds a number in its common renderings", () => {
    assert.equal(findRendering(49.5, "$49.50"), "49.50");
    assert.equal(findRendering(1234.5, "Total: 1,234.50"), "1,234.50");
    assert.equal(findRendering(1234.5, "1 234,50 €"), "1 234,50");
    assert.equal(findRendering(12, "12 in stock"), "12");
  });
  test("matches whole tokens only", () => {
    assert.equal(findRendering(49.5, "$149.50"), null);
    assert.equal(findRendering(12, "120 in stock"), null);
    assert.equal(findRendering(12, "12.5 kg"), null);
    assert.equal(findRendering("Linen", "Linen Shirt"), "Linen");
    assert.equal(findRendering("Linen", "Linens"), null);
  });
});

describe("link (causal provenance)", () => {
  const body = { total: 54.45 };
  test("links a value rendered on the requesting page after the response", () => {
    const links = link([ex({ body })], [txt({ text: "$54.45" })]);
    assert.equal(links.length, 1);
    assert.equal(links[0].shown, "54.45");
  });
  test("ignores the same value seen before the response", () => {
    assert.equal(link([ex({ body })], [txt({ text: "$54.45", at: T0 - 5000 })]).length, 0);
  });
  test("ignores the same value on another page", () => {
    assert.equal(link([ex({ body, page: "/cart" })], [txt({ text: "$54.45", page: "/" })]).length, 0);
  });
  test("drops values shown by too many elements", () => {
    const texts = [1, 2, 3, 4].map((i) => txt({ text: "$54.45", element: { selector: `#e${i}`, tag: "p" } }));
    assert.equal(link([ex({ body })], texts).length, 0);
  });
  test("skips identifiers and trivial values", () => {
    const links = link([ex({ body: { id: "1042", qty: 2, name: "ok" } })], [txt({ text: "1042 2 ok" })]);
    assert.equal(links.length, 0);
  });
  test("prefers the most specific element", () => {
    const texts = [txt({ text: "Total paid: $54.45 today", element: { selector: "p", tag: "p" } }), txt({ text: "$54.45", element: { selector: "strong", tag: "strong" } })];
    assert.equal(link([ex({ body })], texts)[0].text.element.selector, "strong");
  });
});

describe("applyPatch", () => {
  test("shift and reverse follow wildcards", () => {
    const body = { lines: [{ price: 49.5, name: "Linen" }, { price: 18, name: "Tote" }] };
    assert.equal(applyPatch(body, { path: ["lines", "*", "price"], op: "shift" }).changed, true);
    assert.deepEqual(body.lines.map((l) => l.price), [55.45, 19]);
    applyPatch(body, { path: ["lines", "*", "name"], op: "reverse" });
    assert.deepEqual(body.lines.map((l) => l.name), ["neniL", "etoT"]);
  });
  test("swap exchanges a field between the first two items", () => {
    const body = [{ name: "A", p: 1 }, { name: "B", p: 2 }, { name: "C", p: 3 }];
    applyPatch(body, { path: ["*", "name"], op: "swap" });
    assert.deepEqual(body.map((x) => x.name), ["B", "A", "C"]);
    assert.deepEqual(body.map((x) => x.p), [1, 2, 3]);
  });
  test("empty works on the root and on a field", () => {
    assert.deepEqual(applyPatch([1, 2], { path: [], op: "empty" }), { body: [], changed: true });
    const b = { lines: [1] };
    assert.equal(applyPatch(b, { path: ["lines"], op: "empty" }).changed, true);
    assert.deepEqual(b.lines, []);
  });
  test("reports no change when nothing matched", () => {
    assert.equal(applyPatch({ a: 1 }, { path: ["b", "*", "c"], op: "shift" }).changed, false);
    assert.equal(applyPatch([], { path: [], op: "empty" }).changed, false);
  });
  test("mutated values always differ", () => {
    for (const n of [0, 1, 49.5, 18, -3, 0.01]) assert.notEqual(shiftNumber(n), n);
    assert.notEqual(reverseString("abba"), "abba");
  });
});

describe("generate", () => {
  const rec = {
    version: 1,
    tests: [{ id: "t1", file: "/a.spec.ts", line: 3, title: "t", project: "p" }],
    exchanges: [ex({ route: "/api/products", body: [{ id: "p1", name: "Linen Shirt", price: 49.5 }, { id: "p2", name: "Canvas Tote", price: 18 }] })],
    texts: [
      txt({ text: "Linen Shirt", element: { selector: '[data-testid="product-p1"] > h2', tag: "h2" } }),
      txt({ text: "$49.50", element: { selector: '[data-testid="product-p1"] > p.price', tag: "p" } }),
    ],
    clicks: [{ testId: "t1", page: "/", element: { selector: 'button[data-id="p1"]', tag: "button", label: "Add to cart" } }],
    forms: [{ testId: "t1", page: "/checkout", form: { selector: "form", tag: "form" }, constraints: ["email:required"] }],
  };
  test("derives one mutant per rendered field, endpoint and control", () => {
    const ops = generate(rec).map((m) => m.operator).sort();
    assert.deepEqual(ops, ["api.empty", "api.error", "data.swap", "data.value", "ui.dead-click", "ui.no-validation"]);
  });
  test("is deterministic and probes data mutants", () => {
    const a = generate(rec);
    assert.deepEqual(a.map((m) => m.id), generate(rec).map((m) => m.id));
    const value = a.find((m) => m.operator === "data.value");
    assert.match(value.title, /\[\*\]\.price: 49\.5 -> 55\.45/);
    assert.ok(value.probe.needles.includes("55.45"));
    assert.equal(value.probe.candidates[0].element.selector, '[data-testid="product-p1"] > p.price');
    assert.deepEqual(a.find((m) => m.operator === "data.swap").probe.needles, ["Canvas Tote"]);
  });
  test("only counts eligible tests and respects the operator filter", () => {
    assert.equal(generate(rec, { eligibleTests: new Set() }).length, 0);
    assert.deepEqual(generate(rec, { operators: ["api.error"] }).map((m) => m.operator), ["api.error"]);
  });
});

describe("verdicts", () => {
  const r = (status, expectedStatus = "passed") => ({ id: "t", file: "f", line: 1, title: "t", project: "", listLine: "", status, expectedStatus, retry: 0, durationMs: 1 });
  test("classifies conservatively", () => {
    assert.equal(verdictOf([r("failed")], 1).verdict, "killed");
    assert.equal(verdictOf([r("timedOut")], 1).verdict, "timeout");
    assert.equal(verdictOf([r("passed")], 1).verdict, "survived");
    assert.equal(verdictOf([r("passed")], 1, 0).verdict, "no-effect");
    assert.equal(verdictOf([r("passed")], 1, 2).verdict, "survived");
    assert.equal(verdictOf([r("failed")], 1, 0).verdict, "killed");
    assert.equal(verdictOf([r("failed")], 0).verdict, "not-applied");
    assert.equal(verdictOf([], 1).verdict, "error");
    assert.equal(verdictOf([r("skipped", "skipped")], 1).verdict, "error");
  });
  test("score ignores inconclusive mutants", () => {
    const m = (verdict) => ({ verdict });
    assert.equal(scoreOf([m("killed"), m("survived"), m("no-effect"), m("not-applied"), m("error")]), 50);
    assert.equal(scoreOf([m("timeout"), m("killed"), m("survived"), m("survived")]), 50);
    assert.equal(scoreOf([m("error")]), null);
  });
});

describe("reports", () => {
  test("locators prefer test ids and keep anchored paths readable", () => {
    assert.equal(locatorOf({ selector: '[data-testid="total"]', tag: "dd", testId: "total" }), "page.getByTestId('total')");
    assert.equal(locatorOf({ selector: '[data-testid="product-p1"] > p.price', tag: "p" }), "page.getByTestId('product-p1').locator('p.price')");
    assert.equal(locatorOf({ selector: "#app > h1", tag: "h1" }), "page.locator('#app > h1')");
  });
  test("suggests the exact assertion that kills a data mutant", () => {
    const m = { operator: "data.value", evidence: { page: "/cart", element: { selector: '[data-testid="total"]', tag: "dd", testId: "total" }, text: "$54.45", shown: "54.45" } };
    assert.equal(suggestion(m), "await expect(page.getByTestId('total')).toHaveText('$54.45');");
  });
  test("shapeOf summarizes responses", () => {
    assert.equal(shapeOf([{ id: 1, name: "a" }, { id: 2, name: "b" }]), "{id, name}[2]");
    assert.equal(shapeOf({ lines: [{ id: 1 }], total: 1 }), "{lines: {id}[1], total}");
  });
  test("leaves exposes concrete and wildcard paths", () => {
    const l = leaves({ a: [{ b: 1 }] });
    assert.deepEqual(l[0].path, ["a", 0, "b"]);
    assert.deepEqual(l[0].pattern, ["a", "*", "b"]);
  });
});
