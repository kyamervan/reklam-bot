// Son N günün ödeme özeti (varsayılan 3 gün, bugün dahil) -> Telegram.  SADECE OKUMA.
// Hesap bazında gün gün çekilen ödeme, hesap toplamı ve hepsinin genel toplamı.
// Erişimi kalkmış (portföyden çıkarılmış) hesaplar denenir; okunamazsa belirtilir.
import fs from "node:fs";

const env = (k, d = "") => (process.env[k] ?? d).trim();
const META_TOKEN = env("META_TOKEN");
const TG_TOKEN = env("TELEGRAM_TOKEN");
const TG_CHAT = env("TELEGRAM_CHAT_ID");
const VER = env("GRAPH_VERSION", "v24.0");
const DAYS = Math.max(1, Math.min(31, Number(env("DAYS", "3")) || 3));
const TAX = Number(env("TAX_RATE", "20")) / 100;
const DIV = Number(env("MINOR_DIVISOR", "100"));
const DRY = env("DRY_RUN") === "true";
const ids = (s) => s.split(",").map((x) => x.trim().replace(/^act_/, "")).filter(Boolean);
const ACTIVE_IDS = ids(env("ACCOUNT_IDS"));
const EXTRA_IDS = ids(env("EXTRA_IDS", "2333756160497680,1816891850447169")).filter((x) => !ACTIVE_IDS.includes(x));
const TZ = "Europe/Istanbul";

if (!META_TOKEN || !TG_TOKEN || !TG_CHAT || !ACTIVE_IDS.length) {
  console.error("Eksik ayar: META_TOKEN, TELEGRAM_TOKEN, TELEGRAM_CHAT_ID, ACCOUNT_IDS");
  process.exit(1);
}

const money = (n) => Number(n).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const toDate = (t) => (typeof t === "number" ? new Date(t < 1e11 ? t * 1000 : t) : new Date(t));
const dayKey = (t) => new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(toDate(t));
const MONTH = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"];
const label = (k) => `${k.slice(8, 10)} ${MONTH[Number(k.slice(5, 7)) - 1]}`;
const withTax = (v) => v * (1 + TAX);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Son DAYS günün anahtarları (eskiden yeniye): bugün dahil
const dayKeys = [];
for (let i = DAYS - 1; i >= 0; i--) dayKeys.push(dayKey(Date.now() - i * 86400e3));
const sinceUnix = Math.floor(new Date(`${dayKeys[0]}T00:00:00+03:00`).getTime() / 1000);

