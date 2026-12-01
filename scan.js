// Gold Plan — 24/7 signal scanner (runs on GitHub Actions every 5 minutes).
// Same engine as the web app (engine.js is extracted from it), pushes new signals to your phone through ntfy.sh.
'use strict';
const fs = require('fs');
const makeEngine = require('./engine.js');

const TFS = { '1m': 6e4, '5m': 3e5, '15m': 9e5 };
const TFL = { '1m': 'M1', '5m': 'M5', '15m': 'M15' };
const TF = TFS[process.env.TF] ? process.env.TF : '5m';
const SMS = TFS[TF];
const MODE = ['0', '1', '2'].indexOf(process.env.MODE) >= 0 ? +process.env.MODE : 1;
const BAL = +process.env.BAL > 0 ? +process.env.BAL : 25;
const RISK = +process.env.RISK > 0 ? +process.env.RISK : 5;
const TOPIC = (process.env.NTFY_TOPIC || '').replace(/[^A-Za-z0-9_-]/g, '');
const TEST = process.env.TEST_PUSH === '1';
const APP_URL = process.env.APP_URL || 'https://resonant-kleicha-90d773.netlify.app/';
const STATE_FILE = process.env.STATE_FILE || 'state.json';
const RD = +process.env.RETRY_MS >= 0 && process.env.RETRY_MS !== '' && process.env.RETRY_MS != null ? +process.env.RETRY_MS : 1500; // retry pause (ms)
const FAIL_WARN = 6; // consecutive failed runs (~30 min) before a warning push

// Data source. Default = PAXG spot (the web app uses the same default, so signals are identical).
// To use XAUUSDT futures instead, add SOURCE: xau to the workflow env and switch the app's price source to match.
const WANT = process.env.SOURCE === 'xau' ? 'XAUUSDT' : 'PAXG';
const SX = { n: 'XAUUSDT', b: 'https://fapi.binance.com', k: '/fapi/v1/klines', t: '/fapi/v1/ticker/price', s: 'XAUUSDT' };
const SV = { n: 'PAXG', b: 'https://data-api.binance.vision', k: '/api/v3/klines', t: '/api/v3/ticker/price', s: 'PAXGUSDT' };
const SA = { n: 'PAXG', b: 'https://api.binance.com', k: '/api/v3/klines', t: '/api/v3/ticker/price', s: 'PAXGUSDT' };
const SRC = WANT === 'XAUUSDT' ? [SX, SV, SA] : [SV, SA, SX];

const log = (...a) => console.log(...a);
const money = (n) => (n < 0 ? '-' : '') + '$' + Math.abs(n).toFixed(2);
function lotCalc(bal, sl) {
  const ru = (bal * RISK) / 100;
  const lot = Math.max(0.01, Math.floor((ru / (sl * 100)) * 100 + 1e-9) / 100);
  return { lot, act: lot * sl * 100 };
}

async function getJSON(url, tries) {
  let err;
  for (let i = 0; i < (tries || 2); i++) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 10000);
    try {
      const r = await fetch(url, { signal: ac.signal, headers: { 'user-agent': 'gold-plan-scanner' } });
      clearTimeout(to);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      clearTimeout(to);
      err = e;
      await new Promise((res) => setTimeout(res, RD));
    }
  }
  throw err;
}

async function loadCandles() {
  const errs = [];
  for (const s of SRC) {
    try {
      const j = await getJSON(s.b + s.k + '?symbol=' + s.s + '&interval=' + TF + '&limit=1000');
      if (!Array.isArray(j) || j.length < 250) throw new Error('short answer');
      const K = j.map((q) => ({ t: q[0], o: +q[1], h: +q[2], l: +q[3], c: +q[4] }));
      return { src: s, K };
    } catch (e) {
      errs.push(s.n + '@' + s.b.replace('https://', '') + ': ' + e.message);
    }
  }
  throw new Error(errs.join(' | '));
}

async function spotOffset(src, lastClose) {
  try {
    let f = lastClose;
    try {
      const t = await getJSON(src.b + src.t + '?symbol=' + src.s, 1);
      if (+t.price > 0) f = +t.price;
    } catch (e) {}
    const c = await getJSON('https://api.coinbase.com/v2/prices/XAU-USD/spot', 1);
    const s = +c.data.amount;
    const b = s - f;
    if (s > 0 && f > 0 && Math.abs(b) <= 30) return b;
  } catch (e) {}
  return 0;
}

