// SignalProof shared code: formatting, on-chain verification, components and page chrome.
// Every page loads this file, then its own small script. All untrusted text goes through textContent.
(() => {
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null && c !== false) node.append(c);
  return node;
};
const svgEl = (tag, attrs = {}) => { const n = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
const safeUrl = (u) => { try { const x = new URL(u); return (x.protocol === "https:" || x.protocol === "http:") ? x.href : null; } catch { return null; } };
const MINUS = "−";
const usd = (n, signed) => n == null ? "—" : (n < 0 ? MINUS : signed && n > 0 ? "+" : "") + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (n) => n == null ? "" : (n < 0 ? MINUS : n > 0 ? "+" : "") + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 }) + "%";
const price = (n) => n == null ? "—" : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 6 : 2 });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const when = (unix) => { const d = new Date(unix * 1000); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`; };
const shortHash = (s) => !s ? "" : s.length <= 20 ? s : s.slice(0, 8) + "…" + s.slice(-8);
const domainOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const REPO = "https://github.com/vitoriatumelero/signalproof-agentes";

// ---- Data ----
let DATA = null, dataPromise = null;
const loadData = () => dataPromise || (dataPromise = fetch("data/scoreboard.json", { cache: "no-store" })
  .then((r) => { if (!r.ok) throw new Error("no scoreboard yet: run `npm run export`"); return r.json(); })
  .then((d) => (DATA = d)));
const explorer = (addr) => `https://explorer.solana.com/address/${addr}?cluster=${DATA ? DATA.cluster : "devnet"}`;
const evidenceCache = new Map();
const loadEvidence = (hash) => {
  if (!evidenceCache.has(hash)) evidenceCache.set(hash, fetch(`evidence/${hash}.json`).then((r) => { if (!r.ok) throw new Error("evidence file not published"); return r.json(); }));
  return evidenceCache.get(hash);
};
const tradesByNewest = () => [...DATA.trades].sort((a, b) => b.openedAt - a.openedAt || b.index - a.index);
const statusOf = (t) => t.status === "open" ? (t.closeDue < Date.now() / 1000 ? "due" : "open") : "closed";

// ---- On-chain decoding ----
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58 = (bytes) => {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
};
const sha256Hex = async (bytes) => toHex(await crypto.subtle.digest("SHA-256", bytes));
const discriminator = async (name) => (await sha256Hex(new TextEncoder().encode(`account:${name}`))).slice(0, 16);

// Borsh reader for Anchor accounts (little-endian, no padding).
class Reader {
  constructor(bytes) { this.b = bytes; this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.o = 8; }
  take(n) { if (this.o + n > this.b.length) throw new Error("account data too short"); const s = this.b.slice(this.o, this.o + n); this.o += n; return s; }
  u8() { return this.take(1)[0]; }
  u32() { const x = this.v.getUint32(this.o, true); this.o += 4; return x; }
  i32() { const x = this.v.getInt32(this.o, true); this.o += 4; return x; }
  i64() { const x = this.v.getBigInt64(this.o, true); this.o += 8; return Number(x); }
  u64() { const x = this.v.getBigUint64(this.o, true); this.o += 8; return Number(x); }
  key() { return base58(this.take(32)); }
  str() { return new TextDecoder().decode(this.take(this.u32())); }
}

// Field order must match `Trade` / `Vault` in programs/signalproof/src/lib.rs.
function decodeTrade(bytes) {
  const r = new Reader(bytes);
  const t = { vault: r.key(), index: r.u64(), evidenceHash: toHex(r.take(32)), archiveRef: r.str(), feedId: toHex(r.take(32)), direction: r.u8() };
  t.notional = r.i64(); t.entryPrice = r.i64(); t.exponent = r.i32(); t.entryPublishTime = r.i64();
  t.openedAt = r.i64(); t.openedSlot = r.u64(); t.horizon = r.i64(); t.closeDue = r.i64(); t.status = r.u8();
  t.exitPrice = r.i64(); t.exitPublishTime = r.i64(); t.pnl = r.i64(); t.returnBps = r.i64(); t.cost = r.i64();
  return t;
}
function decodeVault(bytes) {
  const r = new Reader(bytes);
  const v = { authority: r.key(), agent: r.key(), label: r.str(), startingCash: r.i64(), cash: r.i64(), tradeCount: r.u64() };
  v.openCount = r.u32(); v.closedCount = r.u32(); v.winCount = r.u32(); v.realizedPnl = r.i64();
  return v;
}

async function fetchProgramAccount(address, typeName) {
  const rpc = await fetch(DATA.rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [address, { encoding: "base64", commitment: "confirmed" }] })
  }).then((r) => r.json());
  const value = rpc?.result?.value;
  if (!value) throw new Error("account not found on-chain");
  if (value.owner !== DATA.programId) throw new Error("account is not owned by the SignalProof program");
  const bytes = b64ToBytes(value.data[0]);
  if (toHex(bytes.slice(0, 8)) !== await discriminator(typeName)) throw new Error(`account is not a ${typeName}`);
  return bytes;
}