async function graph(path, params = {}) {
  const url = new URL(`https://graph.facebook.com/${VER}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("access_token", META_TOKEN);
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let transient = false;
    try {
      const res = await fetch(url);
      const json = await res.json().catch(() => ({}));
      if (res.ok && !json.error) return json;
      const e = json.error ?? {};
      last = new Error(e.message || `HTTP ${res.status}`);
      transient = [1, 2, 4, 17, 32, 341, 613].includes(e.code) || res.status >= 500;
    } catch (err) {
      last = err;
      transient = true;
    }
    if (!transient || attempt === 3) throw last;
    await sleep(attempt * 2000);
  }
}

function findAmount(extra) {
  try {
    const obj = typeof extra === "string" ? JSON.parse(extra) : extra;
    const walk = (x) => {
      if (!x || typeof x !== "object") return null;
      for (const [k, v] of Object.entries(x)) {
        if (/amount|value/i.test(k) && v !== "" && !isNaN(Number(v)) && Number(v) !== 0) return Number(v);
        const r = walk(v);
        if (r != null) return r;
      }
      return null;
    };
    return walk(obj);
  } catch {
    return null;
  }
}

const CHARGE = new Set(["ad_account_billing_charge", "ad_account_billing_chargeback_reversal"]);
const REFUND = new Set(["ad_account_billing_refund", "ad_account_billing_chargeback"]);
const FAILED = new Set(["ad_account_billing_charge_failed", "ad_account_billing_decline"]);

async function readAccount(id) {
  const info = await graph(`act_${id}`, { fields: "name,currency" }).catch(() => null);
  let after = null;
  let truncated = false;
  const events = [];
  for (let page = 0; page < 20; page++) {
    const p = { fields: "event_type,event_time,extra_data", since: String(sinceUnix), limit: "200" };
    if (after) p.after = after;
    const j = await graph(`act_${id}/activities`, p);
    events.push(...(j.data ?? []));
    after = j.paging?.next ? j.paging.cursors?.after : null;
    if (!after) break;
    if (page === 19) truncated = true;
  }
  const byDay = new Map(dayKeys.map((k) => [k, { total: 0, count: 0 }]));
  let failed = 0;
  let noAmount = 0;
  for (const e of events) {
    const day = dayKey(e.event_time);
    if (!byDay.has(day)) continue;
    if (FAILED.has(e.event_type)) failed++;
    const sign = CHARGE.has(e.event_type) ? 1 : REFUND.has(e.event_type) ? -1 : 0;
    if (!sign) continue;
    const raw = findAmount(e.extra_data);
    if (raw == null) {
      noAmount++;
      continue;
    }
    const d = byDay.get(day);
    d.total += (sign * raw) / DIV;
    d.count++;
  }
  const total = [...byDay.values()].reduce((t, d) => t + d.total, 0);
  const count = [...byDay.values()].reduce((t, d) => t + d.count, 0);
  return { id, name: info?.name || id, cur: !info?.currency || info.currency === "TRY" ? "TL" : info.currency, byDay, total, count, failed, noAmount, truncated };
}

async function send(text) {
  if (DRY) return console.log("--- TELEGRAM ---\n" + text + "\n");
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: TG_CHAT, text: text.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!res.ok) {
    console.error("Telegram hatası: " + res.status + " " + (await res.text().catch(() => "")));
    process.exitCode = 1;
  }
}

const results = [];
const failures = [];
for (const id of [...ACTIVE_IDS, ...EXTRA_IDS]) {
  try {
    results.push({ ...(await readAccount(id)), removed: EXTRA_IDS.includes(id) });
  } catch (e) {
    failures.push({ id, removed: EXTRA_IDS.includes(id), error: e.message });
  }
}

const out = [`🧾 <b>Son ${DAYS} gün ödemeleri</b> (${label(dayKeys[0])} – ${label(dayKeys.at(-1))}, bugün dahil)`, "Tutarlar KDV hariç / KDV dahil", ""];
let grand = 0;
let grandCount = 0;
for (const r of results) {
  out.push(`<b>${esc(r.name)}</b>${r.removed ? " (listede olmayan hesap)" : ""}`);
  const rows = dayKeys.map((k) => {
    const d = r.byDay.get(k);
    return `${label(k)}  ${String(d.count).padStart(2)} ödeme ${money(d.total).padStart(10)} ${money(withTax(d.total)).padStart(10)}`;
  });
  rows.push(`TOPLAM  ${String(r.count).padStart(2)} ödeme ${money(r.total).padStart(10)} ${money(withTax(r.total)).padStart(10)}`);
  out.push("<pre>" + rows.join("\n") + "</pre>");
  if (r.failed) out.push(`❌ ${r.failed} başarısız ödeme denemesi`);
  if (r.noAmount) out.push(`ℹ️ ${r.noAmount} ödemenin tutarı okunamadı`);
  if (r.truncated) out.push("ℹ️ Kayıt çok fazla, sonuç eksik olabilir");
  out.push("");
  grand += r.total;
  grandCount += r.count;
}
for (const f of failures)
  out.push(`🚫 <b>${f.id}</b>${f.removed ? " (listede olmayan hesap)" : ""}: okunamadı (${esc(f.error)})`);
if (failures.length) out.push("Erişimi kalkmış hesaplar API'den okunamaz.", "");
out.push(`💰 <b>GENEL TOPLAM</b> (${results.length} hesap, ${grandCount} ödeme)`);
out.push(`KDV hariç: <b>${money(grand)}</b>`);
out.push(`KDV dahil: <b>${money(withTax(grand))}</b>`);
out.push("Not: Hesaplar TL cinsindeyse toplam doğrudur; farklı para birimi varsa ayrı hesaplanmalı.");

// 4000 karakteri aşarsa hesap sınırından bölerek gönder
const text = out.join("\n");
if (text.length <= 3900) await send(text);
else {
  let chunk = "";
  for (const line of out.join("\n").split("\n\n")) {
    if ((chunk + line).length > 3500) {
      await send(chunk);
      chunk = "";
    }
    chunk += line + "\n\n";
  }
  if (chunk.trim()) await send(chunk);
}
