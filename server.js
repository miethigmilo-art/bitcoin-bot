process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
require('dotenv').config();
const express    = require('express');
const axios      = require('axios');
const fs         = require('fs');
const nodemailer = require('nodemailer');
const app        = express();
app.use(express.json());

// ── Konten ────────────────────────────────────────────
const KONTO_KONSERVATIV = {
  apiKey: process.env.API_KEY_BTC_KONSERVATIV,
  email:  process.env.EMAIL_BTC_KONSERVATIV,
  password: process.env.PASSWORD_BTC_KONSERVATIV,
  baseUrl: process.env.BASE_URL || 'https://api-capital.backend.capitalinterface.com',
  cst: null, token: null
};
const KONTO_AGGRESSIV = {
  apiKey: process.env.API_KEY_BTC_AGGRESSIV,
  email:  process.env.EMAIL_BTC_AGGRESSIV,
  password: process.env.PASSWORD_BTC_AGGRESSIV,
  baseUrl: process.env.BASE_URL || 'https://api-capital.backend.capitalinterface.com',
  cst: null, token: null
};

// ── Strategien ────────────────────────────────────────
const STRATEGIEN = {
  konservativ: {
    konto:         KONTO_KONSERVATIV,
    epic:          'CS.D.BITCOIN.CFD.IP',
    riskPct:       1.0,
    leverage:      2,
    maxDrawdownPct: 20,
    startEquity:   1000,
    tagsStop:      true,   // +5% Tagesgewinn-Stop
    minRRR:        2.0
  },
  aggressiv: {
    konto:         KONTO_AGGRESSIV,
    epic:          'CS.D.BITCOIN.CFD.IP',
    riskPct:       2.5,
    leverage:      2,
    maxDrawdownPct: 30,
    startEquity:   1000,
    minRRR:        1.5
  }
};

const ALLE_STRATEGIEN = Object.keys(STRATEGIEN);

// ── Datenpfade ────────────────────────────────────────
const DATA_DIR    = process.env.DATA_DIR || './data';
const EQUITY_FILE = `${DATA_DIR}/equity.json`;
const TRADES_FILE = `${DATA_DIR}/trades.json`;

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ── State ─────────────────────────────────────────────
let equityVerlauf  = {};   // { strategie: [{ts, equity}] }
let tradeVerlauf   = {};   // { strategie: [{...}] }
let letzteEquity   = {};   // { strategie: number }
let tagsstopEquity = {};   // { strategie: number } — Equity beim Tagesstart
let letzterTrade   = {};   // { strategie: timestamp } — Duplicate-Guard

ALLE_STRATEGIEN.forEach(s => {
  equityVerlauf[s]  = [];
  tradeVerlauf[s]   = [];
  letzteEquity[s]   = STRATEGIEN[s].startEquity;
  tagsstopEquity[s] = STRATEGIEN[s].startEquity;
  letzterTrade[s]   = 0;
});

