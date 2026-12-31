import { randomUUID } from "node:crypto";
import type { ApprovalRow, PriceRecord, Store } from "../core/store.js";

export interface ApprovalRequest {
  session: string;
  tool: string;
  /** Redacted arguments, safe to show and store. */
  args: unknown;
  argsHash: string;
  price: PriceRecord | null;
  reason: string;
  note: string | null;
  timeoutMs: number;
}

export type ApprovalOutcome =
  | { status: "approved"; id: string; by: string }
  | { status: "rejected"; id: string; by: string }
  | { status: "timeout"; id: string }
  | { status: "cancelled"; id: string };

/** Something that tells a human a request is waiting: a web page, a webhook, a line on stderr. */
export interface Notifier {
  name: string;
  notify(approval: ApprovalRow): void | Promise<void>;
}

/**
 * Approvals live in SQLite, so every channel (web page, webhook, CLI in another
 * terminal) answers the same row. The broker writes the request, tells the
 * notifiers, and polls the row until someone answers or time runs out.
 */
export class ApprovalBroker {
  private notifiers: Notifier[] = [];

  constructor(
    private readonly store: Store,
    private readonly opts: { pollMs?: number; log?: (line: string) => void } = {},
  ) {}

  addNotifier(n: Notifier): void {
    this.notifiers.push(n);
  }

  open(req: ApprovalRequest, now = Date.now()): ApprovalRow {
    const id = randomUUID();
    this.store.createApproval({
      id,
      created_at: now,
      expires_at: now + req.timeoutMs,
      session: req.session,
      tool: req.tool,
      args: req.args,
      args_hash: req.argsHash,
      price: req.price,
      reason: req.reason,
      note: req.note,
    });
    const row = this.store.getApproval(id)!;
    for (const n of this.notifiers) {
      Promise.resolve()
        .then(() => n.notify(row))
        .catch((err: Error) => this.opts.log?.(`permit-slip: could not notify ${n.name} about approval ${id}: ${err.message}`));
    }
    return row;
  }

  wait(id: string, signal?: AbortSignal, onTick?: (msLeft: number) => void): Promise<ApprovalOutcome> {
    const pollMs = this.opts.pollMs ?? 250;
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const finish = (o: ApprovalOutcome) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(o);
      };
      const onAbort = () => {
        this.store.closeApproval(id, "cancelled");
        finish({ status: "cancelled", id });
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });

      const check = () => {
        let row: ApprovalRow | undefined;
        try {
          row = this.store.getApproval(id);
        } catch (err) {
          // Can't read the answer: fail closed.
          this.opts.log?.(`permit-slip: could not read approval ${id}: ${(err as Error).message}`);
          this.store.closeApproval(id, "expired");
          return finish({ status: "timeout", id });
        }
        const now = Date.now();
        if (!row) return finish({ status: "timeout", id });
        if (row.status === "approved") {
          // One yes covers one call.
          return this.store.useApproval(id) ? finish({ status: "approved", id, by: row.decided_by ?? "unknown" }) : finish({ status: "timeout", id });
        }
        if (row.status === "rejected") return finish({ status: "rejected", id, by: row.decided_by ?? "unknown" });
        if (row.status !== "pending" || now >= row.expires_at) {
          this.store.closeApproval(id, "expired");
          return finish({ status: "timeout", id });
        }
        onTick?.(row.expires_at - now);
        timer = setTimeout(check, pollMs);
      };
      check();
    });
  }
}
