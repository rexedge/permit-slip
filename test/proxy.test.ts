import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SHOP_SLIP, startHarness, text, waitFor, type Harness } from "./helpers.js";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const pending = (x: Harness) => x.running.store.pendingApprovals();

describe("permit-slip proxy", () => {
  it("hides tools the slip never allows", async () => {
    h = await startHarness();
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["cancel_pay_link", "create_pay_link", "delete_product", "refund", "search_products"]);
  });

  it("passes allowed calls through and logs them", async () => {
    h = await startHarness();
    const r = await h.client.callTool({ name: "search_products", arguments: { query: "bag" } });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('"query":"bag"');
    const [e] = h.running.store.entries();
    expect(e).toMatchObject({ tool: "search_products", decision: "allow", result: "ok", client: "test-client 1.0.0" });
  });

  it("blocks a hidden tool called anyway, without reaching the server", async () => {
    h = await startHarness();
    const r = await h.client.callTool({ name: "export_customers", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/does not allow export_customers/);
    expect(text(r)).not.toContain("secret");
    expect(h.running.store.entries()[0]).toMatchObject({ decision: "deny", result: "not_sent" });
  });

  it("counts spending against the daily budget and records the undo plan", async () => {
    h = await startHarness();
    const r = await h.client.callTool({ name: "create_pay_link", arguments: { amount: 2500, account_number: "0123456789" } });
    expect(r.isError).toBeFalsy();
    const e = h.running.store.entries()[0]!;
    expect(e.price).toMatchObject({ amount: 250000, currency: "NGN" });
    expect(e.undo).toEqual({ tool: "cancel_pay_link", args: { id: "pl_1" } });
    expect(e.args).toEqual({ amount: 2500, account_number: "[redacted]" });
    expect(h.running.store.spentSince("test-shop/daily", 0, h.running.guard.session)).toBe(250000);

    // A second NGN 2,500 is still inside NGN 5,000. A third goes over, so it is held.
    expect((await h.client.callTool({ name: "create_pay_link", arguments: { amount: 2500 } })).isError).toBeFalsy();
    const third = h.client.callTool({ name: "create_pay_link", arguments: { amount: 1 } });
    const a = await waitFor(() => pending(h!)[0]);
    expect(a.reason).toMatch(/₦0.00 of ₦5,000.00 left/);
    h.running.store.decideApproval(a.id, "rejected", "cli");
    const r3 = await third;
    expect(r3.isError).toBe(true);
    expect(text(r3)).toMatch(/a human rejected this call/);
  });

  it("holds an over-limit call until a human approves it, then lets exactly that call through", async () => {
    h = await startHarness();
    const call = h.client.callTool({ name: "create_pay_link", arguments: { amount: 8000 } });
    const a = await waitFor(() => pending(h!)[0]);
    expect(a.tool).toBe("create_pay_link");
    expect(a.price?.amount).toBe(800000);
    expect(h.running.store.decideApproval(a.id, "approved", "cli:paul")).toEqual({ ok: true });
    const r = await call;
    expect(r.isError).toBeFalsy();
    expect(h.running.store.getApproval(a.id)?.status).toBe("used");
    expect(h.running.store.entries()[0]).toMatchObject({ decision: "approved", approver: "cli:paul", approval_id: a.id, result: "ok" });
    // The approved spend still counts.
    expect(h.running.store.spentSince("test-shop/daily", 0, h.running.guard.session)).toBe(800000);
  });

  it("treats no answer as no", async () => {
    h = await startHarness(SHOP_SLIP.replace("approval_timeout: 2s", "approval_timeout: 1s"));
    const r = await h.client.callTool({ name: "delete_product", arguments: { id: "p1" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/No one answered within 1s/);
    expect(h.running.store.entries()[0]).toMatchObject({ decision: "timeout", result: "not_sent" });
  });

  it("releases the reservation when the server refuses the request itself", async () => {
    const low = new Server({ name: "low", version: "1" }, { capabilities: { tools: {} } });
    low.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "pay", inputSchema: { type: "object" } }] }));
    low.setRequestHandler(CallToolRequestSchema, async () => {
      throw new McpError(ErrorCode.InvalidParams, "the bank is closed");
    });
    h = await startHarness(
      "version: 1\nname: low\nbudgets: [{ id: d, currency: NGN, limit: 1000, window: 1d }]\nrules: [{ tool: pay, cost: { amount: '$.kobo', currency: NGN }, budget: d }]\n",
      low,
    );
    await expect(h.client.callTool({ name: "pay", arguments: { kobo: 600 } })).rejects.toThrow(/bank is closed/);
    expect(h.running.store.entries()[0]).toMatchObject({ decision: "allow", result: "error" });
    expect(h.running.store.spentSince("low/d", 0, h.running.guard.session)).toBe(0);
  });

  it("keeps counting a tool-level error, since something may have happened", async () => {
    h = await startHarness();
    const r = await h.client.callTool({ name: "refund", arguments: { kobo: 1000 } });
    expect(r.isError).toBe(true);
    expect(h.running.store.entries()[0]).toMatchObject({ decision: "allow", result: "error" });
    expect(h.running.store.spentSince("test-shop/daily", 0, h.running.guard.session)).toBe(1000);
  });

  it("supports retry mode: answer at once, let the same call through after a yes", async () => {
    h = await startHarness(SHOP_SLIP.replace("approval_timeout: 2s", "approval_timeout: 2s\napproval_mode: retry"));
    const first = await h.client.callTool({ name: "delete_product", arguments: { id: "p1" } });
    expect(first.isError).toBe(true);
    expect(text(first)).toMatch(/held this call for a human.*permit-slip approve [0-9a-f]{8}.*try the exact same call again/);
    const a = pending(h)[0]!;

    const again = await h.client.callTool({ name: "delete_product", arguments: { id: "p1" } });
    expect(text(again)).toMatch(/still waiting/);
    expect(pending(h)).toHaveLength(1);

    // A different call doesn't ride on this approval.
    h.running.store.decideApproval(a.id, "approved", "cli");
    const other = await h.client.callTool({ name: "delete_product", arguments: { id: "p2" } });
    expect(text(other)).toMatch(/held this call/);

    const ok = await h.client.callTool({ name: "delete_product", arguments: { id: "p1" } });
    expect(ok.isError).toBeFalsy();
    const once = await h.client.callTool({ name: "delete_product", arguments: { id: "p1" } });
    expect(text(once)).toMatch(/held this call/);
  });

  it("cancels the approval when the client gives up", async () => {
    h = await startHarness(SHOP_SLIP.replace("approval_timeout: 2s", "approval_timeout: 30s"));
    const controller = new AbortController();
    const call = h.client.callTool({ name: "delete_product", arguments: { id: "p1" } }, undefined, { signal: controller.signal }).catch((e: Error) => e);
    const a = await waitFor(() => pending(h!)[0]);
    controller.abort();
    expect(await call).toBeInstanceOf(Error);
    await waitFor(() => (h!.running.store.getApproval(a.id)?.status === "cancelled" ? true : undefined));
  });

  it("sends progress while a call waits, when the client asks for it", async () => {
    h = await startHarness();
    const seen: unknown[] = [];
    const call = h.client.callTool({ name: "delete_product", arguments: { id: "p1" } }, undefined, { onprogress: (p) => seen.push(p) });
    const a = await waitFor(() => pending(h!)[0]);
    await waitFor(() => (seen.length ? true : undefined));
    h.running.store.decideApproval(a.id, "approved", "cli");
    expect((await call).isError).toBeFalsy();
    expect(seen[0]).toMatchObject({ message: expect.stringMatching(/Waiting for a human/) });
  });

  it("passes everything else through untouched", async () => {
    const server = new McpServer({ name: "s", version: "1" });
    server.registerPrompt("greet", { argsSchema: { name: z.string() } }, ({ name }) => ({ messages: [{ role: "user", content: { type: "text", text: `Hi ${name}` } }] }));
    server.registerResource("readme", "file:///readme", {}, async () => ({ contents: [{ uri: "file:///readme", text: "hello" }] }));
    h = await startHarness("version: 1\nname: x\n", server);
    expect((await h.client.getPrompt({ name: "greet", arguments: { name: "Paul" } })).messages[0]?.content).toEqual({ type: "text", text: "Hi Paul" });
    expect((await h.client.readResource({ uri: "file:///readme" })).contents[0]).toMatchObject({ text: "hello" });
    expect(h.running.store.entries()).toHaveLength(0);
  });

  it("keeps the log verifiable across a busy session", async () => {
    h = await startHarness();
    await Promise.all([1, 2, 3, 4].map((n) => h!.client.callTool({ name: "search_products", arguments: { query: String(n) } })));
    await h.client.callTool({ name: "export_customers", arguments: {} });
    expect(h.running.store.verify()).toMatchObject({ ok: true, count: 5 });
  });

  it("never lets parallel calls squeeze past a budget", async () => {
    h = await startHarness(SHOP_SLIP.replace("over_budget: ask", "over_budget: deny"));
    const results = await Promise.all([1, 2, 3].map(() => h!.client.callTool({ name: "create_pay_link", arguments: { amount: 2000 } })));
    expect(results.filter((r) => !r.isError)).toHaveLength(2);
    expect(h.running.store.spentSince("test-shop/daily", 0, h.running.guard.session)).toBe(400000);
  });
});