// ── Persistenz laden ──────────────────────────────────
function ladeDaten() {
  try {
    if (fs.existsSync(EQUITY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(EQUITY_FILE, 'utf8'));
      ALLE_STRATEGIEN.forEach(s => {
        if (raw[s]) {
          equityVerlauf[s] = raw[s];
          if (raw[s].length > 0) letzteEquity[s] = raw[s][raw[s].length - 1].equity;
        }
      });
    }
    if (fs.existsSync(TRADES_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8'));
      ALLE_STRATEGIEN.forEach(s => { if (raw[s]) tradeVerlauf[s] = raw[s]; });
    }
    console.log('📂 Daten geladen');
  } catch (e) { console.error('❌ Laden:', e.message); }
}

function speichereDaten() {
  try {
    fs.writeFileSync(EQUITY_FILE, JSON.stringify(equityVerlauf, null, 2));
    fs.writeFileSync(TRADES_FILE, JSON.stringify(tradeVerlauf, null, 2));
  } catch (e) { console.error('❌ Speichern:', e.message); }
}

ladeDaten();

// ── Hilfsfunktionen ───────────────────────────────────
function datumBerlin(iso) {
  return new Date(iso).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' });
}

async function sendTelegram(text) {
  try {
    if (!process.env.TELEGRAM_TOKEN || !process.env.TELEGRAM_CHAT_ID) return;
    await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_TOKEN}/sendMessage`,
      { chat_id: process.env.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML' }
    );
  } catch (e) { console.error('❌ Telegram:', e.message); }
}

// ── Capital.com API ───────────────────────────────────
async function login(konto) {
  const res = await axios.post(`${konto.baseUrl}/session`, {
    identifier: konto.email, password: konto.password
  }, { headers: { 'X-CAP-API-KEY': konto.apiKey, 'Content-Type': 'application/json' } });
  konto.cst   = res.headers['cst'];
  konto.token = res.headers['x-security-token'];
}

function authHeaders(konto) {
  return { 'X-CAP-API-KEY': konto.apiKey, 'CST': konto.cst, 'X-SECURITY-TOKEN': konto.token, 'Content-Type': 'application/json' };
}

async function getEquity(konto) {
  const res = await axios.get(`${konto.baseUrl}/accounts`, { headers: authHeaders(konto) });
  const acc  = res.data.accounts?.[0];
  return acc ? parseFloat(acc.balance?.balance || acc.balance) : null;
}

async function getMarket(konto, epic) {
  const res = await axios.get(`${konto.baseUrl}/markets/${epic}`, { headers: authHeaders(konto) });
  return res.data.snapshot || res.data;
}

async function getOffenePosition(konto) {
  const res = await axios.get(`${konto.baseUrl}/positions`, { headers: authHeaders(konto) });
  const pos  = res.data.positions?.[0];
  return pos || null;
}

async function schliessePosition(konto, dealId) {
  await axios.delete(`${konto.baseUrl}/positions/${dealId}`, { headers: authHeaders(konto) });
}

async function updateStopLoss(konto, dealId, stopLevel) {
  await axios.put(`${konto.baseUrl}/positions/${dealId}`,
    { stopLevel },
    { headers: authHeaders(konto) }
  );
}

// ── Positionsgröße berechnen ──────────────────────────
function calcSize(equity, sl, tp, strat) {
  const cfg      = STRATEGIEN[strat];
  const riskBetrag = equity * (cfg.riskPct / 100);
  const slDist   = Math.abs(sl);
  if (slDist <= 0) return 0;
  return parseFloat(((riskBetrag / slDist) * cfg.leverage).toFixed(4));
}

// ── Duplikat-Guard (30 Sekunden) ──────────────────────
function isDuplikat(strat) {
  const jetzt = Date.now();
  if (jetzt - (letzterTrade[strat] || 0) < 30_000) return true;
  letzterTrade[strat] = jetzt;
  return false;
}

// ── Trade öffnen ──────────────────────────────────────
async function oeffneTrade(strat, signal) {
  const cfg    = STRATEGIEN[strat];
  const konto  = cfg.konto;

  await login(konto);
  const equity = await getEquity(konto);
  if (!equity) throw new Error('Keine Equity');

  // Bestehende Position schließen
  const offene = await getOffenePosition(konto);
  if (offene) {
    const dealId = offene.position?.dealId || offene.dealId;
    if (dealId) await schliessePosition(konto, dealId);
    console.log(`[${strat}] Alte Position geschlossen: ${dealId}`);
  }

  const market = await getMarket(konto, cfg.epic);
  const bid    = parseFloat(market.bid);
  const offer  = parseFloat(market.offer);
  const preis  = signal.direction === 'BUY' ? offer : bid;

  const sl     = signal.sl;
  const tp     = signal.tp;
  const slDist = Math.abs(preis - sl);
  const tpDist = Math.abs(tp   - preis);

  // RRR prüfen
  if (cfg.minRRR && tpDist / slDist < cfg.minRRR) {
    const msg = `⚠️ [BTC ${strat}] RRR zu niedrig: ${(tpDist/slDist).toFixed(2)} < ${cfg.minRRR} — Trade abgelehnt`;
    console.log(msg);
    await sendTelegram(msg);
    return;
  }

  // Tages-Gewinn-Stop (tagsStop)
  if (cfg.tagsStop) {
    const tagsziel = tagsstopEquity[strat] * 1.05;
    if (equity >= tagsziel) {
      const msg = `🛑 [BTC ${strat}] Tages-+5% erreicht (${equity.toFixed(2)}€ ≥ ${tagsziel.toFixed(2)}€) — kein neuer Trade`;
      console.log(msg);
      await sendTelegram(msg);
      return;
    }
  }

  // Drawdown-Check
  const drawdown = ((cfg.startEquity - equity) / cfg.startEquity) * 100;
  if (drawdown >= cfg.maxDrawdownPct) {
    const msg = `🛑 [BTC ${strat}] Max Drawdown erreicht (${drawdown.toFixed(1)}%) — kein neuer Trade`;
    console.log(msg);
    await sendTelegram(msg);
    return;
  }

  const size = calcSize(equity, slDist, tpDist, strat);
  if (size <= 0) throw new Error('Ungültige Positionsgröße');

  const orderBody = {
    epic:        cfg.epic,
    direction:   signal.direction,
    size,
    stopLevel:   sl,
    profitLevel: tp
  };

  const res = await axios.post(`${konto.baseUrl}/positions`, orderBody, { headers: authHeaders(konto) });
  const dealId = res.data.dealReference || res.data.dealId || 'unbekannt';

  // Equity speichern
  letzteEquity[strat] = equity;
  equityVerlauf[strat].push({ ts: new Date().toISOString(), equity });
  speichereDaten();

  const rrr = (tpDist / slDist).toFixed(2);
  const msg =
    `🟢 <b>BTC ${strat.toUpperCase()} — ${signal.direction}</b>\n` +
    `Preis: ${preis.toFixed(2)} | SL: ${sl} | TP: ${tp}\n` +
    `Size: ${size} | RRR: ${rrr} | Equity: ${equity.toFixed(2)}€\n` +
    `DealID: ${dealId}`;
  console.log(msg);
  await sendTelegram(msg);
}

// ── Trade schließen & P&L buchen ──────────────────────
async function schliesseTrade(strat, signal) {
  const cfg   = STRATEGIEN[strat];
  const konto = cfg.konto;

  await login(konto);
  const offene = await getOffenePosition(konto);
  if (!offene) {
    console.log(`[${strat}] Kein offener Trade zum Schließen`);
    return;
  }

  const dealId = offene.position?.dealId || offene.dealId;
  await schliessePosition(konto, dealId);

  const equityNach = await getEquity(konto);
  const equityVor  = letzteEquity[strat];
  const pnl        = equityNach - equityVor;

  letzteEquity[strat] = equityNach;
  equityVerlauf[strat].push({ ts: new Date().toISOString(), equity: equityNach });

  const trade = {
    datum:   new Date().toISOString(),
    strat,
    side:    offene.position?.direction || signal.direction || '?',
    pnl:     parseFloat(pnl.toFixed(2)),
    equity:  parseFloat(equityNach.toFixed(2)),
    dealId
  };
  tradeVerlauf[strat].push(trade);
  speichereDaten();

  const icon = pnl >= 0 ? '✅' : '❌';
  const msg  =
    `${icon} <b>BTC ${strat.toUpperCase()} — Trade geschlossen</b>\n` +
    `P&L: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}€ | Equity: ${equityNach.toFixed(2)}€`;
  console.log(msg);
  await sendTelegram(msg);
}

// ── Webhook Handler ───────────────────────────────────
async function handleWebhook(strat, req, res) {
  try {
    const signal = req.body;
    if (!signal || !signal.direction) {
      return res.status(400).json({ error: 'Kein gültiges Signal' });
    }

    if (isDuplikat(strat)) {
      console.log(`[${strat}] Duplikat-Signal ignoriert`);
      return res.json({ ok: true, hinweis: 'duplikat' });
    }

    const action = (signal.action || '').toLowerCase();

    if (action === 'close') {
      await schliesseTrade(strat, signal);
    } else {
      await oeffneTrade(strat, signal);
    }

    res.json({ ok: true });
  } catch (e) {
    console.error(`❌ Webhook ${strat}:`, e.message);
    await sendTelegram(`❌ <b>BTC ${strat}</b> Fehler: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
}

