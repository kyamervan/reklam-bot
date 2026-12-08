// Meta Reklam Takip Botu - SADECE OKUMA (reklam olusturmaz, degistirmez).
// Saatlik rapor + kritik uyari -> Telegram. Node 20+, ek paket gerekmez.
import fs from "node:fs";

const E = (k, d = "") => (process.env[k] ?? d).trim();
const META_TOKEN = E("META_TOKEN");
const TG_TOKEN = E("TELEGRAM_TOKEN");
const TG_CHAT = E("TELEGRAM_CHAT_ID");
const ACCOUNTS = E("ACCOUNT_IDS")
  .split(",")
  .map((s) => s.trim().replace(/^act_/, ""))
  .filter(Boolean);
const VER = E("GRAPH_VERSION", "v24.0");
const MSG_TYPE = E("MSG_ACTION_TYPE", "onsite_conversion.messaging_conversation_started_7d");
const FORCE_REPORT = E("FORCE_REPORT") === "true";
const DRY = E("DRY_RUN") === "true"; // true ise Telegram yerine ekrana yazar
const STATE_FILE = E("STATE_FILE", "state.json");
const IDLE_MIN = Number(E("IDLE_MINUTES", "120"));
const REPORT_GAP_MIN = Number(E("REPORT_GAP_MINUTES", "50"));

const missing = [];
if (!META_TOKEN) missing.push("META_TOKEN");
if (!TG_TOKEN) missing.push("TELEGRAM_TOKEN");
if (!TG_CHAT) missing.push("TELEGRAM_CHAT_ID");
if (!ACCOUNTS.length) missing.push("ACCOUNT_IDS");
if (missing.length) {
  console.error("Eksik ayar: " + missing.join(", "));
  process.exit(1);
}

