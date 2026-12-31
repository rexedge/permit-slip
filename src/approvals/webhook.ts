import type { ApprovalRow, Store } from "../core/store.js";
import type { Notifier } from "./broker.js";
import { SIGNATURE_HEADER, sign, verifySignature } from "./signing.js";

export interface DecisionMessage {
  id: string;
  decision: "approve" | "reject";
  by?: string;
}

export function parseDecision(body: string): DecisionMessage | null {
  try {
    const v = JSON.parse(body) as Partial<DecisionMessage>;
    if (typeof v.id !== "string" || (v.decision !== "approve" && v.decision !== "reject")) return null;
    return { id: v.id, decision: v.decision, by: typeof v.by === "string" ? v.by.slice(0, 120) : undefined };
  } catch {
    return null;
  }
}

/** Apply a signed decision (from a webhook's reply or a later callback). Returns why it was refused, if it was. */
export function applySignedDecision(store: Store, body: string, signature: string | null | undefined, secret: string, channel: string): string | null {
  if (!verifySignature(body, signature, secret)) return "bad or missing signature";
  const d = parseDecision(body);
  if (!d) return "body must be {\"id\": \"...\", \"decision\": \"approve\" | \"reject\"}";
  const res = store.decideApproval(d.id, d.decision === "approve" ? "approved" : "rejected", d.by ? `${channel}:${d.by}` : channel);
  return res.ok ? null : res.why;
}

/**
 * Posts each approval request, signed, to a URL. The receiver can answer in
 * the response body (signed the same way), or later by posting a signed
 * decision to the local server's /hooks/decision.
 */
export class WebhookNotifier implements Notifier {
  readonly name: string;

  constructor(
    private readonly url: string,
    private readonly secret: string,
    private readonly store: Store,
    private readonly opts: { callbackUrl?: string; log?: (line: string) => void } = {},
  ) {
    this.name = `webhook ${new URL(url).host}`;
  }

  async notify(a: ApprovalRow): Promise<void> {
    const body = JSON.stringify({
      type: "permit-slip.approval.requested",
      approval: {
        id: a.id,
        tool: a.tool,
        args: a.args,
        price: a.price,
        reason: a.reason,
        note: a.note,
        created_at: new Date(a.created_at).toISOString(),
        expires_at: new Date(a.expires_at).toISOString(),
      },
      answer: {
        how: "Reply to this request, or POST to callback_url, with a JSON body {\"id\", \"decision\": \"approve\"|\"reject\", \"by\"} signed in the same X-Permit-Slip-Signature header.",
        callback_url: this.opts.callbackUrl ?? null,
      },
    });
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", [SIGNATURE_HEADER]: sign(body, this.secret), "user-agent": "permit-slip" },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status !== 202) throw new Error(`webhook answered ${res.status}`);
    const text = await res.text();
    if (!text.trim()) return;
    const sig = res.headers.get(SIGNATURE_HEADER);
    if (!sig) return; // An unsigned reply is only an acknowledgement.
    const refused = applySignedDecision(this.store, text, sig, this.secret, this.name);
    if (refused) this.opts.log?.(`permit-slip: ignored the answer from ${this.name}: ${refused}`);
  }
}
