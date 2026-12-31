#!/usr/bin/env node
// A scripted "agent" that drives the demo shop through permit-slip, so you can
// watch each rule work. There is no AI model here: the calls are fixed, which
// makes it easy to see what permit-slip does with each one.
//
//   pnpm build && pnpm demo
//
// When a call is held, open the approval page that permit-slip prints (it also
// tries to open it for you), or in a second terminal run:
//   node dist/cli.js pending --db examples/.demo/permit-slip.db
//   node dist/cli.js approve <id> --db examples/.demo/permit-slip.db
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const db = join(root, "examples", ".demo", "permit-slip.db");
if (!existsSync(cli)) {
  console.error("Build first: pnpm build");
  process.exit(1);
}
for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });

const noOpen = process.argv.includes("--no-open");
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cli, "--slip", join(root, "examples", "shop.slip.yaml"), "--db", db, ...(noOpen ? [] : ["--open"]), "--", process.execPath, join(root, "examples", "shop-server.mjs")],
  stderr: "inherit",
});
const client = new Client({ name: "permit-slip-demo-agent", version: "1.0.0" });
await client.connect(transport);

const say = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const show = (r) => console.log(r.isError ? `  \x1b[31m✗ ${r.content?.[0]?.text}\x1b[0m` : `  \x1b[32m✓ ${r.content?.[0]?.text}\x1b[0m`);
const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 6 * 60_000, resetTimeoutOnProgress: true, onprogress: () => {} });

say("1. The agent asks which tools it has");
const { tools } = await client.listTools();
console.log(`  ${tools.map((t) => t.name).join(", ")}`);
console.log("  (export_customers is hidden: the slip never allows it)");

say("2. Search the shop: allowed");
show(await call("search_products", { query: "a" }));

say("3. Create a NGN 2,000 pay link: inside the NGN 3,000 per-call limit and the NGN 5,000 daily budget");
show(await call("create_pay_link", { amount: 2000, description: "Shea butter" }));

say("4. Create a NGN 8,000 pay link: over the limit, so it waits for a human (5 minutes, then no)");
console.log("  Approve or reject it on the approval page, or with: node dist/cli.js approve <id> --db examples/.demo/permit-slip.db");
show(await call("create_pay_link", { amount: 8000, description: "Bluetooth speaker deposit" }));

say("5. Delete a product: the slip asks a human every time");
show(await call("delete_product", { id: "p3" }));

say("6. Try the hidden tool anyway: blocked");
show(await call("export_customers", {}));

await client.close();
say("Done. See what was recorded:");
console.log(`  node dist/cli.js log --db examples/.demo/permit-slip.db`);
console.log(`  node dist/cli.js verify --db examples/.demo/permit-slip.db`);
