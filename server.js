'use strict';
/*
 * Sóng — máy chủ dữ liệu chứng khoán thời gian thực
 * Chạy:  node server.js   (cần Node.js 18 trở lên, không cần cài thêm gói nào)
 * Mở:    http://localhost:3000
 *
 * Nguồn dữ liệu (đều là API công khai không chính thức, có thể thay đổi bất cứ lúc nào):
 *  - VPS datafeed      : danh sách mã, bảng giá toàn thị trường, chỉ số  (nguồn chính)
 *  - SSI iBoard        : bảng giá dự phòng khi VPS lỗi
 *  - DNSE Entrade      : nến lịch sử & trong phiên (1m, 5m, 15m, 1H, 1D)
 *  - VNDirect finfo    : chỉ số cơ bản (P/E, P/B, vốn hoá, beta…) + lịch sử ngày dự phòng
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
// Chạy được cả khi các file giao diện nằm trong thư mục public/ hoặc nằm ngay cạnh server.js
const HAS_PUB = fs.existsSync(path.join(__dirname, 'public', 'index.html'));
const TA = require(fs.existsSync(path.join(__dirname, 'public', 'indicators.js')) ? './public/indicators.js' : './indicators.js');

const PORT = +process.env.PORT || 3000;
// VPS trả khối lượng theo lô 10 cổ phiếu, giá trị theo nghìn đồng. Đổi nếu VPS đổi đơn vị.
const VOL_UNIT = +process.env.VPS_VOL_UNIT || 10;
const PUB = HAS_PUB ? path.join(__dirname, 'public') : __dirname;
const ROOT_FILES = new Set(['index.html', 'indicators.js']);   // chỉ phục vụ các file này khi không có thư mục public
const VPS = 'https://bgapidatafeed.vps.com.vn';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const log = (...a) => console.log(new Date().toLocaleTimeString('vi-VN'), ...a);

/* ---------- tiện ích ---------- */
async function getJSON(url, { headers = {}, timeout = 10000 } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', ...headers } });
    if (!r.ok) throw new Error(`HTTP ${r.status} ← ${new URL(url).host}`);
    return await r.json();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Hết thời gian chờ ← ' + new URL(url).host);
    throw e;
  } finally { clearTimeout(t); }
}

const cache = new Map(), inflight = new Map();
// Cache có chống gọi trùng; nếu nguồn lỗi thì trả dữ liệu cũ (nếu có)
async function cached(key, ttl, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.t < ttl) return c.v;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try { const v = await fn(); cache.set(key, { t: Date.now(), v }); return v; }
    catch (e) { if (c) { log('⚠', key, e.message, '→ dùng dữ liệu cũ'); return c.v; } throw e; }
    finally { inflight.delete(key); }
  })();
  inflight.set(key, p);
  return p;
}

