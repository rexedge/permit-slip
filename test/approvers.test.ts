import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalBroker } from "../src/approvals/broker.js";
import { SIGNATURE_HEADER, sign, verifySignature } from "../src/approvals/signing.js";
import { ApprovalWebServer } from "../src/approvals/web.js";
import { WebhookNotifier } from "../src/approvals/webhook.js";
import { Store } from "../src/core/store.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function openOne(store: Store, broker = new ApprovalBroker(store, { pollMs: 10 })) {
  return broker.open({ session: "s", tool: "pay", args: { amount: 1 }, argsHash: "h", price: null, reason: "test", note: null, timeoutMs: 10_000 });
}

async function startWeb(store: Store, secret?: string) {
  const web = new ApprovalWebServer({ host: "127.0.0.1", port: 0, store, webhookSecret: secret });
  await web.start();
  cleanups.push(() => web.stop());
  const base = web.url.split("/#")[0]!;
  return { web, base };
}

describe("approval web page", () => {
  it("serves the page and needs the token for the API", async () => {
    const store = new Store(":memory:");
    const { web, base } = await startWeb(store);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("permit-slip");
    expect((await fetch(`${base}/api/pending`)).status).toBe(401);
    expect((await fetch(`${base}/api/pending`, { headers: { "x-permit-slip-token": "wrong" } })).status).toBe(401);
    const ok = await fetch(`${base}/api/pending`, { headers: { "x-permit-slip-token": web.token } });
    expect(ok.status).toBe(200);
  });

  it("approves a pending call", async () => {
    const store = new Store(":memory:");
    const { web, base } = await startWeb(store);
    const a = openOne(store);
    const list = (await (await fetch(`${base}/api/pending`, { headers: { "x-permit-slip-token": web.token } })).json()) as { pending: { id: string }[] };
    expect(list.pending.map((p) => p.id)).toEqual([a.id]);
    const res = await fetch(`${base}/api/approvals/${a.id}/approve`, { method: "POST", headers: { "x-permit-slip-token": web.token } });
    expect(res.status).toBe(200);
    expect(store.getApproval(a.id)).toMatchObject({ status: "approved", decided_by: "web page" });
    const again = await fetch(`${base}/api/approvals/${a.id}/reject`, { method: "POST", headers: { "x-permit-slip-token": web.token } });
    expect(again.status).toBe(409);
  });

  it("refuses requests for another host name (DNS rebinding)", async () => {
    const store = new Store(":memory:");
    const { web, base } = await startWeb(store);
    const port = new URL(base).port;
    const res = await new Promise<number>((resolve, reject) => {
      import("node:http").then(({ request }) => {
        const req = request({ host: "127.0.0.1", port, path: "/api/pending", headers: { host: `evil.example:${port}`, "x-permit-slip-token": web.token } }, (r) => resolve(r.statusCode ?? 0));
        req.on("error", reject);
        req.end();
      });
    });
    expect(res).toBe(403);
  });

  it("accepts a signed decision at /hooks/decision", async () => {
    const store = new Store(":memory:");
    const { base } = await startWeb(store, "s3cret");
    const a = openOne(store);
    const body = JSON.stringify({ id: a.id, decision: "reject", by: "whatsapp:+234" });
    const bad = await fetch(`${base}/hooks/decision`, { method: "POST", body, headers: { [SIGNATURE_HEADER]: sign(body, "nope") } });
    expect(bad.status).toBe(400);
    const good = await fetch(`${base}/hooks/decision`, { method: "POST", body, headers: { [SIGNATURE_HEADER]: sign(body, "s3cret") } });
    expect(good.status).toBe(200);
    expect(store.getApproval(a.id)).toMatchObject({ status: "rejected", decided_by: "webhook:whatsapp:+234" });
  });
});

describe("webhook approver", () => {
  async function receiver(handler: (body: string, sig: string | undefined) => { status: number; body?: string; sign?: boolean }) {
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const out = handler(Buffer.concat(chunks).toString(), req.headers[SIGNATURE_HEADER] as string | undefined);
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (out.sign && out.body) headers[SIGNATURE_HEADER] = sign(out.body, "hook-secret");
        res.writeHead(out.status, headers);
        res.end(out.body ?? "");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/approve`;
  }

  it("sends a signed request and takes a signed answer from the reply", async () => {
    const store = new Store(":memory:");
    let received: { approval: { id: string; tool: string } } | undefined;
    const url = await receiver((body, sig) => {
      expect(verifySignature(body, sig, "hook-secret")).toBe(true);
      received = JSON.parse(body);
      return { status: 200, body: JSON.stringify({ id: received!.approval.id, decision: "approve", by: "phone" }), sign: true };
    });
    const broker = new ApprovalBroker(store, { pollMs: 10 });
    broker.addNotifier(new WebhookNotifier(url, "hook-secret", store));
    const a = openOne(store, broker);
    const outcome = await broker.wait(a.id);
    expect(received?.approval.tool).toBe("pay");
    expect(outcome).toMatchObject({ status: "approved", by: "webhook 127.0.0.1:" + new URL(url).port + ":phone" });
  });

  it("ignores an unsigned answer", async () => {
    const store = new Store(":memory:");
    const url = await receiver(() => ({ status: 200, body: JSON.stringify({ id: "x", decision: "approve" }), sign: false }));
    const broker = new ApprovalBroker(store, { pollMs: 10 });
    broker.addNotifier(new WebhookNotifier(url, "hook-secret", store));
    const a = openOne(store, broker);
    await new Promise((r) => setTimeout(r, 200));
    expect(store.getApproval(a.id)?.status).toBe("pending");
  });
});
