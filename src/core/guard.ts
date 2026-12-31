import { createHash, randomUUID } from "node:crypto";
import type { ApprovalBroker } from "../approvals/broker.js";
import type { LoadedSlip } from "../slip/load.js";
import { durationToMs } from "../slip/schema.js";
import { canonicalJson } from "./canonical.js";
import { buildUndo, evaluate, resultData, windowStart, type Evaluation } from "./policy.js";
import { makeRedactor } from "./redact.js";
import type { Decision, LogEntry, PriceRecord, Store, UndoPlan } from "./store.js";

export interface CallResultLike {
  content?: unknown[];
  isError?: boolean;
  structuredContent?: unknown;
  [k: string]: unknown;
}

export interface CallContext {
  tool: string;
  args: unknown;
  client: string | null;
  signal?: AbortSignal;
  /** Called while a call waits for a human, so a client can keep its request open. */
  onWaiting?: (message: string) => void;
}

export type GateResult =
  | { action: "respond"; result: CallResultLike; entry: LogEntry }
  | {
      action: "forward";
      /** Report how the forwarded call ended: a result, or a JSON-RPC error. */
      complete: (outcome: { result: CallResultLike } | { error: unknown }) => LogEntry;
    };

export interface GuardOptions {
  slip: LoadedSlip;
  store: Store;
  broker: ApprovalBroker;
  session?: string;
  /** How a human can answer, for messages shown to the agent. Never includes the web page's token. */
  howToApprove?: (approvalId: string) => string;
  log?: (line: string) => void;
}

/**
 * The guard runs the five steps for every tools/call: match, price, decide,
 * hold if needed, then forward and record. It never talks to the network
 * itself; the proxy hands it calls and forwards what it lets through.
 */
export class Guard {
  readonly session: string;
  private readonly redact: (v: unknown) => unknown;
  private readonly timeoutMs: number;

  constructor(private readonly opts: GuardOptions) {
    this.session = opts.session ?? randomUUID();
    this.redact = makeRedactor(opts.slip.slip.redact);
    this.timeoutMs = durationToMs(opts.slip.slip.approval_timeout);
    opts.store.settleOrphans(this.session);
  }

  get slip() {
    return this.opts.slip.slip;
  }

