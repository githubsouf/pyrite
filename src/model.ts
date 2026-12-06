/**
 * Data model shared by the in-browser recorder, the mutant generator, the runner and the reports.
 *
 * Flow: a recording run observes what the app does (JSON exchanges, rendered text, clicks, forms).
 * Operators turn those observations into mutants: realistic bugs injected at runtime, in the browser,
 * without touching the application's source. Each mutant is run against only the tests that observed
 * its target, and the suite either notices (killed) or does not (survived).
 */
import type { JsonPatch } from "./patch.js";

export const RECORDING_VERSION = 1;

/** Identifies a test independently of its repetition: project, absolute file, describe titles and title. */
export const testKey = (project: string, file: string, titles: string[]) => `${project}|${file}|${titles.join(" > ")}`;

/** A Playwright test as seen by the recorder. `file` is absolute; reports relativize it. */
export interface TestRef {
  id: string;
  file: string;
  line: number;
  title: string;
  project: string;
}

/** A JSON response the application received during a test. */
export interface Exchange {
  testId: string;
  method: string;
  url: string;
  /** Method-independent path template, e.g. `/api/orders/:id`. */
  route: string;
  status: number;
  body: unknown;
  /** Path template of the page that made the request. */
  page: string;
  /** Epoch ms when the response body was available. */
  at: number;
}

/** Enough to find an element again and to describe it to a human. */
export interface ElementRef {
  selector: string;
  tag: string;
  testId?: string;
  label?: string;
}

/** Visible text owned by one element, captured whenever the DOM changed. */
export interface TextObservation {
  testId: string;
  page: string;
  element: ElementRef;
  text: string;
  /** Epoch ms when the text was seen (browser clock, same machine as the runner). */
  at: number;
}

export interface ClickObservation {
  testId: string;
  page: string;
  element: ElementRef;
}

export interface FormObservation {
  testId: string;
  page: string;
  form: ElementRef;
  /** Native constraints on the form's controls, e.g. `email:required`, `email:type=email`. */
  constraints: string[];
}

export interface TestRecording {
  version: number;
  test: TestRef;
  exchanges: Exchange[];
  texts: TextObservation[];
  clicks: ClickObservation[];
  forms: FormObservation[];
}

export interface Recording {
  version: number;
  tests: TestRef[];
  exchanges: Exchange[];
  texts: TextObservation[];
  clicks: ClickObservation[];
  forms: FormObservation[];
}

/** JSON path where `"*"` matches every element of an array. */
export type JsonPath = (string | number)[];


export type Operator =
  | "data.value"
  | "data.text"
  | "data.swap"
  | "api.error"
  | "api.empty"
  | "ui.dead-click"
  | "ui.no-validation";

/** Where a mutated value is visible on screen: the evidence behind a suggested assertion. */
export interface Evidence {
  page: string;
  element: ElementRef;
  text: string;
  shown: string;
}

export interface Mutant {
  id: string;
  operator: Operator;
  /** One line, e.g. `POST /api/cart/quote  total: 68 -> 75.8`. */
  title: string;
  /** For data mutants: `METHOD /route .field.pattern`, the key the app map uses. */
  target?: string;
  /** The real-world bug this simulates. */
  bug: string;
  /** Test ids that observed the target. Only these run against the mutant. */
  tests: string[];
  network?: { method: string; route: string; status?: number; patches?: JsonPatch[] };
  dom?: { kind: "dead-click" | "no-validation"; page: string; selector: string };
  evidence?: Evidence;
  /** For data mutants: proof the bug reached the screen (the mutated value shows up in this element). */
  probe?: Probe;
}

/** Every element that showed the original value; the one that shows the mutated value becomes the evidence. */
export interface Probe {
  page: string;
  candidates: { element: ElementRef; text: string }[];
  needles: string[];
}

export type TestStatus = "passed" | "failed" | "timedOut" | "skipped" | "interrupted";

export interface TestResult {
  id: string;
  file: string;
  line: number;
  title: string;
  project: string;
  /** Exact line for `playwright test --test-list`. */
  listLine: string;
  /** Stable across `--repeat-each` repetitions; see `testKey`. */
  key: string;
  repeatEachIndex: number;
  status: TestStatus;
  expectedStatus: TestStatus;
  retry: number;
  durationMs: number;
  error?: string;
  errorLine?: number;
}

export type Verdict = "killed" | "survived" | "timeout" | "no-effect" | "not-applied" | "error";

export interface MutantResult {
  mutant: Mutant;
  verdict: Verdict;
  /** Tests that went red under the mutant, with the first error line. */
  killers: { title: string; file: string; line: number; error?: string }[];
  ran: number;
  applied: number;
  /** For probed mutants: how many times the mutated value was seen on screen. */
  visible?: number;
  /** For probed mutants: index of the candidate element where it was seen first. */
  seenAt?: number;
  durationMs: number;
  detail?: string;
}

export interface Report {
  tool: string;
  version: string;
  startedAt: string;
  durationMs: number;
  baseline: { passed: number; failed: number; excluded: string[] };
  results: MutantResult[];
  score: number | null;
  counts: Record<Verdict, number>;
}
