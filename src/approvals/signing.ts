import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook signatures, in the style many payment providers use:
 *   X-Permit-Slip-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">
 * The timestamp stops an old answer being replayed later.
 */
export const SIGNATURE_HEADER = "x-permit-slip-signature";
const TOLERANCE_S = 300;

export function sign(body: string, secret: string, nowS = Math.floor(Date.now() / 1000)): string {
  const mac = createHmac("sha256", secret).update(`${nowS}.${body}`).digest("hex");
  return `t=${nowS},v1=${mac}`;
}

export function verifySignature(body: string, header: string | null | undefined, secret: string, nowS = Math.floor(Date.now() / 1000)): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(nowS - t) > TOLERANCE_S) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${body}`).digest("hex"), "hex");
  let given: Buffer;
  try {
    given = Buffer.from(String(parts.v1 ?? ""), "hex");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}
