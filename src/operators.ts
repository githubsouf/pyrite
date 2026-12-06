/**
 * Turns a recording into mutants. Every mutant is derived from something the app actually did
 * during the recorded run; nothing is invented. Deterministic: same recording, same mutants, same ids.
 */
import { createHash } from "node:crypto";
import type { Evidence, Mutant, Operator, Recording } from "./model.js";
import { applyPatch, type JsonPatch } from "./patch.js";
import { leaves, link, numberRenderings, patternKey, type Link } from "./provenance.js";

export const ALL_OPERATORS: Operator[] = [
  "data.value",
  "data.text",
  "data.swap",
  "api.error",
  "api.empty",
  "ui.dead-click",
  "ui.no-validation",
];

const hash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 8);

const fmt = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : String(v));

function evidenceOf(l: Link): Evidence {
  return { page: l.text.page, element: l.text.element, text: l.text.text, shown: l.shown };
}

/** Prefer evidence on an element with a test id: it makes the suggested assertion stable. */
function best(links: Link[]): Link {
  return [...links].sort((a, b) => Number(!!b.text.element.testId) - Number(!!a.text.element.testId) || a.text.text.length - b.text.text.length)[0];
}

function preview(body: unknown, patch: JsonPatch, path: (string | number)[]): { before: unknown; after: unknown } {
  const clone = structuredClone(body);
  const { body: out } = applyPatch(clone, patch);
  const read = (node: unknown) => path.reduce<unknown>((cur, p) => (cur && typeof cur === "object" ? (cur as Record<string | number, unknown>)[p] : undefined), node);
  return { before: read(body), after: read(out) };
}

export interface GenerateOptions {
  operators?: Operator[];
  /** Only these test ids count as observers (e.g. the tests that passed the baseline). */
  eligibleTests?: Set<string>;
}

