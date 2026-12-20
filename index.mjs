// Meta Reklam Takip Botu — SADECE OKUMA (reklam oluşturmaz, değiştirmez, durdurmaz).
// Rapor + anlık uyarı -> Telegram.  Node 20+, ek paket gerekmez.
//
// Dosya bölümleri:
//   1. AYARLAR          2. YARDIMCILAR        3. META API
//   4. VERİ OKUMA       5. ÖDEME ÖZETİ        6. UYARI KURALLARI
//   7. RAPOR METİNLERİ  8. TELEGRAM           9. ANA AKIŞ
import fs from "node:fs";

/* ═══════════════ 1. AYARLAR ═══════════════ */
const env = (k, d = "") => (process.env[k] ?? d).trim();
const CFG = {
  metaToken: env("META_TOKEN"),
  tgToken: env("TELEGRAM_TOKEN"),
  tgChat: env("TELEGRAM_CHAT_ID"),
  accounts: env("ACCOUNT_IDS").split(",").map((s) => s.trim().replace(/^act_/, "")).filter(Boolean),
  version: env("GRAPH_VERSION", "v24.0"),
  msgType: env("MSG_ACTION_TYPE", "onsite_conversion.messaging_conversation_started_7d"),
  forceReport: env("FORCE_REPORT") === "true",
  dry: env("DRY_RUN") === "true", // true: Telegram yerine ekrana yazar
  stateFile: env("STATE_FILE", "state.json"),
  idleMin: Number(env("IDLE_MINUTES", "120")), // harcama var, mesaj yok uyarısı
  reportGapMin: Number(env("REPORT_GAP_MINUTES", "50")), // raporlar arası en az süre
  repeatHours: Number(env("ALERT_REPEAT_HOURS", "3")), // sürüyen sorun kaç saatte bir tekrar hatırlatılsın
  taxRate: Number(env("TAX_RATE", "20")) / 100, // KDV oranı (%)
  minorDiv: Number(env("MINOR_DIVISOR", "100")), // Meta tutarları kuruş cinsinden verir
  loopSec: Number(env("LOOP_SECONDS", "0")), // >0 ise sunucuda sürekli döngü (VPS)
};
const TZ = "Europe/Istanbul";

const missing = [];
if (!CFG.metaToken) missing.push("META_TOKEN");
if (!CFG.tgToken) missing.push("TELEGRAM_TOKEN");
if (!CFG.tgChat) missing.push("TELEGRAM_CHAT_ID");
if (!CFG.accounts.length) missing.push("ACCOUNT_IDS");
if (missing.length) {
  console.error("Eksik ayar: " + missing.join(", "));
  process.exit(1);
}

const ACCOUNT_STATUS = {
  1: "Aktif", 2: "Kapalı", 3: "Ödeme sorunu", 7: "Risk incelemesinde",
  8: "Ödeme bekliyor", 9: "Ek süre", 100: "Kapanıyor", 101: "Kapalı",
};
const CAMPAIGN_STATUS = {
  ACTIVE: ["🟢", "Aktif"],
  PAUSED: ["⏸", "Durduruldu"],
  CAMPAIGN_PAUSED: ["⏸", "Durduruldu"],
  ADSET_PAUSED: ["⏸", "Reklam seti durdu"],
  DISAPPROVED: ["🔴", "Reddedildi"],
  WITH_ISSUES: ["⚠️", "Sorunlu"],
  PENDING_REVIEW: ["⏳", "İncelemede"],
  IN_PROCESS: ["⏳", "İşleniyor"],
  GONE: ["🗑", "Silinmiş/arşivlenmiş"],
};
const BILLING_EVENTS = {
  ad_account_billing_charge: { icon: "✅", label: "Ödeme alındı", sign: 1 },
  ad_account_billing_charge_failed: { icon: "❌", label: "Ödeme BAŞARISIZ", failed: true },
  ad_account_billing_decline: { icon: "❌", label: "Kart reddedildi", failed: true },
  ad_account_billing_refund: { icon: "↩️", label: "İade", sign: -1 },
  ad_account_billing_chargeback: { icon: "↩️", label: "Banka iadesi", sign: -1 },
  ad_account_billing_chargeback_reversal: { icon: "✅", label: "Banka iadesi iptal", sign: 1 },
};

