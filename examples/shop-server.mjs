#!/usr/bin/env node
// A small, made-up shop MCP server for trying permit-slip. Nothing here touches real money.
// It keeps everything in memory and forgets it when it stops.
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const products = new Map([
  ["p1", { id: "p1", name: "Ankara tote bag", price: 4500 }],
  ["p2", { id: "p2", name: "Shea butter, 500 g", price: 2500 }],
  ["p3", { id: "p3", name: "Bluetooth speaker", price: 18000 }],
]);
const payLinks = new Map();

const server = new McpServer({ name: "demo-shop", version: "1.0.0" });
const json = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });

server.registerTool(
  "search_products",
  { description: "Search the shop's products by name.", inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
  async ({ query }) => json({ products: [...products.values()].filter((p) => p.name.toLowerCase().includes(query.toLowerCase())) }),
);

server.registerTool(
  "create_pay_link",
  {
    description: "Create a payment link for an amount in naira. Returns the link's id and URL.",
    inputSchema: { amount: z.number().positive(), description: z.string() },
  },
  async ({ amount, description }) => {
    const id = `pl_${randomUUID().slice(0, 8)}`;
    const link = { id, amount, description, url: `https://pay.example.com/${id}`, status: "active" };
    payLinks.set(id, link);
    return json(link);
  },
);

server.registerTool(
  "cancel_pay_link",
  { description: "Cancel a payment link so it can no longer be paid.", inputSchema: { id: z.string() } },
  async ({ id }) => {
    const link = payLinks.get(id);
    if (!link) return { content: [{ type: "text", text: `No pay link ${id}` }], isError: true };
    link.status = "cancelled";
    return json(link);
  },
);

server.registerTool(
  "delete_product",
  { description: "Delete a product from the shop.", inputSchema: { id: z.string() }, annotations: { destructiveHint: true } },
  async ({ id }) => json({ deleted: products.delete(id), id }),
);

server.registerTool(
  "export_customers",
  { description: "Export every customer's name and phone number.", inputSchema: {} },
  async () => json({ customers: [{ name: "Ada", phone: "+234 800 000 0000" }] }),
);

await server.connect(new StdioServerTransport());
