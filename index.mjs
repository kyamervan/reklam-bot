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
const REPORT_GAP_MIN = Number(E("REPORT_GAP_MINUTES", "55"));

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

async function readAccount(id) {
  const info = await graph(`act_${id}`, { fields: "name,account_status,currency" });
  const camps = await graph(`act_${id}/campaigns`, { fields: "effective_status", limit: "200" });
  const bad = await graph(`act_${id}/ads`, {
    fields: "name,effective_status",
    effective_status: JSON.stringify(["DISAPPROVED", "WITH_ISSUES"]),
    limit: "50",
  });
  const ins = await graph(`act_${id}/insights`, { fields: "spend,actions", date_preset: "today" });
  const row = ins.data?.[0] ?? {};
  const msgs = Number((row.actions ?? []).find((a) => a.action_type === MSG_TYPE)?.value ?? 0);
  return {
    id,
    name: info.name || id,
    status: Number(info.account_status),
    currency: info.currency || "",
    activeCampaigns: (camps.data ?? []).filter((c) => c.effective_status === "ACTIVE").length,
    badIds: (bad.data ?? []).map((a) => a.id).sort(),
    badNames: (bad.data ?? []).map((a) => a.name || a.id),
    spend: Number(row.spend ?? 0),
    msgs,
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
    body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.error("Telegram hatası: HTTP " + res.status);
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
const lines = [];
let totalSpend = 0;
let totalMsgs = 0;

for (const id of ACCOUNTS) {
  const st = (state.acc[id] ??= { alerted: [] });
  const cur = new Map();
  let a;
  try {
    a = await readAccount(id);
  } catch (e) {
    cur.set("hata:" + e.message, `🚨 ${id}: veri alınamadı (${e.message})`);
    lines.push(`🚨 ${id}: veri alınamadı`);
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

  if (a.status !== 1) cur.set("hesap:" + a.status, `🚨 ${a.name}: hesap durumu "${STATUS[a.status] ?? a.status}"`);
  if (a.badIds.length)
    cur.set(
      "reklam:" + a.badIds.join(","),
      `⚠️ ${a.name}: ${a.badIds.length} reklam reddedildi/sorunlu: ${a.badNames.slice(0, 3).join(", ")}`
    );
  if (st.idle >= IDLE_MIN)
    cur.set("sessiz", `⚠️ ${a.name}: ${(st.idle / 60).toFixed(1)} saattir harcama var ama yeni mesaj yok`);
  for (const [k, m] of cur) if (!(st.alerted ?? []).includes(k)) alerts.push(m);
  st.alerted = [...cur.keys()];

  const icon =
    a.status !== 1 ? "🚨" : a.badIds.length || st.idle >= IDLE_MIN ? "⚠️" : a.activeCampaigns > 0 ? "✅" : "⏸";
  let line = `${icon} ${a.name}: ${STATUS[a.status] ?? a.status} | ${a.activeCampaigns} aktif kampanya | Bugün ${money(a.spend)} ${a.currency} | ${a.msgs} mesaj`;
  if (doReport) {
    const rSpend = a.spend < (st.rSpend ?? 0) ? a.spend : a.spend - (st.rSpend ?? 0);
    const rMsgs = a.msgs < (st.rMsgs ?? 0) ? a.msgs : a.msgs - (st.rMsgs ?? 0);
    line += ` | Son saat +${money(rSpend)} / +${rMsgs} mesaj`;
    st.rSpend = a.spend;
    st.rMsgs = a.msgs;
  }
  lines.push(line);
  totalSpend += a.spend;
  totalMsgs += a.msgs;

  st.spend = a.spend;
  st.msgs = a.msgs;
  st.ts = now;
}

if (alerts.length) await send("🔔 UYARI\n" + alerts.join("\n"));
if (doReport) {
  const time = new Date(now).toLocaleTimeString("tr-TR", {
    timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit",
  });
  await send(`📊 ${time} Reklam Raporu\n${lines.join("\n")}\nToplam bugün: ${money(totalSpend)} | ${totalMsgs} mesaj`);
  state.lastReport = now;
}
fs.writeFileSync(STATE_FILE, JSON.stringify(state));