/* ═══════════════ 2. YARDIMCILAR ═══════════════ */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const money = (n) =>
  Number(n).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const withTax = (v) => v * (1 + CFG.taxRate);

const MONTH_SHORT = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"];
const MONTH_LONG = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"];
// Sayı gelirse: 1e11 altı saniye (Meta unix zamanı), üstü milisaniye (Date.now())
const toDate = (t) => (typeof t === "number" ? new Date(t < 1e11 ? t * 1000 : t) : new Date(t));
const dayKey = (t) => new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(toDate(t)); // 2026-12-09
const clock = (t) =>
  toDate(t).toLocaleTimeString("tr-TR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
const startOfDayUnix = (key) => Math.floor(new Date(`${key}T00:00:00+03:00`).getTime() / 1000);
const dayLabel = (key) => `${key.slice(8, 10)} ${MONTH_SHORT[Number(key.slice(5, 7)) - 1]}`;
const monthLabel = (key) => `${MONTH_LONG[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;

const actionCount = (actions) =>
  Number((actions ?? []).find((x) => x.action_type === CFG.msgType)?.value ?? 0);
const minor = (v) => (v == null || v === "" ? null : Number(v) / CFG.minorDiv);

/* ═══════════════ 3. META API ═══════════════ */
class MetaError extends Error {
  constructor(message, code, sub) {
    super(message);
    this.code = code;
    this.sub = sub;
  }
}
const TRANSIENT = new Set([1, 2, 4, 17, 32, 341, 613]); // geçici hatalar: tekrar denenir

async function graph(path, params = {}) {
  const url = new URL(`https://graph.facebook.com/${CFG.version}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("access_token", CFG.metaToken);
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let transient = false;
    try {
      const res = await fetch(url);
      const json = await res.json().catch(() => ({}));
      if (res.ok && !json.error) return json;
      const e = json.error ?? {};
      last = new MetaError(e.message || `HTTP ${res.status}`, e.code, e.error_subcode);
      transient = TRANSIENT.has(e.code) || res.status >= 500;
    } catch (err) {
      last = err; // ağ hatası
      transient = true;
    }
    if (!transient || attempt === 3) throw last;
    await sleep(attempt * 2000);
  }
}

// Sayfalı listeleri sonuna kadar okur.
async function graphAll(path, params, maxPages = 10) {
  const data = [];
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const json = await graph(path, after ? { ...params, after } : params);
    data.push(...(json.data ?? []));
    after = json.paging?.next ? json.paging.cursors?.after : null;
    if (!after) return { data, truncated: false };
  }
  return { data, truncated: true };
}

/* ═══════════════ 4. VERİ OKUMA ═══════════════ */
// Ödeme tutarı extra_data içinde gelir (yapısı değişebilir); bulunamazsa null.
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

async function readPayments(id, sinceUnix) {
  const { data, truncated } = await graphAll(
    `act_${id}/activities`,
    { fields: "event_type,event_time,extra_data", since: String(sinceUnix), limit: "200" },
    15
  );
  const list = data
    .filter((x) => BILLING_EVENTS[x.event_type])
    .map((x) => ({
      type: x.event_type,
      time: x.event_time,
      day: dayKey(x.event_time),
      amount: minor(findAmount(x.extra_data)),
    }));
  return { list, truncated };
}

async function readHourly(id) {
  const r = await graph(`act_${id}/insights`, {
    fields: "spend,actions",
    date_preset: "today",
    breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
    limit: "50",
  });
  return (r.data ?? [])
    .map((x) => ({
      hour: Number(String(x.hourly_stats_aggregated_by_advertiser_time_zone).slice(0, 2)),
      spend: Number(x.spend ?? 0),
      msgs: actionCount(x.actions),
    }))
    .sort((a, b) => a.hour - b.hour);
}

// Kampanya + bütçe + reklam bazında bugünkü veri.
async function readCampaigns(id) {
  const campaigns = await graphAll(`act_${id}/campaigns`, {
    fields: "name,effective_status,daily_budget,lifetime_budget",
    effective_status: JSON.stringify(["ACTIVE", "PAUSED", "WITH_ISSUES", "PENDING_REVIEW", "DISAPPROVED", "IN_PROCESS"]),
    limit: "100",
  });
  const rows = new Map(
    campaigns.data.map((c) => [
      c.id,
      {
        id: c.id,
        name: c.name || c.id,
        status: c.effective_status,
        dailyBudget: minor(c.daily_budget) || 0,
        lifetimeBudget: minor(c.lifetime_budget) || 0,
        spend: 0,
        msgs: 0,
        ads: [],
      },
    ])
  );
  return rows;
}

