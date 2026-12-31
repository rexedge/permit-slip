/** Money helpers. Everything is integer minor units; floats never touch a total. */

export function minorDigits(currency: string): number {
  try {
    const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
    return digits ?? 2;
  } catch {
    throw new Error(`Unknown currency "${currency}"`);
  }
}

/**
 * Turn an amount read from a tool call into integer minor units.
 * Throws on anything that is not a plain non-negative number with no more
 * decimals than the currency allows, so pricing fails closed.
 */
export function toMinor(value: unknown, currency: string, unit: "major" | "minor"): number {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Amount is not a finite number");
    text = String(value);
  } else if (typeof value === "string") {
    text = value.trim();
  } else if (typeof value === "bigint") {
    text = value.toString();
  } else {
    throw new Error(`Amount must be a number, found ${value === null ? "null" : typeof value}`);
  }
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new Error(`Amount "${text}" is not a plain non-negative number`);
  const whole = m[1]!;
  const frac = m[2] ?? "";
  const digits = unit === "major" ? minorDigits(currency) : 0;
  const trimmed = frac.replace(/0+$/, "");
  if (trimmed.length > digits) {
    throw new Error(`Amount "${text}" has more decimal places than ${currency} ${unit} units allow`);
  }
  const minor = BigInt(whole + trimmed.padEnd(digits, "0"));
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Amount "${text}" is too large`);
  return Number(minor);
}

export function formatMinor(amount: bigint | number, currency: string): string {
  const digits = minorDigits(currency);
  const n = BigInt(amount);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const s = abs.toString().padStart(digits + 1, "0");
  const whole = s.slice(0, s.length - digits) || "0";
  const frac = digits ? s.slice(s.length - digits) : "";
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const symbol = currencySymbol(currency);
  return `${neg ? "-" : ""}${symbol}${grouped}${frac ? "." + frac : ""}`;
}

function currencySymbol(currency: string): string {
  try {
    const parts = new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).formatToParts(0);
    return parts.find((p) => p.type === "currency")?.value ?? `${currency} `;
  } catch {
    return `${currency} `;
  }
}
