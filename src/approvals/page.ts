/** The local approval page. One file, no build step, no outside requests. */
export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>permit-slip approvals</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f6f4; --card:#fff; --text:#1d1d1b; --muted:#6b6b66; --line:#e2e2dc; --ok:#11734b; --no:#b3261e; --warn:#8a5a00; }
  @media (prefers-color-scheme: dark) { :root { --bg:#151514; --card:#1f1f1d; --text:#ecece8; --muted:#a3a39c; --line:#33332f; --ok:#4cc38a; --no:#ff8a80; --warn:#e7b04a; } }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  main { max-width: 760px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 32px 0 8px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
  .sub { color: var(--muted); margin: 0 0 20px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin: 0 0 12px; }
  .row { display:flex; gap:12px; align-items: baseline; flex-wrap: wrap; }
  .tool { font-weight: 650; font-size: 17px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .price { font-size: 22px; font-weight: 700; margin-left: auto; }
  .reason { margin: 6px 0 10px; }
  .meta { color: var(--muted); font-size: 13px; }
  pre { background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 10px; overflow:auto; font-size: 13px; margin: 8px 0; max-height: 260px; }
  .buttons { display:flex; gap: 10px; margin-top: 12px; }
  button { font: inherit; font-weight: 600; border-radius: 8px; padding: 9px 18px; cursor: pointer; border: 1px solid var(--line); background: var(--card); color: var(--text); }
  button.approve { background: var(--ok); border-color: var(--ok); color: #fff; }
  button.reject { color: var(--no); border-color: var(--no); }
  button:disabled { opacity: .5; cursor: default; }
  .empty { color: var(--muted); padding: 20px 0; }
  .warn { color: var(--warn); }
  table { width:100%; border-collapse: collapse; font-size: 13px; }
  td, th { text-align:left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; }
  .d-allow, .d-approved { color: var(--ok); } .d-deny, .d-rejected, .d-timeout { color: var(--no); }
  .error { color: var(--no); margin: 12px 0; }
</style>
</head>
<body>
<main>
  <h1>permit-slip</h1>
  <p class="sub">Calls waiting for your yes. Each yes covers that one call, once. No answer before the timer ends means no.</p>
  <div id="error" class="error" hidden></div>
  <div id="pending"><p class="empty">Loading…</p></div>
  <h2>Recent actions</h2>
  <div id="log"></div>
</main>
<script>
(() => {
  const token = new URLSearchParams(location.hash.slice(1)).get("t") || sessionStorage.getItem("permit-slip-token");
  if (token) { sessionStorage.setItem("permit-slip-token", token); history.replaceState(null, "", location.pathname); }
  const $ = (id) => document.getElementById(id);
  const showError = (msg) => { const e = $("error"); e.textContent = msg; e.hidden = !msg; };
  if (!token) { showError("This page needs the link permit-slip printed when it started (it ends in #t=…)."); return; }

  const api = (path, opts = {}) => fetch(path, { ...opts, headers: { "x-permit-slip-token": token, ...(opts.headers || {}) } })
    .then(async (r) => { const body = await r.json().catch(() => ({})); if (!r.ok) throw new Error(body.error || ("HTTP " + r.status)); return body; });

  const digits = (cur) => { try { return new Intl.NumberFormat("en", { style: "currency", currency: cur }).resolvedOptions().maximumFractionDigits; } catch { return 2; } };
  const money = (minor, cur) => { try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur, currencyDisplay: "narrowSymbol" }).format(minor / Math.pow(10, digits(cur))); } catch { return cur + " " + minor; } };
  const el = (tag, attrs = {}, ...kids) => { const n = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k === "class") n.className = v; else n.setAttribute(k, v); } for (const k of kids) n.append(k); return n; };

  let skew = 0;
  const busy = new Set();

  function card(a) {
    const c = el("div", { class: "card" });
    const head = el("div", { class: "row" }, el("span", { class: "tool" }, a.tool));
    if (a.price) head.append(el("span", { class: "price" }, money(a.price.amount, a.price.currency)));
    c.append(head, el("div", { class: "reason" }, a.reason));
    if (a.note) c.append(el("div", { class: "meta" }, a.note));
    if (a.price && a.price.budgets) for (const b of a.price.budgets) {
      const left = Math.max(0, b.limit - b.spentBefore);
      const after = b.limit - b.spentBefore - a.price.amount;
      c.append(el("div", { class: "meta" + (after < 0 ? " warn" : "") }, "Budget \\u201c" + b.id + "\\u201d (" + b.window + "): " + money(left, a.price.currency) + " of " + money(b.limit, a.price.currency) + " left" + (after < 0 ? ", this call goes " + money(-after, a.price.currency) + " over" : "")));
    }
    c.append(el("pre", {}, JSON.stringify(a.args, null, 2)));
    const timer = el("span", { class: "meta", "data-expires": String(a.expires_at) });
    c.append(el("div", { class: "row" }, timer, el("span", { class: "meta" }, "id " + a.id)));
    const yes = el("button", { class: "approve" }, "Approve");
    const no = el("button", { class: "reject" }, "Reject");
    const act = (what) => { busy.add(a.id); yes.disabled = no.disabled = true; api("/api/approvals/" + a.id + "/" + what, { method: "POST" }).then(() => refresh()).catch((e) => { showError(e.message); busy.delete(a.id); refresh(); }); };
    yes.onclick = () => act("approve"); no.onclick = () => act("reject");
    if (busy.has(a.id)) yes.disabled = no.disabled = true;
    c.append(el("div", { class: "buttons" }, yes, no));
    return c;
  }

  function tick() {
    for (const t of document.querySelectorAll("[data-expires]")) {
      const s = Math.max(0, Math.round((Number(t.dataset.expires) - (Date.now() + skew)) / 1000));
      t.textContent = s > 0 ? "Answer within " + Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") : "Timed out";
    }
  }

  let lastPending = "";
  async function refresh() {
    try {
      const p = await api("/api/pending");
      skew = p.now - Date.now();
      const key = JSON.stringify(p.pending.map((a) => a.id)) + [...busy].join();
      if (key !== lastPending) {
        lastPending = key;
        const box = $("pending"); box.replaceChildren();
        if (!p.pending.length) box.append(el("p", { class: "empty" }, "Nothing is waiting."));
        for (const a of p.pending) box.append(card(a));
        if (p.pending.length) document.title = "(" + p.pending.length + ") permit-slip approvals"; else document.title = "permit-slip approvals";
      }
      const l = await api("/api/log?limit=20");
      const rows = l.entries.slice().reverse().map((e) => el("tr", {},
        el("td", {}, new Date(e.ts).toLocaleTimeString()),
        el("td", {}, e.tool),
        el("td", { class: "d-" + e.decision }, e.decision + (e.approver ? " (" + e.approver + ")" : "")),
        el("td", {}, e.price ? money(e.price.amount, e.price.currency) : ""),
        el("td", {}, e.undo ? "undo: " + e.undo.tool : e.undo === false ? "no undo" : "")));
      const table = el("table", {}, el("tr", {}, el("th", {}, "Time"), el("th", {}, "Tool"), el("th", {}, "Decision"), el("th", {}, "Amount"), el("th", {}, "Undo")), ...rows);
      $("log").replaceChildren(rows.length ? table : el("p", { class: "empty" }, "No actions yet."));
      showError("");
    } catch (e) { showError("Can't reach permit-slip: " + e.message); }
    tick();
  }
  refresh(); setInterval(refresh, 1500); setInterval(tick, 1000);
})();
</script>
</body>
</html>
`;