// ── Webhook-Routen ────────────────────────────────────
app.post('/webhook/konservativ', (req, res) => handleWebhook('konservativ', req, res));
app.post('/webhook/aggressiv',   (req, res) => handleWebhook('aggressiv',   req, res));

// ── API-Endpunkte ─────────────────────────────────────
app.get('/test', async (req, res) => {
  const ergebnisse = {};
  for (const strat of ALLE_STRATEGIEN) {
    try {
      const konto = STRATEGIEN[strat].konto;
      await login(konto);
      const equity = await getEquity(konto);
      ergebnisse[strat] = { ok: true, equity };
    } catch (e) { ergebnisse[strat] = { ok: false, fehler: e.message }; }
  }
  res.json(ergebnisse);
});

app.get('/api/performance', (req, res) => {
  const result = {};
  for (const strat of ALLE_STRATEGIEN) {
    const trades   = tradeVerlauf[strat] || [];
    const gewinn   = trades.filter(t => t.pnl > 0).length;
    const verlust  = trades.filter(t => t.pnl < 0).length;
    const gesamtPnL = trades.reduce((s, t) => s + t.pnl, 0);
    const winRate  = trades.length ? ((gewinn / trades.length) * 100).toFixed(1) : '0.0';
    const bester   = trades.length ? Math.max(...trades.map(t => t.pnl)) : 0;
    const schlechtester = trades.length ? Math.min(...trades.map(t => t.pnl)) : 0;
    result[strat] = {
      trades: trades.length, gewinn, verlust,
      gesamtPnL: parseFloat(gesamtPnL.toFixed(2)),
      winRate, bester: parseFloat(bester.toFixed(2)),
      schlechtester: parseFloat(schlechtester.toFixed(2)),
      equity: letzteEquity[strat]
    };
  }
  res.json(result);
});