async function attachBudgetsAndStats(id, rows, notes, full) {
  // Bütçe kampanyada yoksa aktif reklam setlerinin günlük bütçelerinin toplamı alınır.
  try {
    const sets = await graphAll(`act_${id}/adsets`, {
      fields: "campaign_id,daily_budget,lifetime_budget",
      effective_status: JSON.stringify(["ACTIVE"]),
      limit: "200",
    });
    for (const s of sets.data) {
      const row = rows.get(s.campaign_id);
      if (!row) continue;
      row.setDaily = (row.setDaily ?? 0) + (minor(s.daily_budget) || 0);
      row.setLifetime = (row.setLifetime ?? 0) + (minor(s.lifetime_budget) || 0);
    }
  } catch {
    notes.push("bütçe okunamadı");
  }
  if (!full) return;
  try {
    const ads = await graphAll(`act_${id}/insights`, {
      level: "ad",
      fields: "ad_id,ad_name,campaign_id,campaign_name,spend,actions",
      date_preset: "today",
      limit: "200",
    });
    for (const a of ads.data) {
      let row = rows.get(a.campaign_id);
      if (!row) {
        // Listede olmayan (silinmiş/arşivlenmiş) kampanyanın bugünkü harcaması da gösterilsin
        row = { id: a.campaign_id, name: a.campaign_name || a.campaign_id, status: "GONE", dailyBudget: 0, lifetimeBudget: 0, spend: 0, msgs: 0, ads: [] };
        rows.set(a.campaign_id, row);
      }
      const spend = Number(a.spend ?? 0);
      const msgs = actionCount(a.actions);
      row.spend += spend;
      row.msgs += msgs;
      row.ads.push({ name: a.ad_name || a.ad_id, spend, msgs });
    }
  } catch {
    notes.push("kampanya verisi okunamadı");
  }
  // Listede çıkmayan kampanyaların gerçek durumunu tek tek sor (silinmiş mi, hâlâ aktif mi?)
  for (const row of rows.values()) {
    if (row.status !== "GONE") continue;
    try {
      const c = await graph(row.id, { fields: "effective_status,configured_status,updated_time" });
      row.realStatus = c.effective_status;
      row.updated = c.updated_time;
    } catch {
      row.realStatus = null;
    }
  }
}

// Bir hesabın tüm verisini toplar. full=false: sadece uyarı için gereken hafif okuma.
async function readAccount(id, { full, sinceUnix }) {
  const notes = [];
  let info;
  try {
    info = await graph(`act_${id}`, {
      fields: "name,account_status,currency,balance,amount_spent,spend_cap",
    });
  } catch (e) {
    if (e instanceof MetaError && e.code !== 100) throw e; // engel/token hatası: yukarı fırlat
    info = await graph(`act_${id}`, { fields: "name,account_status,currency" });
    notes.push("bakiye okunamadı");
  }

  const rows = await readCampaigns(id);
  await attachBudgetsAndStats(id, rows, notes, full);

  const bad = await graph(`act_${id}/ads`, {
    fields: "name",
    effective_status: JSON.stringify(["DISAPPROVED", "WITH_ISSUES"]),
    limit: "50",
  });
  const today = await graph(`act_${id}/insights`, { fields: "spend,actions", date_preset: "today" });
  const t = today.data?.[0] ?? {};

  let payments = null;
  try {
    payments = await readPayments(id, sinceUnix);
  } catch {
    notes.push("ödeme kayıtları okunamadı");
  }
  let hours = null;
  if (full) {
    try {
      hours = await readHourly(id);
    } catch {
      notes.push("saatlik döküm okunamadı");
    }
  }

  const campaigns = [...rows.values()];
  return {
    id,
    name: info.name || id,
    status: Number(info.account_status),
    currency: !info.currency || info.currency === "TRY" ? "TL" : info.currency,
    balance: minor(info.balance),
    lifetime: minor(info.amount_spent),
    cap: Number(info.spend_cap) ? minor(info.spend_cap) : null,
    campaigns,
    activeCampaigns: campaigns.filter((c) => c.status === "ACTIVE").length,
    badNames: (bad.data ?? []).map((a) => a.name || a.id),
    badKey: (bad.data ?? []).map((a) => a.id).sort().join(","),
    spend: Number(t.spend ?? 0),
    msgs: actionCount(t.actions),
    hours,
    payments,
    notes,
  };
}