// Every value shown for a trade is recomputed from the chain the same way export-public.ts does.
function tradeMismatches(row, t) {
  const closed = t.status === 1;
  const expected = {
    vault: t.vault, index: t.index, evidenceHash: t.evidenceHash, feedId: t.feedId,
    direction: t.direction === 0 ? "long" : "short",
    status: t.status === 0 ? "open" : "closed",
    notionalUsd: t.notional / 1e6,
    entryPrice: t.entryPrice * 10 ** t.exponent,
    exitPrice: closed ? t.exitPrice * 10 ** t.exponent : null,
    pnlUsd: closed ? t.pnl / 1e6 : null,
    returnPct: closed ? t.returnBps / 100 : null,
    costUsd: closed ? t.cost / 1e6 : null,
    openedAt: t.openedAt, closeDue: t.closeDue
  };
  return Object.entries(expected).filter(([k, v]) => row[k] !== v).map(([k, v]) => `${k}: page ${row[k]} / chain ${v}`);
}

// ---- Verification state, shared by every stamp that shows the same trade ----
const verifyRuns = new Map(), stampsFor = new Map(), problemBoxes = new Map(), listeners = new Map();
function verifyTrade(trade) {
  if (!verifyRuns.has(trade.address)) {
    verifyRuns.set(trade.address, (async () => {
      const fileRes = await fetch(`evidence/${trade.evidenceHash}.json`, { cache: "no-store" });
      if (!fileRes.ok) throw new Error("evidence file not published");
      const fileHash = await sha256Hex(await fileRes.arrayBuffer());
      const onChain = decodeTrade(await fetchProgramAccount(trade.address, "Trade"));
      const problems = [];
      if (onChain.evidenceHash !== fileHash) problems.push(`evidence file ${fileHash} / chain ${onChain.evidenceHash}`);
      problems.push(...tradeMismatches(trade, onChain));
      return { problems, fileHash };
    })());
  }
  return verifyRuns.get(trade.address);
}
function makeStamp(size, caption) {
  const big = el("span"), small = el("small");
  const sizeClass = size === "sm" ? " stamp-sm" : "";
  const node = el("button", { type: "button", class: "stamp is-idle" + sizeClass, "aria-live": "polite" }, el("span", {}, big, small));
  const set = (state, title, detail) => {
    node.className = "stamp is-" + state + sizeClass;
    big.textContent = title; small.textContent = detail;
    node.setAttribute("aria-label", `${title}, ${detail}`);
    node.disabled = state === "unavailable";
  };
  set("idle", "Verify", caption || "against Solana");
  return { node, set };
}
function attachStamp(trade, stamp) {
  if (!stampsFor.has(trade.address)) stampsFor.set(trade.address, []);
  stampsFor.get(trade.address).push(stamp);
  stamp.node.addEventListener("click", () => runVerify(trade));
}
const onVerified = (trade, fn) => { if (!listeners.has(trade.address)) listeners.set(trade.address, []); listeners.get(trade.address).push(fn); };
async function runVerify(trade) {
  const stamps = stampsFor.get(trade.address) || [];
  const box = problemBoxes.get(trade.address);
  const notify = (r) => (listeners.get(trade.address) || []).forEach((fn) => fn(r));
  stamps.forEach((s) => s.set("checking", "Hashing…", "reading the chain"));
  try {
    const { problems, fileHash } = await verifyTrade(trade);
    if (problems.length === 0) {
      stamps.forEach((s) => { s.set("verified", "Proven", "matches chain"); s.node.title = `evidence sha256 ${fileHash}\nside, prices, P&L and status read from the trade account`; });
      if (box) box.hidden = true;
    } else {
      stamps.forEach((s) => s.set("mismatch", "Mismatch", `${problems.length} field${problems.length > 1 ? "s" : ""} differ`));
      if (box) { box.replaceChildren(...problems.map((p) => el("li", { text: p }))); box.hidden = false; }
    }
    notify({ ok: problems.length === 0, problems });
  } catch (error) {
    verifyRuns.delete(trade.address);
    stamps.forEach((s) => s.set("mismatch", "Failed", "see details"));
    if (box) { box.replaceChildren(el("li", { text: error.message })); box.hidden = false; }
    notify({ ok: false, problems: [error.message] });
  }
}
async function verifyVault(vault, out) {
  out.className = "result"; out.textContent = "Reading the vault account…";
  try {
    const v = decodeVault(await fetchProgramAccount(vault.address, "Vault"));
    const listed = DATA.trades.filter((t) => t.vault === vault.address).length;
    const expected = {
      agent: v.agent, label: v.label, startingCashUsd: v.startingCash / 1e6, cashUsd: v.cash / 1e6,
      realizedPnlUsd: v.realizedPnl / 1e6, tradeCount: v.tradeCount, openCount: v.openCount, closedCount: v.closedCount,
      winRatePct: v.closedCount > 0 ? Math.round((v.winCount / v.closedCount) * 1000) / 10 : null
    };
    const problems = Object.entries(expected).filter(([k, x]) => vault[k] !== x).map(([k, x]) => `${k}: page ${vault[k]} / chain ${x}`);
    if (listed !== v.tradeCount) problems.push(`page lists ${listed} of ${v.tradeCount} trades`);
    if (problems.length === 0) {
      out.className = "result ok";
      out.replaceChildren(tag("verified", "Totals match chain"), " ", `All ${v.tradeCount} trades are listed.`);
    } else { out.className = "result bad"; out.textContent = "✗ " + problems.join(" · "); }
  } catch (error) { out.className = "result bad"; out.textContent = "✗ " + error.message; }
}

