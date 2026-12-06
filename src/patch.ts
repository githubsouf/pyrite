/**
 * JSON patches applied to intercepted responses. Pure functions: easy to unit test, and the same
 * code computes the "before -> after" shown in reports and the bytes served to the browser.
 */
import type { JsonPath } from "./model.js";

export type PatchOp = "shift" | "reverse" | "swap" | "empty";

export interface JsonPatch {
  /** Path pattern; `"*"` visits every array element. An empty path targets the whole body. */
  path: JsonPath;
  op: PatchOp;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A value that is wrong but plausible: off by one for integers, about +10% for amounts. */
export function shiftNumber(n: number): number {
  if (n === 0) return 7;
  if (Number.isInteger(n)) return n + 1;
  const shifted = round2(n * 1.1 + 1);
  return shifted === n ? n + 1 : shifted;
}

export function reverseString(s: string): string {
  const r = [...s].reverse().join("");
  return r === s ? `${s} (x)` : r;
}

type Visitor = (parent: Record<string | number, unknown>, key: string | number) => void;

/** Calls `visit(parent, key)` for every concrete location matching `path`. */
function walk(node: unknown, path: JsonPath, visit: Visitor): void {
  if (path.length === 0) return;
  const [head, ...rest] = path;
  if (head === "*") {
    if (!Array.isArray(node)) return;
    node.forEach((_, i) => (rest.length === 0 ? visit(node as never, i) : walk(node[i], rest, visit)));
    return;
  }
  if (!node || typeof node !== "object" || !(head in (node as object))) return;
  if (rest.length === 0) visit(node as never, head);
  else walk((node as Record<string, unknown>)[head], rest, visit);
}

function get(node: unknown, path: JsonPath): unknown {
  let cur = node;
  for (const p of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur;
}

function set(node: unknown, path: JsonPath, value: unknown): void {
  const parent = get(node, path.slice(0, -1));
  if (parent && typeof parent === "object") (parent as Record<string | number, unknown>)[path[path.length - 1]] = value;
}

/**
 * Applies the patch in place where possible and returns the new body (the body itself is replaced
 * when the patch empties the root). Returns `changed: false` when nothing matched, which the
 * runner reports as "not applied" instead of pretending the mutant ran.
 */
export function applyPatch(body: unknown, patch: JsonPatch): { body: unknown; changed: boolean } {
  let changed = false;
  if (patch.op === "empty") {
    if (patch.path.length === 0) return { body: [], changed: Array.isArray(body) && body.length > 0 };
    walk(body, patch.path, (parent, key) => {
      if (Array.isArray(parent[key]) && (parent[key] as unknown[]).length > 0) {
        parent[key] = [];
        changed = true;
      }
    });
    return { body, changed };
  }
  if (patch.op === "swap") {
    const star = patch.path.lastIndexOf("*");
    if (star < 0) return { body, changed };
    const prefix = patch.path.slice(0, star);
    const rest = patch.path.slice(star + 1);
    const arrays: unknown[][] = [];
    if (prefix.length === 0) {
      if (Array.isArray(body)) arrays.push(body);
    } else {
      walk(body, prefix, (parent, key) => {
        if (Array.isArray(parent[key])) arrays.push(parent[key] as unknown[]);
      });
    }
    for (const arr of arrays) {
      if (arr.length < 2) continue;
      const a = get(arr[0], rest);
      const b = get(arr[1], rest);
      if (a === undefined || b === undefined || a === b) continue;
      set(arr[0], rest, b);
      set(arr[1], rest, a);
      changed = true;
    }
    return { body, changed };
  }
  walk(body, patch.path, (parent, key) => {
    const v = parent[key];
    if (patch.op === "shift" && typeof v === "number") {
      parent[key] = shiftNumber(v);
      changed = true;
    } else if (patch.op === "reverse" && typeof v === "string") {
      parent[key] = reverseString(v);
      changed = true;
    }
  });
  return { body, changed };
}