/* ═══════════════ 5. ÖDEME ÖZETİ ═══════════════ */
function summarizePayments(payments, todayKey) {
  const s = {
    todayList: [], todayTotal: 0, todayCount: 0,
    monthTotal: 0, monthCount: 0, failedToday: 0,
    byDay: new Map(), truncated: !!payments?.truncated,
  };
  const monthPrefix = todayKey.slice(0, 7);
  for (const p of payments?.list ?? []) {
    const meta = BILLING_EVENTS[p.type];
    if (p.day === todayKey) {
      s.todayList.push(p);
      if (meta.failed) s.failedToday++;
    }
    if (!meta.sign || p.amount == null || !p.day.startsWith(monthPrefix)) continue;
    const value = meta.sign * p.amount;
    s.monthTotal += value;
    s.monthCount++;
    const day = s.byDay.get(p.day) ?? { total: 0, count: 0 };
    day.total += value;
    day.count++;
    s.byDay.set(p.day, day);
    if (p.day === todayKey) {
      s.todayTotal += value;
      s.todayCount++;
    }
  }
  s.todayList.sort((a, b) => toDate(a.time) - toDate(b.time));
  return s;
}

/* ═══════════════ 6. UYARI KURALLARI ═══════════════ */
// conds: sürüp giden durumlar (ALERT_REPEAT_HOURS saatte bir hatırlatılır, düzelince "düzeldi" denir)
// events: tek seferlik olaylar
function accountAlerts(a, st, pay, elapsedMin, spendDelta, msgDelta) {
  const conds = new Map();
  const events = [];
  const name = esc(a.name);

  if (a.status !== 1)
    conds.set("hesap", `🚨 ${name}: hesap durumu "${ACCOUNT_STATUS[a.status] ?? a.status}"`);
  if (a.badNames.length)
    conds.set("reklam", `⚠️ ${name}: ${a.badNames.length} reklam reddedildi/sorunlu: ${esc(a.badNames.slice(0, 3).join(", "))}`);
  if (pay.failedToday)
    conds.set("odeme", `🚨 ${name}: bugün ${pay.failedToday} BAŞARISIZ ödeme denemesi, kartı kontrol et`);

  st.idle = spendDelta > 0 && msgDelta === 0 ? (st.idle ?? 0) + elapsedMin : 0;
  if (st.idle >= CFG.idleMin)
    conds.set("sessiz", `⚠️ ${name}: ${(st.idle / 60).toFixed(1)} saattir harcama var ama yeni mesaj yok`);

  // Çalışan kampanyaların hepsi durduysa tek seferlik haber ver
  if (a.activeCampaigns === 0 && (st.lastActive ?? 0) > 0) {
    const why = a.status !== 1 ? `hesap "${ACCOUNT_STATUS[a.status] ?? a.status}"` : pay.failedToday ? "başarısız ödeme var" : "ödeme/limit/elle durdurma olabilir";
    events.push(`⏸ ${name}: tüm kampanyalar durdu (önceden ${st.lastActive} aktifti) — ${why}`);
  }
  st.lastActive = a.activeCampaigns;
  return { conds, events };
}

function apiErrorHint(err) {
  const msg = String(err.message || err);
  if (/blocked|restricted/i.test(msg))
    return "Meta bu erişimi engellemiş. business.facebook.com → Hesap Kalitesi ve developers.facebook.com → uygulama bildirimlerini kontrol et; istenen doğrulamayı tamamla.";
  if (err.code === 190) return "Token geçersiz ya da süresi dolmuş. Yeni token üret ve META_TOKEN'ı güncelle.";
  if (err.code === 200 || err.code === 10) return "İzin sorunu: sistem kullanıcısının hesaba ve uygulamaya erişimini kontrol et.";
  return "";
}

