/**
 * A deliberately tiny JSON path reader: "$", "$.a.b", "$.items[0].price".
 * No wildcards, filters or recursion, so a slip can't hide surprises in a path.
 */
export function readPath(root: unknown, path: string): { found: boolean; value: unknown } {
  if (!path.startsWith("$")) return { found: false, value: undefined };
  const tokens = [...path.slice(1).matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+)\]/g)];
  const consumed = tokens.map((t) => t[0]).join("");
  if (consumed !== path.slice(1)) return { found: false, value: undefined };
  let cur: unknown = root;
  for (const t of tokens) {
    if (cur === null || typeof cur !== "object") return { found: false, value: undefined };
    if (t[1] !== undefined) {
      if (Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, t[1])) return { found: false, value: undefined };
      cur = (cur as Record<string, unknown>)[t[1]];
    } else {
      const i = Number(t[2]);
      if (!Array.isArray(cur) || i >= cur.length) return { found: false, value: undefined };
      cur = cur[i];
    }
  }
  return { found: true, value: cur };
}

export function isPath(value: unknown): value is string {
  return typeof value === "string" && /^\$(\.|\[|$)/.test(value);
}