async function push(title, message, dr, extra) {
  if (!TOPIC) throw new Error('NTFY_TOPIC is empty');
  const body = { topic: TOPIC, title, message, priority: 4, tags: [dr > 0 ? 'green_circle' : dr < 0 ? 'red_circle' : 'warning'], click: APP_URL };
  Object.assign(body, extra || {});
  let err;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch('https://ntfy.sh/', { method: 'POST', body: JSON.stringify(body) });
      if (!r.ok) throw new Error('ntfy HTTP ' + r.status);
      return true;
    } catch (e) {
      err = e;
      await new Promise((res) => setTimeout(res, RD * 2));
    }
  }
  throw err;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}
function writeState(st, before) {
  const a = JSON.stringify(st, null, 2) + '\n';
  if (a !== before) fs.writeFileSync(STATE_FILE, a);
}

async function main() {
  const raw = (() => { try { return JSON.stringify(readState(), null, 2) + '\n'; } catch (e) { return ''; } })();
  const st = readState();
  st.cfg = { tf: TF, mode: MODE, src: WANT === 'XAUUSDT' ? 'xau' : 'paxg', bal: BAL, risk: RISK }; // shown in the app so you can compare settings
  let data;
  try {
    data = await loadCandles();
  } catch (e) {
    st.fails = (st.fails || 0) + 1;
    log('::warning::data unavailable (' + st.fails + '): ' + e.message);
    if (st.fails >= FAIL_WARN && !st.warned) {
      try {
        await push('⚠ Gold Plan scanner', 'Үнийн өгөгдөл татаж чадахгүй байна (≈' + st.fails * 5 + ' минут). Сигнал ирэхгүй байж магадгүй.\n' + e.message.slice(0, 200), 0);
        st.warned = true;
      } catch (e2) {
        log('warning push failed: ' + e2.message);
      }
    }
    writeState(st, raw);
    return;
  }
  const { src, K } = data;
  st.fails = 0;
  st.warned = false;
  const eng = makeEngine(SMS);
  const A = eng.analyze(K, MODE);
  const act = eng.activeSig(A);
  const px = A.c[A.n - 1];
  log('source=' + src.n + ' ' + TFL[TF] + ' candles=' + A.n + ' signals=' + A.sg.length + ' mode=' + eng.MODES[MODE].name + ' price=' + px + ' active=' + (act ? (act.dr > 0 ? 'BUY' : 'SELL') : 'none'));

  if (TEST) {
    const off = await spotOffset(src, px);
    await push('🔔 Туршилт · Gold Plan scanner', 'Сервер ажиллаж байна ✓\nЭх үүсвэр: ' + src.n + ' · ' + TFL[TF] + ' · ' + eng.MODES[MODE].name + '\nҮнэ ≈ ' + (px + off).toFixed(2), 1);
    log('test push sent');
  } else if (act) {
    const id = [TF, MODE, K[act.i].t, act.dr].join('|');
    if (id !== st.id) {
      const off = await spotOffset(src, px);
      const mo = eng.MODES[MODE];
      const c = lotCalc(BAL, act.D);
      const title = (act.dr > 0 ? '🟢 BUY' : '🔴 SELL') + ' XAU/USD · ' + TFL[TF] + ' · ' + mo.name;
      const msg =
        'Entry ' + (act.e + off).toFixed(2) + ' (одоо ' + (px + off).toFixed(2) + ')\n' +
        'SL ' + (act.sl + off).toFixed(2) + '\n' +
        'TP ' + (act.tp + off).toFixed(2) + ' (1:' + mo.RR + ')\n' +
        'Лот ' + c.lot.toFixed(2) + ' · эрсдэл ' + money(c.act) +
        (src.n !== WANT ? '\n(өгөгдөл: ' + src.n + ' — нөөц эх үүсвэр)' : '');
      await push(title, msg, act.dr);
      st.id = id;
      st.last = { t: K[act.i].t, dr: act.dr, e: +(act.e + off).toFixed(2), sl: +(act.sl + off).toFixed(2), tp: +(act.tp + off).toFixed(2), at: Date.now() };
      log('push sent: ' + title);
    } else {
      log('signal already sent: ' + id);
    }
  }
  writeState(st, raw);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('scan error: ' + e.message);
    process.exitCode = 0; // never fail the workflow (GitHub e-mails on failed scheduled runs)
  });
}
module.exports = { main };
