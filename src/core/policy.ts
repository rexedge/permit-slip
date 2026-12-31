import type { Budget, Rule, Slip } from "../slip/schema.js";
import { durationToMs } from "../slip/schema.js";
import { matchesAny } from "./glob.js";
import { isPath, readPath } from "./jsonpath.js";
import { formatMinor, toMinor } from "./money.js";
import type { PriceRecord, UndoPlan } from "./store.js";

export type Evaluation =
  | { kind: "allow"; reason: string; rule: Rule; ruleIndex: number; price: PriceRecord | null }
  | { kind: "ask"; reason: string; rule: Rule | null; ruleIndex: number | null; price: PriceRecord | null }
  | { kind: "deny"; reason: string; rule: Rule | null; ruleIndex: number | null; price: PriceRecord | null };

export interface SpendLookup {
  /** Amount already reserved or spent against this budget in its current window. */
  spent(budget: Budget): number;
}

/** End of the slip's life in ms, or null for no expiry. A bare date means the end of that day, UTC. */
export function expiryMs(slip: Slip): number | null {
  if (!slip.expires) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(slip.expires)) return Date.parse(`${slip.expires}T23:59:59.999Z`);
  return Date.parse(slip.expires);
}

export function findRule(slip: Slip, tool: string): { rule: Rule; index: number } | null {
  for (let i = 0; i < slip.rules.length; i++) {
    const rule = slip.rules[i]!;
    if (matchesAny(tool, rule.tool)) return { rule, index: i };
  }
  return null;
}

/**
 * Whether the agent should see a tool in tools/list at all. Tools the slip
 * can never allow are hidden, so the model doesn't waste a turn trying them.
 */
export function isVisible(slip: Slip, tool: string): boolean {
  const found = findRule(slip, tool);
  if (!found) return slip.default === "ask";
  return found.rule.allow;
}

/**
 * Decide what to do with one tools/call. Pure apart from the spend lookup.
 * Every error path returns deny: the core fails closed.
 */
export function evaluate(slip: Slip, tool: string, args: unknown, spend: SpendLookup, now = Date.now()): Evaluation {
  try {
    return evaluateInner(slip, tool, args, spend, now);
  } catch (err) {
    return { kind: "deny", reason: `permit-slip could not check this call, so it was blocked: ${(err as Error).message}`, rule: null, ruleIndex: null, price: null };
  }
}

