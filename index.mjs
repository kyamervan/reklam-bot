// GEÇİCİ: Dünün toplam reklam bütçesi + çekilen ödeme (hesap bazında ve toplam). SADECE OKUMA.
const env = (k, d = "") => (process.env[k] ?? d).trim();
const META = env("META_TOKEN"), TG = env("TELEGRAM_TOKEN"), CHAT = env("TELEGRAM_CHAT_ID");
const VER = env("GRAPH_VERSION", "v24.0"), TAX = Number(env("TAX_RATE", "20")) / 100, DIV = Number(env("MINOR_DIVISOR", "100"));
const DRY = env("DRY_RUN") === "true";
const IDS = env("ACCOUNT_IDS").split(",").map((s) => s.trim().replace(/^act_/, "")).filter(Boolean);
const TZ = "Europe/Istanbul";
if (!META || !TG || !CHAT || !IDS.length) { console.error("Eksik ayar"); process.exit(1); }

const money = (n) => Number(n).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const toDate = (t) => (typeof t === "number" ? new Date(t < 1e11 ? t * 1000 : t) : new Date(t));
const dayKey = (t) => new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(toDate(t));
const minor = (v) => (v == null || v === "" ? 0 : Number(v) / DIV);
const yKey = dayKey(Date.now() - 86400e3), tKey = dayKey(Date.now());
const sinceUnix = Math.floor(new Date(`${yKey}T00:00:00+03:00`).getTime() / 1000);

async function graph(path, params = {}) {
  const u = new URL(`https://graph.facebook.com/${VER}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("access_token", META);
  const r = await fetch(u); const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error?.message || `HTTP ${r.status}`);
  return j;
}
async function all(path, params) {
  const out = []; let after = null;
  for (let i = 0; i < 15; i++) {
    const j = await graph(path, after ? { ...params, after } : params);
    out.push(...(j.data ?? []));
    after = j.paging?.next ? j.paging.cursors?.after : null;
    if (!after) break;
  }
  return out;
}
function amount(extra) {
  try {
    const o = typeof extra === "string" ? JSON.parse(extra) : extra;
    const walk = (x) => { if (!x || typeof x !== "object") return null;
      for (const [k, v] of Object.entries(x)) { if (/amount|value/i.test(k) && v !== "" && !isNaN(Number(v)) && Number(v) !== 0) return Number(v); const r = walk(v); if (r != null) return r; }
      return null; };
    return walk(o);
  } catch { return null; }
}
const PLUS = new Set(["ad_account_billing_charge", "ad_account_billing_chargeback_reversal"]);
const MINUS = new Set(["ad_account_billing_refund", "ad_account_billing_chargeback"]);

async function read(id) {
  const info = await graph(`act_${id}`, { fields: "name" });
  // Dün harcaması olan kampanya/reklam setleri (bugün durmuş olsalar bile) üzerinden bütçe
  const spent = await all(`act_${id}/insights`, { level: "adset", fields: "campaign_id,adset_id,spend", date_preset: "yesterday", limit: "200" });
  const byCamp = new Map();
  for (const r of spent) { if (!r.campaign_id || !(Number(r.spend) > 0)) continue;
    (byCamp.get(r.campaign_id) ?? byCamp.set(r.campaign_id, []).get(r.campaign_id)).push(r.adset_id); }
  let budget = 0, lifetime = 0, unknown = 0;
  for (const [cid, adsets] of byCamp) {
    try {
      const c = await graph(cid, { fields: "daily_budget,lifetime_budget" });
      if (minor(c.daily_budget)) { budget += minor(c.daily_budget); continue; }
      if (minor(c.lifetime_budget)) { lifetime += minor(c.lifetime_budget); continue; }
      let found = false;
      for (const sid of adsets) {
        const x = await graph(sid, { fields: "daily_budget,lifetime_budget" });
        if (minor(x.daily_budget)) { budget += minor(x.daily_budget); found = true; }
        else if (minor(x.lifetime_budget)) { lifetime += minor(x.lifetime_budget); found = true; }
      }
      if (!found) unknown++;
    } catch { unknown++; }
  }
  const ins = await graph(`act_${id}/insights`, { fields: "spend", date_preset: "yesterday" });
  const spend = Number(ins.data?.[0]?.spend ?? 0);
  const ev = await all(`act_${id}/activities`, { fields: "event_type,event_time,extra_data", since: String(sinceUnix), limit: "200" });
  let paid = 0, n = 0, noAmt = 0;
  for (const e of ev) {
    if (dayKey(e.event_time) !== yKey) continue;
    const s = PLUS.has(e.event_type) ? 1 : MINUS.has(e.event_type) ? -1 : 0;
    if (!s) continue;
    const a = amount(e.extra_data);
    if (a == null) { noAmt++; continue; }
    paid += (s * a) / DIV; n++;
  }
  return { name: info.name || id, budget, lifetime, unknown, spend, paid, n, noAmt };
}

const rows = [], fails = [];
for (const id of IDS) { try { rows.push(await read(id)); } catch (e) { fails.push(`${id}: ${e.message}`); } }
const T = (k) => rows.reduce((t, r) => t + r[k], 0);
const line = (a, b, c, d) => `${a.padEnd(14)} ${b.padStart(10)} ${c.padStart(10)} ${d.padStart(10)}`;
const body = [line("Firma", "Bütçe/gün", "Harcama", "Çekilen"),
  ...rows.map((r) => line(r.name.slice(0, 14), (r.budget ? money(r.budget) : r.lifetime || r.unknown ? "bkz.*" : "0,00"), money(r.spend), money(r.paid))),
  line("TOPLAM", money(T("budget")), money(T("spend")), money(T("paid")))];
const msg = [`📅 <b>Dün (${yKey}) özeti</b>`, "<pre>" + esc(body.join("\n")) + "</pre>",
  `💰 Dün çekilen toplam: <b>${money(T("paid"))} TL</b> (KDV dahil ≈ ${money(T("paid") * (1 + TAX))} TL), ${rows.reduce((t, r) => t + r.n, 0)} ödeme`,
  ...rows.filter((r) => r.lifetime || r.unknown).map((r) => `* ${esc(r.name)}: ` + [r.lifetime ? `toplam (ömür boyu) bütçe ${money(r.lifetime)} TL` : "", r.unknown ? `${r.unknown} kampanyanın bütçesi okunamadı` : ""].filter(Boolean).join(", ")),
  `ℹ️ Bütçe = dün harcaması olan kampanyaların günlük bütçesi (şu anki değer; durmuş olsalar da sayıldı). Meta geçmiş günün bütçesini vermez. Harcama = dünkü gerçek harcama.`];
if (rows.some((r) => r.noAmt)) msg.push("ℹ️ Bazı ödemelerin tutarı okunamadı, toplama girmedi.");
if (fails.length) msg.push("🚫 Okunamayan: " + esc(fails.join("; ")));
const text = msg.join("\n");
if (DRY) console.log(text);
else {
  const r = await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT, text: text.slice(0, 4000), parse_mode: "HTML" }) });
  if (!r.ok) { console.error("Telegram hatası " + r.status); process.exitCode = 1; }
}