// Uyarıları gönderilecek mesajlara çevirir; durum kaydı holder.alerts içinde tutulur.
function dispatchAlerts(holder, conds, events, now, out) {
  holder.alerts ??= {};
  const repeatMs = CFG.repeatHours * 3600e3;
  for (const [key, text] of conds) {
    const prev = holder.alerts[key];
    if (!prev || now - prev.ts >= repeatMs) {
      out.push(prev ? "🔁 " + text : text);
      holder.alerts[key] = { ts: now, text };
    } else prev.text = text;
  }
  for (const [key, prev] of Object.entries(holder.alerts)) {
    if (conds.has(key)) continue;
    out.push("✅ Düzeldi: " + prev.text.split("\n")[0].replace(/^\S+\s/, ""));
    delete holder.alerts[key];
  }
  out.push(...events);
}

/* ═══════════════ 7. RAPOR METİNLERİ ═══════════════ */
const LINE = "━━━━━━━━━━━━━━";

function accountIcon(a, pay, st) {
  if (a.status !== 1) return "🚨";
  if (a.badNames.length || pay.failedToday || (st.idle ?? 0) >= CFG.idleMin) return "⚠️";
  return a.activeCampaigns > 0 ? "✅" : "⏸";
}

function budgetText(c, cur) {
  if (c.dailyBudget) return `${money(c.dailyBudget)} ${cur}/gün`;
  if (c.lifetimeBudget) return `${money(c.lifetimeBudget)} ${cur} (toplam)`;
  if (c.setDaily) return `${money(c.setDaily)} ${cur}/gün (reklam seti)`;
  if (c.setLifetime) return `${money(c.setLifetime)} ${cur} (toplam, reklam seti)`;
  return "—";
}

function campaignLines(a) {
  const shown = a.campaigns
    .filter((c) => c.status === "ACTIVE" || c.spend > 0)
    .sort((x, y) => (y.status === "ACTIVE") - (x.status === "ACTIVE") || y.spend - x.spend);
  if (!shown.length) return ["Çalışan kampanya yok."];
  const out = [];
  for (const c of shown) {
    let [icon, label] = CAMPAIGN_STATUS[c.status] ?? ["•", c.status];
    if (c.status === "GONE" && c.realStatus) {
      const real = { DELETED: "Silinmiş", ARCHIVED: "Arşivlenmiş" }[c.realStatus];
      [icon, label] = real ? ["🗑", real] : ["❗", `Durumu: ${c.realStatus} (listede çıkmıyor, kontrol et)`];
      if (c.updated) label += ` · son değişiklik ${clock(c.updated)}`;
    }
    out.push(`${icon} <b>${esc(c.name)}</b> — ${label}`);
    out.push(`   Bütçe: ${budgetText(c, a.currency)}`);
    out.push(`   Bugün: ${money(c.spend)} ${a.currency} · ${c.msgs} mesaj` + (c.msgs ? ` · mesaj başı ${money(c.spend / c.msgs)} ${a.currency}` : ""));
    if (c.ads.length > 1)
      for (const ad of c.ads.sort((x, y) => y.spend - x.spend))
        out.push(`   └ ${esc(ad.name)}: ${ad.msgs} mesaj · ${money(ad.spend)} ${a.currency}`);
  }
  return out;
}