// ---- Components ----
function tag(tone, text, glyph) {
  const g = glyph !== undefined ? glyph : { long: "▲", short: "▼", verified: "✓", due: "⏱" }[tone];
  return el("span", { class: "tag tag-" + tone }, g ? el("span", { "aria-hidden": "true", text: g }) : null, text);
}
function pnlNode(v, p, xl, title) {
  const state = v > 0 ? " is-gain" : v < 0 ? " is-loss" : "";
  const glyph = v > 0 ? "▲" : v < 0 ? "▼" : "";
  return el("span", { class: "pnl" + state + (xl ? " pnl-xl" : ""), title },
    el("span", { text: (glyph && !xl ? glyph + " " : "") + usd(v, true) }),
    p != null ? el("small", { text: (xl && glyph ? glyph + " " : "") + pct(p) }) : null);
}
function hashChip(label, value) {
  const btn = el("button", { type: "button", "aria-label": `Copy ${label || "hash"}`, text: "Copy" });
  btn.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(value); btn.textContent = "Copied"; } catch { btn.textContent = "Select it"; }
    setTimeout(() => { btn.textContent = "Copy"; }, 1400);
  });
  return el("span", { class: "hash", title: value }, label ? el("span", { class: "hash-k", text: label }) : null, el("span", { class: "hash-v", text: shortHash(value) }), btn);
}
function sparkline(series) {
  if (series.length < 2) return null;
  const W = 300, H = 56, pad = 6;
  const min = Math.min(0, ...series), max = Math.max(0, ...series), span = max - min || 1;
  const x = (i) => pad + (i / (series.length - 1)) * (W - pad * 2);
  const y = (v) => pad + (1 - (v - min) / span) * (H - pad * 2);
  const svg = svgEl("svg", { class: "spark", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", role: "img", "aria-label": "Cumulative P&L after each closed trade" });
  svg.append(svgEl("line", { class: "s-zero", x1: pad, x2: W - pad, y1: y(0), y2: y(0) }));
  svg.append(svgEl("path", { class: "s-line", d: series.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" "), "vector-effect": "non-scaling-stroke" }));
  svg.append(svgEl("circle", { class: "s-dot", cx: x(series.length - 1), cy: y(series[series.length - 1]), r: 5 }));
  return svg;
}
const WAITING = {
  "tvl-momentum": "Trades only when the 7-day TVL of a tracked asset moves 3% or more. No signal yet.",
  "news-sentiment": "Trades only when fresh news sentiment is strong enough on at least two sources. No signal yet."
};

function vaultCard(v) {
  const trades = DATA.trades.filter((t) => t.vault === v.address);
  const closed = trades.filter((t) => t.status === "closed" && t.pnlUsd != null).sort((a, b) => a.closeDue - b.closeDue || a.index - b.index);
  let acc = 0; const series = [0, ...closed.map((t) => (acc = Math.round((acc + t.pnlUsd) * 1e6) / 1e6))];
  const out = el("div", { class: "result", "aria-live": "polite" });
  return el("article", { class: "card vault" },
    el("div", { class: "vault-head" },
      el("div", {}, el("h2", { class: "vault-name", text: v.label }), el("p", { class: "vault-strategy", text: v.strategy || v.address })),
      v.missingEvidenceCount > 0 ? tag("due", `${v.missingEvidenceCount} missing evidence`, "!") : tag("verified", "All evidence")),
    el("div", { style: "display:grid;gap:4px" }, pnlNode(v.realizedPnlUsd, null, true), el("span", { class: "label", text: `Realized on ${usd(v.startingCashUsd)} paper capital` })),
    v.tradeCount === 0 ? el("p", { class: "waiting", text: WAITING[v.strategy] || "No trades yet." }) : sparkline(series),
    el("div", { class: "stats" },
      el("div", {}, el("span", { class: "label", text: "Win rate" }), el("b", { text: v.winRatePct == null ? "—" : v.winRatePct + "%" })),
      el("div", {}, el("span", { class: "label", text: "Closed" }), el("b", { text: String(v.closedCount) })),
      el("div", {}, el("span", { class: "label", text: "Open" }), el("b", { text: String(v.openCount) }))),
    el("div", { class: "foot" },
      el("button", { type: "button", class: "btn btn-primary btn-sm", onclick: () => verifyVault(v, out) }, el("span", { "aria-hidden": "true", text: "✓" }), el("span", { text: "Verify totals" })),
      v.tradeCount > 0 ? el("a", { class: "btn btn-sm", href: `trades.html#agent=${encodeURIComponent(v.address)}`, text: `See its ${v.tradeCount} trade${v.tradeCount > 1 ? "s" : ""}` }) : null,
      el("a", { class: "btn btn-ghost btn-sm", href: explorer(v.address), target: "_blank", rel: "noopener noreferrer", text: "Explorer ↗" })),
    out);
}

function tradeSummary(t, big) {
  const status = statusOf(t);
  const statusLabel = status === "due" ? "Due, closing" : status === "open" ? "Open" : "Closed";
  return [
    el("div", { class: "row" }, el(big ? "h1" : "span", { class: "asset" + (big ? " asset-xl" : ""), text: t.asset }), tag(t.direction, t.direction), tag(status, statusLabel)),
    el("div", { class: "prices" },
      el("div", {}, el("span", { class: "label", text: "Size" }), el("b", { text: usd(t.notionalUsd) })),
      el("div", {}, el("span", { class: "label", text: "Entry" }), el("b", { text: price(t.entryPrice) })),
      el("div", {}, el("span", { class: "label", text: "Exit" }), el("b", { text: price(t.exitPrice) })),
      el("div", {}, el("span", { class: "label", text: "P&L" }), t.pnlUsd == null ? el("b", { text: "—" }) : pnlNode(t.pnlUsd, t.returnPct, false, t.costUsd == null ? null : `Net of ${usd(t.costUsd)} simulated cost`))),
    el("span", { class: "meta", text: [t.vaultLabel, "opened " + when(t.openedAt), status === "closed" ? null : "closes " + when(t.closeDue)].filter(Boolean).join(" · ") })
  ];
}
function stampFor(t) {
  const s = makeStamp("sm");
  if (t.evidenceAvailable) attachStamp(t, s); else s.set("unavailable", "No file", "not published");
  return s.node;
}
function problemBox(t) { const box = el("ul", { class: "problems", hidden: "" }); problemBoxes.set(t.address, box); return box; }

function tradeCard(t) {
  return el("article", { class: "card trade", id: "trade-" + t.address },
    el("div", { class: "trade-main" },
      ...tradeSummary(t, false),
      el("div", { class: "row" },
        el("a", { class: "btn btn-sm", href: `trade.html#${encodeURIComponent(t.address)}` }, t.evidenceAvailable ? "What it read →" : "Open trade →"),
        hashChip("Evidence", t.evidenceHash)),
      problemBox(t)),
    stampFor(t));
}

function sourceCard(s) {
  const x = s.extracted || {};
  const href = safeUrl(s.url);
  const counted = x.counted_in_decision !== false;
  const sentiment = x.sentiment;
  return el("article", { class: "card source" + (counted ? "" : " is-excluded") },
    el("div", { class: "row" },
      el("span", { class: "domain", text: domainOf(s.url) || "source" }),
      sentiment ? tag(sentiment === "neutral" ? "closed" : sentiment, `${sentiment}${x.confidence != null ? " " + Number(x.confidence).toFixed(2) : ""}`, sentiment === "bullish" ? "▲" : sentiment === "bearish" ? "▼" : "●") : null,
      x.change_7d_pct !== undefined ? tag("closed", `TVL 7d ${x.change_7d_pct ?? "—"}%`, null) : null,
      tag(counted ? "verified" : "closed", counted ? "Voted" : "Did not vote", counted ? "✓" : null)),
    el("h3", {}, href ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: s.title || href }) : (s.title || s.url || "(untitled)")),
    x.key_claim ? el("p", { class: "claim", text: x.key_claim }) : null,
    x.supporting_quote ? el("blockquote", { text: `“${x.supporting_quote}”` }) : null,
    el("span", { class: "meta", text: [s.fetchedAt ? "read " + s.fetchedAt.replace("T", " ").slice(0, 19) + " UTC" : null, !counted && x.excluded_reason ? x.excluded_reason : null].filter(Boolean).join(" · ") }),
    s.contentSha256 ? hashChip("Page", s.contentSha256) : null,
    s.markdown ? el("details", {}, el("summary", { text: "The full page as the agent read it" }), el("pre", { text: s.markdown })) : null);
}
function decisionBlock(m) {
  const d = m.decision || {};
  return [
    el("div", { class: "row" }, tag(d.direction === "long" ? "long" : d.direction === "short" ? "short" : "closed", d.direction || "no trade"), el("span", { class: "pnl", text: `score ${d.score}` })),
    d.rule ? el("code", { text: "rule: " + d.rule }) : null,
    m.firecrawl?.calls?.length ? el("span", { class: "meta", text: "Firecrawl: " + m.firecrawl.calls.join(" · ") }) : null
  ];
}