  async handle(ctx: CallContext): Promise<GateResult> {
    const { store } = this.opts;
    const callId = randomUUID();
    const safeArgs = this.redact(ctx.args ?? {});
    const argsHash = createHash("sha256").update(canonicalJson(ctx.args ?? {})).digest("hex");

    const evaluation = this.evaluate(ctx.tool, ctx.args);
    const base = {
      id: callId,
      session: this.session,
      client: ctx.client,
      slip_hash: this.opts.slip.hash,
      tool: ctx.tool,
      args: safeArgs,
      price: evaluation.price,
    };

    const refuse = (decision: Decision, reason: string, approvalId: string | null, approver: string | null, extra = ""): GateResult => {
      const entry = store.append({ ...base, ts: new Date().toISOString(), decision, reason, approval_id: approvalId, approver, result: "not_sent", undo: null });
      return { action: "respond", entry, result: blocked(decision, reason + extra) };
    };

    if (evaluation.kind === "deny") return refuse("deny", evaluation.reason, null, null);

    let decision: Decision = "allow";
    let approvalId: string | null = null;
    let approver: string | null = null;

    if (evaluation.kind === "ask") {
      const request = {
        session: this.session,
        tool: ctx.tool,
        args: safeArgs,
        argsHash,
        price: evaluation.price,
        reason: evaluation.reason,
        note: evaluation.rule?.note ?? null,
        timeoutMs: this.timeoutMs,
      };

      if (this.slip.approval_mode === "retry") {
        const existing = store.findApprovalFor(this.session, ctx.tool, argsHash);
        if (existing?.status === "approved" && store.useApproval(existing.id)) {
          decision = "approved";
          approvalId = existing.id;
          approver = existing.decided_by;
        } else if (existing?.status === "pending") {
          return {
            action: "respond",
            entry: store.append({ ...base, ts: new Date().toISOString(), decision: "deny", reason: `Still waiting for a human: ${evaluation.reason}`, approval_id: existing.id, approver: null, result: "not_sent", undo: null }),
            result: blocked("deny", `This call is still waiting for a human to approve it (request ${short(existing.id)}). ${this.how(existing.id)} Then try the same call again.`),
          };
        } else if (existing?.status === "rejected" && existing.decided_at !== null && Date.now() - existing.decided_at < this.timeoutMs) {
          return refuse("rejected", `A human said no (request ${short(existing.id)})`, existing.id, existing.decided_by);
        } else {
          const row = this.opts.broker.open(request);
          return {
            action: "respond",
            entry: store.append({ ...base, ts: new Date().toISOString(), decision: "deny", reason: `Held for a human: ${evaluation.reason}`, approval_id: row.id, approver: null, result: "not_sent", undo: null }),
            result: blocked("deny", `permit-slip held this call for a human: ${evaluation.reason}. Ask the user to approve request ${short(row.id)}. ${this.how(row.id)} Then try the exact same call again within ${this.slip.approval_timeout}.`),
          };
        }
      } else {
        const row = this.opts.broker.open(request);
        ctx.onWaiting?.(`Waiting for a human to approve ${ctx.tool} (request ${short(row.id)})`);
        let lastTick = Date.now();
        const outcome = await this.opts.broker.wait(row.id, ctx.signal, (msLeft) => {
          if (Date.now() - lastTick >= 10_000) {
            lastTick = Date.now();
            ctx.onWaiting?.(`Still waiting for a human to approve ${ctx.tool}, ${Math.ceil(msLeft / 1000)}s left`);
          }
        });
        if (outcome.status === "rejected") return refuse("rejected", `A human said no (request ${short(row.id)})`, row.id, outcome.by);
        if (outcome.status === "timeout") return refuse("timeout", `No one answered within ${this.slip.approval_timeout}, so the answer is no (request ${short(row.id)})`, row.id, null);
        if (outcome.status === "cancelled") return refuse("timeout", `The call was cancelled while it waited for a human (request ${short(row.id)})`, row.id, null);
        decision = "approved";
        approvalId = row.id;
        approver = outcome.by;
      }
    }

    // Reserve spending before forwarding, in the same tick as the last check,
    // so two calls at once can't both squeeze under a limit.
    const price = decision === "allow" ? this.recheck(evaluation, ctx) : evaluation.price;
    if (price === "over") {
      return refuse("deny", "The budget was used up by another call a moment ago", null, null);
    }
    if (price) for (const b of price.budgets) store.reserve(this.budgetKey(b.id), price.currency, price.amount, this.session, callId);

    return {
      action: "forward",
      complete: (outcome) => {
        let result: "ok" | "error" = "ok";
        let undo: UndoPlan | false | null = null;
        let reason = decision === "approved" ? `Approved by ${approver ?? "a human"}: ${evaluation.reason}` : evaluation.reason;
        if ("error" in outcome) {
          // The server refused the request itself, so nothing ran.
          result = "error";
          store.settle(callId, "released");
        } else {
          // A tool-level error may still have done something, so the spend stays counted.
          result = outcome.result.isError ? "error" : "ok";
          store.settle(callId, "spent");
          if (!outcome.result.isError) {
            try {
              undo = buildUndo(evaluation.rule, ctx.args, resultData(outcome.result));
            } catch (err) {
              reason += `; undo plan could not be built: ${(err as Error).message}`;
            }
          } else if (evaluation.rule?.undo === false) {
            undo = false;
          }
        }
        if (undo === null && evaluation.rule?.undo === false) undo = false;
        return store.append({ ...base, price: price || null, ts: new Date().toISOString(), decision, reason, approval_id: approvalId, approver, result, undo: undo === null ? null : undo === false ? false : this.redact(undo) as UndoPlan });
      },
    };
  }

  private evaluate(tool: string, args: unknown): Evaluation {
    const { store } = this.opts;
    return evaluate(this.slip, tool, args, {
      spent: (budget) => store.spentSince(this.budgetKey(budget.id), windowStart(budget), this.session),
    });
  }

  /** An allowed call is re-checked right before its spend is reserved. */
  private recheck(evaluation: Evaluation, ctx: CallContext): PriceRecord | null | "over" {
    if (!evaluation.price) return null;
    const again = this.evaluate(ctx.tool, ctx.args);
    return again.kind === "allow" ? again.price : "over";
  }

  /** Budgets are kept per slip name, so two slips sharing one database don't share money. */
  private budgetKey(id: string): string {
    return `${this.slip.name}/${id}`;
  }

  private how(id: string): string {
    return this.opts.howToApprove?.(id) ?? `They can run: permit-slip approve ${short(id)}`;
  }
}

export function short(id: string): string {
  return id.slice(0, 8);
}

function blocked(decision: Decision, reason: string): CallResultLike {
  const lead =
    decision === "rejected" ? "permit-slip: a human rejected this call." : decision === "timeout" ? "permit-slip: this call was not approved in time." : "permit-slip blocked this call.";
  return {
    content: [{ type: "text", text: reason.startsWith("permit-slip") ? reason : `${lead} ${reason}` }],
    isError: true,
  };
}