function summaryMessage(a, icon, pay, rSpend, rMsgs, todayKey) {
  const cur = a.currency;
  const m = (v) => `${money(v)} ${cur}`;
  const tax = (v) => `+KDV ${money(withTax(v))}`;
  const out = [`${icon} <b>${esc(a.name)}</b> · ${ACCOUNT_STATUS[a.status] ?? a.status}`, LINE];

  out.push("💳 <b>ÖDEME</b>");
  out.push(a.balance == null ? "• Borç bakiye: okunamadı" : `• Borç bakiye: <b>${m(a.balance)}</b> (${tax(a.balance)})`);
  if (a.payments == null) out.push("• Ödeme kayıtları okunamadı");
  else {
    out.push(
      pay.todayCount
        ? `• Bugün çekilen: <b>${m(pay.todayTotal)}</b> (${tax(pay.todayTotal)})`
        : "• Bugün çekilen: yok"
    );
    for (const p of pay.todayList) {
      const meta = BILLING_EVENTS[p.type];
      out.push(`     ${clock(p.time)}  ${meta.icon} ${meta.label}` + (p.amount != null && !meta.failed ? `  ${m(p.amount)}` : ""));
    }
    out.push(
      pay.monthCount
        ? `• ${monthLabel(todayKey)}: <b>${m(pay.monthTotal)}</b> (${tax(pay.monthTotal)}) · ${pay.monthCount} ödeme`
        : `• ${monthLabel(todayKey)}: ödeme yok`
    );
  }
  if (pay.failedToday) out.push("🚨 <b>Bugün başarısız ödeme var, kartı kontrol et!</b>");
  if (a.cap != null) out.push(`• Harcama limiti: ${m(a.cap)}`);

  out.push("", "📈 <b>BUGÜN</b> (bu firmanın toplamı)");
  out.push(`• Harcama: <b>${m(a.spend)}</b> (${tax(a.spend)})`);
  out.push(`• Mesaj: <b>${a.msgs}</b>` + (a.msgs ? ` · mesaj başı ${m(a.spend / a.msgs)}` : ""));
  out.push(`• Son rapordan beri: +${m(rSpend)} · +${rMsgs} mesaj`);

  out.push("", "📣 <b>KAMPANYALAR</b>", ...campaignLines(a));
  const listed = a.campaigns.reduce((t, c) => t + c.spend, 0);
  const listedMsgs = a.campaigns.reduce((t, c) => t + c.msgs, 0);
  if (a.spend - listed > 1 || a.msgs - listedMsgs > 0)
    out.push(`ℹ️ Kampanyalara dağıtılamayan: ${m(Math.max(0, a.spend - listed))} · ${Math.max(0, a.msgs - listedMsgs)} mesaj`);
  if (a.badNames.length) out.push(`⚠️ Sorunlu reklam: ${esc(a.badNames.slice(0, 3).join(", "))}`);
  if (a.lifetime != null) out.push("", `ℹ️ Açılıştan beri çekilen: ${m(a.lifetime)} (${tax(a.lifetime)})`);
  if (a.notes.length) out.push("ℹ️ " + a.notes.join(", "));
  return out.join("\n");
}

// Saatlik tablo: mesaj sayısı çubukla gösterilir.
function hourlyMessage(a) {
  const out = ["🕐 <b>SAATLİK</b> (00:00 → şimdi)"];
  if (a.hours == null) out.push("Saatlik döküm okunamadı.");
  else if (!a.hours.length) out.push("Henüz veri yok.");
  else {
    const rows = a.hours.map((x) => {
      const bar = "█".repeat(Math.min(x.msgs, 10)).padEnd(10, "·");
      return `${String(x.hour).padStart(2, "0")}:00 ${bar} ${String(x.msgs).padStart(3)} msj ${String(Math.round(x.spend)).padStart(5)} ${a.currency}`;
    });
    out.push("<pre>" + rows.join("\n") + "</pre>");
  }
  return out.join("\n");
}

// Tüm firmaların toplam borç bakiyesi (ödenmesi gereken tutar) — ayrı mesaj
function payableMessage(rows, failedIds) {
  const out = ["💰 <b>ÖDENECEK TUTAR</b> (borç bakiye)"];
  const lines = ["Firma                  KDV hariç  KDV dahil"];
  const totals = new Map();
  for (const r of rows) {
    const name = r.name.length > 20 ? r.name.slice(0, 19) + "…" : r.name;
    if (r.balance == null) {
      lines.push(`${esc(name).padEnd(20)}  okunamadı`);
      continue;
    }
    lines.push(`${esc(name).padEnd(20)} ${money(r.balance).padStart(10)} ${money(withTax(r.balance)).padStart(10)}`);
    totals.set(r.cur, (totals.get(r.cur) ?? 0) + r.balance);
  }
  out.push("<pre>" + lines.join("\n") + "</pre>");
  for (const [cur, t] of totals) out.push(`<b>TOPLAM: ${money(t)} ${cur}</b> (KDV dahil ${money(withTax(t))} ${cur})`);
  if (failedIds.length) out.push(`⚠️ Okunamayan hesap var, toplama dahil değil: ${failedIds.join(", ")}`);
  return out.join("\n");
}