// ---- Page chrome: nav, caution tape, footer ----
const LOGO_SVG = '<svg width="37" height="37" viewBox="0 0 64 64" aria-hidden="true"><path class="m-shadow" d="M6 35Q34 8 62 35Q34 62 6 35Z"/><path class="m-lens" d="M3 32Q31 5 59 32Q31 59 3 32Z" stroke-width="3" stroke-linejoin="round"/><circle class="m-pupil" cx="31" cy="32" r="13" stroke-width="3"/><path class="m-tick" d="M25 32.5l4.2 4.2 8-9" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function chrome(active) {
  const links = [["agents", "agents.html", "Agents"], ["trades", "trades.html", "Trades"], ["docs", "docs.html", "Docs"]];
  const logo = el("a", { class: "logo", href: "index.html", "aria-label": "SignalProof home" });
  logo.innerHTML = LOGO_SVG; logo.append(el("span", { text: "signalproof" }));
  const nav = el("div", { class: "pg" }, el("nav", { class: "nav", "aria-label": "Main" },
    logo,
    el("ul", {}, ...links.map(([id, href, text]) => el("li", {}, el("a", { href, text, "aria-current": id === active ? "page" : null })))),
    el("a", { class: "btn btn-primary btn-sm nav-cta", href: "trades.html" }, el("span", { "aria-hidden": "true", text: "✓" }), el("span", { text: "Verify a trade" }))));
  const tape = el("div", { class: "tape", role: "note" }, ...[0, 1, 2].flatMap((r) => ["Paper trading", "Solana devnet", "Not investment advice"].map((t) => el("span", { text: t, "aria-hidden": r ? "true" : null }))));
  document.body.prepend(nav, tape);
  const program = el("span");
  const foot = el("footer", { class: "pg site-foot" },
    el("span", { text: "SignalProof · paper trading on Solana devnet · not investment advice" }),
    el("nav", { "aria-label": "Footer" }, el("a", { href: "docs.html", text: "Docs" }), el("a", { href: REPO, target: "_blank", rel: "noopener noreferrer", text: "GitHub ↗" })),
    program);
  document.body.append(foot);
  loadData().then((d) => program.replaceChildren(hashChip("Program", d.programId))).catch(() => {});
}
const failBox = (target, e) => target.replaceChildren(el("div", { class: "empty", text: "No data: " + e.message }));

window.SP = { el, usd, pct, price, when, shortHash, explorer, loadData, loadEvidence, tradesByNewest, statusOf, get DATA() { return DATA; },
  makeStamp, attachStamp, onVerified, runVerify, verifyVault, tag, pnlNode, hashChip, vaultCard, tradeCard, tradeSummary, stampFor, problemBox,
  sourceCard, decisionBlock, chrome, failBox, REPO };
})();
