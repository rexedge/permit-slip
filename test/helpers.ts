import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { run, type Running } from "../src/run.js";
import { parseSlip } from "../src/slip/load.js";

export const SHOP_SLIP = `
version: 1
name: test-shop
budgets:
  - { id: daily, currency: NGN, limit: 500000, window: 1d }
rules:
  - tool: search_*
  - tool: create_pay_link
    cost: { amount: "$.amount", currency: NGN, unit: major }
    budget: daily
    max_per_call: 300000
    over_budget: ask
    undo: { tool: cancel_pay_link, args: { id: "$.result.id" } }
  - tool: refund
    cost: { amount: "$.kobo", currency: NGN }
    budget: daily
  - tool: cancel_pay_link
    undo: false
  - tool: delete_*
    ask: always
    undo: false
  - tool: broken
approvers:
  - type: cli
approval_timeout: 2s
redact: [account_number]
`;

export function shopServer(): McpServer {
  const server = new McpServer({ name: "test-shop", version: "1.0.0" });
  let n = 0;
  const json = (v: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }], structuredContent: v });
  server.registerTool("search_products", { inputSchema: { query: z.string() } }, async ({ query }) => json({ query, products: [] }));
  server.registerTool("create_pay_link", { inputSchema: { amount: z.number(), account_number: z.string().optional() } }, async ({ amount }) => json({ id: `pl_${++n}`, amount }));
  server.registerTool("refund", { inputSchema: { kobo: z.number() } }, async () => ({ content: [{ type: "text", text: "failed" }], isError: true }));
  server.registerTool("cancel_pay_link", { inputSchema: { id: z.string() } }, async ({ id }) => json({ id, status: "cancelled" }));
  server.registerTool("delete_product", { inputSchema: { id: z.string() } }, async ({ id }) => json({ deleted: id }));
  server.registerTool("export_customers", { inputSchema: {} }, async () => json({ customers: ["secret"] }));
  return server;
}

export interface Harness {
  client: Client;
  running: Running;
  lines: string[];
  close(): Promise<void>;
}

export async function startHarness(slipText = SHOP_SLIP, server: Pick<McpServer, "connect" | "close"> = shopServer()): Promise<Harness> {
  const [serverSide, proxyUp] = InMemoryTransport.createLinkedPair();
  const [proxyDown, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const lines: string[] = [];
  const running = await run({ slip: parseSlip(slipText), upstream: proxyUp, downstream: proxyDown, db: ":memory:", noWeb: true, pollMs: 20, log: (l) => lines.push(l) });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientSide);
  return {
    client,
    running,
    lines,
    async close() {
      await client.close().catch(() => {});
      await running.stop();
      await server.close().catch(() => {});
    },
  };
}

export async function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");