export function generate(rec: Recording, options: GenerateOptions = {}): Mutant[] {
  const enabled = new Set(options.operators ?? ALL_OPERATORS);
  const eligible = options.eligibleTests;
  const exchanges = rec.exchanges.filter((e) => !eligible || eligible.has(e.testId));
  const texts = rec.texts.filter((t) => !eligible || eligible.has(t.testId));
  const mutants: Mutant[] = [];
  const push = (m: Omit<Mutant, "id">, key: string) => {
    if (enabled.has(m.operator) && m.tests.length > 0) mutants.push({ id: hash(`${m.operator}|${key}`), ...m });
  };

  // Tests that called each endpoint: a mutant on that endpoint runs against all of them.
  const endpointTests = new Map<string, Set<string>>();
  for (const e of exchanges) {
    if (e.status >= 400) continue;
    const k = `${e.method} ${e.route}`;
    endpointTests.set(k, (endpointTests.get(k) ?? new Set()).add(e.testId));
  }

  // --- data operators: one mutant per rendered field pattern, not per array element.
  const groups = new Map<string, Link[]>();
  for (const l of link(exchanges, texts)) {
    if (l.exchange.status >= 400) continue;
    const k = `${l.exchange.method} ${l.exchange.route} ${patternKey(l.leaf.pattern)}`;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  const renderedArrays = new Map<string, Set<string>>(); // endpoint -> array path patterns whose items are rendered
  for (const [k, links] of groups) {
    const l = best(links);
    const { method, route } = l.exchange;
    const endpoint = `${method} ${route}`;
    const tests = [...(endpointTests.get(endpoint) ?? [])];
    const pattern = l.leaf.pattern;
    const star = pattern.lastIndexOf("*");
    if (star >= 0) {
      const set = renderedArrays.get(endpoint) ?? new Set();
      set.add(JSON.stringify(pattern.slice(0, star)));
      renderedArrays.set(endpoint, set);
    }

    let operator: Operator;
    let patch: JsonPatch;
    let bug: string;
    if (typeof l.leaf.value === "number") {
      operator = "data.value";
      patch = { path: pattern, op: "shift" };
      bug = `The API sends a wrong ${l.leaf.key} (a calculation or rounding bug) and the page shows it.`;
    } else {
      const siblings = star >= 0 ? new Set(leaves(l.exchange.body).filter((x) => patternKey(x.pattern) === patternKey(pattern)).map((x) => x.value)) : new Set();
      if (siblings.size >= 2) {
        operator = "data.swap";
        patch = { path: pattern, op: "swap" };
        bug = `Two items get each other's ${l.leaf.key}: the right values are on screen, attached to the wrong items.`;
      } else {
        operator = "data.text";
        patch = { path: pattern, op: "reverse" };
        bug = `The ${l.leaf.key} shown to the user is not the one the API is supposed to return.`;
      }
    }
    const { before, after } = preview(l.exchange.body, patch, l.leaf.path);
    const needles = typeof after === "number" ? numberRenderings(after) : typeof after === "string" ? [after] : [];
    push(
      {
        operator,
        title: `${endpoint}  ${patternKey(pattern)}: ${fmt(before)} -> ${fmt(after)}`,
        target: k,
        bug,
        tests,
        network: { method, route, patches: [patch] },
        evidence: evidenceOf(l),
        probe: needles.length ? { page: l.text.page, candidates: l.candidates.map((c) => ({ element: c.element, text: c.text })), needles } : undefined,
      },
      k,
    );
  }

  // --- api operators: one per endpoint whose response the app used.
  for (const [endpoint, testSet] of endpointTests) {
    const [method, route] = endpoint.split(" ");
    const tests = [...testSet];
    const sample = exchanges.find((e) => `${e.method} ${e.route}` === endpoint && e.status < 400);
    const evidence = [...groups.values()].flat().find((l) => `${l.exchange.method} ${l.exchange.route}` === endpoint);
    push(
      {
        operator: "api.error",
        title: `${endpoint}  responds 500`,
        bug: `The ${method} ${route} call fails on the server and the user sees whatever the app does on errors.`,
        tests,
        network: { method, route, status: 500 },
        evidence: evidence ? evidenceOf(evidence) : undefined,
      },
      endpoint,
    );
    for (const arrayPath of renderedArrays.get(endpoint) ?? []) {
      const path = JSON.parse(arrayPath) as (string | number)[];
      if (path.includes("*")) continue; // nested lists: emptying the outer list already covers them
      const patch: JsonPatch = { path, op: "empty" };
      if (sample && !applyPatch(structuredClone(sample.body), patch).changed) continue;
      push(
        {
          operator: "api.empty",
          title: `${endpoint}  ${path.length ? patternKey(path) : "body"}: [] (no items)`,
          bug: "The list comes back empty (a filter, permission or query bug) and the page renders nothing.",
          tests,
          network: { method, route, patches: [patch] },
          evidence: evidence ? evidenceOf(evidence) : undefined,
        },
        `${endpoint} ${arrayPath}`,
      );
    }
  }

  // --- ui operators.
  const clicks = new Map<string, { page: string; selector: string; label: string; tests: Set<string> }>();
  for (const c of rec.clicks) {
    if (eligible && !eligible.has(c.testId)) continue;
    const k = `${c.page} ${c.element.selector}`;
    const entry = clicks.get(k) ?? { page: c.page, selector: c.element.selector, label: c.element.label ?? c.element.tag, tests: new Set() };
    entry.tests.add(c.testId);
    clicks.set(k, entry);
  }
  for (const [k, c] of clicks) {
    push(
      {
        operator: "ui.dead-click",
        title: `${c.page}  "${c.label}" (${c.selector}) does nothing when clicked`,
        bug: "A handler is lost in a refactor: the control is visible and enabled but clicking it has no effect.",
        tests: [...c.tests],
        dom: { kind: "dead-click", page: c.page, selector: c.selector },
      },
      k,
    );
  }

  const forms = new Map<string, { page: string; selector: string; constraints: Set<string>; tests: Set<string> }>();
  for (const f of rec.forms) {
    if ((eligible && !eligible.has(f.testId)) || f.constraints.length === 0) continue;
    const k = `${f.page} ${f.form.selector}`;
    const entry = forms.get(k) ?? { page: f.page, selector: f.form.selector, constraints: new Set(), tests: new Set() };
    f.constraints.forEach((c) => entry.constraints.add(c));
    entry.tests.add(f.testId);
    forms.set(k, entry);
  }
  for (const [k, f] of forms) {
    push(
      {
        operator: "ui.no-validation",
        title: `${f.page}  form ${f.selector} accepts anything (drops ${[...f.constraints].join(", ")})`,
        bug: "Client-side validation is removed: invalid input is no longer blocked in the browser.",
        tests: [...f.tests],
        dom: { kind: "no-validation", page: f.page, selector: f.selector },
      },
      k,
    );
  }

  const order = new Map(ALL_OPERATORS.map((o, i) => [o, i]));
  return mutants.sort((a, b) => order.get(a.operator)! - order.get(b.operator)! || a.title.localeCompare(b.title));
}