const STATUS = {
  1: "Aktif", 2: "Kapalı", 3: "Ödeme sorunu", 7: "Risk incelemesinde",
  8: "Ödeme bekliyor", 9: "Ek süre", 100: "Kapanıyor", 101: "Kapalı",
};
const money = (n) =>
  Number(n).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function graph(path, params = {}) {
  const url = new URL(`https://graph.facebook.com/${VER}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("access_token", META_TOKEN);
  const res = await fetch(url);
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json;
}

const TAX = Number(E("TAX_RATE", "20")) / 100; // KDV orani (%)
const DIV = Number(E("MINOR_DIVISOR", "100")); // Meta tutarlari kurus/cent cinsinden verir
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const getMsgs = (actions) =>
  Number((actions ?? []).find((x) => x.action_type === MSG_TYPE)?.value ?? 0);
const BILL_EVENTS = new Set([
  "ad_account_billing_charge", "ad_account_billing_charge_failed", "ad_account_billing_decline",
  "ad_account_billing_refund", "ad_account_billing_chargeback", "ad_account_billing_chargeback_reversal",
]);
const EVENT_TR = {
  ad_account_billing_charge: "✅ Ödeme alındı",
  ad_account_billing_charge_failed: "❌ Ödeme BAŞARISIZ",
  ad_account_billing_decline: "❌ Kart reddedildi",
  ad_account_billing_refund: "↩️ İade",
  ad_account_billing_chargeback: "↩️ Banka iadesi",
  ad_account_billing_chargeback_reversal: "✅ Banka iadesi iptal",
};

function findAmount(extra) {
  // extra_data icinde tutar varsa bulmaya calisir (yapi degisebilir)
  try {
    const o = typeof extra === "string" ? JSON.parse(extra) : extra;
    const hit = (x) => {
      if (!x || typeof x !== "object") return null;
      for (const [k, v] of Object.entries(x)) {
        if (/amount|value/i.test(k) && v !== "" && !isNaN(Number(v)) && Number(v) !== 0) return Number(v);
        const r = hit(v);
        if (r != null) return r;
      }
      return null;
    };
    return hit(o);
  } catch {
    return null;
  }
}

function dayStartTR() {
  const d = new Date(Date.now() + 3 * 3600e3); // Turkiye UTC+3
  d.setUTCHours(0, 0, 0, 0);
  return Math.floor((d.getTime() - 3 * 3600e3) / 1000);
}

async function readAccount(id) {
  const notes = [];
  let info;
  try {
    info = await graph(`act_${id}`, {
      fields: "name,account_status,currency,balance,amount_spent,spend_cap,disable_reason,timezone_name",
    });
  } catch {
    info = await graph(`act_${id}`, { fields: "name,account_status,currency" });
    notes.push("bakiye alınamadı");
  }
  const camps = await graph(`act_${id}/campaigns`, { fields: "effective_status", limit: "200" });
  const bad = await graph(`act_${id}/ads`, {
    fields: "name,effective_status",
    effective_status: JSON.stringify(["DISAPPROVED", "WITH_ISSUES"]),
    limit: "50",
  });
  const ins = await graph(`act_${id}/insights`, { fields: "spend,actions", date_preset: "today" });
  const row = ins.data?.[0] ?? {};

  let hours = null; // [{h, spend, msgs}]
  try {
    const hr = await graph(`act_${id}/insights`, {
      fields: "spend,actions",
      date_preset: "today",
      breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
      limit: "50",
    });
    hours = (hr.data ?? [])
      .map((r) => ({
        h: Number(String(r.hourly_stats_aggregated_by_advertiser_time_zone).slice(0, 2)),
        spend: Number(r.spend ?? 0),
        msgs: getMsgs(r.actions),
      }))
      .sort((x, y) => x.h - y.h);
  } catch (e) {
    notes.push("saatlik döküm alınamadı");
  }

  let bills = null; // [{type, time, amount}]
  try {
    const ac = await graph(`act_${id}/activities`, {
      fields: "event_type,event_time,extra_data",
      since: String(dayStartTR()),
      limit: "100",
    });
    bills = (ac.data ?? [])
      .filter((x) => BILL_EVENTS.has(x.event_type))
      .map((x) => ({ type: x.event_type, time: x.event_time, amount: findAmount(x.extra_data) }));
  } catch (e) {
    notes.push("ödeme kayıtları alınamadı");
  }

  const money2 = (v) => (v == null || v === "" ? null : Number(v) / DIV);
  return {
    id,
    name: info.name || id,
    status: Number(info.account_status),
    currency: info.currency || "",
    balance: money2(info.balance),
    lifetime: money2(info.amount_spent),
    cap: Number(info.spend_cap) ? money2(info.spend_cap) : null,
    disableReason: Number(info.disable_reason || 0),
    activeCampaigns: (camps.data ?? []).filter((c) => c.effective_status === "ACTIVE").length,
    badIds: (bad.data ?? []).map((a) => a.id).sort(),
    badNames: (bad.data ?? []).map((a) => a.name || a.id),
    spend: Number(row.spend ?? 0),
    msgs: getMsgs(row.actions),
    hours,
    bills,
    notes,
  };
}

async function send(text) {
  if (DRY) {
    console.log("--- TELEGRAM ---\n" + text + "\n");
    return;
  }
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: TG_CHAT, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!res.ok) console.error("Telegram hatası: HTTP " + res.status + " " + (await res.text().catch(() => "")));
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { lastReport: 0, acc: {} };
  }
}

const state = loadState();
state.acc ??= {};
const now = Date.now();
const doReport = FORCE_REPORT || !state.lastReport || (now - state.lastReport) / 60000 >= REPORT_GAP_MIN;
const alerts = [];
const cards = [];

const hh = (h) => String(h).padStart(2, "0");
const tl = (v) => money(v) + " TL";
const timeTR = (t) =>
  new Date(typeof t === "number" ? t * 1000 : t).toLocaleTimeString("tr-TR", {
    timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit",
  });

function buildCard(a, icon, rSpend, rMsgs, failed) {
  const cur = a.currency && a.currency !== "TRY" ? " " + a.currency : " TL";
  const m = (v) => money(v) + cur;
  const out = [];
  out.push(`${icon} <b>${esc(a.name)}</b> — ${STATUS[a.status] ?? a.status}`);
  out.push("");
  out.push("💳 <b>Ödeme</b>");
  out.push(a.balance == null ? "• Borç bakiye: alınamadı" : `• Borç bakiye: <b>${m(a.balance)}</b> (vergi dahil ≈ <b>${m(a.balance * (1 + TAX))}</b>)`);
  if (a.bills == null) out.push("• Bugünkü ödemeler: Meta'dan alınamadı");
  else if (!a.bills.length) out.push("• Bugün ödeme çekimi yok");
  else {
    for (const b of a.bills) {
      const amt = b.amount != null ? ` ${m(b.amount / DIV)} (vergi dahil ≈ ${m((b.amount / DIV) * (1 + TAX))})` : "";
      out.push(`• ${timeTR(b.time)} ${EVENT_TR[b.type] ?? b.type}${amt}`);
    }
  }
  if (failed.length) out.push("🚨 <b>Bugün başarısız ödeme var, kartı kontrol et!</b>");
  if (a.lifetime != null) out.push(`• Toplam çekilen (hesap açılışından beri): ${m(a.lifetime)} (vergi dahil ≈ ${m(a.lifetime * (1 + TAX))})`);
  if (a.cap != null) out.push(`• Harcama limiti: ${m(a.cap)}`);
  out.push("");
  out.push("📈 <b>Bugün</b>");
  out.push(`• Harcama: <b>${m(a.spend)}</b> (vergi dahil ≈ ${m(a.spend * (1 + TAX))})`);
  out.push(`• Mesaj: <b>${a.msgs}</b>` + (a.msgs ? ` (mesaj başı ${m(a.spend / a.msgs)})` : ""));
  out.push(`• Son rapordan beri: +${m(rSpend)} / +${rMsgs} mesaj`);
  out.push(`• Aktif kampanya: ${a.activeCampaigns}`);
  if (a.badIds.length) out.push(`• ⚠️ Sorunlu reklam: ${esc(a.badNames.slice(0, 3).join(", "))}`);
  out.push("");
  out.push("🕐 <b>Saatlik mesaj (00:00 → şimdi)</b>");
  if (a.hours == null) out.push("Saatlik döküm alınamadı");
  else if (!a.hours.length) out.push("Henüz veri yok");
  else {
    const rows = a.hours.map(
      (x) => `${hh(x.h)}:00  ${String(x.msgs).padStart(3)} mesaj  ${money(x.spend).padStart(9)} TL`
    );
    out.push("<pre>" + rows.join("\n") + "</pre>");
  }
  if (a.notes.length) out.push("ℹ️ " + a.notes.join(", "));
  return out.join("\n");
}

for (const id of ACCOUNTS) {
  const st = (state.acc[id] ??= { alerted: [] });
  const cur = new Map();
  let a;
  try {
    a = await readAccount(id);
  } catch (e) {
    cur.set("hata:" + e.message, `🚨 ${id}: veri alınamadı (${esc(e.message)})`);
    if (doReport) cards.push(`🚨 <b>${id}</b>: veri alınamadı (${esc(e.message)})`);
    for (const [k, m] of cur) if (!(st.alerted ?? []).includes(k)) alerts.push(m);
    st.alerted = [...cur.keys()];
    continue;
  }

  const elapsed = st.ts ? (now - st.ts) / 60000 : 0;
  let dSpend;
  let dMsgs;
  if (a.spend < (st.spend ?? 0)) {
    dSpend = a.spend; // yeni gün basladi
    dMsgs = a.msgs;
  } else {
    dSpend = a.spend - (st.spend ?? 0);
    dMsgs = Math.max(0, a.msgs - (st.msgs ?? 0));
  }
  st.idle = dSpend > 0 && dMsgs === 0 ? (st.idle ?? 0) + elapsed : 0;

  if (a.status !== 1) cur.set("hesap:" + a.status, `🚨 ${esc(a.name)}: hesap durumu "${STATUS[a.status] ?? a.status}"`);
  if (a.badIds.length)
    cur.set(
      "reklam:" + a.badIds.join(","),
      `⚠️ ${esc(a.name)}: ${a.badIds.length} reklam reddedildi/sorunlu: ${esc(a.badNames.slice(0, 3).join(", "))}`
    );
  const failed = (a.bills ?? []).filter((b) => /failed|decline/.test(b.type));
  if (failed.length) cur.set("odeme:" + failed.length, `🚨 ${esc(a.name)}: bugün ${failed.length} BAŞARISIZ ödeme denemesi`);
  if (st.idle >= IDLE_MIN)
    cur.set("sessiz", `⚠️ ${esc(a.name)}: ${(st.idle / 60).toFixed(1)} saattir harcama var ama yeni mesaj yok`);
  for (const [k, m] of cur) if (!(st.alerted ?? []).includes(k)) alerts.push(m);
  st.alerted = [...cur.keys()];

  const icon =
    a.status !== 1 ? "🚨" : a.badIds.length || failed.length || st.idle >= IDLE_MIN ? "⚠️" : a.activeCampaigns > 0 ? "✅" : "⏸";
  if (doReport) {
    const rSpend = a.spend < (st.rSpend ?? 0) ? a.spend : a.spend - (st.rSpend ?? 0);
    const rMsgs = a.msgs < (st.rMsgs ?? 0) ? a.msgs : a.msgs - (st.rMsgs ?? 0);
    st.rSpend = a.spend;
    st.rMsgs = a.msgs;
    cards.push(buildCard(a, icon, rSpend, rMsgs, failed));
  }

  st.spend = a.spend;
  st.msgs = a.msgs;
  st.ts = now;
}

if (alerts.length) await send("🔔 <b>UYARI</b>\n" + alerts.join("\n"));
if (doReport) {
  const time = timeTR(now / 1000);
  await send(`📊 <b>Reklam Raporu</b> — ${time}`);
  for (const c of cards) await send(c);
  state.lastReport = now;
}
fs.writeFileSync(STATE_FILE, JSON.stringify(state));