function evaluateInner(slip: Slip, tool: string, args: unknown, spend: SpendLookup, now: number): Evaluation {
  const expires = expiryMs(slip);
  if (expires !== null && now > expires) {
    return { kind: "deny", reason: `The slip "${slip.name}" expired on ${slip.expires}`, rule: null, ruleIndex: null, price: null };
  }

  const found = findRule(slip, tool);
  if (!found) {
    if (slip.default === "ask") return { kind: "ask", reason: `No rule names ${tool}, and the slip asks for anything not named`, rule: null, ruleIndex: null, price: null };
    return { kind: "deny", reason: `The slip does not allow ${tool}`, rule: null, ruleIndex: null, price: null };
  }
  const { rule, index } = found;
  if (!rule.allow) return { kind: "deny", reason: `The slip blocks ${tool}`, rule, ruleIndex: index, price: null };

  let price: PriceRecord | null = null;
  const overReasons: string[] = [];

  if (rule.cost) {
    const amountAt = readPath(args ?? {}, rule.cost.amount);
    if (!amountAt.found) throw new Error(`no amount at ${rule.cost.amount} in the arguments`);
    let currency = rule.cost.currency;
    if (isPath(currency)) {
      const c = readPath(args ?? {}, currency);
      if (!c.found || typeof c.value !== "string") throw new Error(`no currency at ${rule.cost.currency} in the arguments`);
      currency = c.value.toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`"${c.value}" is not a currency code`);
    }
    const amount = toMinor(amountAt.value, currency, rule.cost.unit);
    price = { amount, currency, budgets: [] };

    if (rule.max_per_call !== undefined && amount > rule.max_per_call) {
      overReasons.push(`${formatMinor(amount, currency)} is over the ${formatMinor(rule.max_per_call, currency)} limit for one call`);
    }

    const refs = rule.budget === undefined ? [] : Array.isArray(rule.budget) ? rule.budget : [rule.budget];
    for (const ref of refs) {
      const budget = slip.budgets.find((b) => b.id === ref);
      if (!budget) throw new Error(`budget "${ref}" is not defined`);
      if (budget.currency !== currency) throw new Error(`the call is priced in ${currency} but budget "${budget.id}" is in ${budget.currency}`);
      const spentBefore = spend.spent(budget);
      price.budgets.push({ id: budget.id, spentBefore, limit: budget.limit, window: budget.window });
      if (spentBefore + amount > budget.limit) {
        const left = Math.max(0, budget.limit - spentBefore);
        overReasons.push(`${formatMinor(amount, currency)} would pass the "${budget.id}" budget (${formatMinor(left, currency)} of ${formatMinor(budget.limit, currency)} left ${windowWords(budget.window)})`);
      }
    }
  }

  if (overReasons.length) {
    const reason = overReasons.join("; ");
    return rule.over_budget === "ask"
      ? { kind: "ask", reason, rule, ruleIndex: index, price }
      : { kind: "deny", reason, rule, ruleIndex: index, price };
  }
  if (rule.ask === "always") return { kind: "ask", reason: `The slip asks a human before every ${tool} call`, rule, ruleIndex: index, price };
  if (rule.ask === "irreversible" && (rule.undo === undefined || rule.undo === false)) {
    return { kind: "ask", reason: `${tool} cannot be undone, so the slip asks a human first`, rule, ruleIndex: index, price };
  }
  return { kind: "allow", reason: price ? `Within the slip's limits (${formatMinor(price.amount, price.currency)})` : "Allowed by the slip", rule, ruleIndex: index, price };
}

function windowWords(window: string): string {
  if (window === "task") return "for this task";
  const m = /^(\d+)([smhdw])$/.exec(window);
  if (!m) return `in ${window}`;
  const n = Number(m[1]);
  const unit = { s: "second", m: "minute", h: "hour", d: "day", w: "week" }[m[2] as "s"]!;
  return n === 1 ? `in the last ${unit}` : `in the last ${n} ${unit}s`;
}

export function windowStart(budget: Budget, now = Date.now()): number | null {
  return budget.window === "task" ? null : now - durationToMs(budget.window);
}

/**
 * Fill in a rule's undo plan from the original call and its result.
 * "$.x" reads the call's arguments, "$.result.x" reads the result.
 * Returns null when no undo is declared, false when the tool can't be undone,
 * and throws if a path the plan needs is missing.
 */
export function buildUndo(rule: Rule | null, args: unknown, result: unknown): UndoPlan | false | null {
  if (!rule || rule.undo === undefined) return null;
  if (rule.undo === false) return false;
  const fill = (v: unknown): unknown => {
    if (isPath(v)) {
      const fromResult = v === "$.result" || v.startsWith("$.result.") || v.startsWith("$.result[");
      const at = fromResult ? readPath({ result }, v) : readPath(args ?? {}, v);
      if (!at.found) throw new Error(`undo needs ${v}, which was not in the ${fromResult ? "result" : "arguments"}`);
      return at.value;
    }
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  return { tool: rule.undo.tool, args: fill(rule.undo.args) as Record<string, unknown> };
}

/** The data an undo plan reads with "$.result": structured content if the server sent it, else JSON in the first text block. */
export function resultData(result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as { structuredContent?: unknown; content?: { type?: string; text?: string }[] };
  if (r.structuredContent !== undefined) return r.structuredContent;
  const text = r.content?.find((c) => c.type === "text")?.text;
  if (typeof text === "string") {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return result;
}