app.get('/api/equity', (req, res) => res.json(equityVerlauf));

app.get('/api/trades/:strategie', (req, res) => {
  const strat = req.params.strategie;
  if (!STRATEGIEN[strat]) return res.status(404).json({ error: 'Strategie nicht gefunden' });
  let trades = tradeVerlauf[strat] || [];
  if (req.query.datum) {
    trades = trades.filter(t => datumBerlin(t.datum) === req.query.datum);
  }
  res.json(trades);
});

app.get('/api/offene-position/:strategie', async (req, res) => {
  const strat = req.params.strategie;
  if (!STRATEGIEN[strat]) return res.status(404).json({ error: 'Strategie nicht gefunden' });
  try {
    const konto = STRATEGIEN[strat].konto;
    await login(konto);
    const pos = await getOffenePosition(konto);
    res.json({ position: pos });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/schliesse-position/:strategie', async (req, res) => {
  const strat = req.params.strategie;
  if (!STRATEGIEN[strat]) return res.status(404).json({ error: 'Strategie nicht gefunden' });
  try {
    const konto = STRATEGIEN[strat].konto;
    await login(konto);
    const offene = await getOffenePosition(konto);
    if (!offene) return res.json({ ok: true, hinweis: 'keine offene Position' });
    const dealId = offene.position?.dealId || offene.dealId;
    await schliessePosition(konto, dealId);
    res.json({ ok: true, dealId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/analyse/:strategie', (req, res) => {
  const strat = req.params.strategie;
  if (!STRATEGIEN[strat]) return res.status(404).json({ error: 'Strategie nicht gefunden' });
  const trades = tradeVerlauf[strat] || [];
  const stunden = {};
  const wochentage = {};
  for (const t of trades) {
    const d   = new Date(t.datum);
    const std = d.getHours();
    const wd  = d.toLocaleDateString('de-DE', { weekday: 'long' });
    if (!stunden[std])     stunden[std]     = { trades: 0, pnl: 0 };
    if (!wochentage[wd])   wochentage[wd]   = { trades: 0, pnl: 0 };
    stunden[std].trades++;
    stunden[std].pnl += t.pnl;
    wochentage[wd].trades++;
    wochentage[wd].pnl += t.pnl;
  }
  res.json({ stunden, wochentage });
});

app.get('/dashboard', (req, res) => {
  res.sendFile(__dirname + '/trading_app.html');
});

// ── Tagesstart: tagsstopEquity zurücksetzen (00:00 UTC) ───
function scheduleMitternacht() {
  const now  = new Date();
  const next = new Date(now);
  next.setUTCHours(0, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  setTimeout(() => {
    ALLE_STRATEGIEN.forEach(s => { tagsstopEquity[s] = letzteEquity[s]; });
    console.log('🔄 Tages-Equity-Stop zurückgesetzt');
    scheduleMitternacht();
  }, next - now);
}
scheduleMitternacht();

// ── 22:00 UTC — Tageszusammenfassung ─────────────────
async function sendTageszusammenfassung() {
  try {
    const heute = new Date().toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' });
    let msg = `📊 <b>BTC Tages-Zusammenfassung ${heute}</b>\n`;
    for (const strat of ALLE_STRATEGIEN) {
      const trades = (tradeVerlauf[strat] || []).filter(
        t => datumBerlin(t.datum) === datumBerlin(new Date().toISOString())
      );
      if (!trades.length) continue;
      const pnl     = trades.reduce((s, t) => s + t.pnl, 0);
      const gewinn  = trades.filter(t => t.pnl > 0).length;
      const winRate = ((gewinn / trades.length) * 100).toFixed(0);
      const bester  = Math.max(...trades.map(t => t.pnl));
      const schlechtester = Math.min(...trades.map(t => t.pnl));
      msg +=
        `\n<b>${strat}</b>: ${trades.length} Trades | P&L: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}€` +
        ` | Win: ${winRate}% | Best: +${bester.toFixed(2)}€ | Worst: ${schlechtester.toFixed(2)}€` +
        ` | Equity: ${letzteEquity[strat].toFixed(2)}€`;
    }
    await sendTelegram(msg);
  } catch (e) { console.error('❌ Tageszusammenfassung:', e.message); }
}

function schedule22Uhr() {
  const now  = new Date();
  const next = new Date(now);
  next.setUTCHours(22, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  setTimeout(() => { sendTageszusammenfassung(); schedule22Uhr(); }, next - now);
}
schedule22Uhr();

// ── 23:00 UTC — Obsidian .md Backup + Email ──────────
async function sendeBackup() {
  try {
    const datum    = new Date().toISOString().slice(0, 10);
    const berichte = `${DATA_DIR}/berichte`;
    if (!fs.existsSync(berichte)) fs.mkdirSync(berichte, { recursive: true });

    // Tages-P&L berechnen
    let tagesPnL         = 0;
    let tagesTotalTrades = 0;
    let tagesGewinn      = 0;
    let zeilen           = '';

    for (const strat of ALLE_STRATEGIEN) {
      const trades = (tradeVerlauf[strat] || []).filter(
        t => datumBerlin(t.datum) === datumBerlin(new Date().toISOString())
      );
      const pnl     = trades.reduce((s, t) => s + t.pnl, 0);
      const gewinn  = trades.filter(t => t.pnl > 0).length;
      tagesPnL         += pnl;
      tagesTotalTrades += trades.length;
      tagesGewinn      += gewinn;
      zeilen +=
        `\n## ${strat}\n` +
        `- Equity: ${letzteEquity[strat].toFixed(2)} €\n` +
        `- Trades heute: ${trades.length}\n` +
        `- P&L heute: ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} €\n` +
        `- Win Rate: ${trades.length ? ((gewinn/trades.length)*100).toFixed(0) : 0}%\n`;
    }

    const winRate = tagesTotalTrades ? ((tagesGewinn / tagesTotalTrades) * 100).toFixed(0) : 0;

    // Obsidian Markdown-Bericht
    const mdContent =
      `---\n` +
      `datum: ${datum}\n` +
      `asset: Bitcoin\n` +
      `tages_pnl: ${tagesPnL.toFixed(2)}\n` +
      `total_trades: ${tagesTotalTrades}\n` +
      `win_rate: ${winRate}\n` +
      `---\n\n` +
      `# Bitcoin Trading Report — ${datum}\n` +
      zeilen;

    const mdPfad = `${berichte}/${datum}.md`;
    fs.writeFileSync(mdPfad, mdContent);
    console.log(`📝 Obsidian-Bericht gespeichert: ${mdPfad}`);

    // Email Backup
    if (process.env.EMAIL_USER && process.env.EMAIL_PASS && process.env.EMAIL_TO) {
      const transporter = nodemailer.createTransport({
        host:   process.env.SMTP_HOST || 'smtp.gmail.com',
        port:   parseInt(process.env.SMTP_PORT || '587'),
        secure: false,
        auth:   { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
      });

      const readme =
        `# Bitcoin Bot Backup ${datum}\n\nEinstellungen:\nStrategien: ${ALLE_STRATEGIEN.join(', ')}\n\nAPI-Keys: NICHT GESPEICHERT\n`;
      fs.writeFileSync('/tmp/README.md', readme);

      await transporter.sendMail({
        from:    process.env.EMAIL_USER,
        to:      process.env.EMAIL_TO,
        subject: `Bitcoin Bot Backup ${datum}`,
        text:    `Tägliches Backup vom ${datum}.\nP&L: ${tagesPnL >= 0 ? '+' : ''}${tagesPnL.toFixed(2)}€ | Trades: ${tagesTotalTrades} | Win Rate: ${winRate}%`,
        attachments: [
          { filename: `bericht_${datum}.md`, content: mdContent },
          { filename: 'server_info.md',      content: readme }
        ]
      });
      console.log(`📧 Backup Email gesendet: ${datum}`);
    }
  } catch (e) { console.error('❌ Backup:', e.message); }
}

function schedule23Uhr() {
  const now  = new Date();
  const next = new Date(now);
  next.setUTCHours(23, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  setTimeout(() => { sendeBackup(); schedule23Uhr(); }, next - now);
}
schedule23Uhr();

// ── Server starten ────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`🚀 Bitcoin-Bot läuft auf http://localhost:${PORT}`);
  console.log(`📡 Webhooks: POST /webhook/konservativ | POST /webhook/aggressiv`);
  console.log(`📊 Dashboard: http://localhost:${PORT}/dashboard`);
});
