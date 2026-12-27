const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PRICE_PER_KWH = Number(process.env.PRICE_PER_KWH || 2500);
const MAX_KW = Number(process.env.MAX_KW || 22);
const BATTERY_KWH = Number(process.env.BATTERY_KWH || 60);
const CARD_LOCK_MS = 3000;
const SIMULATE = process.env.SIMULATE !== '0';
const API_KEY = process.env.DEVICE_KEY || process.env.EV_DEVICE_KEY || 'change-me';
const TELEMETRY_MAX_AGE_MS = 5000;
const PUBLIC_WEB_BASE = (process.env.PUBLIC_WEB_BASE || 'https://chinthao.github.io/EV-website').replace(/\/+$/, '');
const ALLOWED_ORIGINS = new Set(
  (process.env.CORS_ORIGIN || 'https://chinthao.github.io,http://localhost:3000,http://127.0.0.1:5500')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

const CSV_PATH = path.join(__dirname, 'invoices.csv');
const WALLET_PATH = path.join(__dirname, 'wallets.json');

const stations = {};
const invoices = {};
const wallets = fs.existsSync(WALLET_PATH)
  ? JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8') || '{}')
  : {};
let invoiceSeq = 1;

function saveWallets() {
  fs.writeFileSync(WALLET_PATH, JSON.stringify(wallets, null, 2), 'utf8');
}
function getWallet(user) {
  const id = String(user || 'USER01').replace(/[^\w-]/g, '').slice(0, 24) || 'USER01';
  if (typeof wallets[id] !== 'number') wallets[id] = 0;
  return { id, balance: wallets[id] };
}
function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur); return out;
}
function loadInvoicesFromCsv() {
  if (!fs.existsSync(CSV_PATH)) return;
  const lines = fs.readFileSync(CSV_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
  for (let i = 1; i < lines.length; i++) {
    const c = parseCsvLine(lines[i]);
    if (c.length < 11) continue;
    const [id, station, startedAt, endedAt, durationSec, socStart, socEnd, kwh, pricePerKwh, total, startedBy, user] = c;
    invoices[id] = {
      id, station, startedAt: +startedAt || 0, endedAt: +endedAt || 0,
      durationSec: +durationSec || 0, socStart: +socStart || 0, socEnd: +socEnd || 0,
      kwh: +kwh || 0, pricePerKwh: +pricePerKwh || PRICE_PER_KWH, total: +total || 0,
      startedBy, user: user || 'USER01',
    };
    const num = Number(String(id).replace(/^INV/, ''));
    if (Number.isFinite(num) && num >= invoiceSeq) invoiceSeq = num + 1;
  }
}
function appendInvoiceCsv(inv) {
  const header = 'id,station,startedAt,endedAt,durationSec,socStart,socEnd,kwh,pricePerKwh,total,startedBy,user\n';
  if (!fs.existsSync(CSV_PATH)) fs.writeFileSync(CSV_PATH, header, 'utf8');
  const row = [
    inv.id, inv.station, inv.startedAt, inv.endedAt, inv.durationSec,
    inv.socStart, inv.socEnd, inv.kwh, inv.pricePerKwh, inv.total, inv.startedBy, inv.user,
  ].map(csvEscape).join(',') + '\n';
  fs.appendFileSync(CSV_PATH, row, 'utf8');
}
loadInvoicesFromCsv();

function getStation(id) {
  if (!stations[id]) {
    stations[id] = {
      id, state: 'idle', soc: 20 + Math.floor(Math.random() * 30), socStart: 0,
      kw: 0, kwh: 0, startedAt: null, lastActionAt: 0, startedBy: null,
      user: 'USER01', lastInvoiceId: null, telemetryAt: 0, lastTelemetryEnergyAt: 0,
    };
  }
  return stations[id];
}

function startCharging(st, by, user) {
  if (st.state === 'charging') return false;
  const now = Date.now();
  st.state = 'charging'; st.startedAt = now; st.socStart = st.soc;
  st.kwh = 0; st.kw = 0; st.startedBy = by; st.user = user || 'USER01';
  st.lastActionAt = now; st.lastInvoiceId = null; st.lastTelemetryEnergyAt = 0;
  return true;
}

function stopCharging(st) {
  if (st.state !== 'charging') return null;
  const endedAt = Date.now();
  const id = 'INV' + String(invoiceSeq++).padStart(6, '0');
  const kwh = Math.round(st.kwh * 1000) / 1000;
  const rawTotal = Math.round(st.kwh * PRICE_PER_KWH);
  const w = getWallet(st.user);
  const total = Math.min(w.balance, rawTotal);
  wallets[w.id] = Math.max(0, w.balance - total);
  saveWallets();

  const inv = {
    id, station: st.id, startedAt: st.startedAt, endedAt,
    durationSec: Math.round((endedAt - st.startedAt) / 1000),
    socStart: Math.round(st.socStart), socEnd: Math.round(st.soc),
    kwh, pricePerKwh: PRICE_PER_KWH, total, startedBy: st.startedBy, user: w.id,
  };
  invoices[id] = inv;
  appendInvoiceCsv(inv);
  st.state = 'finished'; st.kw = 0; st.lastInvoiceId = id; st.lastActionAt = endedAt;
  return inv;
}

setInterval(() => {
  const now = Date.now();
  for (const st of Object.values(stations)) {
    if (st.state !== 'charging') continue;
    const real = now - st.telemetryAt < TELEMETRY_MAX_AGE_MS;
    if (!real && SIMULATE) {
      const taper = st.soc < 80 ? 1 : Math.max(0.15, (100 - st.soc) / 20);
      st.kw = Math.round(MAX_KW * taper * (0.97 + Math.random() * 0.06) * 100) / 100;
      const dkwh = st.kw / 3600;
      st.kwh += dkwh;
      st.soc = Math.min(100, st.soc + (dkwh / BATTERY_KWH) * 100);
    }
    const curCost = st.kwh * PRICE_PER_KWH;
    if (curCost >= getWallet(st.user).balance || st.soc >= 100) stopCharging(st);
  }
}, 1000);

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}
function publicStatus(st) {
  return {
    id: st.id, state: st.state, soc: Math.round(st.soc * 10) / 10, kw: st.kw,
    kwh: Math.round(st.kwh * 1000) / 1000, cost: Math.round(st.kwh * PRICE_PER_KWH),
    pricePerKwh: PRICE_PER_KWH,
    durationSec: st.state === 'charging' ? Math.round((Date.now() - st.startedAt) / 1000) : 0,
    invoiceId: st.lastInvoiceId,
  };
}
function renderQrPage(station) {
  const s = String(station || 'ST001').replace(/[^\w-]/g, '').slice(0, 32) || 'ST001';
  return `<!doctype html><html lang="lo"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>QR ຕູ້ ${s}</title><style>body{font-family:system-ui;background:#0f1612;color:#eaf2ed;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
  .box{background:#18211c;border:1px solid #26332b;border-radius:20px;padding:24px;text-align:center;max-width:360px;width:100%}
  img{background:#fff;padding:12px;border-radius:14px;margin:12px auto;display:block;width:220px;height:220px}
  a{color:#4ade80;word-break:break-all;font-size:13px}</style></head><body><div class="box">
  <h2>⚡ QR ຕູ້ ${s}</h2>
  <img id="qr" alt="QR">
  <div id="url"></div>
  <script>
    const target = '${PUBLIC_WEB_BASE}/?station=${s}';
    document.getElementById('url').innerHTML = '<a href="' + target + '">' + target + '</a>';
    document.getElementById('qr').src = 'https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=' + encodeURIComponent(target);
  </script></div></body></html>`;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.csv': 'text/csv; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-device-key');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  let m;

  if ((m = p.match(/^\/api\/wallet\/([\w-]{1,24})(\/topup)?$/))) {
    const w = getWallet(m[1]);
    if (req.method === 'GET' && !m[2]) return send(res, 200, w);
    if (req.method === 'POST' && m[2] === '/topup') {
      const body = await readBody(req);
      const amt = Number(body.amount || 0);
      if (!Number.isFinite(amt) || amt < 1000) return send(res, 400, { error: 'ຍອດເຕີມບໍ່ຖືກຕ້ອງ' });
      wallets[w.id] = w.balance + Math.round(amt);
      saveWallets();
      return send(res, 200, getWallet(w.id));
    }
  }

  if ((m = p.match(/^\/api\/stations\/([\w-]{1,32})\/(\w+)$/))) {
    const st = getStation(m[1]); const action = m[2];
    if (req.method === 'GET' && action === 'status') return send(res, 200, publicStatus(st));
    if (req.method === 'POST' && action === 'start') {
      if (st.state === 'charging') return send(res, 409, { error: 'ກຳລັງສາກຢູ່ແລ້ວ' });
      const body = await readBody(req);
      const w = getWallet(body.user);
      if (w.balance <= 0) return send(res, 402, { error: 'ຍອດເງິນບໍ່ພໍ ກະລຸນາເຕີມເງິນກ່ອນ' });
      startCharging(st, 'qr-web', w.id);
      return send(res, 200, publicStatus(st));
    }
    if (req.method === 'POST' && action === 'stop') {
      if (st.state !== 'charging') return send(res, 409, { error: 'ບໍ່ໄດ້ກຳລັງສາກ' });
      const inv = stopCharging(st);
      return send(res, 200, { ...publicStatus(st), invoiceId: inv && inv.id });
    }
    if (req.method === 'POST' && action === 'reset') {
      if (st.state === 'finished') st.state = 'idle';
      return send(res, 200, publicStatus(st));
    }
    if (req.method === 'POST' && action === 'card') {
      if (req.headers['x-device-key'] !== API_KEY) return send(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      const now = Date.now();
      if (now - st.lastActionAt < CARD_LOCK_MS) return send(res, 200, { result: 'ignored', state: st.state });
      if (st.state === 'charging') {
        const inv = stopCharging(st);
        return send(res, 200, { result: 'stopped', state: st.state, invoice: inv && inv.id });
      }
      if (st.state === 'finished') st.state = 'idle';
      startCharging(st, 'card:' + String(body.card || '?').slice(0, 20), st.user);
      return send(res, 200, { result: 'started', state: st.state });
    }
    if (req.method === 'POST' && action === 'telemetry') {
      if (req.headers['x-device-key'] !== API_KEY) return send(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      const now = Date.now();
      if (st.state === 'charging' && st.lastTelemetryEnergyAt > 0) {
        const dtSec = Math.min(10, Math.max(0, (now - st.lastTelemetryEnergyAt) / 1000));
        st.kwh += (st.kw * dtSec) / 3600;
      }
      if (typeof body.kw === 'number' && body.kw >= 0 && body.kw < 400) st.kw = body.kw;
      if (typeof body.soc === 'number' && body.soc >= 0 && body.soc <= 100) st.soc = body.soc;
      st.telemetryAt = now; st.lastTelemetryEnergyAt = now;
      return send(res, 200, { charge: st.state === 'charging' });
    }
    if (req.method === 'GET' && action === 'command') {
      if (req.headers['x-device-key'] !== API_KEY) return send(res, 401, { error: 'unauthorized' });
      return send(res, 200, { charge: st.state === 'charging' });
    }
    return send(res, 404, { error: 'not found' });
  }

  if (p === '/api/invoices' && req.method === 'GET') {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 30)));
    const items = Object.values(invoices).sort((a, b) => b.endedAt - a.endedAt).slice(0, limit);
    return send(res, 200, { items });
  }
  if ((m = p.match(/^\/api\/invoices\/(INV\d+)$/)) && req.method === 'GET') {
    const inv = invoices[m[1]];
    return inv ? send(res, 200, inv) : send(res, 404, { error: 'ບໍ່ພົບໃບບິນ' });
  }
  if (p === '/qr.html' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderQrPage(url.searchParams.get('station') || 'ST001'));
  }

  const ROOT = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;
  let file = p === '/' ? '/index.html' : p;
  const full = path.normalize(path.join(ROOT, file));
  const allowed = ['.html', '.js', '.css', '.json', '.svg', '.png'];
  if (!full.startsWith(ROOT) || !allowed.includes(path.extname(full)) || (ROOT === __dirname && path.basename(full) === 'server.js')) {
    res.writeHead(403); return res.end();
  }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`EV Charger server: http://localhost:${PORT}`));