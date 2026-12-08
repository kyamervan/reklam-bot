# Meta Reklam Takip Botu (sadece okuma)

Her 30 dakikada Meta reklam hesaplarini kontrol eder. Sorun varsa hemen, yoksa en az 55 dakikada bir rapor olarak Telegram'a yazar.
Reklam olusturmaz, durdurmaz, degistirmez. Token sadece `ads_read` izniyle verilmeli.

## Uyari kurallari
- Hesap durumu "Aktif" degilse (kapali, odeme sorunu vb.)
- Reddedilen veya sorunlu reklam varsa
- 2 saattir harcama var ama yeni mesaj yoksa (IDLE_MINUTES ile degisir)

## GitHub Secrets (Settings > Secrets and variables > Actions)
- META_TOKEN: sistem kullanicisi token'i (ads_read)
- TELEGRAM_TOKEN: BotFather'dan alinan bot token'i
- TELEGRAM_CHAT_ID: Telegram sohbet numaran
- ACCOUNT_IDS: reklam hesabi numaralari, virgulle ayrilmis (ornek: 123456789,987654321)

## Calistirma
Actions > ads-bot > Run workflow. Telegram'a rapor gelirse calisiyordur.

## Sorun olursa
- "veri alinamadi" uyarisi: token suresi dolmus ya da hesap sistem kullanicisina atanmamis olabilir.
- Mesaj sayisi 0 gorunuyorsa: reklamin hedefi mesaj degildir ya da Meta farkli bir olay turu kullaniyordur. MSG_ACTION_TYPE degiskeniyle degistirilir.
- Meta API surumu eskirse GRAPH_VERSION degiskenini guncelle (varsayilan v24.0).
