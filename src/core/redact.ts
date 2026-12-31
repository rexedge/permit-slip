/**
 * Redaction for what goes into the log and onto approval screens.
 * Keys named in the slip, plus common secret-looking keys, are replaced at any depth.
 * Values that look like card numbers or bearer tokens are masked wherever they appear.
 */

export const REDACTED = "[redacted]";

const ALWAYS = [
  "password",
  "passwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "access_token",
  "refresh_token",
  "authorization",
  "card_number",
  "cardnumber",
  "cvv",
  "cvc",
  "pin",
  "otp",
  "private_key",
];

function normalise(key: string): string {
  return key.toLowerCase().replace(/[-\s]/g, "_");
}

const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const KEYLIKE = /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}\b/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function maskString(s: string): string {
  return s
    .replace(CARD, (m) => {
      const digits = m.replace(/\D/g, "");
      return digits.length >= 13 && luhn(digits) ? REDACTED : m;
    })
    .replace(BEARER, (_m, p1: string) => `${p1}${REDACTED}`)
    .replace(KEYLIKE, REDACTED);
}

export function makeRedactor(extraKeys: string[] = []): (value: unknown) => unknown {
  const keys = new Set([...ALWAYS, ...extraKeys].map(normalise));
  const walk = (value: unknown, depth: number): unknown => {
    if (depth > 64) return REDACTED;
    if (typeof value === "string") return maskString(value);
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = keys.has(normalise(k)) ? REDACTED : walk(v, depth + 1);
      }
      return out;
    }
    return value;
  };
  return (value) => walk(value, 0);
}
