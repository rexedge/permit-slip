import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { Slip } from "./schema.js";

export interface LoadedSlip {
  slip: Slip;
  /** sha256 of the exact file bytes, so the log proves which slip was in force. */
  hash: string;
  path?: string;
}

export class SlipError extends Error {
  constructor(message: string, readonly issues: string[] = []) {
    super(issues.length ? `${message}\n${issues.map((i) => `  - ${i}`).join("\n")}` : message);
    this.name = "SlipError";
  }
}

export function parseSlip(text: string, source = "slip"): LoadedSlip {
  let raw: unknown;
  try {
    raw = parseYaml(text, { prettyErrors: true, uniqueKeys: true });
  } catch (err) {
    throw new SlipError(`${source} is not valid YAML or JSON: ${(err as Error).message}`);
  }
  const result = Slip.safeParse(raw);
  if (!result.success) {
    throw new SlipError(`${source} does not match the slip format`, formatIssues(result.error));
  }
  return { slip: result.data, hash: createHash("sha256").update(text).digest("hex") };
}

export function loadSlip(path: string): LoadedSlip {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new SlipError(`Could not read slip file ${path}: ${(err as Error).message}`);
  }
  return { ...parseSlip(text, path), path };
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length ? issue.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("").replace(/^\./, "") : "(top level)";
    return `${where}: ${issue.message}`;
  });
}