// Her firmanın aktif kampanya bütçeleri — tek mesaj
function budgetMessage(accounts) {
  const out = ["📣 <b>REKLAM BÜTÇELERİ</b> (aktif kampanyalar)", ""];
  for (const a of accounts) {
    const active = a.campaigns.filter((c) => c.status === "ACTIVE");
    out.push(`<b>${esc(a.name)}</b>`);
    if (!active.length) {
      out.push("   Aktif kampanya yok", "");
      continue;
    }
    const daily = active.reduce((t, c) => t + (c.dailyBudget || c.setDaily || 0), 0);
    const lifetime = active.reduce((t, c) => t + (!c.dailyBudget && !c.setDaily ? c.lifetimeBudget || c.setLifetime || 0 : 0), 0);
    let head = daily ? `   Günlük bütçe: <b>${money(daily)} ${a.currency}</b>` : "";
    if (lifetime) head += (head ? " + " : "   ") + `toplam bütçe ${money(lifetime)} ${a.currency}`;
    out.push(head || "   Bütçe okunamadı");
    if (daily) out.push(`   Bugün harcanan: ${money(a.spend)} ${a.currency} (%${Math.round((a.spend / daily) * 100)})`);
    for (const c of active) out.push(`   • ${esc(c.name)}: ${budgetText(c, a.currency)}`);
    out.push("");
  }
  return out.join("\n");
}

function paymentsByDayMessage(a, pay, todayKey) {
  const out = [`🧾 <b>${esc(a.name)} — ${monthLabel(todayKey)} ödemeleri (gün gün)</b>`];
  if (a.payments == null) return out.concat("Ödeme kayıtları okunamadı.").join("\n");
  if (!pay.byDay.size) return out.concat("Bu ay ödeme çekimi yok.").join("\n");
  const days = [...pay.byDay.keys()].sort();
  const rows = ["Gün    Adet       Tutar   KDV dahil"];
  for (const d of days) {
    const x = pay.byDay.get(d);
    rows.push(`${dayLabel(d)}  ${String(x.count).padStart(3)}  ${money(x.total).padStart(10)}  ${money(withTax(x.total)).padStart(10)}`);
  }
  rows.push(`TOPLAM ${String(pay.monthCount).padStart(3)}  ${money(pay.monthTotal).padStart(10)}  ${money(withTax(pay.monthTotal)).padStart(10)}`);
  out.push("<pre>" + rows.join("\n") + "</pre>");
  out.push(`Para birimi: ${a.currency}`);
  if (pay.truncated) out.push("ℹ️ Kayıt çok fazla, ay başı eksik olabilir.");
  return out.join("\n");
}

