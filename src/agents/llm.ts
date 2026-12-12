/**
 * The agent loop every pyrite agent runs on: Claude through the Messages API with tools that pyrite
 * executes locally (a real browser, the test runner, the generated suite on disk).
 *
 * Why the Messages API and not a hosted agent: the app under test is usually on localhost or a
 * private network, and the browser, the Playwright run and the files must be on the same machine.
 *
 * Guards, because an agent pays per token and acts on a real app:
 *   - a dollar budget shared by every agent in a run, checked before each request
 *   - a turn cap per agent
 *   - tool inputs validated against their schema before anything runs
 *   - old tool results cleared server-side (context editing) so long explorations stay small
 */
import Anthropic from "@anthropic-ai/sdk";

type Beta = Anthropic.Beta.Messages.BetaMessage;
type BetaParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type BetaContent = Anthropic.Beta.Messages.BetaContentBlock;
type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

export const DEFAULT_MODEL = "claude-opus-5-5";

/** The only part of the SDK client pyrite uses; tests pass a scripted fake. */
export interface MessagesClient {
  beta: { messages: { create(params: BetaParams): Promise<Beta> } };
}

export function anthropicClient(): MessagesClient {
  // Credentials resolve as usual: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
  return new Anthropic() as unknown as MessagesClient;
}

export interface JsonSchema {
  type: "object";
  properties: Record<string, { type: "string" | "number" | "integer" | "boolean" | "array" | "object"; description?: string; enum?: string[]; items?: { type: string } }>;
  required?: string[];
}

export interface AgentTool {
  name: string;
  description: string;
  input_schema: JsonSchema;
  run(input: Record<string, unknown>): Promise<string>;
}

/** Schema check before running a tool: required fields present, simple types right, enums respected. */
export function validateInput(schema: JsonSchema, input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "input must be an object";
  const obj = input as Record<string, unknown>;
  for (const key of schema.required ?? []) if (obj[key] === undefined) return `missing required field "${key}"`;
  for (const [key, value] of Object.entries(obj)) {
    const spec = schema.properties[key];
    if (!spec) return `unknown field "${key}"`;
    const ok =
      spec.type === "array" ? Array.isArray(value)
      : spec.type === "object" ? typeof value === "object" && value !== null && !Array.isArray(value)
      : spec.type === "integer" ? Number.isInteger(value)
      : typeof value === spec.type;
    if (!ok) return `field "${key}" must be ${spec.type}`;
    if (spec.enum && !spec.enum.includes(value as string)) return `field "${key}" must be one of ${spec.enum.join(", ")}`;
  }
  return null;
}

/** USD per million tokens: input, output, cache read. Cache writes cost 1.25x input. */
const PRICES: Record<string, [number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
  "claude-fable-5-2": [8, 40, 0.2],
};

export class Budget {
  spentUsd = 0;
  requests = 0;
  constructor(readonly maxUsd: number) {}

  add(model: string, usage: Beta["usage"]): void {
    const [inp, out, read] = PRICES[model] ?? PRICES[DEFAULT_MODEL];
    const write = usage.cache_creation_input_tokens ?? 0;
    const cached = usage.cache_read_input_tokens ?? 0;
    this.spentUsd += (usage.input_tokens * inp + write * inp * 1.25 + cached * read + usage.output_tokens * out) / 1_000_000;
    this.requests += 1;
  }

  get exhausted(): boolean {
    return this.spentUsd >= this.maxUsd;
  }
}

export interface AgentOptions {
  client: MessagesClient;
  /** Shown in logs, e.g. "explorer". */
  name: string;
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  system: string;
  task: string;
  tools: AgentTool[];
  maxTurns: number;
  budget: Budget;
  log: (line: string) => void;
  /** Clear old tool results server-side once the conversation grows (for browser-heavy agents). */
  clearOldToolResults?: boolean;
}

export interface AgentResult {
  text: string;
  turns: number;
  stopped: "done" | "max-turns" | "budget" | "refusal" | "max-tokens";
}

const MAX_RESULT_CHARS = 12_000;
// Models that accept server-side refusal fallbacks ("default" routes by refusal category).
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5"]);

export async function runAgent(o: AgentOptions): Promise<AgentResult> {
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const messages: BetaMessageParam[] = [{ role: "user", content: o.task }];
  const betas: string[] = [];
  if (FALLBACK_MODELS.has(o.model)) betas.push("server-side-fallback-2026-07-01");
  if (o.clearOldToolResults) betas.push("context-management-2025-06-27");
  let lastText = "";

  for (let turn = 1; turn <= o.maxTurns; turn++) {
    if (o.budget.exhausted) {
      o.log(`[${o.name}] budget of $${o.budget.maxUsd} reached, stopping`);
      return { text: lastText, turns: turn - 1, stopped: "budget" };
    }
    const params = {
      model: o.model,
      max_tokens: 16000,
      // Stable system prompt + tools first, so every turn reads the cached prefix.
      system: [{ type: "text", text: o.system, cache_control: { type: "ephemeral" } }],
      tools: o.tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })),
      messages,
      cache_control: { type: "ephemeral" },
      ...(o.effort ? { output_config: { effort: o.effort } } : {}),
      ...(betas.length ? { betas } : {}),
      ...(FALLBACK_MODELS.has(o.model) ? { fallbacks: "default" } : {}),
      ...(o.clearOldToolResults
        ? { context_management: { edits: [{ type: "clear_tool_uses_20250919", trigger: { type: "input_tokens", value: 60_000 }, keep: { type: "tool_uses", value: 6 } }] } }
        : {}),
    } as unknown as BetaParams;

    const response = await o.client.beta.messages.create(params);
    o.budget.add(o.model, response.usage);
    const text = response.content
      .filter((b): b is Extract<BetaContent, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (text) {
      lastText = text;
      o.log(`[${o.name}] ${text.split("\n")[0].slice(0, 160)}`);
    }

    if (response.stop_reason === "refusal") return { text: lastText, turns: turn, stopped: "refusal" };
    if (response.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: response.content } as BetaMessageParam);
      continue;
    }
    const calls = response.content.filter((b): b is Extract<BetaContent, { type: "tool_use" }> => b.type === "tool_use");
    if (calls.length === 0) return { text: lastText, turns: turn, stopped: response.stop_reason === "max_tokens" ? "max-tokens" : "done" };
    // A tool input cut off at max_tokens can parse as a valid but truncated object: never run it.
    if (response.stop_reason === "max_tokens") return { text: lastText, turns: turn, stopped: "max-tokens" };

    messages.push({ role: "assistant", content: response.content } as BetaMessageParam);
    const results: BetaToolResult[] = [];
    // Sequential on purpose: tools share one browser and one working tree.
    for (const call of calls) {
      const tool = byName.get(call.name);
      const problem = tool ? validateInput(tool.input_schema, call.input) : `unknown tool "${call.name}"`;
      if (problem || !tool) {
        results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: problem ?? "unknown tool" });
        continue;
      }
      try {
        const out = await tool.run(call.input as Record<string, unknown>);
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          content: out.length > MAX_RESULT_CHARS ? `${out.slice(0, MAX_RESULT_CHARS)}\n... (truncated)` : out,
        });
      } catch (err) {
        results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: (err as Error).message.slice(0, 2000) });
      }
    }
    messages.push({ role: "user", content: results });
  }
  o.log(`[${o.name}] reached ${o.maxTurns} turns, stopping`);
  return { text: lastText, turns: o.maxTurns, stopped: "max-turns" };
}
