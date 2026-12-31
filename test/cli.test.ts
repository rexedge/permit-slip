import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Store } from "../src/core/store.js";
import { waitFor } from "./helpers.js";

// These run the built CLI over real stdio, the way an MCP client would. Run `pnpm build` first.
const root = fileURLToPath(new URL("..", import.meta.url));
const cli = join(root, "dist", "cli.js");
const dir = mkdtempSync(join(tmpdir(), "permit-slip-"));
const db = join(dir, "test.db");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ps = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });

describe.skipIf(!existsSync(cli))("the built CLI", () => {
  it("checks a slip", () => {
    expect(ps("check", join(root, "examples", "shop.slip.yaml"))).toMatch(/is a valid slip[\s\S]*budget daily: ₦5,000.00 per 1d/);
  });

  it("wraps a real stdio server end to end", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "--slip", join(root, "examples", "shop.slip.yaml"), "--db", db, "--no-web", "--", process.execPath, join(root, "examples", "shop-server.mjs")],
      stderr: "pipe",
    });
    const client = new Client({ name: "cli-test", version: "1" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).not.toContain("export_customers");
      expect((await client.callTool({ name: "create_pay_link", arguments: { amount: 1500, description: "x" } })).isError).toBeFalsy();

      const held = client.callTool({ name: "delete_product", arguments: { id: "p1" } });
      const store = new Store(db);
      const a = await waitFor(() => store.pendingApprovals()[0], 5000);
      store.close();
      expect(ps("pending", "--db", db)).toContain(a.id.slice(0, 8));
      expect(ps("approve", a.id.slice(0, 8), "--db", db, "--as", "paul")).toMatch(/Approved delete_product/);
      expect((await held).isError).toBeFalsy();
    } finally {
      await client.close();
    }
    const log = ps("log", "--db", db);
    expect(log).toMatch(/create_pay_link ₦1,500.00 {2}allow/);
    expect(log).toMatch(/delete_product {2}approved by cli:paul/);
    expect(ps("verify", "--db", db)).toMatch(/The log is intact: 2 entries/);
    const lines = ps("log", "--db", db, "--json").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].undo).toMatchObject({ tool: "cancel_pay_link" });
  });
});
