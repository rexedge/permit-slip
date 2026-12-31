import { z } from "zod";

/**
 * The permit-slip file format, version 1.
 *
 * Money is always held as integers in minor units (kobo, cents). A rule's
 * `cost` can read a major-unit amount (naira, dollars) from the call's
 * arguments and convert it, but budgets and limits are minor units only.
 */

const durationPattern = /^(\d+)(s|m|h|d|w)$/;

export const Duration = z
  .string()
  .regex(durationPattern, 'Use a number and a unit, like "30s", "5m", "1h", "1d" or "1w"')
  .describe('A length of time: a number and one of s, m, h, d, w. For example "5m" or "1d".');

export const Currency = z
  .string()
  .regex(/^[A-Z]{3}$/, "Use a three-letter ISO 4217 code in capitals, like NGN or USD")
  .describe("ISO 4217 currency code, for example NGN, USD or EUR.");

export const JsonPath = z
  .string()
  .regex(/^\$(\.[A-Za-z_][A-Za-z0-9_-]*|\[\d+\])*$/, 'Use a simple path like "$.amount", "$.order.total" or "$.items[0].price"')
  .describe('A simple JSON path into the call, like "$.amount". Undo arguments may also use "$.result.id".');

export const Budget = z
  .object({
    id: z.string().min(1).describe("Name the rules use to refer to this budget."),
    currency: Currency,
    limit: z.number().int().nonnegative().describe("Most that may be spent in one window, in minor units (kobo, cents)."),
    window: z
      .union([Duration, z.literal("task")])
      .describe('A rolling window such as "1d", or "task" for the life of one proxy run.'),
  })
  .strict();

export const Cost = z
  .object({
    amount: JsonPath.describe("Where to read the amount in the call's arguments."),
    currency: z
      .union([Currency, JsonPath])
      .describe("A fixed currency code, or a path to read it from the arguments."),
    unit: z
      .enum(["major", "minor"])
      .default("minor")
      .describe('"major" if the tool takes naira or dollars, "minor" if it takes kobo or cents.'),
  })
  .strict();

export const Undo = z.union([
  z.literal(false).describe("This tool cannot be reversed."),
  z
    .object({
      tool: z.string().min(1).describe("The tool that reverses this one."),
      args: z
        .record(z.string(), z.unknown())
        .default({})
        .describe('Arguments for the undo tool. String values starting with "$." are read from the original call, "$.result." from its result.'),
    })
    .strict(),
]);

export const Rule = z
  .object({
    tool: z
      .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
      .describe('A tool name or glob ("search_*", "*"), or a list of them.'),
    allow: z.boolean().default(true).describe("false blocks the tool and hides it from the agent."),
    ask: z
      .enum(["never", "always", "irreversible"])
      .default("never")
      .describe('"always" holds every call for a human; "irreversible" holds calls whose undo is false.'),
    cost: Cost.optional(),
    budget: z
      .union([z.string(), z.array(z.string()).min(1)])
      .optional()
      .describe("Budget id or ids this rule's cost counts against."),
    max_per_call: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Most one call may cost, in minor units of the cost's currency."),
    over_budget: z
      .enum(["ask", "deny"])
      .default("deny")
      .describe("What happens when a call would go past max_per_call or a budget."),
    undo: Undo.optional(),
    note: z.string().optional().describe("Shown to the approver next to the request."),
  })
  .strict();

export const WebApprover = z
  .object({
    type: z.literal("web"),
    port: z.number().int().min(0).max(65535).default(7788),
    host: z.enum(["127.0.0.1", "localhost", "::1"]).default("127.0.0.1"),
  })
  .strict();

export const WebhookApprover = z
  .object({
    type: z.literal("webhook"),
    url: z.url({ protocol: /^https?$/ }),
    secret_env: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]*$/)
      .default("PERMIT_SLIP_WEBHOOK_SECRET")
      .describe("Name of the environment variable holding the shared HMAC secret."),
  })
  .strict();

export const CliApprover = z.object({ type: z.literal("cli") }).strict();

export const Approver = z.discriminatedUnion("type", [WebApprover, WebhookApprover, CliApprover]);

export const Slip = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1),
    name: z.string().min(1),
    description: z.string().optional(),
    expires: z
      .union([z.iso.date(), z.iso.datetime({ offset: true })])
      .optional()
      .describe("After this date or time every call is denied. A date means the end of that day, UTC."),
    default: z
      .enum(["deny", "ask"])
      .default("deny")
      .describe("What happens to a tool no rule names. There is no default allow."),
    budgets: z.array(Budget).default([]),
    rules: z.array(Rule).default([]),
    approvers: z.array(Approver).default([{ type: "web", port: 7788, host: "127.0.0.1" }, { type: "cli" }]),
    approval_timeout: Duration.default("5m").describe("No answer within this time means no."),
    approval_mode: z
      .enum(["wait", "retry"])
      .default("wait")
      .describe('"wait" holds the call open until a human answers. "retry" answers at once with where to approve, and lets the same call through when the agent tries it again after a yes.'),
    redact: z
      .array(z.string().min(1))
      .default([])
      .describe("Argument keys to never store in the log, at any depth. Common secret keys are always redacted."),
  })
  .strict()
  .superRefine((slip, ctx) => {
    const ids = new Set<string>();
    slip.budgets.forEach((b, i) => {
      if (ids.has(b.id)) ctx.addIssue({ code: "custom", path: ["budgets", i, "id"], message: `Budget id "${b.id}" is used twice` });
      ids.add(b.id);
    });
    slip.rules.forEach((r, i) => {
      const refs = r.budget === undefined ? [] : Array.isArray(r.budget) ? r.budget : [r.budget];
      for (const ref of refs) {
        if (!ids.has(ref)) ctx.addIssue({ code: "custom", path: ["rules", i, "budget"], message: `No budget has id "${ref}"` });
      }
      if (refs.length > 0 && !r.cost) {
        ctx.addIssue({ code: "custom", path: ["rules", i, "cost"], message: "A rule with a budget needs a cost, so permit-slip knows what to count" });
      }
      if (r.max_per_call !== undefined && !r.cost) {
        ctx.addIssue({ code: "custom", path: ["rules", i, "cost"], message: "max_per_call needs a cost" });
      }
    });
  });

export type Slip = z.infer<typeof Slip>;
export type Rule = z.infer<typeof Rule>;
export type Budget = z.infer<typeof Budget>;
export type Cost = z.infer<typeof Cost>;
export type Approver = z.infer<typeof Approver>;
export type UndoSpec = z.infer<typeof Undo>;

export function durationToMs(d: string): number {
  const m = durationPattern.exec(d);
  if (!m) throw new Error(`Bad duration "${d}"`);
  const n = Number(m[1]);
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as "s" | "m" | "h" | "d" | "w"];
  return n * unit;
}

export function slipJsonSchema(): unknown {
  const schema = z.toJSONSchema(Slip, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://raw.githubusercontent.com/rexedge/permit-slip/main/schema/slip.schema.json",
    title: "permit-slip slip file, version 1",
    ...schema,
  };
}