async function pool(items, limit, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

const num = v => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
const vnNow = () => new Date(Date.now() + 7 * 3600e3);           // đọc bằng getUTC*
const vnDay = ms => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
function inSession() {
  const d = vnNow(), wd = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (wd === 0 || wd === 6) return false;
  return (m >= 535 && m <= 695) || (m >= 775 && m <= 905);       // 8:55–11:35, 12:55–15:05
}

/* ---------- danh sách mã ---------- */
async function listStocks() {
  return cached('list', 6 * 3600e3, async () => {
    try {
      const arr = await getJSON(VPS + '/getlistallstock', { timeout: 25000 });
      const out = arr
        .filter(x => x && x.type === 'S' && ['HOSE', 'HNX', 'UPCOM'].includes(String(x.post_to).toUpperCase()))
        .map(x => ({ s: String(x.stock_code).toUpperCase(), n: x.name_vn || x.name_en || '', ex: String(x.post_to).toUpperCase() }));
      if (out.length < 100) throw new Error('danh sách quá ngắn');
      log(`Đã tải ${out.length} mã cổ phiếu`);
      return out;
    } catch (e) {
      log('⚠ getlistallstock lỗi:', e.message, '→ dùng getlistckindex');
      const out = [];
      for (const ex of ['hose', 'hnx', 'upcom']) {
        const a = await getJSON(`${VPS}/getlistckindex/${ex}`);
        for (const s of a) out.push({ s: String(s).toUpperCase(), n: '', ex: ex.toUpperCase() });
      }
      return out;
    }
  });
}

/* ---------- bảng giá ---------- */
function finalize(o) {
  o.chg = o.last > 0 ? +(o.last - o.ref).toFixed(2) : 0;
  o.pct = o.last > 0 && o.ref > 0 ? (o.last - o.ref) / o.ref * 100 : 0;
  while (o.bid.length < 3) o.bid.push([0, 0]);
  while (o.ask.length < 3) o.ask.push([0, 0]);
  return o;
}
function gVPS(g) {
  if (!g) return [0, 0];
  const [p, v] = String(g).split('|');
  return [p === 'ATO' || p === 'ATC' ? p : num(p), num(v) * VOL_UNIT];
}
function normVPS(d, m = {}) {
  const vol = num(d.lot) * VOL_UNIT;
  const avg = num(d.avePrice) || num(d.lastPrice);
  return finalize({
    s: d.sym, ex: m.ex || '', n: m.n || '',
    ref: num(d.r), ceil: num(d.c), floor: num(d.f), last: num(d.lastPrice),
    open: num(d.openPrice), high: num(d.highPrice), low: num(d.lowPrice), avg: num(d.avePrice),
    vol, val: vol * avg * 1000,
    bid: [gVPS(d.g1), gVPS(d.g2), gVPS(d.g3)], ask: [gVPS(d.g4), gVPS(d.g5), gVPS(d.g6)],
    fb: num(d.fBVol) * VOL_UNIT, fs: num(d.fSVolume) * VOL_UNIT,
    fbv: num(d.fBValue) * 1000, fsv: num(d.fSValue) * 1000, room: num(d.fRoom),
  });
}
async function boardVPS(list) {
  const meta = new Map(list.map(x => [x.s, x]));
  const syms = list.map(x => x.s), chunks = [];
  for (let i = 0; i < syms.length; i += 120) chunks.push(syms.slice(i, i + 120));
  let fails = 0;
  const res = await pool(chunks, 6, c => getJSON(`${VPS}/getliststockdata/${c.join(',')}`).catch(e => { fails++; return []; }));
  if (fails === chunks.length) throw new Error('VPS không phản hồi');
  return res.flat().filter(d => d && d.sym).map(d => normVPS(d, meta.get(d.sym)));
}

async function boardSSI(list) {
  const meta = new Map(list.map(x => [x.s, x]));
  const k = v => num(v) / 1000, out = [];
  for (const ex of ['hose', 'hnx', 'upcom']) {
    const j = await getJSON(`https://iboard-query.ssi.com.vn/v2/stock/exchange/${ex}`, {
      headers: { Origin: 'https://iboard.ssi.com.vn', Referer: 'https://iboard.ssi.com.vn/' },
    });
    for (const d of (j.data || [])) {
      const s = String(d.stockSymbol || '').toUpperCase();
      if (!s || (meta.size && !meta.has(s))) continue;
      out.push(finalize({
        s, ex: ex.toUpperCase(), n: (meta.get(s) || {}).n || d.companyNameVi || '',
        ref: k(d.refPrice), ceil: k(d.ceiling), floor: k(d.floor), last: k(d.matchedPrice),
        open: k(d.openPrice), high: k(d.highest), low: k(d.lowest), avg: k(d.avgPrice),
        vol: num(d.nmTotalTradedQty), val: num(d.nmTotalTradedValue),
        bid: [1, 2, 3].map(i => [k(d['best' + i + 'Bid']), num(d['best' + i + 'BidVol'])]),
        ask: [1, 2, 3].map(i => [k(d['best' + i + 'Offer']), num(d['best' + i + 'OfferVol'])]),
        fb: num(d.buyForeignQtty), fs: num(d.sellForeignQtty),
        fbv: num(d.buyForeignValue), fsv: num(d.sellForeignValue), room: num(d.remainForeignQtty),
      }));
    }
  }
  if (!out.length) throw new Error('SSI không có dữ liệu');
  return out;
}

const IDX_NAME = { '10': 'VN-Index', '11': 'VN30', '02': 'HNX-Index', '03': 'UPCoM-Index' };
const IDX_SYM = { '10': 'VNINDEX', '11': 'VN30', '02': 'HNXINDEX', '03': 'UPCOMINDEX' };
async function indicesVPS() {
  const a = await getJSON(`${VPS}/getlistindexdetail/10,11,02,03`);
  return a.map(d => {
    const code = String(d.hashValue || d.mc).padStart(2, '0');
    const v = num(d.oIndex), r = num(d.cIndex);
    return { code, sym: IDX_SYM[code] || code, name: IDX_NAME[code] || code, value: v, ref: r,
      chg: v - r, pct: r ? (v - r) / r * 100 : 0, vol: num(d.vol), val: num(d.value) * 1e6, time: d.time || '' };
  });
}

let lastBoard = null;
async function fetchBoard() {
  const list = await listStocks();
  let stocks, src;
  try {
    stocks = await boardVPS(list); src = 'VPS';
    if (stocks.length < 50) throw new Error('VPS trả quá ít mã');
  } catch (e) {
    log('⚠ VPS lỗi:', e.message, '→ chuyển sang SSI iBoard');
    stocks = await boardSSI(list); src = 'SSI iBoard';
  }
  let indices;
  try { indices = await indicesVPS(); } catch (e) { log('⚠ Chỉ số lỗi:', e.message); indices = lastBoard ? lastBoard.indices : []; }
  lastBoard = { t: Date.now(), src, session: inSession(), stocks, indices };
  return lastBoard;
}
const getBoard = () => cached('board', inSession() ? 2500 : 30000, fetchBoard);

/* ---------- lịch sử giá ---------- */
const IDX_ENTRADE = { VNINDEX: 'VNINDEX', VN30: 'VN30', HNXINDEX: 'HNX', HNX: 'HNX', HNX30: 'HNX30', UPCOMINDEX: 'UPCOM', UPCOM: 'UPCOM', VN100: 'VN100' };
const RES_DAYS = { '1': 7, '5': 25, '15': 60, '1H': 180, '1D': 1100 };

async function history(sym, res, days) {
  const ttl = res === '1D' ? (inSession() ? 60e3 : 30 * 60e3) : (inSession() ? 20e3 : 10 * 60e3);
  return cached(`h:${sym}:${res}:${days}`, ttl, async () => {
    const to = Math.floor(Date.now() / 1000) + 86400, from = to - days * 86400;
    const idx = IDX_ENTRADE[sym];
    try {
      const j = await getJSON(`https://services.entrade.com.vn/chart-api/v2/ohlcs/${idx ? 'index' : 'stock'}?from=${from}&to=${to}&symbol=${idx || sym}&resolution=${res}`);
      const bars = (j.t || []).map((t, i) => ({ t: +t, o: +j.o[i], h: +j.h[i], l: +j.l[i], c: +j.c[i], v: +j.v[i] }))
        .filter(b => b.c > 0);
      if (!bars.length) throw new Error('không có nến');
      return { src: 'DNSE Entrade', bars };
    } catch (e) {
      if (res !== '1D' || idx) throw e;
      log('⚠ Entrade lỗi', sym, e.message, '→ thử VNDirect');
      const fromDay = vnDay(from * 1000);
      const j = await getJSON(`https://api-finfo.vndirect.com.vn/v4/stock_prices?sort=date&q=code:${sym}~date:gte:${fromDay}&size=9999&page=1`);
      const bars = (j.data || []).map(d => ({ t: Date.parse(d.date + 'T02:00:00Z') / 1000, o: num(d.open), h: num(d.high), l: num(d.low), c: num(d.close), v: num(d.nmVolume) }))
        .filter(b => b.c > 0).sort((a, b) => a.t - b.t);
      if (!bars.length) throw e;
      return { src: 'VNDirect', bars };
    }
  });
}

// Ghép giá đang khớp vào nến ngày để chỉ báo phản ánh phiên hiện tại
function mergeLive(bars, s) {
  if (!s || !(s.last > 0) || !(s.vol > 0) || !bars.length) return bars;
  const out = bars.slice(), today = vnDay(Date.now()), lb = out[out.length - 1];
  if (vnDay(lb.t * 1000) === today) {
    out[out.length - 1] = { ...lb, c: s.last, h: Math.max(lb.h, s.high || s.last), l: Math.min(lb.l, s.low || s.last), v: Math.max(lb.v, s.vol) };
  } else if (lastBoard && lastBoard.session) {
    out.push({ t: Date.parse(today + 'T02:00:00Z') / 1000, o: s.open || s.last, h: s.high || s.last, l: s.low || s.last, c: s.last, v: s.vol });
  }
  return out;
}

/* ---------- chỉ số cơ bản ---------- */
const RATIO = { 51003: 'marketCap', 51016: 'avgVol10', 51001: 'high52', 51002: 'low52', 51004: 'shares', 57066: 'freeFloat',
  51007: 'beta', 51006: 'pe', 51012: 'pb', 51033: 'divYield', 51035: 'bvps' };
async function ratios(sym) {
  return cached('r:' + sym, 6 * 3600e3, async () => {
    const j = await getJSON(`https://api-finfo.vndirect.com.vn/v4/ratios/latest?filter=itemCode:${Object.keys(RATIO).join(',')}&where=code:${sym}&order=reportDate&fields=itemCode,value`);
    const o = {};
    for (const d of (j.data || [])) { const k = RATIO[d.itemCode]; if (k) o[k] = num(d.value); }
    return o;
  });
}

/* ---------- quét kỹ thuật ---------- */
async function scan(ex, top) {
  const b = await getBoard();
  const list = b.stocks.filter(s => ex === 'ALL' || s.ex === ex).sort((a, c) => c.val - a.val).slice(0, top);
  const rows = await pool(list, 6, async s => {
    try {
      const h = await history(s.s, '1D', 420);
      const a = TA.analyze(mergeLive(h.bars, s));
      return a && { s: s.s, ex: s.ex, n: s.n, last: s.last || s.ref, ref: s.ref, ceil: s.ceil, floor: s.floor, pct: s.pct, val: s.val, ...a };
    } catch { return null; }
  });
  const ok = rows.filter(Boolean);
  return { t: Date.now(), ex, top, scanned: list.length, failed: list.length - ok.length, rows: ok };
}

/* ---------- luồng thời gian thực (SSE) ---------- */
const clients = new Set();
let loopTimer = null, lastSent = 0;
function broadcast(ev, data) { const msg = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(msg); }
function startLoop() {
  if (loopTimer) return;
  const tick = async () => {
    if (!clients.size) { loopTimer = null; return; }
    try { const b = await getBoard(); if (b.t !== lastSent) { lastSent = b.t; broadcast('board', b); } }
    catch (e) { broadcast('err', { message: e.message }); }
    loopTimer = setTimeout(tick, inSession() ? 3000 : 30000);
  };
  loopTimer = setTimeout(tick, 0);
}

/* ---------- HTTP ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const json = (res, obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const cleanSym = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname, q = u.searchParams;
  try {
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      clients.add(res);
      if (lastBoard) res.write(`event: board\ndata: ${JSON.stringify(lastBoard)}\n\n`);
      const hb = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); clients.delete(res); });
      startLoop();
      return;
    }
    if (p === '/api/board') return json(res, await getBoard());
    if (p === '/api/history') {
      const sym = cleanSym(q.get('symbol'));
      if (!sym) return json(res, { error: 'Thiếu mã' }, 400);
      const r = RES_DAYS[q.get('res')] ? q.get('res') : '1D';
      const h = await history(sym, r, RES_DAYS[r]);
      let bars = h.bars;
      if (r === '1D' && lastBoard) bars = mergeLive(bars, lastBoard.stocks.find(x => x.s === sym));
      return json(res, { symbol: sym, res: r, src: h.src, bars });
    }
    if (p === '/api/ratios') return json(res, await ratios(cleanSym(q.get('symbol'))));
    if (p === '/api/scan') {
      const ex = ['HOSE', 'HNX', 'UPCOM'].includes(q.get('ex')) ? q.get('ex') : 'ALL';
      const top = Math.min(300, Math.max(10, parseInt(q.get('top')) || 100));
      return json(res, await scan(ex, top));
    }
    if (p === '/api/health') return json(res, { ok: true, session: inSession(), lastBoard: lastBoard && lastBoard.t, src: lastBoard && lastBoard.src });

    // tệp tĩnh
    const f = path.normalize(path.join(PUB, p === '/' ? 'index.html' : decodeURIComponent(p)));
    if (!f.startsWith(PUB)) return json(res, { error: 'forbidden' }, 403);
    if (!HAS_PUB && !ROOT_FILES.has(path.relative(PUB, f))) { res.writeHead(404); return res.end('Không tìm thấy'); }
    fs.readFile(f, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Không tìm thấy'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    log('✖', p, e.message);
    json(res, { error: e.message }, 502);
  }
}

if (require.main === module) {
  const [maj] = process.versions.node.split('.').map(Number);
  if (maj < 18) { console.error('Cần Node.js 18 trở lên (máy đang có ' + process.version + '). Tải tại https://nodejs.org'); process.exit(1); }
  http.createServer(handle).listen(PORT, () => {
    console.log(`\n  Sóng đang chạy →  http://localhost:${PORT}\n  (Nhấn Ctrl+C để dừng)\n`);
    getBoard().then(b => log(`Bảng giá sẵn sàng: ${b.stocks.length} mã, nguồn ${b.src}`)).catch(e => log('⚠ Chưa tải được bảng giá:', e.message));
  });
}
module.exports = { handle, normVPS, mergeLive, analyze: TA.analyze, _cache: cache };