/* ═══════════════ 8. TELEGRAM ═══════════════ */
let sendFailed = false;
async function send(text) {
  if (CFG.dry) {
    console.log("--- TELEGRAM ---\n" + text + "\n");
    return;
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${CFG.tgToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: CFG.tgChat, text: text.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }),
      });
      if (res.ok) return;
      console.error(`Telegram hatası: HTTP ${res.status} ${await res.text().catch(() => "")}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      console.error("Telegram bağlantı hatası: " + e.message);
    }
    await sleep(attempt * 1500);
  }
  sendFailed = true; // GitHub'da çalışma kırmızı olur, e-posta gelir
}

/* ═══════════════ 9. ANA AKIŞ ═══════════════ */
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(CFG.stateFile, "utf8"));
  } catch {
    return { lastReport: 0, acc: {}, global: {} };
  }
}

async function runOnce() {
  const state = loadState();
  state.acc ??= {};
  state.global ??= {};
  const now = Date.now();
  const todayKey = dayKey(now);
  const hourKey = `${todayKey} ${new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(now)}`;
  const doReport = CFG.forceReport || state.lastReportHour !== hourKey; // her saat başında bir kez
  const sinceUnix = startOfDayUnix(doReport ? todayKey.slice(0, 7) + "-01" : todayKey);

  const alertMsgs = [];
  const cards = [];
  const overview = [];
  const payable = [];
  const budgetAccounts = [];
  const failures = [];

  for (const id of CFG.accounts) {
    const st = (state.acc[id] ??= {});
    let a;
    try {
      a = await readAccount(id, { full: doReport, sinceUnix });
    } catch (e) {
      failures.push({ id, err: e });
      continue;
    }

    const pay = summarizePayments(a.payments, todayKey);
    const elapsed = st.ts ? (now - st.ts) / 60000 : 0;
    const newDay = a.spend < (st.spend ?? 0);
    const spendDelta = newDay ? a.spend : a.spend - (st.spend ?? 0);
    const msgDelta = newDay ? a.msgs : Math.max(0, a.msgs - (st.msgs ?? 0));

    const { conds, events } = accountAlerts(a, st, pay, elapsed, spendDelta, msgDelta);
    dispatchAlerts(st, conds, events, now, alertMsgs);

    if (doReport) {
      const rSpend = a.spend < (st.rSpend ?? 0) ? a.spend : a.spend - (st.rSpend ?? 0);
      const rMsgs = a.msgs < (st.rMsgs ?? 0) ? a.msgs : a.msgs - (st.rMsgs ?? 0);
      st.rSpend = a.spend;
      st.rMsgs = a.msgs;
      const icon = accountIcon(a, pay, st);
      const card = summaryMessage(a, icon, pay, rSpend, rMsgs, todayKey);
      const hourly = hourlyMessage(a);
      // Telegram sınırı 4096 karakter: sığıyorsa tek mesaj, sığmıyorsa ayrı
      if (card.length + hourly.length < 3700) cards.push(card + "\n\n" + hourly);
      else cards.push(card, hourly);
      cards.push(paymentsByDayMessage(a, pay, todayKey));
      payable.push({ name: a.name, cur: a.currency, balance: a.balance });
      budgetAccounts.push(a);
      overview.push(
        `${icon} <b>${esc(a.name)}</b>\n      ${money(a.spend)} ${a.currency} · ${a.msgs} mesaj` +
          (a.balance != null ? ` · borç ${money(a.balance)}` : "") + (a.activeCampaigns ? "" : " · kampanya yok")
      );
    }
    st.spend = a.spend;
    st.msgs = a.msgs;
    st.ts = now;
  }

  // API hataları: hepsi aynı hatayı veriyorsa tek uyarı, değilse hesap bazında
  const apiConds = new Map();
  if (failures.length) {
    const first = failures[0].err;
    const allSame = failures.length > 1 && failures.every((f) => f.err.message === first.message);
    const hint = apiErrorHint(first);
    if (allSame)
      apiConds.set("api", `🚨 Meta API hatası (${failures.length} hesap): ${esc(first.message)}${hint ? "\n👉 " + esc(hint) : ""}`);
    else
      for (const f of failures)
        apiConds.set("api:" + f.id, `🚨 ${f.id}: veri alınamadı (${esc(f.err.message)})${apiErrorHint(f.err) ? "\n👉 " + esc(apiErrorHint(f.err)) : ""}`);
    if (doReport) for (const f of failures) overview.push(`🚨 <b>${f.id}</b>\n      veri alınamadı`);
  }
  // Hata sürerken tekrar hatırlatma (daha sık): 1 saat
  const savedRepeat = CFG.repeatHours;
  CFG.repeatHours = Math.min(savedRepeat, 1);
  dispatchAlerts(state.global, apiConds, [], now, alertMsgs);
  CFG.repeatHours = savedRepeat;

  for (const m of alertMsgs) await send("🔔 " + m);
  if (doReport) {
    await send(`📊 <b>Reklam Raporu</b> — ${clock(now)}\n${LINE}\n${overview.join("\n")}`);
    for (const c of cards) await send(c);
    await send(payableMessage(payable, failures.map((f) => f.id)));
    // Bütçe mesajı 4096 karakteri aşarsa firma sınırından böl
    const bm = budgetMessage(budgetAccounts);
    if (bm.length <= 3800) await send(bm);
    else
      for (let i = 0; i < budgetAccounts.length; i += 5) await send(budgetMessage(budgetAccounts.slice(i, i + 5)));
    state.lastReportHour = hourKey;
    state.lastReport = now;
  }
  fs.writeFileSync(CFG.stateFile, JSON.stringify(state));
}

async function main() {
  do {
    try {
      await runOnce();
    } catch (e) {
      console.error(e);
      await send(`🚨 Bot hatası: ${esc(e.message)}`);
      sendFailed = true;
    }
    if (CFG.loopSec > 0) await sleep(CFG.loopSec * 1000);
  } while (CFG.loopSec > 0);
  if (sendFailed) process.exitCode = 1;
}

await main();
