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
const zlib = require('zlib');
// Chạy được cả khi các file giao diện nằm trong thư mục public/ hoặc nằm ngay cạnh server.js
const HAS_PUB = fs.existsSync(path.join(__dirname, 'public', 'index.html'));
const TA = require(fs.existsSync(path.join(__dirname, 'public', 'indicators.js')) ? './public/indicators.js' : './indicators.js');

const PORT = +process.env.PORT || 3000;
// VPS trả khối lượng theo lô 10 cổ phiếu, giá trị theo nghìn đồng. Đổi nếu VPS đổi đơn vị.
const VOL_UNIT = +process.env.VPS_VOL_UNIT || 10;
const PUB = HAS_PUB ? path.join(__dirname, 'public') : __dirname;
const ROOT_FILES = new Set(['index.html', 'indicators.js', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png', 'icon-maskable.png', 'apple-touch-icon.png', 'favicon.svg']);   // chỉ phục vụ các file này khi không có thư mục public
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

async function getText(url, timeout = 12000) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' } });
    if (!r.ok) throw new Error(`HTTP ${r.status} ← ${new URL(url).host}`);
    return await r.text();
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
  const sm = cache.get('sectors');
  if (sm) for (const x of stocks) x.sec = sm.v.bySym[x.s] || '';
  else sectorMap().catch(e => log('⚠ Phân ngành lỗi:', e.message));
  lastBoard = { t: Date.now(), src, session: inSession(), stocks, indices, secNames: sm ? sm.v.names : null };
  return lastBoard;
}
const getBoard = () => cached('board', inSession() ? 2500 : 30000, fetchBoard);

/* ---------- thanh khoản trung bình 20 phiên (để xếp hạng mã, kể cả đầu phiên khi GT trong ngày còn nhỏ) ---------- */
const LIQ = new Map();
function noteLiq(sym, bars) {
  const k = bars.slice(-21, -1); if (k.length < 10) return;
  LIQ.set(sym, k.reduce((a, b) => a + b.c * b.v * 1000, 0) / k.length);
}
const rankVal = s => Math.max(LIQ.get(s.s) || 0, s.val || 0);

/* ---------- lịch sử giá ---------- */
const IDX_ENTRADE = { VNINDEX: 'VNINDEX', VN30: 'VN30', HNXINDEX: 'HNX', HNX: 'HNX', HNX30: 'HNX30', UPCOMINDEX: 'UPCOM', UPCOM: 'UPCOM', VN100: 'VN100' };
const RES_DAYS = { '1': 7, '5': 25, '15': 60, '1H': 180, '1D': 1100 };

async function history(sym, res, days) {
  const ttl = res === '1D' ? (inSession() ? 15 * 60e3 : 30 * 60e3) : (inSession() ? 20e3 : 10 * 60e3);
  return cached(`h:${sym}:${res}:${days}`, ttl, async () => {
    const to = Math.floor(Date.now() / 1000) + 86400, from = to - days * 86400;
    const idx = IDX_ENTRADE[sym];
    try {
      const j = await getJSON(`https://services.entrade.com.vn/chart-api/v2/ohlcs/${idx ? 'index' : 'stock'}?from=${from}&to=${to}&symbol=${idx || sym}&resolution=${res}`);
      const bars = (j.t || []).map((t, i) => ({ t: +t, o: +j.o[i], h: +j.h[i], l: +j.l[i], c: +j.c[i], v: +j.v[i] }))
        .filter(b => b.c > 0);
      if (!bars.length) throw new Error('không có nến');
      if (res === '1D' && !idx) noteLiq(sym, bars);
      return { src: 'DNSE Entrade', bars };
    } catch (e) {
      if (res !== '1D' || idx) throw e;
      log('⚠ Entrade lỗi', sym, e.message, '→ thử VNDirect');
      const fromDay = vnDay(from * 1000);
      const j = await getJSON(`https://api-finfo.vndirect.com.vn/v4/stock_prices?sort=date&q=code:${sym}~date:gte:${fromDay}&size=9999&page=1`);
      const bars = (j.data || []).map(d => ({ t: Date.parse(d.date + 'T02:00:00Z') / 1000, o: num(d.open), h: num(d.high), l: num(d.low), c: num(d.close), v: num(d.nmVolume) }))
        .filter(b => b.c > 0).sort((a, b) => a.t - b.t);
      if (!bars.length) throw e;
      noteLiq(sym, bars);
      return { src: 'VNDirect', bars };
    }
  });
}

// Ghép giá đang khớp vào nến ngày để chỉ báo phản ánh phiên hiện tại
// Giá lịch sử (DNSE) có thể đã được điều chỉnh trước cho chia cổ tức/phát hành thêm, trong khi bảng điện chưa.
// Nếu giá tham chiếu hôm nay lệch giá đóng cửa phiên trước > 2% → quy đổi lịch sử về thang giá bảng điện.
function alignToBoard(bars, s) {
  if (!s || !(s.ref > 0) || bars.length < 2) return bars;
  const today = vnDay(Date.now());
  let j = bars.length - 1; if (vnDay(bars[j].t * 1000) === today) j--;
  if (j < 0) return bars;
  const prev = bars[j], k = s.ref / prev.c;
  if (!(Math.abs(k - 1) > 0.02)) return bars;
  const gapDays = (Date.parse(today + 'T00:00:00Z') - Date.parse(vnDay(prev.t * 1000) + 'T00:00:00Z')) / 86400e3;
  if (gapDays > 5) return bars;                         // lịch sử bị thiếu phiên: không tự quy đổi
  return bars.map(b => ({ ...b, o: b.o * k, h: b.h * k, l: b.l * k, c: b.c * k, v: b.v / k, adj: k }));
}
// Bảng điện đang là phiên HÔM NAY (kể cả lúc nghỉ trưa / sau giờ): ngày thường, đã qua 9:00, và giá tham chiếu = giá đóng cửa phiên trước trong lịch sử
const R3N = { flow: 0, flowSec: 0 };   // đếm chẩn đoán cho thẻ Dòng tiền + ngành
function boardIsToday(s, lb) {
  const d = new Date(Date.now() + 7 * 3600e3).getUTCDay(); if (d === 0 || d === 6 || vnMin() < 540) return false;
  return s.ref > 0 && lb && lb.c > 0 && Math.abs(s.ref / lb.c - 1) <= 0.005;
}
function mergeLive(bars, s) {
  if (!s || !(s.last > 0) || !(s.vol > 0) || !bars.length) return bars;
  bars = alignToBoard(bars, s);
  const out = bars.slice(), today = vnDay(Date.now()), lb = out[out.length - 1];
  if (vnDay(lb.t * 1000) === today) {
    out[out.length - 1] = { ...lb, c: s.last, h: Math.max(lb.h, s.high || s.last), l: Math.min(lb.l, s.low || s.last), v: Math.max(lb.v, s.vol) };
  } else if ((lastBoard && lastBoard.session) || boardIsToday(s, lb)) {     // cả giờ nghỉ trưa và sau 15:00: bảng điện vẫn là dữ liệu hôm nay
    out.push({ t: Date.parse(today + 'T02:00:00Z') / 1000, o: s.open || s.last, h: s.high || s.last, l: s.low || s.last, c: s.last, v: s.vol });
  }
  return out;
}

/* ---------- chỉ số cơ bản ---------- */
const RATIO = { 51003: 'marketCap', 51016: 'avgVol10', 51001: 'high52', 51002: 'low52', 51004: 'shares', 57066: 'freeFloat',
  51007: 'beta', 51006: 'pe', 51012: 'pb', 51033: 'divYield', 51035: 'bvps',
  52002: 'roe', 52005: 'npGrowth', 53030: 'revGrowth', 54018: 'debtEq', 53007: 'eps4q', 57052: 'foreignOwn' };   // mã chỉ tiêu đã dò xác minh 07/12/2026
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
  return cached(`scan:${ex}:${top}`, inSession() ? 3 * 60e3 : 30 * 60e3, async () => {
    const b = await getBoard(), ctx = await evalCtx();
    const list = b.stocks.filter(s => ex === 'ALL' || s.ex === ex).sort((a, c) => rankVal(c) - rankVal(a)).slice(0, top);
    const rows = await pool(list, 6, s => evalStock(s, ctx).catch(() => null));
    const ok = rows.filter(Boolean);
    return { t: Date.now(), ex, top, scanned: list.length, failed: list.length - ok.length, market: ctx.mreg, marketLabel: ctx.mreg == null ? null : TA.REG[ctx.mreg], hasBt: !!ctx.bt, rows: ok };
  });
}

/* ---------- xu hướng thị trường & kiểm định ---------- */
const dayKey = t => vnDay(t * 1000);
const H = [1, 3, 5, 10];
const fwd = (bars, j, h) => (bars[j + h].c / bars[j].c - 1) * 100;

async function indexBars() {
  const h = await history('VNINDEX', '1D', 1100);
  const ix = lastBoard && lastBoard.indices.find(x => x.code === '10');
  let bars = h.bars;
  const lb0 = bars[bars.length - 1];
  if (ix && ix.value > 0 && (lastBoard.session || (dayKey(lb0.t) === vnDay(Date.now())) || boardIsToday({ ref: ix.ref }, lb0))) {
    const today = vnDay(Date.now()), lb = lb0;
    if (dayKey(lb.t) === today) bars = [...bars.slice(0, -1), { ...lb, c: ix.value, h: Math.max(lb.h, ix.value), l: Math.min(lb.l, ix.value) }];
    else bars = [...bars, { t: Date.parse(today + 'T02:00:00Z') / 1000, o: ix.ref || ix.value, h: Math.max(ix.ref, ix.value), l: Math.min(ix.ref, ix.value), c: ix.value, v: ix.vol }];
  }
  return bars;
}
function regimeMap(ib) {
  const reg = TA.regimeSeries(ib), m = new Map();
  ib.forEach((b, i) => { if (reg[i] != null) m.set(dayKey(b.t), { i, s: reg[i], r: TA.regIdx(reg[i]) }); });
  return { reg, m };
}

async function market() {
  return cached('market', inSession() ? 60e3 : 10 * 60e3, async () => {
    const ib = await indexBars(), { reg } = regimeMap(ib), i = ib.length - 1, c = ib.map(b => b.c);
    const ma20 = TA.sma(c, 20), ma50 = TA.sma(c, 50), ma200 = TA.sma(c, 200), mh = TA.macd(c).hist, rsi = TA.rsi(c);
    // thống kê: sau mỗi trạng thái, VN-Index đi tiếp thế nào
    const byReg = TA.REG.map(() => H.map(() => []));
    for (let j = 0; j < i; j++) if (reg[j] != null) H.forEach((h, k) => { if (j + h <= i) byReg[TA.regIdx(reg[j])][k].push(fwd(ib, j, h)); });
    const base = H.map(h => { const a = []; for (let j = 0; j + h <= i; j++) a.push(fwd(ib, j, h)); return TA.stats(a); });
    // chuỗi phiên tăng/giảm liên tiếp
    let streak = 0; for (let j = i; j > 0; j--) { const d = Math.sign(c[j] - c[j - 1]); if (!d || (streak && Math.sign(streak) !== d)) break; streak += d; }
    const L = Math.min(Math.abs(streak), 5), sgn = Math.sign(streak), nxt = [], n3 = [];
    if (L) for (let j = L; j + 3 <= i; j++) {
      let ok = true; for (let k = 0; k < L; k++) if (Math.sign(c[j - k] - c[j - k - 1]) !== sgn) { ok = false; break; }
      if (ok && !(j - L >= 1 && Math.sign(c[j - L] - c[j - L - 1]) === sgn && L < 5)) { nxt.push(fwd(ib, j, 1)); n3.push(fwd(ib, j, 3)); }
    }
    const s = reg[i];
    const comp = [
      ['Giá trên MA20', c[i] > ma20[i]], ['Giá trên MA50', c[i] > ma50[i]], ['MA20 đang dốc lên', ma20[i] > ma20[i - 5]],
      ['MACD trên đường tín hiệu', mh[i] > 0], ...(ma200[i] != null ? [['Giá trên MA200 (xu hướng dài hạn)', c[i] > ma200[i]]] : []),
    ];
    const from = Math.max(0, i - 149);
    return {
      t: Date.now(), close: c[i], chg: c[i] - c[i - 1], pct: (c[i] / c[i - 1] - 1) * 100,
      score: s, max: comp.length, regime: s == null ? null : TA.regIdx(s), label: s == null ? 'Chưa đủ dữ liệu' : TA.REG[TA.regIdx(s)],
      comp, ma20: ma20[i], ma50: ma50[i], ma200: ma200[i], rsi: rsi[i],
      chg5: (c[i] / c[i - 5] - 1) * 100, chg20: (c[i] / c[i - 20] - 1) * 100,
      streak, streakStats: { len: L, next1: TA.stats(nxt), next3: TA.stats(n3) },
      H, byReg: byReg.map(r => r.map(TA.stats)), base,
      since: dayKey(ib[0].t), days: ib.length,
      series: ib.slice(from).map((b, k) => ({ t: b.t, c: b.c, a: ma20[from + k], b: ma50[from + k], r: reg[from + k] == null ? null : TA.regIdx(reg[from + k]) })),
    };
  });
}

// Độ rộng: bao nhiêu % mã thanh khoản cao đang nằm trên MA20/MA50, có tín hiệu tích cực
async function breadth() {
  return cached('breadth', inSession() ? 10 * 60e3 : 30 * 60e3, async () => {
    const b = await getBoard();
    const list = b.stocks.filter(s => s.ex === 'HOSE').sort((x, y) => rankVal(y) - rankVal(x)).slice(0, 150);
    let n = 0, a20 = 0, a50 = 0, pos = 0, neg = 0;
    await pool(list, 6, async s => {
      try {
        const bars = mergeLive((await history(s.s, '1D', 420)).bars, s), c = bars.map(x => x.c), i = c.length - 1;
        if (i < 50) return;
        const m20 = TA.sma(c, 20)[i], m50 = TA.sma(c, 50)[i], sc = TA.stockScoreSeries(bars)[i];
        n++; if (c[i] > m20) a20++; if (c[i] > m50) a50++; if (sc >= 2) pos++; if (sc <= -2) neg++;
      } catch {}
    });
    return { t: Date.now(), n, above20: n ? a20 / n * 100 : null, above50: n ? a50 / n * 100 : null, pos: n ? pos / n * 100 : null, neg: n ? neg / n * 100 : null };
  });
}

// Từng mã so với xu hướng chung
async function stockStat(sym) {
  const s = lastBoard && lastBoard.stocks.find(x => x.s === sym);
  const bars = mergeLive((await history(sym, '1D', 1100)).bars, s);
  const ib = await indexBars(), { reg, m } = regimeMap(ib);
  const im = new Map(ib.map((b, i) => [dayKey(b.t), i]));
  // beta & tương quan trên ~250 phiên chung gần nhất
  const rs = [], rm = [];
  for (let j = Math.max(1, bars.length - 250); j < bars.length; j++) {
    const a = im.get(dayKey(bars[j].t)), b = im.get(dayKey(bars[j - 1].t));
    if (a == null || b == null || a !== b + 1) continue;
    rs.push(bars[j].c / bars[j - 1].c - 1); rm.push(ib[a].c / ib[b].c - 1);
  }
  const mean = x => x.reduce((p, q) => p + q, 0) / x.length;
  let beta = null, corr = null;
  if (rs.length > 30) {
    const ms = mean(rs), mm = mean(rm); let cov = 0, vm = 0, vs = 0;
    rs.forEach((x, k) => { cov += (x - ms) * (rm[k] - mm); vm += (rm[k] - mm) ** 2; vs += (x - ms) ** 2; });
    beta = cov / vm; corr = cov / Math.sqrt(vm * vs);
  }
  // lịch sử: mã này đi thế nào sau mỗi trạng thái thị trường
  const byReg = TA.REG.map(() => [3, 5, 10].map(() => []));
  const base = [3, 5, 10].map(() => []);
  for (let j = 0; j < bars.length; j++) {
    const g = m.get(dayKey(bars[j].t));
    [3, 5, 10].forEach((h, k) => { if (j + h < bars.length) { const f = fwd(bars, j, h); base[k].push(f); if (g) byReg[g.r][k].push(f); } });
  }
  const i = bars.length - 1, ii = ib.length - 1, c = bars.map(b => b.c);
  const chg = (arr, k) => arr.length > k ? (arr[arr.length - 1].c / arr[arr.length - 1 - k].c - 1) * 100 : null;
  const rs20 = chg(bars, 20) != null ? chg(bars, 20) - chg(ib, 20) : null;
  const rs60 = chg(bars, 60) != null && chg(ib, 60) != null ? chg(bars, 60) - chg(ib, 60) : null;
  const atr = TA.atr(bars)[i], sc = TA.stockScoreSeries(bars)[i], mr = reg[ii] == null ? null : TA.regIdx(reg[ii]);
  const sb = sc == null ? null : TA.sbIdx(sc);
  const stop = atr && c[i] - 2 * atr > 0 && 2 * atr < c[i] * 0.5 ? c[i] - 2 * atr : null;
  // Đánh giá tham khảo. Ngưỡng chỉnh theo kiểm định thật 99 mã HOSE 02/2024–12/2026:
  //  - thị trường Tăng/Tăng mạnh: mã Tích cực tốt hơn hẳn, mã Tiêu cực kém nhất → chỉ chọn mã khoẻ
  //  - thị trường Đi ngang: mã Tiêu cực giảm tiếp rõ rệt → tránh
  //  - thị trường Giảm mạnh: thường có nhịp hồi 1–2 tuần (giai đoạn thị trường tăng dài hạn) → chỉ mua thăm dò, có cắt lỗ
  let act = 'Nắm giữ / quan sát', tone = 0;
  if (mr == null || sb == null) act = 'Chưa đủ dữ liệu';
  else if (mr >= 3) {
    if (sb === 2) { act = rs20 != null && rs20 < 0 ? 'Thuận xu hướng nhưng mã đang yếu hơn thị trường: nếu mua nên giữ tỷ trọng nhỏ' : 'Thuận xu hướng: có thể cân nhắc mua, đặt cắt lỗ'; tone = 1; }
    else if (sb === 1) act = 'Thị trường thuận lợi nhưng mã chưa có tín hiệu: chờ xác nhận rồi mới mua';
    else { act = 'Mã đi ngược thị trường tăng (nhóm có kết quả kém nhất khi kiểm định): tránh mua, cân nhắc bán nếu đang giữ'; tone = -1; }
  } else if (mr === 2) {
    if (sb === 0) { act = 'Thị trường đi ngang, mã yếu thường giảm tiếp: tránh mua, cân nhắc bán bớt'; tone = -1; }
    else if (sb === 2 && rs20 > 0) { act = 'Thị trường đi ngang, mã mạnh hơn chung: chỉ mua thăm dò tỷ trọng nhỏ'; tone = 1; }
    else act = 'Thị trường đi ngang: quan sát, chưa có lợi thế rõ';
  } else if (mr === 1) {
    act = sb === 2 ? 'Mã khoẻ nhưng thị trường đang điều chỉnh và thường kéo mã khoẻ theo: chưa vội mua' : 'Thị trường điều chỉnh: quan sát, chờ thị trường ổn định';
  } else {
    act = 'Thị trường giảm mạnh: những năm gần đây thường có nhịp hồi trong 1–2 tuần, có thể mua thăm dò từng phần nhưng bắt buộc đặt cắt lỗ (rủi ro lớn nếu thị trường chuyển sang giảm dài hạn)';
  }
  // số liệu kiểm định của đúng tổ hợp hiện tại (nếu đã chạy kiểm định HOSE)
  let combo = null;
  const btc = cache.get('bt:HOSE:100') || cache.get('bt:HOSE:200') || cache.get('bt:HOSE:50');
  if (btc && mr != null && sb != null) { const g = btc.v.grid[mr][sb]; combo = { from: btc.v.from, to: btc.v.to, used: btc.v.used, h3: g[0], h5: g[1], h10: g[2], base5: btc.v.base[1] }; }
  return {
    symbol: sym, t: Date.now(), price: c[i], beta, corr, rs20, rs60, atr, stop, stopPct: stop ? (stop / c[i] - 1) * 100 : null,
    stockScore: sc, stockBucket: sb, stockLabel: sb == null ? null : TA.SB[sb],
    marketRegime: mr, marketLabel: mr == null ? null : TA.REG[mr], action: act, tone, combo,
    H: [3, 5, 10], byReg: byReg.map(r => r.map(TA.stats)), base: base.map(TA.stats), sessions: bars.length,
  };
}

// Kiểm định: trong quá khứ, mua khi (trạng thái thị trường × tín hiệu của mã) thì sau 3/5/10 phiên lãi lỗ ra sao
async function backtest(ex, top) {
  return cached(`bt:${ex}:${top}`, 6 * 3600e3, async () => {
    const b = await getBoard(), ib = await indexBars(), { m } = regimeMap(ib);
    const im = new Map(ib.map((x, i) => [dayKey(x.t), i]));
    const list = b.stocks.filter(s => ex === 'ALL' || s.ex === ex).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const HB = [3, 5, 10];
    const cell = TA.REG.map(() => TA.SB.map(() => HB.map(() => ({ r: [], x: [] }))));
    const all = HB.map(() => ({ r: [], x: [] }));
    let used = 0, first = null, last = null;
    await pool(list, 6, async s => {
      try {
        const bars = (await history(s.s, '1D', 1100)).bars; if (bars.length < 80) return;
        const sc = TA.stockScoreSeries(bars); used++;
        for (let j = 0; j < bars.length; j++) {
          if (sc[j] == null) continue;
          const k = dayKey(bars[j].t), g = m.get(k), ii = im.get(k); if (!g) continue;
          HB.forEach((h, q) => {
            if (j + h >= bars.length || ii + h >= ib.length) return;
            const r = fwd(bars, j, h), x = r - fwd(ib, ii, h);
            cell[g.r][TA.sbIdx(sc[j])][q].r.push(r); cell[g.r][TA.sbIdx(sc[j])][q].x.push(x);
            all[q].r.push(r); all[q].x.push(x);
          });
          if (!first || k < first) first = k; if (!last || k > last) last = k;
        }
      } catch {}
    });
    const agg = o => ({ ...TA.stats(o.r), ex: o.x.length ? o.x.reduce((a, c) => a + c, 0) / o.x.length : null });
    const grid = cell.map(row => row.map(hs => hs.map(agg)));
    const ranked = [];
    grid.forEach((row, mi) => row.forEach((hs, si) => { const c5 = hs[1]; if (c5.n >= 300) ranked.push({ m: mi, s: si, ...c5 }); }));
    ranked.sort((a, c) => c.avg - a.avg);
    return { t: Date.now(), ex, top, used, from: first, to: last, H: HB, REG: TA.REG, SB: TA.SB, grid, base: all.map(agg), ranked };
  });
}

/* ---------- ngành ---------- */
async function sectorMap() {
  return cached('sectors', 24 * 3600e3, async () => {
    const j = await getJSON('https://api-finfo.vndirect.com.vn/v4/industry_classification?q=industryLevel:2', { timeout: 20000 });
    const list = (j.data || []).map(d => ({
      code: String(d.industryCode), name: d.vietnameseName || d.englishName || String(d.industryCode),
      syms: (Array.isArray(d.codeList) ? d.codeList : String(d.codeList || '').split(',')).map(x => String(x).trim().toUpperCase()).filter(Boolean),
    })).filter(x => x.syms.length);
    if (!list.length) throw new Error('không có dữ liệu phân ngành');
    const bySym = {}; for (const sec of list) for (const x of sec.syms) if (!bySym[x]) bySym[x] = sec.code;
    log(`Đã tải phân ngành: ${list.length} ngành`);
    const names = Object.fromEntries(list.map(x => [x.code, x.name]));
    if (lastBoard) { for (const x of lastBoard.stocks) x.sec = bySym[x.s] || ''; lastBoard.secNames = names; }
    return { list, bySym, names };
  });
}
const median = a => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const QUAD = { lead: 'Dẫn dắt', improve: 'Đang mạnh lên', weak: 'Đang suy yếu', lag: 'Tụt hậu' };

async function sectors() {
  return cached('sec', inSession() ? 90e3 : 15 * 60e3, async () => {
    const sm = await sectorMap(), b = await getBoard(), ib = await indexBars();
    const ic = ib.map(x => x.c), n = ib.length - 1, i5 = (ic[n] / ic[n - 5] - 1) * 100, i20 = (ic[n] / ic[n - 20] - 1) * 100;
    const out = await pool(sm.list, 3, async sec => {
      const st = b.stocks.filter(s => sm.bySym[s.s] === sec.code);
      if (!st.length) return null;
      const traded = st.filter(s => s.last > 0 && s.val > 0), val = traded.reduce((a, s) => a + s.val, 0);
      const pct = val ? traded.reduce((a, s) => a + s.pct * s.val, 0) / val : 0;
      const o = { code: sec.code, name: sec.name, n: st.length, val, pct, up: 0, dn: 0, rf: 0, fnet: 0 };
      for (const s of st) { o.fnet += (s.fbv || 0) - (s.fsv || 0); if (!(s.last > 0)) continue; if (s.last > s.ref) o.up++; else if (s.last < s.ref) o.dn++; else o.rf++; }
      const leaders = traded.slice().sort((x, y) => rankVal(y) - rankVal(x)).slice(0, 8);
      o.leaders = leaders.slice(0, 4).map(s => ({ s: s.s, pct: s.pct, val: s.val }));
      const c5 = [], c20 = [], ab = []; let flowT = 0, flowA = 0;
      await pool(leaders, 4, async s => {
        try {
          const bars = mergeLive((await history(s.s, '1D', 420)).bars, s), c = bars.map(x => x.c), i = c.length - 1;
          if (i < 25) return;
          c5.push((c[i] / c[i - 5] - 1) * 100); c20.push((c[i] / c[i - 20] - 1) * 100);
          const m20 = TA.sma(c, 20)[i]; ab.push(c[i] > m20 ? 1 : 0);
          let av = 0; for (let k = i - 20; k < i; k++) av += bars[k].c * bars[k].v * 1000; av /= 20;
          flowT += s.val; flowA += av;
        } catch {}
      });
      o.chg5 = median(c5); o.chg20 = median(c20);
      o.rs5 = o.chg5 == null ? null : o.chg5 - i5; o.rs20 = o.chg20 == null ? null : o.chg20 - i20;
      o.above20 = ab.length ? ab.reduce((a, x) => a + x, 0) / ab.length * 100 : null;
      o.flow = flowA ? flowT / flowA : null;
      o.quad = o.rs20 == null ? null : o.rs20 >= 0 ? (o.rs5 >= 0 ? 'lead' : 'weak') : (o.rs5 >= 0 ? 'improve' : 'lag');
      o.quadLabel = o.quad ? QUAD[o.quad] : '—';
      o.score = (o.rs20 || 0) + 2 * (o.rs5 || 0) + (o.above20 != null ? (o.above20 - 50) / 10 : 0);
      return o;
    });
    const list = out.filter(Boolean).sort((a, c) => c.score - a.score);
    return { t: Date.now(), idx: { chg5: i5, chg20: i20 }, sectors: list };
  });
}

// Chọn mã trong các nhóm ngành Dẫn dắt / Đang mạnh lên
async function sectorPicks(quads) {
  const key = 'picks:' + quads.slice().sort().join(',');
  return cached(key, inSession() ? 3 * 60e3 : 20 * 60e3, async () => {
    const [sc, b, ctx] = await Promise.all([sectors(), getBoard(), evalCtx()]);
    const sm = await sectorMap();
    const secs = sc.sectors.filter(x => quads.includes(x.quad));
    const cand = [];
    for (const sec of secs) {
      const st = b.stocks.filter(s => sm.bySym[s.s] === sec.code && rankVal(s) >= 1e9).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, 12);
      for (const s of st) cand.push({ s, sec });
    }
    const rows = await pool(cand, 6, async ({ s, sec }) => {
      const r = await evalStock(s, ctx).catch(() => null);
      if (!r) return null;
      // điểm chọn mã: kỹ thuật + mạnh hơn thị trường + kỳ vọng kiểm định + ngành dẫn dắt
      const pick = r.score + (r.rs20 != null ? Math.max(-3, Math.min(3, r.rs20 / 4)) : 0) + (r.exp5 != null ? r.exp5 * 2 : 0) + (sec.quad === 'lead' ? 1 : 0.5);
      return { ...r, sec: sec.name, secCode: sec.code, quad: sec.quad, quadLabel: sec.quadLabel, pick };
    });
    const ok = rows.filter(Boolean).sort((x, y) => y.pick - x.pick);
    return { t: Date.now(), quads, sectors: secs.map(x => ({ code: x.code, name: x.name, quad: x.quad, quadLabel: x.quadLabel })), market: ctx.mreg == null ? null : TA.REG[ctx.mreg], rows: ok };
  });
}

/* ---------- tin tức ---------- */
const FEEDS = [['CafeF', 'https://cafef.vn/thi-truong-chung-khoan.rss'], ['Vietstock', 'https://vietstock.vn/830/chung-khoan/co-phieu.rss'], ['VnExpress', 'https://vnexpress.net/rss/kinh-doanh.rss']];
const decode = t => String(t || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function parseDate(d) {
  d = String(d || '').trim().replace(/^(\w{3},\s*\d{1,2}\s+\w{3}\s+)(\d{2})(\s)/, '$120$2$3');
  const t = Date.parse(d); return isFinite(t) ? t : 0;
}
function tagSyms(text) {
  if (!lastBoard) return [];
  const have = new Set(lastBoard.stocks.map(x => x.s)), out = new Set();
  for (const w of text.match(/\b[A-Z][A-Z0-9]{2}\b/g) || []) if (have.has(w) && !STOP.has(w)) out.add(w);
  return [...out].slice(0, 6);
}
function parseRSS(xml, src) {
  const tag = (x, k) => { const m = x.match(new RegExp(`<${k}[^>]*>([\\s\\S]*?)</${k}>`, 'i')); return m ? m[1] : ''; };
  return (xml.match(/<item\b[\s\S]*?<\/item>/gi) || []).map(it => {
    const title = decode(tag(it, 'title')), desc = decode(tag(it, 'description')).slice(0, 400);
    return { title, desc, url: decode(tag(it, 'link')) || decode(tag(it, 'guid')), t: parseDate(decode(tag(it, 'pubDate'))), src, syms: tagSyms(title + ' ' + desc), sent: sentOf(title + ' ' + desc).s };
  }).filter(x => x.title && /^https?:\/\//.test(x.url));
}
async function news() {
  return cached('news', 5 * 60e3, async () => {
    await getBoard().catch(() => {});                       // cần danh sách mã để gắn mã vào tin
    const res = await Promise.all(FEEDS.map(([src, u]) => getText(u).then(x => parseRSS(x, src)).catch(e => { log('⚠ RSS', src, e.message); return []; })));
    const seen = new Set(), items = [];
    for (const it of res.flat().sort((a, b) => b.t - a.t)) { const k = it.title.toLowerCase(); if (seen.has(it.url) || seen.has(k)) continue; seen.add(it.url); seen.add(k); items.push(it); }
    if (!items.length) throw new Error('không tải được tin tức');
    return { t: Date.now(), items: items.slice(0, 200), sources: FEEDS.map(f => f[0]) };
  });
}
async function stockNews(sym) {
  return cached('n:' + sym, 15 * 60e3, async () => {
    const out = [];
    try {
      const j = await getJSON(`https://api-finfo.vndirect.com.vn/v4/news?q=tagCodes:${sym}&sort=newsDate:desc&size=15&page=1`);
      for (const d of (j.data || [])) {
        const url = /^https?:\/\//.test(d.newsUrl || '') ? d.newsUrl : /^https?:\/\//.test(d.dstockUrl || '') ? d.dstockUrl : `https://dstock.vndirect.com.vn/tong-quan/${sym}`;
        const title = decode(d.newsTitle), desc = decode(d.newsAbstract).slice(0, 300);
        out.push({ title, desc, url, t: Date.parse(`${d.newsDate}T${d.newsTime || '00:00:00'}+07:00`) || 0, src: d.newsSource || 'VNDirect', syms: [sym], sent: sentOf(title + ' ' + desc).s });
      }
    } catch (e) { log('⚠ Tin VNDirect', sym, e.message); }
    try { const nw = await news(); out.push(...nw.items.filter(x => inTitle(x, sym))); } catch {}
    const seen = new Set();
    return out.filter(x => x.title && !seen.has(x.title) && seen.add(x.title)).sort((a, b) => b.t - a.t).slice(0, 15);
  });
}

/* ---------- Điểm Sóng (tổng hợp mọi phân tích) ---------- */
function quadOf(sym) {
  const sm = cache.get('sectors'), sc = cache.get('sec');
  if (!sm) return { name: '', quad: null, label: '' };
  const nm = sm.v.names[sm.v.bySym[sym]] || '';
  const x = sc && sc.v.sectors.find(z => z.name === nm);
  return { name: nm, quad: x ? x.quad : null, label: x ? x.quadLabel : '', rs5: x ? x.rs5 : null, rs20: x ? x.rs20 : null };
}
function scoreFor(sym, bars, pl, a, ctx, quad, nsc) {
  const wk = TA.weekly(bars), cm = TA.cmf(bars), ob = TA.obvTrend(bars);
  let sim = null;
  if (pl && pl.pull) { const e = (pl.pull.lo + pl.pull.hi) / 2; if (pl.pull.t1 > e && e > pl.pull.stop) sim = TA.simPlan(bars, (pl.pull.t1 - e) / e, (e - pl.pull.stop) / e, 20, pl.trend); }
  const r = cache.get('r:' + sym), ra = r ? r.v : {};
  const rs20 = a && a.chg20 != null && ctx.idx20 != null ? a.chg20 - ctx.idx20 : null;
  const sc = TA.songScore({ plan: pl, wk, rs20, macdHist: a ? a.macdHist : null, cmf: cm, obv: ob, mreg: ctx.mreg, quad, sim, pe: ra.pe ?? null, pb: ra.pb ?? null, news: nsc });
  return { ...sc, wk, cmf: cm, obv: ob, sim, rs20, hasFund: ra.pe != null || ra.pb != null, news: nsc };
}

/* ---------- chấm điểm tin tức (theo từ khoá, có trọng số độ mới) ---------- */
const NEWS_POS = ['lai ky luc', 'loi nhuan ky luc', 'loi nhuan tang', 'lai tang', 'lai rong tang', 'doanh thu tang', 'tang truong', 'vuot ke hoach', 'hoan thanh ke hoach', 'vuot chi tieu',
  'chia co tuc', 'tra co tuc', 'co tuc tien mat', 'co tuc bang tien', 'thuong co phieu', 'trung thau', 'ky hop dong', 'hop dong lon', 'don hang moi', 'mua rong', 'khoi ngoai mua',
  'nang hang', 'nang muc tin nhiem', 'duoc chap thuan', 'phe duyet', 'mo rong', 'hop tac chien luoc', 'but pha', 'lap dinh', 'tang tran', 'kich cau', 'ha lai suat', 'giam lai suat',
  'mua lai co phieu quy', 'mua co phieu quy', 'dang ky mua', 'lanh dao mua', 'phuc hoi', 'tich cuc', 'khoi sac', 'hut dong tien', 'dong tien vao'];
const NEWS_NEG = ['lo rong', 'bao lo', 'lo luy ke', 'thua lo', 'lo nang', 'loi nhuan giam', 'lai giam', 'lai rong giam', 'doanh thu giam', 'sut giam', 'giam manh', 'lao doc',
  'dieu tra', 'sai pham', 'vi pham', 'xu phat', 'bi phat', 'canh bao', 'kiem soat', 'han che giao dich', 'no xau', 'cham tra', 'cham thanh toan', 'ban thao', 'giam san', 'nam san',
  'thoai von', 'ban rong', 'khoi ngoai ban', 'dang ky ban', 'lanh dao ban', 'tam ngung', 'ha bac', 'ha muc tin nhiem', 'cat giam', 'tieu cuc', 'rui ro', 'ap luc ban', 'call margin', 'giai chap', 'tang lai suat'];
const NEWS_SEVERE = ['khoi to', 'bi bat', 'bat tam giam', 'tam giam', 'huy niem yet', 'dinh chi giao dich', 'pha san', 'vo no', 'cuong che', 'truy na', 'lua dao', 'thao tung'];
const SEV_VI = { 'khoi to': 'khởi tố', 'bi bat': 'bị bắt', 'bat tam giam': 'bắt tạm giam', 'tam giam': 'tạm giam', 'huy niem yet': 'huỷ niêm yết', 'dinh chi giao dich': 'đình chỉ giao dịch', 'pha san': 'phá sản', 'vo no': 'vỡ nợ', 'cuong che': 'cưỡng chế', 'truy na': 'truy nã', 'lua dao': 'lừa đảo', 'thao tung': 'thao túng' };
const foldL = t => fold(t).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ');
function sentOf(text) {
  const f = ' ' + foldL(text) + ' ';
  const hit = list => list.filter(k => f.includes(' ' + k + ' '));
  const pos = hit(NEWS_POS), neg = hit(NEWS_NEG), sev = hit(NEWS_SEVERE);
  return { s: Math.max(-1, Math.min(1, (pos.length - neg.length - 3 * sev.length) / 2)), pos, neg, sev };
}
function newsScore(items, days = 14) {
  const now = Date.now(); let ws = 0, w = 0, severe = null; const flags = [], good = [];
  for (const it of items || []) {
    const age = (now - (it.t || now)) / 864e5; if (age > days) continue;
    const r = sentOf(it.title + ' ' + (it.desc || '')), wt = Math.exp(-Math.max(0, age) / 5);
    if (!r.pos.length && !r.neg.length && !r.sev.length) continue;
    ws += r.s * wt; w += wt;
    if (r.sev.length && age <= 30 && !severe) severe = { title: it.title, url: it.url, kw: SEV_VI[r.sev[0]] || r.sev[0] };
    if (r.s < 0) flags.push({ title: it.title, url: it.url, src: it.src, t: it.t, kw: [...r.sev, ...r.neg].slice(0, 2) });
    else if (r.s > 0) good.push({ title: it.title, url: it.url, src: it.src, t: it.t, kw: r.pos.slice(0, 2) });
  }
  const score = w ? Math.max(-1, Math.min(1, ws / Math.max(w, 1))) : 0;
  return { n: flags.length + good.length, score, label: !w ? 'Không có tin đáng chú ý' : score > 0.25 ? 'Tích cực' : score < -0.25 ? 'Tiêu cực' : 'Trung tính', severe, flags: flags.slice(0, 4), good: good.slice(0, 4) };
}
async function newsMood() {
  return cached('mood', 10 * 60e3, async () => {
    const nw = await news(); const recent = nw.items.filter(x => Date.now() - x.t < 2 * 864e5);
    let pos = 0, neg = 0; const top = [];
    for (const it of recent) { const r = sentOf(it.title + ' ' + it.desc); if (r.s > 0) pos++; else if (r.s < 0) neg++; if (r.s) top.push({ title: it.title, url: it.url, src: it.src, t: it.t, s: r.s }); }
    const tot = pos + neg, idx = tot ? (pos - neg) / tot : 0;
    return { t: Date.now(), n: recent.length, pos, neg, idx, label: tot < 3 ? 'Ít tin' : idx > 0.2 ? 'Lạc quan' : idx < -0.2 ? 'Bi quan' : 'Trung tính',
      topPos: top.filter(x => x.s > 0).slice(0, 4), topNeg: top.filter(x => x.s < 0).slice(0, 4) };
  });
}
/* ---------- Tin thị trường chung, vĩ mô & thế giới: phân loại chủ đề, ngành bị ảnh hưởng, chỉ số tâm lý ----------
   Nguồn nào lỗi thì tự bỏ qua. Chỉ số mới để HIỂN THỊ; lịch sử được lưu hằng ngày để kiểm chứng trước khi cho ảnh hưởng khuyến nghị. */
const MACRO_FEEDS = [
  ['CafeF Vĩ mô', 'https://cafef.vn/vi-mo-dau-tu.rss', 'vn'], ['CafeF Ngân hàng', 'https://cafef.vn/tai-chinh-ngan-hang.rss', 'vn'],
  ['CafeF Quốc tế', 'https://cafef.vn/tai-chinh-quoc-te.rss', 'world'], ['VnExpress Thế giới', 'https://vnexpress.net/rss/the-gioi.rss', 'world'],
  ['Vietstock Vĩ mô', 'https://vietstock.vn/761/kinh-te/vi-mo.rss', 'vn'], ['Vietstock Quốc tế', 'https://vietstock.vn/772/the-gioi/tai-chinh-quoc-te.rss', 'world'],
  ['CNBC Economy', 'https://www.cnbc.com/id/20910258/device/rss/rss.html', 'world'], ['CNBC Markets', 'https://www.cnbc.com/id/15839069/device/rss/rss.html', 'world'],
  ['Investing Economy', 'https://www.investing.com/rss/news_14.rss', 'world'], ['Investing Commodities', 'https://www.investing.com/rss/news_11.rss', 'world'],
];
// Chủ đề: từ khoá tiếng Việt (đã bỏ dấu) + tiếng Anh; dir = dùng chiều tăng/giảm thay cho tốt/xấu
const TOPICS = [
  { k: 'fed', t: 'Fed & lãi suất Mỹ', scope: 'world', kw: ['fed', 'fomc', 'cuc du tru lien bang', 'lai suat my', 'powell', 'federal reserve', 'treasury yield', 'loi suat trai phieu my'],
    pos: 'Fed nới lỏng: dòng tiền dễ vào thị trường mới nổi, giảm áp lực tỷ giá, thuận lợi khối ngoại mua.', neg: 'Fed thắt chặt / lợi suất Mỹ tăng: áp lực tỷ giá, khối ngoại dễ bán ròng, bất lợi ngân hàng, BĐS.' },
  { k: 'usstock', t: 'Chứng khoán Mỹ & châu Á', scope: 'world', kw: ['pho wall', 'dow jones', 's p 500', 'sp500', 'nasdaq', 'wall street', 'chung khoan my', 'chung khoan chau a', 'nikkei', 'hang seng', 'stocks', 'stock market'],
    pos: 'Chứng khoán thế giới tích cực: tâm lý lan toả, hỗ trợ VN-Index.', neg: 'Chứng khoán thế giới giảm: rủi ro tâm lý, dễ bị bán theo.' },
  { k: 'oil', t: 'Giá dầu', scope: 'world', dir: 1, kw: ['gia dau', 'dau tho', 'dau brent', 'dau wti', 'opec', 'oil', 'crude', 'brent'],
    pos: 'Giá dầu tăng: lợi cho dầu khí (GAS, PVD, PVS, BSR, PLX); bất lợi vận tải, hàng không, hoá chất.', neg: 'Giá dầu giảm: bất lợi dầu khí; lợi cho vận tải, hàng không, chi phí sản xuất.' },
  { k: 'usd', t: 'USD & tỷ giá', scope: 'world', dir: 1, kw: ['ty gia', 'dong usd', 'usd vnd', 'chi so dxy', 'dxy', 'dollar index', 'greenback', 'dong do la'],
    pos: 'USD / tỷ giá tăng: áp lực lên NHNN, khối ngoại dễ bán; bất lợi doanh nghiệp nợ USD, nhập khẩu; lợi xuất khẩu.', neg: 'USD / tỷ giá hạ nhiệt: giảm áp lực vĩ mô, thuận lợi dòng vốn ngoại, ngân hàng, BĐS.' },
  { k: 'tariff', t: 'Thuế quan & thương mại', scope: 'world', kw: ['thue quan', 'thue doi ung', 'chien tranh thuong mai', 'tariff', 'tariffs', 'trade war', 'trade deal', 'hiep dinh thuong mai'],
    pos: 'Tin tích cực về thương mại: lợi cho xuất khẩu (dệt may, thuỷ sản, gỗ, KCN, cảng biển).', neg: 'Căng thẳng thuế quan: bất lợi xuất khẩu (dệt may, thuỷ sản, gỗ), KCN, cảng biển.' },
  { k: 'china', t: 'Kinh tế Trung Quốc', scope: 'world', kw: ['trung quoc', 'bac kinh', 'nhan dan te', 'china', 'chinese', 'beijing', 'yuan'],
    pos: 'Trung Quốc tích cực: lợi cho thép, cao su, thuỷ sản, nông sản xuất khẩu.', neg: 'Trung Quốc yếu: bất lợi xuất khẩu nông sản, thép; rủi ro hàng giá rẻ tràn vào.' },
  { k: 'geo', t: 'Địa chính trị', scope: 'world', kw: ['chien tranh', 'xung dot', 'khong kich', 'trung phat', 'cang thang', 'war', 'conflict', 'sanctions', 'missile', 'invasion'],
    pos: 'Căng thẳng địa chính trị hạ nhiệt: giảm rủi ro, hỗ trợ tâm lý.', neg: 'Căng thẳng địa chính trị: tâm lý né rủi ro, giá dầu/vàng có thể tăng.' },
  { k: 'inflation', t: 'Lạm phát', scope: 'world', kw: ['lam phat', 'chi so gia tieu dung', 'cpi', 'inflation', 'pce'],
    pos: 'Lạm phát hạ nhiệt: mở đường giảm lãi suất, tích cực cho chứng khoán.', neg: 'Lạm phát nóng lên: lãi suất khó giảm, bất lợi chứng khoán.' },
  { k: 'sbv', t: 'NHNN & lãi suất trong nước', scope: 'vn', kw: ['ngan hang nha nuoc', 'nhnn', 'lai suat dieu hanh', 'tin phieu', 'thi truong mo', 'omo', 'lai suat lien ngan hang', 'lai suat cho vay', 'lai suat huy dong', 'tang truong tin dung', 'room tin dung'],
    pos: 'NHNN nới lỏng / lãi suất giảm: tích cực cho chứng khoán, BĐS, ngân hàng (tín dụng tăng).', neg: 'NHNN hút tiền / lãi suất tăng: áp lực thanh khoản, bất lợi BĐS, chứng khoán.' },
  { k: 'upgrade', t: 'Nâng hạng thị trường', scope: 'vn', kw: ['nang hang', 'ftse', 'msci', 'thi truong moi noi'],
    pos: 'Tiến triển nâng hạng: dòng vốn ngoại kỳ vọng vào bluechip, lợi cho cổ phiếu chứng khoán (SSI, VND, HCM, VCI).', neg: 'Nâng hạng chậm / rủi ro: tâm lý kém với bluechip và nhóm chứng khoán.' },
  { k: 'vnmacro', t: 'Vĩ mô & chính sách Việt Nam', scope: 'vn', kw: ['gdp', 'xuat khau', 'fdi', 'dau tu cong', 'giai ngan', 'quoc hoi', 'chinh phu', 'nghi dinh', 'thu tuong', 'pmi'],
    pos: 'Vĩ mô / chính sách tích cực: hỗ trợ thị trường chung (đầu tư công → xây dựng, vật liệu; FDI → KCN).', neg: 'Vĩ mô / chính sách tiêu cực: rủi ro cho thị trường chung.' },
];
/* Nhóm ngành / nhóm mã chịu tác động của tin vĩ mô. sec = từ khoá tên ngành (VNDirect cấp 2), syms = danh sách mã tiêu biểu */
const VN30 = ['ACB','BCM','BID','BVH','CTG','FPT','GAS','GVR','HDB','HPG','LPB','MBB','MSN','MWG','PLX','SAB','SHB','SSB','SSI','STB','TCB','TPB','VCB','VHM','VIB','VIC','VJC','VNM','VPB','VRE'];
const IMG = {
  bank: { t: 'Ngân hàng', sec: ['ngan hang'], syms: ['VCB','BID','CTG','TCB','MBB','ACB','VPB','STB'] },
  re: { t: 'Bất động sản', sec: ['bat dong san'], syms: ['VHM','VIC','NVL','DXG','KDH','NLG','PDR','DIG'] },
  sec: { t: 'Chứng khoán', syms: ['SSI','VND','HCM','VCI','SHS','MBS','FTS','BSI','CTS','VIX','ORS','AGR','VDS','TVS','BVS','APS','EVS'] },
  blue: { t: 'Bluechip (VN30)', syms: VN30 },
  oil: { t: 'Dầu khí', sec: ['dau khi'], syms: ['GAS','PLX','OIL','PVT','PVC','PVB','PVD','PVS','BSR','PGC','CNG','PVG'] },
  air: { t: 'Hàng không', syms: ['HVN','VJC'] },
  chem: { t: 'Hoá chất, nhựa', sec: ['hoa chat'], syms: ['DGC','DCM','DPM','CSV','BMP','NTP'] },
  steel: { t: 'Thép', syms: ['HPG','HSG','NKG','TLH','SMC','POM','VGS','TVN'] },
  rubber: { t: 'Cao su', syms: ['GVR','DPR','PHR','TRC','DRI'] },
  kcn: { t: 'Khu công nghiệp', syms: ['KBC','IDC','SZC','BCM','GVR','PHR','SIP','NTC','LHG','TIP','D2D','ITA','VGC','SNZ'] },
  port: { t: 'Cảng biển, vận tải biển', syms: ['GMD','HAH','VSC','PVT','VOS','VTO','SGP','PHP','DVP','SCS'] },
  textile: { t: 'Dệt may', syms: ['TCM','MSH','TNG','VGT','STK','GIL','PPH','ADS','HTG','M10'] },
  seafood: { t: 'Thuỷ sản', syms: ['VHC','ANV','FMC','IDI','CMX','ACL','MPC','ASM'] },
  wood: { t: 'Gỗ', syms: ['PTB','TTF','GDT','SAV','ACG'] },
  agri: { t: 'Nông sản xuất khẩu', syms: ['PAN','LTG','TAR','HAG','DBC','BAF','SBT','LSS'] },
  build: { t: 'Xây dựng, vật liệu (đầu tư công)', sec: ['xay dung'], syms: ['HHV','VCG','C4G','LCG','CII','FCN','KSB','DHA','PLC','HT1','BCC'] },
  retail: { t: 'Bán lẻ, tiêu dùng', sec: ['ban le'], syms: ['MWG','PNJ','FRT','DGW','MSN','VNM','SAB'] },
  tech: { t: 'Công nghệ', sec: ['cong nghe'], syms: ['FPT','CMG','ELC','ITD'] },
};
// Tác động khi chủ đề TÍCH CỰC (với chủ đề có hướng như dầu, USD: khi giá TĂNG). Tin ngược chiều thì đảo dấu.
const TOPIC_FX = {
  fed: [['bank', 1], ['re', 1], ['sec', 1], ['blue', 1]],
  usstock: [['sec', 1], ['blue', 1], ['tech', 1]],
  oil: [['oil', 1], ['air', -1], ['chem', -1]],
  usd: [['textile', 1], ['seafood', 1], ['wood', 1], ['sec', -1], ['bank', -1], ['re', -1], ['air', -1]],
  tariff: [['textile', 1], ['seafood', 1], ['wood', 1], ['kcn', 1], ['port', 1]],
  china: [['steel', 1], ['rubber', 1], ['seafood', 1], ['agri', 1]],
  geo: [['blue', 1], ['air', 1], ['oil', -1]],
  inflation: [['bank', 1], ['re', 1], ['sec', 1]],
  sbv: [['re', 1], ['sec', 1], ['bank', 1], ['build', 1]],
  upgrade: [['sec', 1], ['blue', 1]],
  vnmacro: [['build', 1], ['kcn', 1], ['retail', 1]],
};
function imgOf(sym, secName) {
  const f = foldL(secName || '');
  return Object.entries(IMG).filter(([, g]) => (g.syms && g.syms.includes(sym)) || (g.sec && f && g.sec.some(k => f.includes(k)))).map(([k]) => k);
}
// Gộp tác động theo nhóm từ các chủ đề có xu hướng rõ (net ≠ 0)
function macroGroups(topics) {
  const G = {};
  for (const tp of topics) { if (!tp.net) continue; for (const [g, sg] of TOPIC_FX[tp.k] || []) { const e = sg * tp.net; (G[g] = G[g] || { k: g, t: IMG[g].t, score: 0, why: [] }).score += e; G[g].why.push({ t: tp.t, e }); } }
  return Object.values(G).filter(x => x.score).map(x => ({ ...x, syms: (IMG[x.k].syms || []).slice(0, 6) })).sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || b.score - a.score);
}
// Tin vĩ mô tác động tới một mã (chỉ dùng dữ liệu đã có trong bộ nhớ đệm, không chờ tải tin)
function macroFor(sym, secName) {
  const c = cache.get('macro'); if (!c) { macroNews().catch(() => {}); return null; }
  const ks = imgOf(sym, secName); if (!ks.length) return { groups: [], score: 0, lines: [] };
  const lines = [];
  for (const tp of c.v.topics) { if (!tp.net) continue; for (const [g, sg] of TOPIC_FX[tp.k] || []) if (ks.includes(g)) lines.push({ topic: tp.t, group: IMG[g].t, e: sg * tp.net, impact: tp.impact, item: tp.items[0] || null }); }
  return { groups: ks.map(k => IMG[k].t), score: lines.reduce((a, x) => a + x.e, 0), lines };
}
const MAC_POS_VN = ['giam lai suat', 'ha lai suat', 'cat giam lai suat', 'bom tien', 'bom rong', 'noi long', 'ho tro', 'phuc hoi', 'tang truong', 'tich cuc', 'khoi sac', 'vuot ky vong', 'ha nhiet', 'on dinh', 'nang hang', 'thoa thuan', 'dat thoa thuan', 'tang diem', 'lap dinh', 'ky luc'];
const MAC_NEG_VN = ['tang lai suat', 'hut tien', 'hut rong', 'that chat', 'suy thoai', 'khung hoang', 'lo ngai', 'bat on', 'cang thang', 'leo thang', 'giam diem', 'lao doc', 'ban thao', 'sup do', 'vo no', 'trung phat', 'chien tranh', 'xung dot', 'lam phat tang', 'ap thue', 'that nghiep tang', 'ha bac', 'canh bao'];
const MAC_POS_EN = ['rally', 'rallies', 'surge', 'surges', 'gain', 'gains', 'jump', 'jumps', 'record high', 'beats', 'rate cut', 'cuts rates', 'eases', 'easing', 'cooling', 'cools', 'rebound', 'rebounds', 'optimism', 'deal', 'truce', 'ceasefire', 'upgrade', 'strong'];
const MAC_NEG_EN = ['fall', 'falls', 'fell', 'drop', 'drops', 'slump', 'plunge', 'plunges', 'tumble', 'tumbles', 'selloff', 'sell off', 'fears', 'recession', 'rate hike', 'hikes', 'crisis', 'default', 'downgrade', 'tariff threat', 'war', 'sanctions', 'slowdown', 'weak', 'hotter than expected', 'losses'];
const DIR_UP = ['tang', 'tang manh', 'tang vot', 'leo thang', 'len cao', 'lap dinh', 'rise', 'rises', 'rose', 'jump', 'jumps', 'surge', 'surges', 'climb', 'climbs', 'higher', 'soar', 'soars', 'rally', 'gains'];
const DIR_DN = ['giam', 'giam manh', 'lao doc', 'sut giam', 'ha nhiet', 'xuong thap', 'fall', 'falls', 'fell', 'drop', 'drops', 'slump', 'plunge', 'tumble', 'lower', 'sinks', 'slides', 'declines', 'eases'];
function macroTag(it) {
  const f = ' ' + foldL(it.title + ' ' + (it.desc || '')) + ' ';
  const has = k => f.includes(' ' + k + ' ');
  const topics = TOPICS.filter(tp => tp.kw.some(has));
  const pos = [...MAC_POS_VN, ...MAC_POS_EN].filter(has).length, neg = [...MAC_NEG_VN, ...MAC_NEG_EN].filter(has).length;
  const up = DIR_UP.filter(has).length, dn = DIR_DN.filter(has).length;
  let s = Math.max(-1, Math.min(1, (pos - neg) / 2)); const d = up > dn ? 1 : dn > up ? -1 : 0;
  const ks = topics.map(t => t.k);
  if (ks.includes('usd') && !s) s = -0.5 * d;                         // tỷ giá / USD tăng là tin xấu cho thị trường chung
  if (ks.length && ks.every(k => k === 'oil' || k === 'gold')) s = 0;  // giá dầu chỉ tốt/xấu theo ngành, không tính vào tâm lý chung
  return { topics: ks, s, d };
}
async function macroNews() {
  return cached('macro', 15 * 60e3, async () => {
    const res = await Promise.all(MACRO_FEEDS.map(([src, u, sc]) => getText(u).then(x => parseRSS(x, src).map(it => ({ ...it, scope: sc }))).catch(e => { log('⚠ RSS', src, e.message); return null; })));
    const ok = MACRO_FEEDS.filter((_, i) => res[i] && res[i].length).map(f => f[0]);
    let vnItems = []; try { vnItems = (await news()).items.map(it => ({ ...it, scope: 'vn' })); } catch {}
    const seen = new Set(), items = [];
    for (const it of [...res.filter(Boolean).flat(), ...vnItems].sort((a, b) => b.t - a.t)) { const k = it.title.toLowerCase(); if (seen.has(it.url) || seen.has(k)) continue; seen.add(it.url); seen.add(k); items.push({ ...it, ...macroTag(it) }); }
    const now = Date.now(), recent = items.filter(x => now - x.t < 2 * 864e5);
    // chỉ số tâm lý: trung bình có trọng số theo độ mới (nửa đời ~1 ngày) cho từng phạm vi
    const idxOf = L => { let ws = 0, w = 0, n = 0; for (const x of L) { if (!x.s) continue; const wt = Math.exp(-(now - x.t) / 864e5); ws += x.s * wt; w += wt; n++; } return { n, idx: w ? +(ws / w).toFixed(2) : 0 }; };
    const vn = idxOf(recent.filter(x => x.scope === 'vn')), world = idxOf(recent.filter(x => x.scope === 'world')), all = idxOf(recent);
    const lab = x => x.n < 3 ? 'Ít tin' : x.idx > 0.15 ? 'Lạc quan' : x.idx < -0.15 ? 'Bi quan' : 'Trung tính';
    const topics = TOPICS.map(tp => {
      const L = recent.filter(x => x.topics.includes(tp.k)); if (!L.length) return null;
      const v = tp.dir ? L.reduce((a, x) => a + x.d, 0) : L.reduce((a, x) => a + x.s, 0);
      const net = L.length >= 2 && Math.abs(v) >= 1 ? Math.sign(v) : 0;
      return { k: tp.k, t: tp.t, scope: tp.scope, n: L.length, net, impact: net > 0 ? tp.pos : net < 0 ? tp.neg : 'Tin trái chiều / chưa rõ xu hướng.',
        items: L.slice(0, 4).map(x => ({ title: x.title, url: x.url, src: x.src, t: x.t, s: x.s, d: x.d })) };
    }).filter(Boolean).sort((a, b) => b.n - a.n);
    const severe = recent.filter(x => x.s <= -1 && x.topics.some(k => ['geo', 'fed', 'usstock', 'tariff'].includes(k))).length >= 3;
    return { t: now, sources: ok, n: recent.length, vn: { ...vn, label: lab(vn) }, world: { ...world, label: lab(world) }, all: { ...all, label: lab(all) }, severe, topics, groups: macroGroups(topics),
      warn: severe ? 'Nhiều tin thế giới rất tiêu cực trong 2 ngày qua (Fed, chứng khoán Mỹ, thuế quan, địa chính trị): cân nhắc hạn chế mua mới, giữ tỷ trọng tiền mặt.' : '' };
  });
}
function moodSnap(m) {                                   // lưu lịch sử điểm tâm lý mỗi ngày giao dịch (để kiểm chứng về sau)
  if (!ACC.data || !m) return;
  const day = vnDay(Date.now()), H = ACC.data.moodHist = ACC.data.moodHist || [];
  if (H.length && H[H.length - 1].d === day) return;
  H.push({ d: day, vn: m.vn.idx, world: m.world.idx, all: m.all.idx, n: m.n, sev: m.severe ? 1 : 0, topics: Object.fromEntries(m.topics.map(t => [t.k, t.net])), groups: Object.fromEntries((m.groups || []).map(g => [g.k, g.score])) });
  if (H.length > 1500) H.splice(0, H.length - 1500);
  accSave();
}
async function moodStudy() {
  await accLoad(); const H = ACC.data.moodHist || []; if (H.length < 10) return { n: H.length, note: 'Cần ít nhất 10 ngày dữ liệu (đang có ' + H.length + '); lịch sử bắt đầu từ ' + (H[0] ? H[0].d : 'hôm nay') + '.' };
  const ib = await indexBars(), byDay = new Map(ib.map((b, i) => [dayKey(b.t), i])), rows = [];
  for (const h of H) { const i = byDay.get(h.d); if (i == null) continue; const r = n => i + n < ib.length ? (ib[i + n].c / ib[i].c - 1) * 100 : null; rows.push({ ...h, r1: r(1), r5: r(5) }); }
  const grp = f => { const L = rows.filter(f); const avg = k => { const v = L.map(x => x[k]).filter(x => x != null); return v.length ? +(v.reduce((a, x) => a + x, 0) / v.length).toFixed(2) : null; }; return { n: L.length, r1: avg('r1'), r5: avg('r5') }; };
  return { n: rows.length, optimistic: grp(x => x.all > 0.15), pessimistic: grp(x => x.all < -0.15), neutral: grp(x => Math.abs(x.all) <= 0.15), severe: grp(x => x.sev), note: 'VN-Index 1 và 5 phiên sau ngày có tâm lý tin tức Lạc quan / Bi quan / Trung tính.' };
}

// tin RSS chỉ được gán cho mã khi mã xuất hiện ngay trong tiêu đề (tránh gán nhầm tin nhắc nhiều mã)
const inTitle = (x, sym) => x.syms.includes(sym) && new RegExp('(^|[^A-Z0-9])' + sym + '([^A-Z0-9]|$)').test(x.title);
// tin cho một mã: đầy đủ (VNDirect + RSS) hoặc nhanh (chỉ RSS đã tải)
async function stockNewsScore(sym, full) {
  if (full) return newsScore(await stockNews(sym).catch(() => []));
  const c = cache.get('n:' + sym); if (c) return newsScore(c.v);
  const nw = cache.get('news'); return newsScore(nw ? nw.v.items.filter(x => inTitle(x, sym)) : []);
}

/* ---------- đánh giá một mã (dùng cho bộ lọc & tra cứu) ---------- */
async function evalStock(s, ctx) {
  const h = await history(s.s, '1D', 420);
  const bars = mergeLive(h.bars, s), a = TA.analyze(bars);
  if (!a) return null;
  const sc = TA.stockScoreSeries(bars), last = sc[sc.length - 1], sb = last == null ? null : TA.sbIdx(last);
  let exp5 = null, win5 = null;
  if (ctx.bt && ctx.mreg != null && sb != null) { const g = ctx.bt.grid[ctx.mreg][sb][1]; if (g.n >= 100) { exp5 = g.avg; win5 = g.up; } }
  const sm = cache.get('sectors');
  const sec = sm ? sm.v.bySym[s.s] : null;
  const pl = TA.plan(bars, s.ex), q = quadOf(s.s), nsc = await stockNewsScore(s.s, false), ss = scoreFor(s.s, bars, pl, a, ctx, q.quad, nsc);
  return { s: s.s, ex: s.ex, n: s.n, last: s.last || s.ref, ref: s.ref, ceil: s.ceil, floor: s.floor, pct: s.pct, val: s.val, ...a,
    rs20: a.chg20 != null && ctx.idx20 != null ? a.chg20 - ctx.idx20 : null, sb, exp5, win5, sec: sec ? sm.v.names[sec] : '',
    sscore: ss.total, stier: ss.tier, stone: ss.tone, cmf: ss.cmf, wk: ss.wk && ss.wk.label, news: nsc.n ? { label: nsc.label, severe: !!nsc.severe } : null };
}
async function evalCtx() {
  let idx20 = null, mreg = null, mdist = null;
  try { const ib = await indexBars(), r = TA.regimeSeries(ib), n = ib.length - 1; idx20 = (ib[n].c / ib[n - 20].c - 1) * 100; mreg = r[n] == null ? null : TA.regIdx(r[n]); mdist = TA.distDays(ib.slice(0, -1), 25); } catch {}
  const btc = cache.get('bt:HOSE:100') || cache.get('bt:HOSE:200') || cache.get('bt:HOSE:50');
  return { idx20, mreg, mdist, bt: btc ? btc.v : null };
}

/* ---------- kế hoạch giao dịch & khuyến nghị cho mã đang nắm giữ ---------- */
function bizDaysBetween(a, b) {
  let n = 0; const d = new Date(a + 'T00:00:00Z'), e = new Date(b + 'T00:00:00Z');
  while (d < e) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w && w !== 6) n++; }
  return n;
}
// Số phiên giao dịch thật đã qua kể từ ngày mua (đếm theo dữ liệu VN-Index nên tự trừ ngày lễ, Tết)
const HOLI = new Set(['2026-01-01', '2026-01-02', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-04-27', '2026-04-30', '2026-05-01']);
async function sessionsSince(d) {
  const today = vnDay(Date.now());
  try {
    const ib = await indexBars(); const days = ib.map(b => dayKey(b.t));
    if (days.length && days[0] <= d) { let n = days.filter(x => x > d && x <= today).length; if (inSession() && days[days.length - 1] !== today) n++; return n; }
  } catch {}
  let n = 0; const x = new Date(d + 'T00:00:00Z'), e = new Date(today + 'T00:00:00Z');
  while (x < e) { x.setUTCDate(x.getUTCDate() + 1); const w = x.getUTCDay(); if (w && w !== 6 && !HOLI.has(x.toISOString().slice(0, 10))) n++; }
  return n;
}
async function tradePlan(sym, cost, date) {
  await getBoard();
  const s = lastBoard.stocks.find(x => x.s === sym);
  if (!s) throw new Error(`Không tìm thấy mã ${sym}`);
  const bars = mergeLive((await history(sym, '1D', 420)).bars, s);
  const pl = TA.plan(bars, s.ex);
  if (!pl) throw new Error('Chưa đủ dữ liệu lịch sử');
  const st = await stockStat(sym).catch(() => null);
  let secQuad = null, secName = '';
  try { const sm = cache.get('sectors'); if (sm) { secName = sm.v.names[sm.v.bySym[sym]] || ''; const sc = await sectors(); const x = sc.sectors.find(z => z.name === secName); if (x) secQuad = x.quadLabel; } } catch {}
  const mr = st ? st.marketRegime : null, sb = st ? st.stockBucket : null;
  await ratios(sym).catch(() => null);
  const ctx = await evalCtx(), a0 = TA.analyze(bars), q0 = quadOf(sym);
  const nsc = await stockNewsScore(sym, true);
  const sc = scoreFor(sym, bars, pl, a0, ctx, q0.quad, nsc);
  let simBrk = null;
  if (pl.brk && pl.brk.t1 > pl.brk.entry) simBrk = TA.simPlan(bars, (pl.brk.t1 - pl.brk.entry) / pl.brk.entry, (pl.brk.entry - pl.brk.stop) / pl.brk.entry, 20, 'up');
  // Mua mới: xét đồng thời toàn bộ điều kiện (xu hướng ngày/tuần, tín hiệu, sức mạnh, dòng tiền, RSI, vị trí giá,
  // lãi/rủi ro, lịch sử của chính mã, ngành, tin tức, lãi/lỗ doanh nghiệp, Điểm Sóng, thị trường)
  const ra0 = (cache.get('r:' + sym) || {}).v;
  const qa = qualityFor(sym, bars, pl, s, st && st.rs20);
  const chk = buyChecks({ pl, a: a0, sb, rs20: st && st.rs20, quad: q0.quad, ss: sc, nsc, ra: ra0, mr, q: qa, mdist: ctx.mdist, fnet: fnetOf(s), tight: isTight(bars), liq: LIQ.get(sym) || 0 });
  let buyView, buyTone;
  if (chk.onlyChase) { buyView = `Chờ xác nhận, không mua đuổi (${qa.chase.why.join(', ')}): mua chia phần theo kế hoạch bên dưới`; buyTone = 0; }
  else if (chk.all) { buyView = chk.marketWeak ? 'Đủ điều kiện mua, nhưng thị trường đang giảm: chỉ mua thăm dò, tỷ trọng nhỏ' : 'Đủ điều kiện mua theo kế hoạch'; buyTone = 1; }
  else if (chk.hardMiss.length) { buyView = 'Chưa nên mua'; buyTone = -1; }
  else if (chk.miss.length <= 3) { buyView = `Chờ: còn thiếu ${chk.miss.length} điều kiện`; buyTone = 0; }
  else { buyView = `Chưa nên mua: thiếu ${chk.miss.length} điều kiện`; buyTone = -1; }
  // mức giá cần vượt để mã khoẻ lên (khi chưa nên mua)
  const waitAbove = pl.trend !== 'up' ? +(Math.max(pl.ma20 || 0, pl.ma50 || 0)).toFixed(2) : null;
  // Vị trí giá trong biên 20 phiên (để biết đang mua ở đáy, giữa hay đỉnh vùng đi ngang)
  const range = (() => { const n = bars.length; if (n < 25) return null; let h = -1e9, l = 1e9; for (let k = n - 20; k < n; k++) { h = Math.max(h, bars[k].h); l = Math.min(l, bars[k].l); }
    return h > l ? { lo: l, hi: h, w: +((h / l - 1) * 100).toFixed(1), pos: +((pl.price - l) / (h - l)).toFixed(2) } : null; })();
  const out = { symbol: sym, range, ceil: s.ceil, floor: s.floor, live: s.last, name: s.n, sector: secName, sectorQuad: secQuad, marketLabel: st && st.marketLabel, stockLabel: st && st.stockLabel, rs20: st && st.rs20, plan: pl, buyView, buyTone,
    score: { total: sc.total, tier: sc.tier, tone: sc.tone, parts: sc.parts, hasFund: sc.hasFund }, weekly: sc.wk, cmf: sc.cmf, obv: sc.obv, simPull: sc.sim, simBrk,
    beta: st && st.beta, corr: st && st.corr, rs60: st && st.rs60, quad: q0.quad, news: nsc,
    checks: chk.list.map(x => ({ t: x.t, ok: x.ok, hard: !!x.hard, soft: !!x.soft })), waitAbove,
    quality: qa && { distStrong: qa.distStrong, acc: qa.acc, tt: qa.tt, flags: qa.flags, chase: qa.chase, vcp: qa.vcpTxt, small: qa.small, ceilRun: qa.ceilRun, spike: qa.spike, spikeTxt: TA.spikeText(qa.spike, sym) },
    macro: macroFor(sym, secName), stages: stagePlan(pl, qa, s, q0.quad, mr, sym), mdist: ctx.mdist, fund: ra0 ? { roe: ra0.roe, npGrowth: ra0.npGrowth, revGrowth: ra0.revGrowth, debtEq: ra0.debtEq, eps4q: ra0.eps4q, foreignOwn: ra0.foreignOwn, freeFloat: ra0.freeFloat } : null,
    foreign: s.fbv || s.fsv ? { buy: s.fbv, sell: s.fsv, net: s.fbv - s.fsv, ratio: fnetOf(s) } : null };
  if (mr === 0 && pl.rsi != null && pl.rsi < 30 && (LIQ.get(sym) || 0) >= 20e9 && !nsc.severe && nsc.label !== 'Tiêu cực') {
    const f = x => +(+x).toFixed(2);
    out.buyView = `Bắt đáy có kỷ luật: thị trường giảm mạnh, mã bị bán quá đà (RSI ${pl.rsi.toFixed(0)})`; out.buyTone = 0;
    out.stages = dipStages(pl.price);
  }
  const ld0 = longDip(bars, ra0, sym, mr, nsc);
  const accTxt = qa && qa.acc.strong ? '. ✓ Có dấu hiệu gom đã kiểm chứng (khối lượng chặn đà giảm; lịch sử 150 mã: 3 tháng TB +6,9%, 64% có lãi), nhưng ngắn hạn có thể còn giảm: mua chia lần' : '';
  if (!ld0 && accTxt && pl.price >= 5 && (LIQ.get(sym) || 0) >= 20e9) { out.longView = 'Góc nhìn dài hạn 3 tháng' + accTxt; out.longStages = { mode: 'acc', steps: [], cancel: 'Không phải khuyến nghị mua ngắn hạn: chỉ là tín hiệu tích luỹ dài hạn, mẫu nghiên cứu còn nhỏ (156 lần).' }; }
  if (ld0) { out.longView = `Góc nhìn dài hạn 3–6 tháng: có thể tích luỹ dần (đã giảm ${Math.abs(ld0.dd).toFixed(0)}% từ đỉnh, giá vẫn quanh MA200)${accTxt}`; out.longStages = longDipStages(pl.price, ld0); if (out.buyTone < 0) { out.buyView = out.longView; out.buyTone = 0; out.stages = out.longStages; } }
  if (nsc.severe) { out.buyView = `Tránh: có tin rất xấu (“${nsc.severe.kw}”)`; out.buyTone = -1; }

  if (cost > 0) {
    const p = pl.price, at = pl.atr, plp = (p / cost - 1) * 100, today = vnDay(Date.now());
    const d = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : null;
    const age = d ? await sessionsSince(d) : 99;            // số phiên đã nắm giữ (không rõ ngày mua: coi như đã lâu)
    const t = pl.tick, rd = x => +(Math.floor(x / t + 1e-6) * t).toFixed(2);
    const r1 = pl.resistances[0];
    const a = TA.analyze(bars), has = k => a && a.signals.some(x => x.k === k);
    const sBelow = pl.supports.find(x => x.p < p - 0.2 * at);
    const structStop = rd(sBelow ? sBelow.p - 0.5 * at : p - 2 * at);   // điểm dừng theo cấu trúc giá hiện tại
    const why = [];
    let act, tone, stop, mode;

    if (nsc.severe) why.push(`⚠ Tin rất xấu gần đây: “${nsc.severe.title}”. Rủi ro cao, nên cân nhắc bán phần lớn.`);
    else if (nsc.label === 'Tiêu cực' && nsc.flags[0]) why.push(`Tin gần đây nghiêng tiêu cực: “${nsc.flags[0].title}”.`);
    else if (nsc.label === 'Tích cực' && nsc.good[0]) why.push(`Tin gần đây tích cực: “${nsc.good[0].title}”.`);
    if (age <= 3) {
      // Mới mua (≤ 3 phiên): giữ kỷ luật theo giá vốn — dừng lỗ = giá vốn − 2×ATR, tối đa −8%
      mode = 'new';
      stop = Math.max(cost - 2 * at, cost * 0.92);
      if (p < stop) {
        act = 'Bán cắt lỗ khi hàng về'; tone = -2;
        why.push(`Mới mua ${age} phiên, giá ${p.toFixed(2)} đã thủng điểm dừng ban đầu ${rd(stop).toFixed(2)} (giá vốn − 2×ATR, tối đa −8%).`);
        if (mr != null && mr <= 1) why.push(`Thị trường đang giảm mạnh: có thể bán trước 1/2, phần còn lại bán nếu đóng cửa dưới ${structStop.toFixed(2)}.`);
      } else if (pl.trend === 'up' || sb === 2) { act = 'Nắm giữ theo kế hoạch'; tone = 1; why.push(`Mới mua ${age} phiên, giá vẫn trên điểm dừng ban đầu.`); }
      else { act = 'Nắm giữ, theo dõi sát'; tone = 0; why.push(`Mới mua ${age} phiên, mã chưa có xu hướng tăng rõ: giữ kỷ luật điểm dừng.`); }
      if (age < 2) why.push('Cổ phiếu chưa về tài khoản (chưa đủ T+2), chưa bán được.');
    } else {
      // Đã nắm giữ > 3 phiên: đánh giá lại hoàn toàn theo thị trường hiện tại, giá vốn chỉ để tính lãi/lỗ
      mode = 'current';
      stop = structStop;
      if (pl.trend === 'up') stop = Math.max(structStop, rd(p - 2.5 * at));
      if (nsc.severe) {
        act = 'Bán phần lớn ngay (tin rất xấu)'; tone = -2;
      } else if (has('breakdown') && a.volRatio >= 1.3) {
        act = 'Bán bớt ngay'; tone = -1; why.push('Giá vừa thủng đáy 20 phiên kèm khối lượng lớn: áp lực bán mạnh.');
      } else if (pl.trend === 'down' && sb === 0) {
        if (mr != null && mr <= 1) { act = r1 ? `Bán bớt khi giá hồi lên ${r1.p.toFixed(2)}` : 'Bán bớt khi có nhịp hồi'; tone = -1; why.push('Mã đang giảm cùng thị trường. Sau các đợt giảm mạnh thị trường thường có nhịp hồi 1–2 tuần, nên tận dụng nhịp hồi để bán bớt thay vì bán dồn ở đáy.'); }
        else { act = 'Bán bớt ngay'; tone = -1; why.push('Thị trường không xấu nhưng mã vẫn giảm và tín hiệu tiêu cực: mã yếu hơn mặt bằng chung.'); }
      } else if (pl.rsi > 72 || (plp >= 10 && r1 && r1.p - p < 0.8 * at)) {
        act = 'Chốt lời một phần'; tone = 0;
        why.push(pl.rsi > 72 ? `RSI ${pl.rsi.toFixed(0)}: đang quá mua.` : `Giá sát kháng cự ${r1.p.toFixed(2)}.`);
      } else if (sc.total < 35 && pl.trend !== 'up') {
        act = 'Bán bớt ngay'; tone = -1; why.push(`Điểm Sóng chỉ ${sc.total}/100: hầu hết các yếu tố (xu hướng, dòng tiền, sức mạnh, ngành) đều yếu.`);
      } else if (pl.trend === 'up' && sb === 2 && st && st.rs20 > 0) {
        if (mr == null || mr >= 2) { act = plp >= 0 ? 'Nắm giữ, có thể mua thêm' : 'Nắm giữ'; tone = 1; why.push('Xu hướng tăng, tín hiệu tích cực, mạnh hơn thị trường.'); if (plp >= 0 && pl.pull) why.push(`Nếu mua thêm, chờ giá về vùng ${pl.pull.lo.toFixed(2)}–${pl.pull.hi.toFixed(2)}.`); }
        else { act = 'Nắm giữ'; tone = 1; why.push('Mã khoẻ hơn thị trường dù VN-Index đang yếu: tiếp tục giữ, chưa mua thêm.'); }
      } else if (pl.trend === 'up') { act = 'Nắm giữ'; tone = 1; why.push('Xu hướng tăng vẫn còn.'); }
      else if (pl.trend === 'down') { act = 'Nắm giữ, theo dõi sát'; tone = 0; why.push('Xu hướng giảm nhưng tín hiệu chưa tiêu cực hẳn.'); }
      else { act = 'Nắm giữ, theo dõi'; tone = 0; why.push('Xu hướng chưa rõ ràng.'); }
      why.push(`Bán nếu giá đóng cửa dưới ${rd(stop).toFixed(2)}${sBelow && stop === structStop ? ` (dưới hỗ trợ ${sBelow.p.toFixed(2)})` : pl.trend === 'up' ? ' (điểm dừng động: giá − 2,5×ATR)' : ''}.${tone <= 0 && r1 ? ` Có thể bán bớt khi hồi lên ${r1.p.toFixed(2)}.` : ''}`);
    }
    // Bảo vệ lợi nhuận (Minervini/O'Neil): không để khoản lãi tốt quay về lỗ
    if (tone > -2 && plp >= 7 && stop < cost * 1.005) { stop = rd(cost * 1.005) + t; why.push(`Đang lãi ${plp.toFixed(1)}%: dời điểm dừng lên hoà vốn ${(+stop).toFixed(2)} (đã tính phí) để khoản lãi không quay thành lỗ.`); }
    if (tone > -2 && plp >= 15 && stop < cost * (1 + plp / 200)) { stop = rd(cost * (1 + plp / 200)); why.push(`Lãi ${plp.toFixed(1)}%: khoá tối thiểu khoảng một nửa khoản lãi, điểm dừng ${(+stop).toFixed(2)}.`); }
    if (tone >= 0 && plp >= 20 && !/Chốt|Bán/.test(act)) { act = 'Chốt lời một phần'; tone = 0; why.push(`Lãi ${plp.toFixed(1)}%: theo O'Neil, nên chốt phần lớn ở mức lãi 20–25%, trừ khi mã tăng rất mạnh ngay sau khi mua.`); }
    // Điểm dừng tính theo thị trường hiện tại, NHƯNG nếu giá đã thủng điểm dừng của PHIÊN TRƯỚC (đúng con số người dùng đã thấy hôm qua)
    // thì báo cắt lỗ thay vì dời điểm dừng xuống hỗ trợ thấp hơn (08/12: SSI 18,25 → 17,10). Chỉ so 1 phiên, không theo giá vốn → không báo hàng loạt.
    if (mode === 'current' && bars.length > 61) {
      const plY = TA.plan(bars.slice(0, -1), s.ex);
      if (plY && plY.atr > 0) {
        const yStop = prevStopOf(plY, cost, age >= 99 ? 99 : age - 1, rd, t);
        out.prevStop = yStop;
        if (yStop > stop && p < yStop) {
          const lower = stop; stop = yStop;
          for (let i = why.length - 1; i >= 0; i--) if (/^Bán nếu giá đóng cửa dưới/.test(why[i])) why.splice(i, 1);
          if (tone > -2) { act = 'Bán cắt lỗ'; tone = -2; }
          why.unshift(`Giá ${p.toFixed(2)} đã thủng điểm dừng phiên trước ${yStop.toFixed(2)}: theo kỷ luật nên cắt lỗ${inSession() ? ' (nếu tới cuối phiên vẫn dưới mức này)' : ''}, không dời điểm dừng xuống hỗ trợ thấp hơn ${lower.toFixed(2)}.`);
        }
      }
    }
    why.push(`Điểm Sóng ${sc.total}/100 (${sc.tier}).`);
    if (sc.cmf != null) why.push(`Dòng tiền 20 phiên: ${sc.cmf > 0.05 ? 'đang vào (tích luỹ)' : sc.cmf < -0.05 ? 'đang ra (phân phối)' : 'trung tính'}; xu hướng tuần: ${sc.wk ? sc.wk.label.toLowerCase() : '—'}.`);
    if (st && st.rs20 != null) why.push(`20 phiên qua ${st.rs20 >= 0 ? 'mạnh hơn' : 'yếu hơn'} VN-Index ${Math.abs(st.rs20).toFixed(1)} điểm %.`);
    if (secQuad) why.push(`Ngành ${secName}: ${secQuad}.`);
    if (st && st.marketLabel) why.push(`VN-Index đang ở trạng thái ${st.marketLabel}.`);
    const tp = pl.resistances.filter(x => x.p > p).slice(0, 2).map(x => x.p);
    const basis = mode === 'new' ? `Mới mua ${age} phiên: áp dụng điểm dừng ban đầu theo giá vốn.` : `Đã giữ ${age >= 99 ? 'nhiều' : age} phiên: đánh giá theo diễn biến thị trường hiện tại, giá vốn chỉ để tính lãi/lỗ.`;
    out.hold = { cost, date: d, age, mode, basis, plp, action: act, tone, why, stop: rd(stop), stopPct: (stop / p - 1) * 100, takeProfit: tp, support: sBelow ? sBelow.p : null, t2: age < 2 };
  }
  return out;
}

/* ---------- bảng điều kiện mua: xét đồng thời mọi yếu tố ----------
   hard: thiếu là KHÔNG mua; còn lại thiếu thì "chờ"; soft (thị trường) chỉ giảm tỷ trọng */
// Nền chặt: 10 phiên gần nhất dao động < 6% và khối lượng cạn dần
function isTight(bars) {
  const n = bars.length; if (n < 60) return false; let h = -1e9, l = 1e9; for (let k = n - 10; k < n; k++) { h = Math.max(h, bars[k].h); l = Math.min(l, bars[k].l); }
  const v10 = bars.slice(-10).reduce((x, y) => x + y.v, 0) / 10, v50 = bars.slice(-60, -10).reduce((x, y) => x + y.v, 0) / 50; return l > 0 && (h / l - 1) * 100 < 6 && v10 < v50 * 0.85;
}
// Điểm dừng của PHIÊN TRƯỚC, tính đúng như cách web đã hiện hôm đó (mới mua ≤ 3 phiên: theo giá vốn; còn lại: theo hỗ trợ + bảo vệ lãi)
function prevStopOf(plY, cost, ageY, rd, t) {
  const at = plY.atr, p = plY.price;
  if (ageY <= 3) return rd(Math.max(cost - 2 * at, cost * 0.92));
  const sB = plY.supports.find(x => x.p < p - 0.2 * at);
  let st = rd(sB ? sB.p - 0.5 * at : p - 2 * at);
  if (plY.trend === 'up') st = Math.max(st, rd(p - 2.5 * at));
  const plp = (p / cost - 1) * 100;
  if (plp >= 7 && st < cost * 1.005) st = rd(cost * 1.005) + t;
  if (plp >= 15 && st < cost * (1 + plp / 200)) st = rd(cost * (1 + plp / 200));
  return +st.toFixed(2);
}
function buyChecks({ pl, a, sb, rs20, quad, ss, nsc, ra, mr, q, mdist, fnet, tight, liq }) {
  const p = pl.price, at = pl.atr, sim = ss && ss.sim, wk = ss && ss.wk, sig = k => a && a.signals.some(x => x.k === k);
  const inZone = !!(pl.pull && p <= pl.pull.hi + 0.5 * at && p >= pl.pull.lo - 0.3 * at);
  const breakout = !!(sig('breakout') && a.volRatio != null && a.volRatio >= 1.5);
  // Điểm mua đã kiểm chứng (08/12, chạy đúng TA.plan trên 120 mã): giá về "Vùng mua" KHÔNG có lợi thế (mã ≥100 tỷ 1 tháng +0,23%, 45% vs mọi ngày xu hướng tăng +1,03%;
  // mô phỏng lệnh lãi TB ≈ 0) → điểm mua chỉ còn: vượt đỉnh kèm KL, hoặc nền chặt/VCP sát đỉnh (1 tháng +2,0–2,3%, 10% tệ nhất −7%)
  const setup = !!(pl.trend === 'up' && pl.brk && p < pl.brk.entry && (pl.brk.entry / p - 1) * 100 <= 3 && (tight || (q && q.vcp)) && (liq || 0) >= 20e9);
  const c = [
    { k: 'trend', hard: 1, ok: pl.trend === 'up', t: 'Xu hướng ngày tăng (giá > MA20 > MA50)' },
    { k: 'week', ok: !wk || !wk.down, t: 'Xu hướng tuần không giảm' },
    { k: 'signal', hard: 1, ok: sb === 2, t: 'Tín hiệu kỹ thuật tích cực' },
    { k: 'rs', ok: rs20 != null && rs20 > 0, t: 'Mạnh hơn VN-Index 20 phiên' },
    { k: 'flow', ok: !ss || ss.cmf == null || ss.cmf >= 0, t: 'Dòng tiền đang vào (CMF ≥ 0)' },
    { k: 'rsi', ok: pl.rsi == null || pl.rsi <= 72, t: 'Chưa quá mua (RSI ≤ 72)' },
    { k: 'entry', ok: breakout || setup, t: breakout ? 'Vừa vượt đỉnh kèm khối lượng lớn' : setup ? 'Nền chặt sát đỉnh: điểm mua sớm đã kiểm chứng' : 'Có điểm mua đã kiểm chứng (vượt đỉnh kèm khối lượng, hoặc nền chặt sát đỉnh)' },
    { k: 'rr', ok: breakout || setup || !pl.pull || pl.pull.rr >= 1.5, t: 'Lãi/rủi ro ≥ 1,5 (kháng cự không quá gần)' },
    // 09/12: mô phỏng này dựa trên kiểu mua "về Vùng mua" (đã bỏ vì không có lợi thế) → không còn khớp điểm mua mới, chỉ để tham khảo
    { k: 'hist', soft: 1, ok: !sim || sim.n < 20 || sim.win >= 35 || sim.exp >= 0, t: 'Lịch sử mua khi chỉnh về hỗ trợ ở mã này không thua lỗ (tham khảo)' },
    { k: 'sector', ok: !quad || quad === 'lead' || quad === 'improve', t: 'Ngành dẫn dắt hoặc đang mạnh lên' },
    { k: 'news', hard: 1, ok: !(nsc && (nsc.severe || nsc.label === 'Tiêu cực')), t: 'Không có tin tiêu cực' },
    { k: 'fund', ok: !ra || ra.pe == null || ra.pe > 0, t: 'Doanh nghiệp đang có lãi (P/E dương)' },
    { k: 'score', ok: !ss || ss.total >= 62, t: 'Điểm Sóng ≥ 62' },
    { k: 'distrib', soft: 1, ok: !q || !q.distStrong, t: 'Không có bứt phá thất bại hay nhiều dấu hiệu xả cùng lúc (đã kiểm chứng: 3 tháng sau kém hơn mặt bằng)' },
    { k: 'thin', hard: 1, ok: !q || (!q.small && q.ceilRun < 2), t: 'Không phải mã nhỏ, thanh khoản thấp hay tăng trần liên tiếp' },
    { k: 'chase', ok: !q || !q.chase.on, t: 'Không phải mua đuổi (giá chưa chạy quá xa, không phải phiên tăng nóng)' },
    { k: 'fundpump', hard: 1, ok: !(q && q.chase.hot && ra && ((ra.roe != null && ra.roe < 0.05) || (ra.npGrowth != null && ra.npGrowth < -0.3))), t: 'Không phải "doanh nghiệp yếu mà giá tăng nóng" (dấu hiệu làm giá)' },
    { k: 'market', soft: 1, ok: mr == null || mr >= 2, t: 'VN-Index không trong xu hướng giảm' },
    { k: 'growth', soft: 1, ok: !ra || ra.npGrowth == null || ra.npGrowth >= 0.1, t: `Lợi nhuận 4 quý tăng trưởng ≥ 10%${ra && ra.npGrowth != null ? ` (đang ${(ra.npGrowth * 100).toFixed(0)}%; O'Neil ưu tiên ≥ 25%)` : ''}` },
    { k: 'roe', soft: 1, ok: !ra || ra.roe == null || ra.roe >= 0.12, t: `ROE ≥ 12%${ra && ra.roe != null ? ` (đang ${(ra.roe * 100).toFixed(0)}%; O'Neil ưu tiên ≥ 17%)` : ''}` },
    // Kiểm chứng 150 mã: đạt 8/8 chỉ hơn nền chút ít (3 tháng +3,7% vs +2,4%, cùng 49% thắng); ≤ 3/8 kém nhất (đuôi lỗ −21%) → chỉ loại mã quá yếu
    { k: 'tt', soft: 1, ok: !q || q.tt.total < 6 || q.tt.pass >= 4, t: `Xu hướng dài hạn không quá yếu (Minervini${q ? ` ${q.tt.pass}/${q.tt.total}` : ''}, cần ≥ 4)` },
    // Kiểm chứng VN-Index ~5 năm: 5–6 phiên phân phối KHÔNG xấu (1 tháng sau +1,3%); chỉ ≥ 7 phiên mới xấu (−1,2%, mẫu nhỏ 18)
    { k: 'mdist', soft: 1, ok: mdist == null || mdist < 7, t: `VN-Index không bị bán phân phối dồn dập${mdist != null ? ` (${mdist} phiên/5 tuần, ngưỡng 7)` : ''}` },
    { k: 'foreign', soft: 1, ok: fnet == null || fnet > -0.15, t: 'Khối ngoại không bán ròng mạnh trong phiên' },
  ];
  const miss = c.filter(x => !x.ok && !x.soft), hardMiss = miss.filter(x => x.hard);
  return { list: c, miss, hardMiss, all: !miss.length, marketWeak: mr != null && mr <= 1, inZone, breakout, setup, onlyChase: miss.length === 1 && miss[0].k === 'chase' };
}

/* ---------- chất lượng mã & kế hoạch mua chia phần (chống mua đuổi, chống lùa gà) ---------- */
function qualityFor(sym, bars, pl, s, rs20) {
  const n = bars.length - 1, prevHi = n > 21 ? Math.max(...bars.slice(n - 21, n).map(x => x.h)) : null;
  return TA.quality(bars, { rs: rs20, atr: pl && pl.atr, pivot: prevHi && pl && pl.price > prevHi ? prevHi : null, liq: LIQ.get(sym), ex: s && s.ex });
}
const fnetOf = s => s && s.val > 0 && (s.fbv || s.fsv) ? (s.fbv - s.fsv) / s.val : null;   // mua - bán ròng khối ngoại / GT khớp
function stagePlan(pl, q, s, quad, mr, sym) {
  if (!pl || !q) return null;
  const f = x => +(+x).toFixed(2), z = pl.pull, liq = LIQ.get(sym) || 0;
  const hiToday = Math.max(q.dayHigh || 0, (s && s.high) || 0) || pl.price;
  const lowRaw = Math.min(...[q.dayLow, s && s.low].filter(x => x > 0)) || pl.price * 0.95;
  const lowToday = Math.max(lowRaw, pl.price * 0.93);   // cắt lỗ dưới đáy phiên nhưng không quá −7% (O'Neil)
  const steps = [];
  if (q.chase.on) {
    const clean = q.chase.closeLoc >= 0.7 && liq >= 20e9 && (quad === 'lead' || quad === 'improve') && !(mr != null && mr <= 1) && !q.flags.length && !q.small;
    steps.push(clean ? { w: '1/3', t: `Có thể mua ngay tối đa 1/3 (mã "sạch": thanh khoản lớn, đóng sát giá cao nhất, ngành mạnh). Cắt lỗ chặt dưới ${f(lowToday)} (đáy phiên bứt phá).` }
      : { w: '0', t: `Không mua đuổi hôm nay: ${[q.chase.closeLoc < 0.7 && 'giá không giữ được ở vùng cao nhất phiên', liq < 20e9 && 'thanh khoản chưa đủ lớn', !(quad === 'lead' || quad === 'improve') && 'ngành chưa dẫn dắt', mr != null && mr <= 1 && 'thị trường chung đang yếu', q.flags.length && 'có dấu hiệu xả hàng'].filter(Boolean).join(', ') || 'chờ xác nhận'}.` });
    if (z) steps.push({ w: '1/3', t: `Mua khi giá lùi về ${f(z.lo)}–${f(z.hi)} mà vẫn giữ được (không thủng ${f(z.stop)}).` });
    steps.push({ w: '1/3', t: `Hoặc mua khi giá vượt ${f(hiToday)} (đỉnh phiên bứt phá) trong 1–3 phiên tới: xác nhận tăng tiếp, không phải cú đẩy 1 ngày.` });
    return { mode: 'chase', steps, cancel: `Huỷ kế hoạch nếu đóng cửa dưới ${f(Math.min(lowToday, z ? z.stop : lowToday))}.`, why: q.chase.why };
  }
  if (q.chase.hot) {
    steps.push({ w: '1/2', t: `Phiên bứt phá ở mã thanh khoản lớn: có thể mua 1/2 gần giá đóng cửa (lịch sử 80 mã lớn: mua ngay lãi hơn chờ). Cắt lỗ dưới ${f(lowToday)} (đáy phiên, tối đa −7%).` });
    steps.push({ w: '1/2', t: `Phần còn lại mua khi lùi về ${z ? f(z.lo) + '–' + f(z.hi) : 'gần MA20'} hoặc khi vượt ${f(hiToday)} trong 1–3 phiên tới.` });
    return { mode: 'hot', steps, cancel: `Khoảng 12–18% số lần bứt phá kiểu này lỗ ≥ 7% sau 10 phiên: bắt buộc cắt lỗ nếu đóng cửa dưới ${f(lowToday)}.` };
  }
  // Kiểm chứng 08/12: mua khi giá chỉnh về "Vùng mua" không có lợi thế → kế hoạch lấy điểm vượt đỉnh làm chính, vùng hỗ trợ chỉ để tham khảo
  if (pl.brk) {
    steps.push({ w: '1/2', t: `Mua 1/2 khi giá vượt ${f(pl.brk.entry)} kèm khối lượng lớn (mua tối đa tới ${f(pl.brk.entry * 1.02)}, cao hơn là mua đuổi), cắt lỗ ${f(pl.brk.stop)}.` });
    steps.push({ w: '1/2', t: `Mua phần còn lại nếu 1–3 phiên sau giá vẫn giữ trên ${f(pl.brk.entry)}.` });
  } else if (z) steps.push({ w: '1/2', t: `Giá đang ở vùng đỉnh mới: có thể mua 1/2 quanh giá hiện tại, cắt lỗ ${f(z.stop)}; phần còn lại mua khi giá tiếp tục lập đỉnh.` });
  return steps.length ? { mode: 'normal', steps, cancel: z ? `Vùng ${f(z.lo)}–${f(z.hi)} chỉ là hỗ trợ tham khảo: kiểm chứng 120 mã cho thấy mua khi giá chỉnh về vùng này không có lợi thế.` : undefined } : null;
}
// Bắt đáy tích luỹ dài hạn (nghiên cứu 150 mã, 2021–2026): thị trường giảm mạnh + mã giảm ≥ 30% từ đỉnh 52 tuần
// nhưng giá còn ≥ 90% MA200 → giữ 3 tháng TB +12,6% (75% có lãi), 6 tháng +20% (69%); 10% tệ nhất ≤ −27%
function longDip(bars, ra, sym, mreg, nsc) {
  if (mreg !== 0 || bars.length < 210) return null;
  const n = bars.length - 1, p = bars[n].c, hi = Math.max(...bars.slice(Math.max(0, n - 250)).map(x => x.h));
  const ma200 = bars.slice(n - 199).reduce((a, x) => a + x.c, 0) / 200, dd = (p / hi - 1) * 100;
  const liq = LIQ.get(sym) || 0;
  if (dd > -30 || p < ma200 * 0.9 || liq < 20e9 || p < 5) return null;
  if (nsc && (nsc.severe || nsc.label === 'Tiêu cực')) return null;
  if (ra && ((ra.roe != null && ra.roe < 0.08) || (ra.npGrowth != null && ra.npGrowth < -0.3))) return null;   // doanh nghiệp đang xấu đi: loại
  return { dd, ma200, hi, liq };
}
function longDipStages(price, ld) {
  const f = x => +(+x).toFixed(2);
  return { mode: 'diplong', steps: [
    { w: '1/3', t: `Mua 1/3 quanh ${f(price)} (đã giảm ${Math.abs(ld.dd).toFixed(0)}% từ đỉnh ${f(ld.hi)}, giá vẫn giữ quanh MA200 ${f(ld.ma200)}).` },
    { w: '1/3', t: 'Mua 1/3 sau 2–3 tuần nếu doanh nghiệp không có tin xấu, kể cả khi giá thấp hơn (tích luỹ dần, không dùng margin).' },
    { w: '1/3', t: 'Mua 1/3 cuối khi VN-Index có tín hiệu tạo đáy (phiên tăng mạnh kèm khối lượng lớn) hoặc sau 4–6 tuần.' }],
    cancel: `Nắm giữ 3–6 tháng. Lịch sử 150 mã: 3 tháng TB +12,6% (75% có lãi), 6 tháng +20% (69%), nhưng 10% số lần lỗ ≥ 27%. Thoát nếu giá trung bình lỗ quá 20%, hoặc khi kết quả kinh doanh xấu đi; chốt dần khi lãi 20–25%.` };
}
function dipStages(price) {
  const f = x => +(+x).toFixed(2);
  return { mode: 'dip', steps: [{ w: '1/2', t: `Mua tối đa 1/2 khối lượng bình thường quanh ${f(price)}. Nghiên cứu 150 mã: kiểu này giữ 10 phiên lãi TB khoảng +4%, 74% số lần có lãi, nhưng 10% số lần lỗ từ 3,8% trở lên.` }, { w: '1/2', t: 'Chỉ mua thêm khi VN-Index có phiên hồi mạnh kèm khối lượng (xác nhận đáy), không bình quân giá khi đang giảm.' }],
    cancel: `Cắt lỗ ${f(price * 0.93)} (−7%). Chốt khi hồi về ${f(price * 1.05)} hoặc sau khoảng 10 phiên: đây là lướt nhịp hồi, không phải đầu tư dài hạn.` };
}
const spikeShort = sp => sp && sp.n >= 3 ? ` Lịch sử mã: sau ${sp.n} lần bứt phá tương tự, trung bình chỉ tăng liền thêm ${sp.streak.toFixed(1)} phiên, ${sp.dip}% số lần có nhịp lùi trong 5 phiên.` : '';

/* ---------- Nghiên cứu: mua đuổi ngay vs chờ xác nhận sau phiên bứt phá (toàn thị trường) ---------- */
async function chaseStudy(top = 150) {
  return cached('chasestudy:' + top, 6 * 3600e3, async () => {
    const b = await getBoard();
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const grp = () => ({ chase: [], wait: [], miss: 0, n: 0 });
    const G = { big: grp(), mid: grp(), small: grp(), all: grp(), strongClose: grp(), weakClose: grp(), extended: grp(), notExtended: grp(), bigStrongClose: grp() };
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 760)).bars; } catch { return; }
      const liq = LIQ.get(s.s) || s.val || 0, cls = liq >= 100e9 ? 'big' : liq >= 20e9 ? 'mid' : 'small';
      const C = bars.map(x => x.c), V = bars.map(x => x.v), ATR = TA.atr(bars);
      for (let i = 21; i < bars.length - 11; i++) {
        const ch = (C[i] / C[i - 1] - 1) * 100; let av = 0; for (let k = i - 20; k < i; k++) av += V[k]; av /= 20;
        if (ch < 4 || !(av > 0) || V[i] < 1.5 * av) continue;
        const ex = C[i + 10], ma20 = C.slice(i - 19, i + 1).reduce((a, x) => a + x, 0) / 20;
        let entry = null;
        for (let k = i + 1; k <= i + 5; k++) { if (C[k] < ma20 * 0.98) break; if (C[k] <= C[i] * 0.98 || C[k] > C[i] * 1.02) { entry = C[k]; break; } }
        const rg = bars[i].h - bars[i].l, cl = rg > 0 ? (C[i] - bars[i].l) / rg : 0.5, at = ATR[i], ext = at ? (C[i] - ma20) / at : 0;
        const extra = [cl >= 0.7 ? G.strongClose : G.weakClose, ext > 2.5 ? G.extended : G.notExtended]; if (cls === 'big' && cl >= 0.7) extra.push(G.bigStrongClose);
        for (const g of [G[cls], G.all, ...extra]) { g.n++; g.chase.push((ex / C[i] - 1) * 100); if (entry) g.wait.push((ex / entry - 1) * 100); else g.miss++; }
      }
    });
    const sum = L => L.length ? { avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100), worst: +Math.min(...L).toFixed(1), big_loss: Math.round(L.filter(x => x <= -7).length / L.length * 100) } : null;
    const out = {}; for (const k in G) out[k] = { events: G[k].n, chase: sum(G[k].chase), wait: sum(G[k].wait), missed: G[k].n ? Math.round(G[k].miss / G[k].n * 100) : null };
    return { t: Date.now(), stocks: list.length, note: 'Phiên bứt phá: tăng ≥ 4%, khối lượng ≥ 1,5 lần TB 20 phiên. Mua đuổi = mua giá đóng cửa phiên đó; Chờ xác nhận = trong 5 phiên sau, mua khi lùi ≥ 2% hoặc vượt lên ≥ 2% (huỷ nếu thủng MA20). Cùng bán sau 10 phiên. big ≥ 100 tỷ/phiên, mid 20–100 tỷ, small < 20 tỷ.', groups: out };
  });
}

/* ---------- Nghiên cứu: dấu hiệu XẢ HÀNG có báo trước nhịp giảm không ---------- */
async function distStudy(top = 150) {
  return cached('diststudy:' + top, 6 * 3600e3, async () => {
    const b = await getBoard();
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const H = { d10: 10, m1: 21, m3: 63 }, K = ['base', 'ddays', 'wick', 'churn', 'failbrk', 'two_plus', 'any_near_high'];
    const G = Object.fromEntries(K.map(k => [k, Object.fromEntries(Object.keys(H).map(h => [h, []]))]));
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 2000)).bars; } catch { return; }
      const C = bars.map(x => x.c), last = {};
      for (let i = 210; i < bars.length - 10; i++) {
        const a = TA.distAt(bars, i); if (!a) continue;
        const add = k => { if (last[k] != null && i - last[k] < 10) return; last[k] = i; for (const [h, n] of Object.entries(H)) if (i + n < bars.length) G[k][h].push((C[i + n] / C[i] - 1) * 100); };
        if (i % 10 === 0) add('base');
        let cnt = 0; for (const k of ['ddays', 'wick', 'churn', 'failbrk']) if (a[k]) { add(k); cnt++; }
        if (cnt >= 2) add('two_plus');
        const hi = Math.max(...bars.slice(i - 120, i + 1).map(x => x.h));
        if (cnt && C[i] >= hi * 0.9) add('any_near_high');
      }
    });
    const sum = L => L.length >= 5 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), med: +[...L].sort((a, z) => a - z)[Math.floor(L.length / 2)].toFixed(1), win: Math.round(L.filter(x => x > 0).length / L.length * 100) } : (L.length ? { n: L.length } : null);
    const out = {}; for (const k of K) out[k] = Object.fromEntries(Object.keys(H).map(h => [h, sum(G[k][h])]));
    return { t: Date.now(), stocks: list.length, note: 'Giả sử mua ở giá đóng cửa phiên có dấu hiệu xả, giữ 10 phiên / 1 / 3 tháng; nếu thấp hơn nền thì dấu hiệu có ích (nên tránh/bán). any_near_high: có dấu hiệu khi giá cách đỉnh 6 tháng ≤ 10%.', groups: out };
  });
}

/* ---------- Tab "Gom / Xả": quét các mã thanh khoản có dấu hiệu gom hàng hoặc xả hàng ---------- */
async function accDist() {
  return cached('accdist', inSession() ? 4 * 60e3 : 30 * 60e3, async () => {
    const b = await getBoard(), ctx = await evalCtx();
    let secs = null; try { secs = await sectors(); } catch {}
    const sm = cache.get('sectors');
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, 300);
    const rows = (await pool(list, 6, async s => {
      try {
        if ((LIQ.get(s.s) || 0) < 3e9) return null;
        const bars = mergeLive((await history(s.s, '1D', 420)).bars, s), pl = TA.plan(bars, s.ex); if (!pl) return null;
        const a = TA.analyze(bars), rs20 = a && a.chg20 != null && ctx.idx20 != null ? a.chg20 - ctx.idx20 : null;
        const qa = qualityFor(s.s, bars, pl, s, rs20); if (!qa) return null;
        const gomOk = qa.acc.strong && !qa.distStrong && !qa.small && (LIQ.get(s.s) || 0) >= 20e9, xaOk = qa.distStrong && !qa.acc.strong;
        if (!gomOk && !xaOk) return null;
        return { s: s.s, ex: s.ex, sec: sm && sm.v.names[sm.v.bySym[s.s]] || '', last: pl.price, pct: s.pct, liq: LIQ.get(s.s) || 0, trend: pl.trendLabel, rsi: pl.rsi,
          verdict: gomOk ? 'gom' : 'xa', acc: qa.acc.list, flags: qa.flags, distSev: qa.distSev, tt: qa.tt.pass + '/' + qa.tt.total, small: qa.small };
      } catch { return null; }
    })).filter(Boolean);
    const gom = rows.filter(r => r.verdict === 'gom').sort((x, y) => y.liq - x.liq);
    const xa = rows.filter(r => r.verdict === 'xa').sort((x, y) => (y.flags.length - x.flags.length) || (y.liq - x.liq));
    return { t: Date.now(), scanned: list.length, gom, xa };
  });
}

/* ---------- Nghiên cứu: dấu hiệu GOM HÀNG có báo trước nhịp tăng không ---------- */
async function accumStudy(top = 150) {
  return cached('accstudy:' + top, 6 * 3600e3, async () => {
    const b = await getBoard();
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const H = { d10: 10, m1: 21, m3: 63 }, K = ['base', 'spring', 'pocket', 'updn', 'obvDiv', 'stopVol', 'two_plus', 'pocket_uptrend', 'spring_downtrend'];
    const G = Object.fromEntries(K.map(k => [k, Object.fromEntries(Object.keys(H).map(h => [h, []]))]));
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 2000)).bars; } catch { return; }
      const C = bars.map(x => x.c), M200 = TA.sma(C, 200), last = {};
      for (let i = 210; i < bars.length - 10; i++) {
        const a = TA.accumAt(bars, i); if (!a) continue;
        const add = k => { if (last[k] != null && i - last[k] < 10) return; last[k] = i; for (const [h, n] of Object.entries(H)) if (i + n < bars.length) G[k][h].push((C[i + n] / C[i] - 1) * 100); };
        if (i % 10 === 0) add('base');
        let cnt = 0;
        for (const k of ['spring', 'pocket', 'updn', 'obvDiv', 'stopVol']) if (a[k]) { add(k); cnt++; }
        if (cnt >= 2) add('two_plus');
        const up = M200[i] != null && C[i] > M200[i];
        if (a.pocket && up) add('pocket_uptrend');
        if (a.spring && !up) add('spring_downtrend');
      }
    });
    const sum = L => L.length >= 5 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), med: +[...L].sort((a, z) => a - z)[Math.floor(L.length / 2)].toFixed(1), win: Math.round(L.filter(x => x > 0).length / L.length * 100) } : (L.length ? { n: L.length } : null);
    const out = {}; for (const k of K) out[k] = Object.fromEntries(Object.keys(H).map(h => [h, sum(G[k][h])]));
    return { t: Date.now(), stocks: list.length, note: 'Mua giá đóng cửa phiên có dấu hiệu, giữ 10 phiên / 1 tháng / 3 tháng; so với nền (mọi ngày). Mỗi dấu hiệu trên một mã cách nhau ≥ 10 phiên. Dữ liệu ~5,5 năm.', groups: out };
  });
}

/* ---------- Nghiên cứu mẫu "PNJ / KLB / CMG" (16/12): phiên TĂNG TRẦN mở đầu sóng, khối lượng lớn, đóng cửa ở giá trần.
   Mua thực tế: giá mở cửa phiên hôm sau (t+1) vì không mua được giá trần; bán được từ t+3 (T+2). ---------- */
async function ceilStudy(top = 250) {
  return cached('ceil:' + top, 12 * 3600e3, async () => {
    const b = await getBoard(), sm = await sectorMap(), ib = (await history('VNINDEX', '1D', 1600)).bars;
    const ic = new Map(ib.map((x, i) => [dayKey(x.t), i])), IC = ib.map(x => x.c);
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s) && s.ex === 'HOSE').sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const D = new Map(); await pool(list, 6, async s => { try { const bars = (await history(s.s, '1D', 1500)).bars; if (bars.length > 120) D.set(s.s, bars); } catch {} });
    // sức mạnh ngành 5 phiên (giống run3Study)
    const NI = ib.length, SR = {}; for (const [sym, bars] of D) { const k = sm.bySym[sym]; if (k == null) continue; const R = SR[k] = SR[k] || Array.from({ length: NI }, () => [0, 0]);
      for (let i = 1; i < bars.length; i++) { const j = ic.get(dayKey(bars[i].t)); if (j == null) continue; R[j][0] += bars[i].c / bars[i - 1].c - 1; R[j][1]++; } }
    const secCum = {}; for (const k in SR) { const c = [1]; for (let j = 1; j < NI; j++) c.push(c[j - 1] * (1 + (SR[k][j][1] >= 3 ? SR[k][j][0] / SR[k][j][1] : 0))); secCum[k] = c; }
    const G = {}, put = (k, o) => { const g = G[k] = G[k] || { gap: [], r3: [], r5: [], r10: [], tp: [], more: [] }; for (const x in o) if (o[x] != null) g[x].push(o[x]); };
    for (const [sym, bars] of D) {
      const L = bars.length, C = bars.map(x => x.c), V = bars.map(x => x.v), k = sm.bySym[sym];
      let lastCeil = -99;
      for (let i = 260; i < L - 11; i++) {
        const pct = (C[i] / C[i - 1] - 1) * 100, isCeil = pct >= 6.5 && pct < 7.5 && C[i] >= bars[i].h * 0.999;
        if (!isCeil) continue;
        const first = i - lastCeil > 20; lastCeil = i;
        const a20 = V.slice(i - 20, i).reduce((a, x) => a + x, 0) / 20, vr = a20 > 0 ? V[i] / a20 : 0;
        const val20 = bars.slice(i - 19, i + 1).reduce((a, x) => a + x.c * x.v * 1000, 0) / 20; if (val20 < 5e9) continue;
        let h250 = -1e9; for (let z = i - 250; z < i; z++) h250 = Math.max(h250, bars[z].h); const dd = (C[i - 1] / h250 - 1) * 100;
        const m20 = C.slice(i - 19, i + 1).reduce((a, x) => a + x, 0) / 20, m50 = C.slice(i - 49, i + 1).reduce((a, x) => a + x, 0) / 50;
        const j = ic.get(dayKey(bars[i].t)); const sc = k != null && secCum[k], s5 = sc && j >= 5 ? (sc[j] / sc[j - 5] - 1) * 100 - (IC[j] / IC[j - 5] - 1) * 100 : null;
        const e = bars[i + 1].o, gap = (e / C[i] - 1) * 100;
        let tp = null; for (let z = i + 3; z <= i + 8; z++) { if (bars[z].o <= e * 0.95) { tp = (bars[z].o / e - 1) * 100; break; } if (bars[z].l <= e * 0.95) { tp = -5; break; } if (bars[z].h >= e * 1.07) { tp = 7; break; } }
        if (tp == null) tp = (C[i + 8] / e - 1) * 100; tp -= 0.4;
        let more = 0; for (let z = i + 1; z <= i + 5; z++) { const pz = (C[z] / C[z - 1] - 1) * 100; if (pz >= 6.5) more++; else break; }   // số phiên trần liên tiếp sau đó
        const o = { gap, r3: (C[i + 3] / e - 1) * 100, r5: (C[i + 5] / e - 1) * 100, r10: (C[i + 10] / e - 1) * 100, tp, more };
        put('all', o); if (first) put('first', o); else put('repeat', o);
        if (first && vr >= 2) put('first_vol2', o);
        if (first && vr >= 3) put('first_vol3', o);
        if (first && vr >= 2 && dd <= -40) put('first_vol2_crash40 (kiểu PNJ)', o);
        if (first && vr >= 2 && C[i] > m20 && m20 > m50) put('first_vol2_uptrend (kiểu KLB/CMG)', o);
        if (first && vr >= 2 && s5 != null && s5 >= 2) put('first_vol2_secRun', o);
        if (first && vr >= 2 && val20 >= 30e9) put('first_vol2_big', o);
        if (first && vr >= 2 && val20 < 30e9) put('first_vol2_small', o);
        if (first && vr >= 2 && gap <= 2) put('first_vol2_gap<=2', o);
        if (first && vr >= 2 && gap > 3) put('first_vol2_gap>3', o);
      }
    }
    const sm2 = L => L.length >= 20 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : (L.length ? { n: L.length } : null);
    const out = {}; for (const [x, g] of Object.entries(G)) out[x] = { gap: sm2(g.gap), r3: sm2(g.r3), r5: sm2(g.r5), r10: sm2(g.r10), trade: sm2(g.tp), moreCeil: g.more.length ? +(g.more.reduce((a, z) => a + z, 0) / g.more.length).toFixed(2) : null };
    return { t: Date.now(), stocks: D.size, note: 'Phiên tăng trần HOSE (đóng cửa ở giá trần). first = trần đầu tiên sau ≥20 phiên; vol2/vol3 = KL ≥2×/3× TB 20 phiên; crash40 = trước đó đã giảm ≥40% từ đỉnh 1 năm; uptrend = giá > MA20 > MA50; secRun = ngành 5 phiên mạnh hơn VN-Index ≥2 điểm; big = TB ≥30 tỷ/phiên. Mua giá MỞ CỬA phiên sau (gap = chênh so với giá trần). r3/r5/r10 tính từ giá mua. trade = bán được từ t+3, chốt +7% / cắt −5%, không chạm thì bán đóng cửa t+8, trừ 0,4% phí. moreCeil = số phiên trần liên tiếp tiếp theo (TB).', groups: out };
  });
}

/* ---------- Nghiên cứu ĐA YẾU TỐ (16/12, chị yêu cầu): tổ hợp nào báo trước mã chạy ≥ 2,5–3 phiên?
   Yếu tố: dòng tiền vào đột biến, gom âm thầm, khối lượng chặn đà giảm, ngành đang chạy / mới chuyển mạnh, độ rộng ngành, RS, xu hướng, sát đỉnh, nền chặt, thị trường.
   Mua giá đóng cửa ngày t; r2 = bán đóng cửa t+2 (sớm nhất theo T+2), r3 = đóng cửa t+3; run = r3 ≥ 5%. ---------- */
async function run3Study(top = 200) {
  return cached('run3b:' + top, 12 * 3600e3, async () => {
    const b = await getBoard(), sm = await sectorMap(), ib = (await history('VNINDEX', '1D', 1600)).bars;
    const ic = new Map(ib.map((x, i) => [dayKey(x.t), i])), IC = ib.map(x => x.c);
    const iUp = ib.map((x, i) => i >= 50 && IC[i] > IC.slice(i - 49, i + 1).reduce((a, y) => a + y, 0) / 50);
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const D = new Map();
    await pool(list, 6, async s => { try { const bars = (await history(s.s, '1D', 1500)).bars; if (bars.length > 120) D.set(s.s, bars); } catch {} });
    // chuỗi ngành: lợi nhuận ngày trung bình các mã cùng ngành (theo ngày VN-Index), độ rộng = % mã trên MA20
    const secOf = sym => sm.bySym[sym], NI = ib.length, SR = {}, SB = {};
    for (const [sym, bars] of D) {
      const k = secOf(sym); if (k == null) continue;
      const R = SR[k] = SR[k] || Array.from({ length: NI }, () => [0, 0]), B = SB[k] = SB[k] || Array.from({ length: NI }, () => [0, 0]);
      let s20 = 0; for (let i = 0; i < bars.length; i++) {
        s20 += bars[i].c; if (i >= 20) s20 -= bars[i - 20].c;
        const j = ic.get(dayKey(bars[i].t)); if (j == null || i === 0) continue;
        R[j][0] += bars[i].c / bars[i - 1].c - 1; R[j][1]++;
        if (i >= 19) { B[j][0] += bars[i].c > s20 / 20 ? 1 : 0; B[j][1]++; }
      }
    }
    const secCum = {}; for (const k in SR) { const c = [1]; for (let j = 1; j < NI; j++) c.push(c[j - 1] * (1 + (SR[k][j][1] >= 3 ? SR[k][j][0] / SR[k][j][1] : 0))); secCum[k] = c; }
    const G = {}, put = (k, r2, r3, mx, tp, r10) => { const g = G[k] = G[k] || { r2: [], r3: [], tp: [], r10: [], run: 0, n: 0, hit: 0 }; g.n++; g.r2.push(r2); g.r3.push(r3); g.tp.push(tp); if (r10 != null) g.r10.push(r10); if (r3 >= 5) g.run++; if (mx >= 5) g.hit++; };
    for (const [sym, bars] of D) {
      const k = secOf(sym), L = bars.length, C = bars.map(x => x.c), V = bars.map(x => x.v);
      const pc = [0]; for (let i = 0; i < L; i++) pc.push(pc[i] + C[i]); const ma = (n, i) => (pc[i + 1] - pc[i - n + 1]) / n;
      const last = {};
      for (let i = 60; i < L - 5; i++) {
        const val20 = bars.slice(i - 19, i + 1).reduce((a, x) => a + x.c * x.v * 1000, 0) / 20; if (val20 < 10e9) continue;
        const j = ic.get(dayKey(bars[i].t)); if (j == null || j < 20) continue;
        const p = C[i], pct = (p / C[i - 1] - 1) * 100, a20 = V.slice(i - 20, i).reduce((a, x) => a + x, 0) / 20, rng = bars[i].h - bars[i].l, pos = rng > 0 ? (p - bars[i].l) / rng : 0.5;
        const f = {};
        f.flow = V[i] >= a20 * 2 && pct > 0 && pos >= 0.7;                                   // dòng tiền vào đột biến, đóng cửa gần đỉnh phiên
        f.quiet = V[i] >= a20 * 2 && Math.abs(pct) < 2 && pos >= 0.5;                       // khối lượng lớn mà giá đứng yên (gom âm thầm)
        let sv = false; for (let q = Math.max(21, i - 9); q <= i; q++) { const a = V.slice(q - 20, q).reduce((x, y) => x + y, 0) / 20; let lo = 1e9; for (let z = q - 20; z < q; z++) lo = Math.min(lo, bars[z].l); const r = bars[q].h - bars[q].l; if (V[q] >= a * 2 && bars[q].l <= lo && r > 0 && (C[q] - bars[q].l) / r >= 0.5) { sv = true; break; } }
        f.stopvol = sv;                                                                      // khối lượng chặn đà giảm trong 10 phiên
        const sc = k != null && secCum[k];
        const s5 = sc ? (sc[j] / sc[j - 5] - 1) * 100 - (IC[j] / IC[j - 5] - 1) * 100 : null, s20 = sc ? (sc[j] / sc[j - 20] - 1) * 100 - (IC[j] / IC[j - 20] - 1) * 100 : null;
        f.secRun = s5 != null && s5 >= 2;                                                     // ngành ĐANG chạy: 5 phiên mạnh hơn VN-Index ≥ 2 điểm %
        f.secTurn = s5 != null && s20 != null && s20 < 0 && s5 >= 1;                          // ngành SẮP/MỚI chạy: 20 phiên còn yếu nhưng 5 phiên đã mạnh lên
        const br = k != null && SB[k] && SB[k][j][1] >= 4 ? SB[k][j][0] / SB[k][j][1] : null; f.secBroad = br != null && br >= 0.6;
        f.rs = (p / C[i - 20] - 1) * 100 - (IC[j] / IC[j - 20] - 1) * 100 > 0;
        f.up = p > ma(20, i) && ma(20, i) > ma(50, i);
        let h60 = -1e9; for (let z = i - 60; z < i; z++) h60 = Math.max(h60, bars[z].h); f.near = p >= h60 * 0.97;
        let h10 = -1e9, l10 = 1e9; for (let z = i - 9; z <= i; z++) { h10 = Math.max(h10, bars[z].h); l10 = Math.min(l10, bars[z].l); } f.tight = (h10 / l10 - 1) * 100 < 6;
        f.mkt = !!iUp[j]; f.big = val20 >= 50e9;
        const r2 = (C[i + 2] / p - 1) * 100, r3 = (C[i + 3] / p - 1) * 100; let mx = -1e9; for (let z = i + 1; z <= i + 3; z++) mx = Math.max(mx, (bars[z].h / p - 1) * 100);
        // mô phỏng lệnh thực tế: chỉ bán được từ phiên t+2 (T+2); chốt lời +5%, cắt lỗ −4%, không chạm thì bán đóng cửa t+5; trừ phí + thuế 0,4%
        let tp = null; for (let z = i + 2; z <= i + 5; z++) { if (bars[z].o <= p * 0.96) { tp = (bars[z].o / p - 1) * 100; break; } if (bars[z].l <= p * 0.96) { tp = -4; break; } if (bars[z].h >= p * 1.05) { tp = 5; break; } }
        if (tp == null) tp = (C[i + 5] / p - 1) * 100; tp -= 0.4;
        const r10 = i + 10 < L ? (C[i + 10] / p - 1) * 100 : null;
        const add = key => { if (last[key] != null && i - last[key] < 3) return; last[key] = i; put(key, r2, r3, mx, tp, r10); };
        add('base');
        for (const x of Object.keys(f)) if (f[x]) add(x);
        const combos = {
          flow_secRun: f.flow && f.secRun, flow_secTurn: f.flow && f.secTurn, flow_secBroad: f.flow && f.secBroad,
          flow_rs_up: f.flow && f.rs && f.up, flow_secRun_rs: f.flow && f.secRun && f.rs, flow_secRun_mkt: f.flow && f.secRun && f.mkt,
          flow_near_tight: f.flow && f.near && f.tight, flow_up_near: f.flow && f.up && f.near,
          quiet_secTurn: f.quiet && f.secTurn, quiet_up: f.quiet && f.up, stopvol_secTurn: f.stopvol && f.secTurn, stopvol_flow: f.stopvol && f.flow,
          all_flow_sec_rs_up_mkt: f.flow && (f.secRun || f.secTurn) && f.rs && f.up && f.mkt,
          all_flow_secRun_rs_up_big: f.flow && f.secRun && f.rs && f.up && f.big,
          secRun_rs_up_near: f.secRun && f.rs && f.up && f.near, secTurn_up: f.secTurn && f.up,
        };
        for (const [x, v] of Object.entries(combos)) if (v) add(x);
      }
    }
    const base = G.base, rate = g => g.run / g.n;
    const sm2 = L => ({ avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) });
    const out = {}; for (const [x, g] of Object.entries(G)) { if (g.n < 30) { out[x] = { n: g.n }; continue; }
      out[x] = { n: g.n, runPct: +(rate(g) * 100).toFixed(1), lift: +(rate(g) / rate(base)).toFixed(2), hitPct: Math.round(g.hit / g.n * 100), r2: sm2(g.r2), r3: sm2(g.r3), trade: sm2(g.tp), r10: g.r10.length >= 30 ? sm2(g.r10) : null }; }
    return { t: Date.now(), stocks: D.size, note: 'trade = mô phỏng lệnh thật: bán được từ t+2, chốt lời +5% / cắt lỗ −4% (mở cửa đã dưới −4% thì bán giá mở cửa), không chạm thì bán đóng cửa t+5, đã trừ 0,4% phí thuế. r10 = giữ 10 phiên. Mua đóng cửa t. r2 = bán đóng cửa t+2 (sớm nhất được bán theo T+2), r3 = đóng cửa t+3. runPct = % lần tăng ≥5% sau 3 phiên; hitPct = % lần giá cao nhất trong 3 phiên chạm ≥ +5%; lift = runPct so với mặt bằng. Chỉ mã ≥10 tỷ/phiên; cùng một dấu hiệu trên một mã cách nhau ≥3 phiên.', groups: Object.fromEntries(Object.entries(out).sort((a, z) => (z[1].lift || 0) - (a[1].lift || 0))) };
  });
}

/* ---------- Nghiên cứu: bộ điều kiện "Đủ điều kiện mua" có quá chặt không? Bỏ từng điều kiện xem kết quả thay đổi thế nào (09/12) ---------- */
async function buyRuleStudy(top = 150) {
  return cached('buyrule:' + top, 12 * 3600e3, async () => {
    const b = await getBoard(), ib = (await history('VNINDEX', '1D', 2000)).bars;
    const ic = new Map(ib.map((x, i) => [dayKey(x.t), i])), IC = ib.map(x => x.c);
    const iUp = ib.map((x, i) => i >= 50 && IC[i] > IC.slice(i - 49, i + 1).reduce((a, y) => a + y, 0) / 50);
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const G = {}, perDay = { up: new Map(), dn: new Map() };
    const put = (k, r21, r10) => { const g = G[k] = G[k] || { m1: [], d10: [] }; if (r21 != null) g.m1.push(r21); if (r10 != null) g.d10.push(r10); };
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 1500)).bars; } catch { return; }
      const L = bars.length, C = bars.map(x => x.c), V = bars.map(x => x.v);
      const pc = [0]; for (let i = 0; i < L; i++) pc.push(pc[i] + C[i]); const ma = (k, i) => (pc[i + 1] - pc[i - k + 1]) / k;
      const last = {};
      for (let i = 200; i < L - 10; i++) {
        const val20 = bars.slice(i - 19, i + 1).reduce((a, x) => a + x.c * x.v * 1000, 0) / 20; if (val20 < 3e9) continue;
        const p = C[i], m20 = ma(20, i), m50 = ma(50, i), m150 = ma(150, i);
        if (!(p > m20 && m20 > m50)) continue;                                                     // xu hướng tăng (bắt buộc)
        let h20 = -1e9; for (let k = i - 20; k < i; k++) h20 = Math.max(h20, bars[k].h);
        const a20 = V.slice(i - 20, i).reduce((a, x) => a + x, 0) / 20, brk = p > h20 && V[i] >= a20 * 1.5;
        let h60 = -1e9, h10 = -1e9, l10 = 1e9; for (let k = i - 60; k < i; k++) h60 = Math.max(h60, bars[k].h); for (let k = i - 9; k <= i; k++) { h10 = Math.max(h10, bars[k].h); l10 = Math.min(l10, bars[k].l); }
        const dry = V.slice(i - 9, i + 1).reduce((a, x) => a + x, 0) / 10 < V.slice(i - 59, i - 9).reduce((a, x) => a + x, 0) / 50 * 0.85;
        const setup = p < h60 && (h60 / p - 1) * 100 <= 3 && (h10 / l10 - 1) * 100 < 6 && dry && val20 >= 20e9;
        if (!brk && !setup) continue;                                                               // điểm mua đã kiểm chứng (bắt buộc)
        const j = ic.get(dayKey(bars[i].t)); if (j == null || j < 20) continue;
        const c = { week: m50 >= m150, rs: (p / C[i - 20] - 1) * 100 - (IC[j] / IC[j - 20] - 1) * 100 > 0, liq: val20 >= 20e9 };
        let mf = 0, vv = 0; for (let k = i - 19; k <= i; k++) { const r = bars[k].h - bars[k].l; if (r > 0) { mf += ((C[k] - bars[k].l) - (bars[k].h - C[k])) / r * V[k]; vv += V[k]; } } c.cmf = vv ? mf / vv >= 0 : true;
        { let g = 0, l = 0; for (let k = i - 13; k <= i; k++) { const d = C[k] - C[k - 1]; if (d > 0) g += d; else l -= d; } c.rsi = !(l ? 100 - 100 / (1 + g / l) > 72 : true); }
        c.mkt = !!iUp[j];
        if (last.x != null && i - last.x < 5) continue; last.x = i;
        const r21 = i + 21 < L ? (C[i + 21] / p - 1) * 100 : null, r10 = (C[i + 10] / p - 1) * 100;
        const K = Object.keys(c), allOk = K.every(k => c[k]);
        put('entry_only', r21, r10);
        if (allOk) { put('all', r21, r10); const dk = dayKey(bars[i].t), M = perDay[c.mkt ? 'up' : 'dn']; M.set(dk, (M.get(dk) || 0) + 1); }
        for (const k of K) { if (K.every(x => x === k || c[x])) put('all_minus_' + k, r21, r10); put((c[k] ? 'with_' : 'without_') + k, r21, r10); }
      }
    });
    const sm = L => L.length >= 30 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : (L.length ? { n: L.length } : null);
    const daysUp = ib.filter((x, i) => iUp[i]).length, daysDn = ib.length - 50 - daysUp;
    const sumMap = M => [...M.values()].reduce((a, x) => a + x, 0);
    return { t: Date.now(), stocks: list.length, perDay: { marketUp: +(sumMap(perDay.up) / Math.max(1, daysUp)).toFixed(2), marketDown: +(sumMap(perDay.dn) / Math.max(1, daysDn)).toFixed(2) },
      groups: Object.fromEntries(Object.keys(G).sort().map(k => [k, { m1: sm(G[k].m1), d10: sm(G[k].d10) }])),
      note: 'Chỉ xét ngày có xu hướng tăng + điểm mua đã kiểm chứng (vượt đỉnh 20 phiên KL ≥1,5× hoặc nền chặt sát đỉnh). Điều kiện thêm: week (MA50 ≥ MA150 ~ xu hướng tuần không giảm), rs (mạnh hơn VN-Index 20 phiên), liq (≥20 tỷ), cmf (dòng tiền 20 phiên ≥ 0), rsi (≤72), mkt (VN-Index trên MA50). all_minus_X = đạt mọi điều kiện trừ X. perDay = số mã đạt "all" trung bình mỗi phiên (trong 150 mã, mỗi mã cách nhau ≥5 phiên).' };
  });
}

/* ---------- Nghiên cứu: VN-Index sau các phiên giảm/tăng mạnh (để đặt ngưỡng cảnh báo thị trường chung) ---------- */
async function mktMoveStudy() {
  return cached('mktmove', 12 * 3600e3, async () => {
    const ib = (await history('VNINDEX', '1D', 2400)).bars, C = ib.map(x => x.c), V = ib.map(x => x.v);
    const B = {}, put = (k, i) => { const g = B[k] = B[k] || { d1: [], d5: [], d10: [], dd10: [] }; if (i + 1 < C.length) g.d1.push((C[i + 1] / C[i] - 1) * 100); if (i + 5 < C.length) g.d5.push((C[i + 5] / C[i] - 1) * 100); if (i + 10 < C.length) { g.d10.push((C[i + 10] / C[i] - 1) * 100); let mn = 1e9; for (let k = i + 1; k <= i + 10; k++) mn = Math.min(mn, ib[k].l); g.dd10.push((mn / C[i] - 1) * 100); } };
    for (let i = 21; i < C.length - 1; i++) {
      const pct = (C[i] / C[i - 1] - 1) * 100, v20 = V.slice(i - 20, i).reduce((a, x) => a + x, 0) / 20, hv = V[i] >= v20 * 1.3;
      put('all', i);
      if (pct <= -1) put('down1', i); if (pct <= -1.5) put('down1.5', i); if (pct <= -2.5) put('down2.5', i); if (pct <= -1.5 && hv) put('down1.5_vol', i);
      if (pct >= 1) put('up1', i); if (pct >= 1.5) put('up1.5', i); if (pct >= 2.5) put('up2.5', i); if (pct >= 1.5 && hv) put('up1.5_vol', i);
      const p2 = (C[i] / C[i - 2] - 1) * 100; if (p2 <= -3) put('down2days3', i);
    }
    const sm = L => L.length >= 10 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : (L.length ? { n: L.length } : null);
    return { t: Date.now(), bars: C.length, from: dayKey(ib[0].t), groups: Object.fromEntries(Object.entries(B).map(([k, g]) => [k, { d1: sm(g.d1), d5: sm(g.d5), d10: sm(g.d10), dd10: sm(g.dd10) }])),
      note: 'Phiên VN-Index đóng cửa giảm/tăng mạnh → lợi nhuận VN-Index 1/5/10 phiên sau; dd10 = mức giảm sâu nhất trong 10 phiên sau (từ giá đóng cửa phiên đó). _vol = khối lượng ≥ 1,3× TB 20 phiên.' };
  });
}

/* ---------- Nghiên cứu: quy tắc "Vùng mua" (pull zone) web đang dùng có lợi thế không — chạy đúng TA.plan trên dữ liệu quá khứ ---------- */
async function pullStudy(top = 120) {
  return cached('pullstudy:' + top, 12 * 3600e3, async () => {
    const b = await getBoard();
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const G = {}, put = (k, r10, r21, tr) => { const g = G[k] = G[k] || { d10: [], m1: [], win: 0, loss: 0, open: 0, rr: [] }; if (r10 != null) g.d10.push(r10); if (r21 != null) g.m1.push(r21); if (tr) { g[tr.o]++; g.rr.push(tr.r); } };
    await pool(list, 4, async s => {
      let bars; try { bars = (await history(s.s, '1D', 1500)).bars; } catch { return; }
      const L = bars.length, C = bars.map(x => x.c), V = bars.map(x => x.v);
      for (let i = 260; i < L - 21; i += 3) {
        const val20 = bars.slice(i - 19, i + 1).reduce((a, x) => a + x.c * x.v * 1000, 0) / 20; if (val20 < 10e9) continue;
        const tier = val20 >= 100e9 ? 'big' : 'mid';
        let pk; try { pk = TA.plan(bars.slice(0, i + 1), s.ex); } catch { continue; } if (!pk) continue;
        const p = C[i], r10 = (C[i + 10] / p - 1) * 100, r21 = (C[i + 21] / p - 1) * 100;
        // mô phỏng lệnh: chạm mục tiêu 1 trước hay cắt lỗ trước trong 20 phiên
        const sim = (stop, t1) => { for (let k = i + 1; k <= i + 20 && k < L; k++) { if (bars[k].l <= stop) return { o: 'loss', r: (stop / p - 1) * 100 }; if (bars[k].h >= t1) return { o: 'win', r: (t1 / p - 1) * 100 }; } return { o: 'open', r: (C[Math.min(i + 20, L - 1)] / p - 1) * 100 }; };
        if (pk.trend === 'up') put('up_all:' + tier, r10, r21);
        if (pk.trend === 'up' && pk.pull && p >= pk.pull.lo && p <= pk.pull.hi * 1.005) {
          const tr = pk.pull.t1 > p && pk.pull.stop < p ? sim(pk.pull.stop, pk.pull.t1) : null;
          put('zone_up:' + tier, r10, r21, tr);
          if (pk.pull.rr >= 1.5) put('zone_up_rr15:' + tier, r10, r21, tr);
        }
        if (pk.trend !== 'down' && pk.brk && p > pk.brk.entry && C[i - 1] <= pk.brk.entry && V[i] >= (pk.brk.vol || 0)) {   // phiên vượt mốc "Mua khi vượt" kèm khối lượng
          const tr = pk.brk.t1 > p && pk.brk.stop < p ? sim(pk.brk.stop, pk.brk.t1) : null;
          put('brk_cross:' + tier, r10, r21, tr);
        }
      }
    });
    const sum = L => L.length >= 30 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : (L.length ? { n: L.length } : null);
    const out = {}; for (const k of Object.keys(G).sort()) { const g = G[k], n = g.win + g.loss + g.open; out[k] = { d10: sum(g.d10), m1: sum(g.m1), trade: n >= 30 ? { n, hitT1: Math.round(g.win / n * 100), hitStop: Math.round(g.loss / n * 100), avgR: +(g.rr.reduce((a, x) => a + x, 0) / n).toFixed(2) } : null }; }
    return { t: Date.now(), stocks: list.length, note: 'Chạy đúng TA.plan (mỗi 3 phiên). zone_up = xu hướng tăng và giá trong Vùng mua; brk_cross = phiên vượt mốc Mua khi vượt kèm KL; up_all = mọi ngày xu hướng tăng (đối chứng). trade = mô phỏng: chạm mục tiêu 1 trước (hitT1) / cắt lỗ trước (hitStop) trong 20 phiên, avgR = lãi/lỗ TB của lệnh.', groups: out };
  });
}

/* ---------- Nghiên cứu: điểm vào lệnh tốt hay xấu (vị trí trong nền 20 phiên, độ xa MA20 theo ATR, khoảng trống tới đỉnh 60 phiên) ---------- */
async function entryStudy(top = 200) {
  return cached('entry:' + top, 6 * 3600e3, async () => {
    const b = await getBoard();
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const G = {}, add = (k, i, C, L, last) => { if (last[k] != null && i - last[k] < 5) return; last[k] = i; const g = G[k] = G[k] || { d10: [], m1: [] }; if (i + 10 < L) g.d10.push((C[i + 10] / C[i] - 1) * 100); if (i + 21 < L) g.m1.push((C[i + 21] / C[i] - 1) * 100); };
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 2000)).bars; } catch { return; }
      const L = bars.length, C = bars.map(x => x.c), V = bars.map(x => x.v);
      const pc = [0], pval = [0]; for (let i = 0; i < L; i++) { pc.push(pc[i] + C[i]); pval.push(pval[i] + C[i] * V[i] * 1000); }
      const ma = (k, i) => (pc[i + 1] - pc[i - k + 1]) / k;
      const tr = bars.map((x, i) => i ? Math.max(x.h - x.l, Math.abs(x.h - C[i - 1]), Math.abs(x.l - C[i - 1])) : x.h - x.l);
      const last = {};
      for (let i = 260; i < L - 10; i++) {
        const val20 = (pval[i + 1] - pval[i - 19]) / 20; if (val20 < 10e9) continue;
        const p = C[i], m20 = ma(20, i), m50 = ma(50, i), atr = tr.slice(i - 13, i + 1).reduce((x, y) => x + y, 0) / 14;
        const trend = p > m20 && m20 > m50 ? 'up' : p < m20 && m20 < m50 ? 'down' : 'side';
        let h20 = -1e9, l20 = 1e9; for (let k = i - 19; k <= i; k++) { h20 = Math.max(h20, bars[k].h); l20 = Math.min(l20, bars[k].l); }
        const w20 = (h20 / l20 - 1) * 100, pos = h20 > l20 ? (p - l20) / (h20 - l20) : 0.5;
        const posK = pos < 1 / 3 ? 'low' : pos < 2 / 3 ? 'mid' : 'high';
        const ext = atr > 0 ? (p - m20) / atr : 0, extK = ext < 0 ? '<0' : ext < 1 ? '0-1' : ext < 2 ? '1-2' : ext < 3 ? '2-3' : '3+';
        let h60 = -1e9; for (let k = i - 60; k < i; k++) h60 = Math.max(h60, bars[k].h);
        const room = (h60 / p - 1) * 100, roomK = room <= 0 ? 'above' : room < 2 ? '0-2' : room < 5 ? '2-5' : room < 10 ? '5-10' : '10+';
        const big = val20 >= 100e9 ? 'big' : 'mid';
        add('base', i, C, L, last);
        add('trend:' + trend, i, C, L, last);
        add('pos:' + trend + ':' + posK, i, C, L, last);
        if (w20 < 15) add('posRange<15%:' + trend + ':' + posK, i, C, L, last);          // nền đi ngang thật (biên độ 20 phiên < 15%)
        add('ext:' + trend + ':' + extK, i, C, L, last);
        if (trend !== 'down') add('room:' + roomK, i, C, L, last);
        if (trend === 'up') add('ext_up_' + big + ':' + extK, i, C, L, last);
        const pct = (C[i] / C[i - 1] - 1) * 100;
        if (pct >= 6.5 && pct < 7.5) add('ceil:' + (val20 >= 100e9 ? 'big' : val20 >= 30e9 ? 'mid' : 'small'), i, C, L, last);
      }
    });
    const sum = L => L.length >= 30 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), med: +[...L].sort((a, z) => a - z)[Math.floor(L.length / 2)].toFixed(1), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : (L.length ? { n: L.length } : null);
    const out = {}; for (const k of Object.keys(G).sort()) out[k] = { d10: sum(G[k].d10), m1: sum(G[k].m1) };
    return { t: Date.now(), stocks: list.length, note: 'Mua giá đóng cửa, giữ 10 phiên / 21 phiên. Chỉ mã ≥10 tỷ/phiên. pos = vị trí giá trong biên 20 phiên (low/mid/high = 1/3 dưới/giữa/trên). ext = (giá − MA20)/ATR14. room = khoảng cách tới đỉnh 60 phiên (above = đã vượt). ceil = phiên tăng trần theo thanh khoản (big ≥100 tỷ, mid 30–100, small 10–30).', groups: out };
  });
}

/* ---------- Nghiên cứu: dấu hiệu TRƯỚC KHI giá chạy (mua cuối phiên t, bán cuối phiên t+3 = vừa đủ T+2) ---------- */
async function preRunStudy(top = 200) {
  return cached('prerun:' + top, 6 * 3600e3, async () => {
    const b = await getBoard(), ib = (await history('VNINDEX', '1D', 2000)).bars;
    const ic = new Map(ib.map((x, i) => [dayKey(x.t), i])), IC = ib.map(x => x.c);
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const F = ['base', 'tight', 'vcp', 'near3', 'nr7', 'quietvol', 'rs_up', 'ma_up', 'tight_near', 'tight_rs', 'tight_near_rs', 'quietvol_tight', 'nr7_tight', 'day1', 'day1_big', 'ceil1', 'oversold', 'mkt_up', 'tight_near_mkt'];
    const A = {}; for (const k of F) A[k] = { r3: [], run: 0, n: 0, mx: [] };
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 2000)).bars; } catch { return; }
      const L = bars.length, C = bars.map(x => x.c), V = bars.map(x => x.v);
      const pc = [0], pv = [0], pval = [0]; for (let i = 0; i < L; i++) { pc.push(pc[i] + C[i]); pv.push(pv[i] + V[i]); pval.push(pval[i] + C[i] * V[i] * 1000); }
      const ma = (k, i) => (pc[i + 1] - pc[i - k + 1]) / k, av = (a, z) => (pv[z] - pv[a]) / (z - a);
      const last = {};
      // RSI 14 (Wilder)
      const rsi = new Array(L).fill(null); { let g = 0, l = 0; for (let i = 1; i < L; i++) { const d = C[i] - C[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0); if (i <= 14) { g += up / 14; l += dn / 14; if (i === 14) rsi[i] = l ? 100 - 100 / (1 + g / l) : 100; } else { g = (g * 13 + up) / 14; l = (l * 13 + dn) / 14; rsi[i] = l ? 100 - 100 / (1 + g / l) : 100; } } }
      for (let i = 260; i < L - 3; i++) {
        const val20 = (pval[i + 1] - pval[i - 19]) / 20; if (val20 < 10e9) continue;          // chỉ mã ≥ 10 tỷ/phiên (mua bán được)
        const r3 = (C[i + 3] / C[i] - 1) * 100; let mx = -1e9; for (let k = i + 1; k <= i + 3; k++) mx = Math.max(mx, (bars[k].h / C[i] - 1) * 100);
        const add = k => { if (last[k] != null && i - last[k] < 5) return; last[k] = i; const a = A[k]; a.n++; a.r3.push(r3); a.mx.push(mx); if (r3 >= 5) a.run++; };
        const p = C[i], pct = (C[i] / C[i - 1] - 1) * 100, m20 = ma(20, i), m50 = ma(50, i), a20 = av(i - 20, i);
        let h10 = -1e9, l10 = 1e9; for (let k = i - 9; k <= i; k++) { h10 = Math.max(h10, bars[k].h); l10 = Math.min(l10, bars[k].l); }
        const dry = av(i - 9, i + 1) < av(i - 59, i - 9) * 0.85, tight = (h10 / l10 - 1) * 100 < 6 && dry;
        const rng = (x, y) => { let h = -1e9, l = 1e9; for (let k = x; k <= y; k++) { h = Math.max(h, bars[k].h); l = Math.min(l, bars[k].l); } return (h / l - 1) * 100; };
        const vcp = rng(i - 29, i - 20) > rng(i - 19, i - 10) && rng(i - 19, i - 10) > rng(i - 9, i) && rng(i - 9, i) < 8 && dry && p > m50;
        let hi60 = -1e9; for (let k = i - 60; k < i; k++) hi60 = Math.max(hi60, bars[k].h); const near3 = p < hi60 && (hi60 / p - 1) * 100 <= 3;
        let nr7 = true; const tr = bars[i].h - bars[i].l; for (let k = i - 6; k < i; k++) if (bars[k].h - bars[k].l <= tr) { nr7 = false; break; }
        const quietvol = V[i] >= a20 * 1.5 && Math.abs(pct) < 2 && C[i] >= bars[i].l + (bars[i].h - bars[i].l) * 0.5;   // KL tăng mà giá đứng yên, đóng cửa nửa trên
        const j = ic.get(dayKey(bars[i].t)); const rs = j != null && j >= 20 && i >= 20 ? (p / C[i - 20] - 1) * 100 - (IC[j] / IC[j - 20] - 1) * 100 : null;
        const rsUp = rs != null && rs > 0, maUp = p > m20 && m20 > m50, mktUp = j != null && j >= 50 && IC[j] > IC.slice(j - 49, j + 1).reduce((x, y) => x + y, 0) / 50;
        const day1 = pct >= 3 && pct < 6.5 && V[i] >= a20 * 2 && C[i] >= bars[i].h * 0.99 - 0.0001;          // ngày đầu của sóng (đóng gần đỉnh phiên)
        const ceil1 = pct >= 6.5 && pct < 7.5;
        add('base');
        if (tight) add('tight'); if (vcp) add('vcp'); if (near3 && maUp) add('near3'); if (nr7 && maUp) add('nr7'); if (quietvol && maUp) add('quietvol');
        if (rsUp && maUp) add('rs_up'); if (maUp) add('ma_up');
        if (tight && near3) add('tight_near'); if (tight && rsUp) add('tight_rs'); if (tight && near3 && rsUp) add('tight_near_rs');
        if (quietvol && tight) add('quietvol_tight'); if (nr7 && tight) add('nr7_tight');
        if (day1) { add('day1'); if (val20 >= 100e9) add('day1_big'); } if (ceil1) add('ceil1');
        if (rsi[i] != null && rsi[i] < 30) add('oversold'); if (mktUp) add('mkt_up'); if (tight && near3 && mktUp) add('tight_near_mkt');
      }
    });
    const base = A.base.n ? A.base.run / A.base.n : 0;
    const out = {}; for (const k of F) { const a = A[k]; if (a.n < 20) { out[k] = { n: a.n }; continue; } const sr = [...a.r3].sort((x, y) => x - y);
      out[k] = { n: a.n, runPct: +(a.run / a.n * 100).toFixed(1), lift: base ? +((a.run / a.n) / base).toFixed(2) : null, avg3: +(a.r3.reduce((x, y) => x + y, 0) / a.n).toFixed(2), win3: Math.round(a.r3.filter(x => x > 0).length / a.n * 100), p10: +sr[Math.floor(a.n * 0.1)].toFixed(1), maxUp: +(a.mx.reduce((x, y) => x + y, 0) / a.n).toFixed(2) }; }
    return { t: Date.now(), stocks: list.length, note: 'Mua giá đóng cửa ngày t, bán giá đóng cửa t+3 (vừa đủ T+2). run = tăng ≥5% sau 3 phiên. lift = tỉ lệ run so với mặt bằng. Chỉ mã ≥10 tỷ/phiên; mỗi dấu hiệu trên một mã cách nhau ≥5 phiên.', groups: out };
  });
}

/* ---------- Nghiên cứu: vào SỚM (sắp vượt đỉnh) so với vào lúc ĐÃ vượt đỉnh ---------- */
async function preBrkStudy(top = 150) {
  return cached('prebrk:' + top, 6 * 3600e3, async () => {
    const b = await getBoard();
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const H = { d10: 10, m1: 21, m3: 63 };
    const K = ['base', 'pre3', 'pre3_vcp', 'pre3_tight', 'brk', 'brk_far'];
    const mk = () => Object.fromEntries(K.map(k => [k, Object.fromEntries(Object.keys(H).map(h => [h, []]))]));
    const G = { big: mk(), mid: mk(), small: mk() }, HIT = { big: [0, 0], mid: [0, 0], small: [0, 0] };
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 2000)).bars; } catch { return; }
      const C = bars.map(x => x.c), V = bars.map(x => x.v), L = bars.length;
      const pc = [0], pv = [0], pval = [0]; for (let i = 0; i < L; i++) { pc.push(pc[i] + C[i]); pv.push(pv[i] + V[i]); pval.push(pval[i] + C[i] * V[i] * 1000); }
      const ma = (k, i) => (pc[i + 1] - pc[i - k + 1]) / k, av = (a, z) => (pv[z] - pv[a]) / (z - a);
      const last = {};
      for (let i = 260; i < L - 10; i++) {
        const val20 = (pval[i + 1] - pval[i - 19]) / 20, tier = val20 >= 100e9 ? 'big' : val20 >= 20e9 ? 'mid' : 'small', g = G[tier];
        const add = (k) => { if (last[k] != null && i - last[k] < 10) return; last[k] = i; for (const [h, n] of Object.entries(H)) if (i + n < L) g[k][h].push((C[i + n] / C[i] - 1) * 100); };
        let hi = -1e9; for (let k = i - 60; k < i; k++) if (bars[k].h > hi) hi = bars[k].h;       // đỉnh 60 phiên trước hôm nay
        const p = C[i], m50 = ma(50, i), up = p > m50 && m50 > ma(50, i - 10);
        if (i % 10 === 0) add('base');
        const rng = (a, z) => { let h = -1e9, l = 1e9; for (let k = a; k <= z; k++) { if (bars[k].h > h) h = bars[k].h; if (bars[k].l < l) l = bars[k].l; } return (h / l - 1) * 100; };
        const dist = (hi / p - 1) * 100;
        if (up && dist > 0 && dist <= 3 && bars[i].h < hi) {                 // SẮP vượt: còn cách đỉnh ≤ 3%, chưa chạm
          add('pre3');
          const r1 = rng(i - 29, i - 20), r2 = rng(i - 19, i - 10), r3 = rng(i - 9, i), dry = av(i - 9, i + 1) < av(i - 59, i - 9) * 0.85;
          if (r1 > r2 && r2 > r3 && r3 < 8 && dry) add('pre3_vcp');
          if (r3 < 6 && dry) add('pre3_tight');
          if (last.hitI == null || i - last.hitI >= 10) { last.hitI = i; HIT[tier][1]++; for (let k = i + 1; k <= i + 10 && k < L; k++) if (C[k] > hi) { HIT[tier][0]++; break; } }
        }
        if (up && p > hi && V[i] >= av(i - 20, i) * 1.5) { add('brk'); if (p > hi * 1.04) add('brk_far'); }   // ĐÃ vượt (brk_far: đóng cửa đã cao hơn đỉnh > 4%)
      }
    });
    const sum = L => L.length >= 8 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), med: +[...L].sort((a, z) => a - z)[Math.floor(L.length / 2)].toFixed(1), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : null;
    const out = {}; for (const t of Object.keys(G)) { out[t] = {}; for (const k of K) out[t][k] = Object.fromEntries(Object.keys(H).map(h => [h, sum(G[t][k][h])])); out[t].hit10 = HIT[t][1] ? Math.round(HIT[t][0] / HIT[t][1] * 100) + '% (' + HIT[t][1] + ')' : null; }
    return { t: Date.now(), stocks: list.length, note: 'big ≥100 tỷ/phiên, mid 20–100 tỷ, small <20 tỷ. pre3 = xu hướng tăng, giá cách đỉnh 60 phiên ≤3% (chưa chạm); pre3_vcp = thêm nền co hẹp + KL cạn; pre3_tight = 10 phiên gần nhất biên độ <6% + KL cạn; brk = phiên đóng cửa vượt đỉnh KL ≥1,5×; brk_far = đóng cửa đã cao hơn đỉnh >4%. hit10 = tỉ lệ mã "sắp vượt" vượt thật trong 10 phiên.', groups: out };
  });
}

/* ---------- Nghiên cứu: mẫu xu hướng Minervini, nền VCP, phiên phân phối VN-Index ---------- */
async function trendStudy(top = 150) {
  return cached('ttstudy:' + top, 6 * 3600e3, async () => {
    const b = await getBoard(), ib = (await history('VNINDEX', '1D', 2000)).bars;
    const ic = new Map(ib.map((x, i) => [dayKey(x.t), i])), IC = ib.map(x => x.c);
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const H = { m1: 21, m3: 63 }, K = ['base', 'tt8', 'tt7', 'tt6', 'tt4_5', 'tt0_3', 'vcp', 'vcp_tt6', 'tt8_rs_off'];
    const G = Object.fromEntries(K.map(k => [k, Object.fromEntries(Object.keys(H).map(h => [h, []]))]));
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 2000)).bars; } catch { return; }
      const C = bars.map(x => x.c), V = bars.map(x => x.v), L = bars.length;
      const pc = [0], pv = [0]; for (let i = 0; i < L; i++) { pc.push(pc[i] + C[i]); pv.push(pv[i] + V[i]); }
      const ma = (k, i) => i - k + 1 < 0 ? null : (pc[i + 1] - pc[i - k + 1]) / k, av = (a, z) => z > a ? (pv[z] - pv[a]) / (z - a) : 0;
      const last = {};
      const add = (k, i) => { if (last[k] != null && i - last[k] < 10) return; last[k] = i; for (const [h, n] of Object.entries(H)) if (i + n < L) G[k][h].push((C[i + n] / C[i] - 1) * 100); };
      for (let i = 260; i < L - 21; i++) {
        const p = C[i], m50 = ma(50, i), m150 = ma(150, i), m200 = ma(200, i), m200p = ma(200, i - 20);
        let hi = -1e9, lo = 1e9; for (let k = i - 250; k <= i; k++) { if (bars[k].h > hi) hi = bars[k].h; if (bars[k].l < lo) lo = bars[k].l; }
        const j = ic.get(dayKey(bars[i].t)); let rs = null;
        if (j != null && j >= 20) rs = (p / C[i - 20] - 1) * 100 - (IC[j] / IC[j - 20] - 1) * 100;
        const c7 = [p > m150 && p > m200, m150 > m200, m200 > m200p, m50 > m150 && m50 > m200, p > m50, p >= lo * 1.3, p >= hi * 0.75].filter(Boolean).length;
        const pass = c7 + (rs != null && rs > 0 ? 1 : 0);
        if (i % 10 === 0) add('base', i);
        if (pass === 8) add('tt8', i); else if (pass === 7) add('tt7', i); else if (pass === 6) add('tt6', i); else if (pass >= 4) add('tt4_5', i); else add('tt0_3', i);
        if (c7 === 7 && !(rs > 0)) add('tt8_rs_off', i);
        const rng = (a, z) => { let h = -1e9, l = 1e9; for (let k = a; k <= z; k++) { if (bars[k].h > h) h = bars[k].h; if (bars[k].l < l) l = bars[k].l; } return l > 0 ? (h / l - 1) * 100 : 99; };
        const r1 = rng(i - 29, i - 20), r2 = rng(i - 19, i - 10), r3 = rng(i - 9, i);
        const vcp = r1 > r2 && r2 > r3 && r3 < 8 && av(i - 9, i + 1) < av(i - 59, i - 9) * 0.85 && p > m50;
        if (vcp) { add('vcp', i); if (pass >= 6) add('vcp_tt6', i); }
      }
    });
    const sum = L => L.length >= 5 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), med: +[...L].sort((a, z) => a - z)[Math.floor(L.length / 2)].toFixed(1), win: Math.round(L.filter(x => x > 0).length / L.length * 100), p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : null;
    const out = {}; for (const k of K) out[k] = Object.fromEntries(Object.keys(H).map(h => [h, sum(G[k][h])]));
    // Phiên phân phối VN-Index (O'Neil): số phiên giảm ≥ 0,5% kèm khối lượng tăng trong 25 phiên → VN-Index 10 / 21 phiên sau
    const D = { '0-2': { d10: [], m1: [] }, '3-4': { d10: [], m1: [] }, '5-6': { d10: [], m1: [] }, '7+': { d10: [], m1: [] } };
    let lastD = {};
    for (let i = 30; i < ib.length - 10; i++) {
      const n = TA.distDays(ib.slice(0, i + 1), 25), k = n <= 2 ? '0-2' : n <= 4 ? '3-4' : n <= 6 ? '5-6' : '7+';
      if (lastD[k] != null && i - lastD[k] < 5) continue; lastD[k] = i;
      D[k].d10.push((IC[i + 10] / IC[i] - 1) * 100); if (i + 21 < ib.length) D[k].m1.push((IC[i + 21] / IC[i] - 1) * 100);
    }
    const idxDist = Object.fromEntries(Object.entries(D).map(([k, v]) => [k, { d10: sum(v.d10), m1: sum(v.m1) }]));
    return { t: Date.now(), stocks: list.length, idxBars: ib.length, idxVol: ib.slice(-30).filter(x => x.v > 0).length, note: 'tt8 = đạt đủ 8/8 tiêu chí (RS so VN-Index 20 phiên); tt8_rs_off = đạt 7 tiêu chí giá nhưng yếu hơn VN-Index. Mua giá đóng cửa, mỗi nhóm trên một mã cách nhau ≥ 10 phiên. Phiên phân phối: mẫu cách nhau ≥ 5 phiên.', groups: out, idxDist };
  });
}

/* ---------- Nghiên cứu: bắt đáy giữ dài hạn (1, 3, 6 tháng) ---------- */
async function dipLongStudy(top = 150) {
  return cached('diplong:' + top, 6 * 3600e3, async () => {
    const b = await getBoard(), ib = (await history('VNINDEX', '1D', 2000)).bars, reg = TA.regimeSeries(ib);   // ~5,5 năm, có cả đợt giảm 2022
    const regByDay = new Map(ib.map((x, i) => [dayKey(x.t), reg[i] == null ? null : TA.regIdx(reg[i])]));
    const idxDD = new Map(ib.map((x, i) => { const hi = Math.max(...ib.slice(Math.max(0, i - 250), i + 1).map(z => z.h)); return [dayKey(x.t), (x.c / hi - 1) * 100]; }));
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const H = { m1: 21, m3: 63, m6: 126 };
    const K = ['base', 'crash_all', 'crash_rsi30', 'crash_dd30', 'crash_dd30_above_ma200', 'crash_dd50', 'idx_dd20_all', 'idx_dd20_rsi30', 'idx_dd20_big'];
    const G = Object.fromEntries(K.map(k => [k, Object.fromEntries(Object.keys(H).map(h => [h, []]))]));
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 2000)).bars; } catch { return; }
      const C = bars.map(x => x.c), R = TA.rsi(C), M200 = TA.sma(C, 200), big = (LIQ.get(s.s) || s.val || 0) >= 100e9;
      let lastAdd = {};   // tránh đếm trùng: mỗi nhóm cách nhau ≥ 10 phiên trên cùng một mã
      for (let i = 250; i < bars.length - 21; i++) {
        const d = dayKey(bars[i].t), rg = regByDay.get(d), idd = idxDD.get(d); if (rg == null) continue;
        const hi = Math.max(...bars.slice(i - 250, i + 1).map(x => x.h)), dd = (C[i] / hi - 1) * 100;
        const add = k => { if (lastAdd[k] != null && i - lastAdd[k] < 10) return; lastAdd[k] = i; for (const [h, n] of Object.entries(H)) if (i + n < bars.length) G[k][h].push((C[i + n] / C[i] - 1) * 100); };
        if (i % 10 === 0) add('base');
        if (rg === 0) {
          add('crash_all');
          if (R[i] != null && R[i] < 30) add('crash_rsi30');
          if (dd <= -30) { add('crash_dd30'); if (M200[i] != null && C[i] > M200[i] * 0.9) add('crash_dd30_above_ma200'); }
          if (dd <= -50) add('crash_dd50');
        }
        if (idd != null && idd <= -20) { add('idx_dd20_all'); if (R[i] != null && R[i] < 30) add('idx_dd20_rsi30'); if (big) add('idx_dd20_big'); }
      }
    });
    const sum = L => L.length >= 5 ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), med: +[...L].sort((a, z) => a - z)[Math.floor(L.length / 2)].toFixed(1), win: Math.round(L.filter(x => x > 0).length / L.length * 100),
      p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : (L.length ? { n: L.length } : null);
    const out = {}; for (const k of K) out[k] = Object.fromEntries(Object.keys(H).map(h => [h, sum(G[k][h])]));
    const span = ib.length ? `${dayKey(ib[0].t)} → ${dayKey(ib[ib.length - 1].t)}` : '';
    return { t: Date.now(), stocks: list.length, span, note: 'Mua giá đóng cửa, giữ 1 tháng (21 phiên) / 3 tháng (63) / 6 tháng (126). Mỗi mã mỗi nhóm cách nhau ≥ 10 phiên. dd: giảm từ đỉnh 52 tuần của mã; idx_dd20: VN-Index đã giảm ≥ 20% từ đỉnh 52 tuần; big: thanh khoản ≥ 100 tỷ.', groups: out };
  });
}

/* ---------- Nghiên cứu: mua khi thị trường giảm mạnh ("bắt đáy") có hiệu quả không, mua mã nào ---------- */
async function dipStudy(top = 150) {
  return cached('dipstudy:' + top, 6 * 3600e3, async () => {
    const b = await getBoard(), ib = await indexBars(), reg = TA.regimeSeries(ib);
    const regByDay = new Map(ib.map((x, i) => [dayKey(x.t), reg[i] == null ? null : TA.regIdx(reg[i])]));
    const list = b.stocks.filter(s => /^[A-Z0-9]{3}$/.test(s.s)).sort((x, y) => rankVal(y) - rankVal(x)).slice(0, top);
    const K = ['base', 'crash_all', 'crash_rsi30', 'crash_uptrend_rsi35', 'crash_rs_strong', 'normal_uptrend_rsi35'];
    const G = Object.fromEntries(K.map(k => [k, { r5: [], r10: [] }]));
    await pool(list, 6, async s => {
      let bars; try { bars = (await history(s.s, '1D', 760)).bars; } catch { return; }
      const C = bars.map(x => x.c), R = TA.rsi(C), M200 = TA.sma(C, 200);
      for (let i = 200; i < bars.length - 10; i += 1) {
        const rg = regByDay.get(dayKey(bars[i].t)); if (rg == null) continue;
        const r5 = (C[i + 5] / C[i] - 1) * 100, r10 = (C[i + 10] / C[i] - 1) * 100;
        const add = k => { G[k].r5.push(r5); G[k].r10.push(r10); };
        if (i % 5 === 0) add('base');                                      // mẫu nền: mọi ngày (lấy thưa cho nhẹ)
        const up = M200[i] != null && C[i] > M200[i], rs20 = i >= 20 ? (C[i] / C[i - 20] - 1) : null;
        if (rg === 0) {
          add('crash_all');
          if (R[i] != null && R[i] < 30) add('crash_rsi30');
          if (up && R[i] != null && R[i] < 35) add('crash_uptrend_rsi35');
          if (rs20 != null && rs20 > 0) add('crash_rs_strong');           // vẫn tăng trong 20 phiên dù thị trường giảm mạnh
        } else if (rg >= 2 && up && R[i] != null && R[i] < 35) add('normal_uptrend_rsi35');
      }
    });
    const sum = L => L.length ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100),
      p10: +[...L].sort((a, z) => a - z)[Math.floor(L.length * 0.1)].toFixed(1) } : null;
    const out = {}; for (const k of K) out[k] = { r5: sum(G[k].r5), r10: sum(G[k].r10) };
    const days = [...regByDay.values()].filter(x => x === 0).length;
    return { t: Date.now(), stocks: list.length, crashDays: days, note: 'Giá đóng cửa ngày tín hiệu, giữ 5/10 phiên. base: mọi ngày; crash_*: ngày VN-Index ở trạng thái Giảm mạnh; uptrend: giá trên MA200; p10: 10% kết quả tệ nhất từ mức này trở xuống.', groups: out };
  });
}
async function ratiosRaw(sym) {
  // dò các dải mã chỉ tiêu của VNDirect (API bắt buộc lọc theo itemCode)
  const ranges = [[51001, 51060], [52001, 52030], [53001, 53030], [54001, 54030], [55001, 55020], [56001, 56020], [57001, 57070]];
  const codes = ranges.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)), out = [];
  for (let i = 0; i < codes.length; i += 40) {
    try {
      const j = await getJSON(`https://api-finfo.vndirect.com.vn/v4/ratios/latest?filter=itemCode:${codes.slice(i, i + 40).join(',')}&where=code:${sym}&order=reportDate`);
      for (const d of (j.data || [])) out.push({ code: d.itemCode, name: d.itemName, value: d.value, date: d.reportDate, type: d.ratioType });
    } catch (e) { out.push({ err: e.message, from: codes[i] }); }
  }
  return out;
}

/* ---------- phân loại cổ phiếu: nên mua / chờ / theo dõi / tránh ---------- */
const CATS = [
  { k: 'buy', t: 'Đủ điều kiện mua', d: 'Xu hướng tăng, tín hiệu tích cực, mạnh hơn thị trường, ngành đang dẫn dắt/mạnh lên/trung tính, giá đang ở vùng mua hoặc vừa vượt đỉnh kèm khối lượng lớn.' },
  { k: 'diplong', t: 'Bắt đáy tích luỹ dài hạn (3–6 tháng)', d: 'Chỉ xuất hiện khi VN-Index giảm mạnh: mã thanh khoản lớn đã giảm ≥ 30% từ đỉnh nhưng xu hướng dài hạn chưa gãy (giá quanh MA200), doanh nghiệp không xấu đi. Nghiên cứu 150 mã 2021–2026: 3 tháng TB +12,6% (75% có lãi), 6 tháng +20%; rủi ro: 10% số lần lỗ ≥ 27%. Mua chia 3 lần trong 4–6 tuần, không dùng margin.' },
  { k: 'dip', t: 'Bắt đáy có kỷ luật', d: 'Chỉ xuất hiện khi VN-Index giảm mạnh: mã thanh khoản lớn bị bán quá đà (RSI < 30). Nghiên cứu 150 mã: giữ 10 phiên lãi TB khoảng +4%, 74% số lần có lãi. Mua tỷ trọng nhỏ, cắt lỗ 7%, chốt khi hồi 4–6% hoặc sau 10 phiên.' },
  { k: 'wait', t: 'Chờ điểm mua', d: 'Mã khoẻ nhưng giá đã chạy xa vùng mua hoặc đang quá mua: chờ điều chỉnh về vùng mua.' },
  { k: 'watch', t: 'Theo dõi, sắp có tín hiệu', d: 'Đang tích luỹ sát kháng cự hoặc vừa có tín hiệu đảo chiều sớm: mua khi vượt điểm xác nhận.' },
  { k: 'avoid', t: 'Chưa nên mua', d: 'Xu hướng giảm hoặc tín hiệu kỹ thuật tiêu cực.' },
];
async function classify() {
  return cached('classify', inSession() ? 150e3 : 30 * 60e3, async () => {
    const b = await getBoard(), ctx = await evalCtx();
    await news().catch(() => null);
    await Promise.race([macroNews().catch(() => null), new Promise(r => setTimeout(r, 8000))]);   // để gắn tác động tin vĩ mô cho từng mã
    let secs = null; try { secs = await sectors(); } catch {}
    const sm = cache.get('sectors');
    const quadOf = sym => { if (!sm || !secs) return null; const nm = sm.v.names[sm.v.bySym[sym]]; const x = secs.sectors.find(z => z.name === nm); return x ? { name: nm, quad: x.quad, label: x.quadLabel } : { name: nm || '', quad: null, label: '' }; };
    const list = b.stocks.slice().sort((x, y) => rankVal(y) - rankVal(x)).slice(0, 400);
    const rows = await pool(list, 6, async s => {
      try {
        const bars = mergeLive((await history(s.s, '1D', 420)).bars, s);
        if ((LIQ.get(s.s) || 0) < 3e9) return null;                 // chỉ xét mã GT trung bình 20 phiên ≥ 3 tỷ
        const pl = TA.plan(bars, s.ex), a = TA.analyze(bars); if (!pl || !a) return { skip: 1 };
        const sc = TA.stockScoreSeries(bars), sb = TA.sbIdx(sc[sc.length - 1] ?? 0);
        const rs20 = a.chg20 != null && ctx.idx20 != null ? a.chg20 - ctx.idx20 : null;
        let exp5 = null; if (ctx.bt && ctx.mreg != null) { const g = ctx.bt.grid[ctx.mreg][sb][1]; if (g.n >= 100) exp5 = g.avg; }
        const q = quadOf(s.s) || {}, p = pl.price, at = pl.atr;
        // Nền chặt: 10 phiên gần nhất dao động < 6% và khối lượng cạn (kiểm chứng 150 mã: vào sớm từ nền chặt lỗ ở ca xấu nhỏ hơn hẳn)
        const tight = (() => { const n = bars.length; if (n < 60) return false; let h = -1e9, l = 1e9; for (let k = n - 10; k < n; k++) { h = Math.max(h, bars[k].h); l = Math.min(l, bars[k].l); }
          const v10 = bars.slice(-10).reduce((x, y) => x + y.v, 0) / 10, v50 = bars.slice(-60, -10).reduce((x, y) => x + y.v, 0) / 50; return l > 0 && (h / l - 1) * 100 < 6 && v10 < v50 * 0.85; })();
        const sig = k => a.signals.some(x => x.k === k);
        const inZone = pl.pull && p <= pl.pull.hi + 0.5 * at && p >= pl.pull.lo - 0.3 * at;
        const breakout = sig('breakout') && a.volRatio != null && a.volRatio >= 1.5;
        let cat, why;
        const dipOk = ctx.mreg === 0 && pl.rsi != null && pl.rsi < 30 && (LIQ.get(s.s) || 0) >= 20e9 && p >= 5;
        if (dipOk) { cat = 'dip'; why = `Thị trường giảm mạnh, mã bị bán quá đà (RSI ${pl.rsi.toFixed(0)}): bắt đáy tỷ trọng nhỏ, cắt lỗ ${(p * 0.93).toFixed(2)}, mục tiêu hồi ${(p * 1.05).toFixed(2)} trong ~10 phiên`; }
        else if (pl.trend === 'down' || sb === 0) { cat = 'avoid'; why = pl.trend === 'down' ? 'Giá dưới MA20 và MA50, xu hướng giảm' : 'Tín hiệu kỹ thuật tiêu cực'; }
        const candidate = !cat && pl.trend === 'up' && sb >= 1;
        const nearBrk = pl.brk && pl.brk.dist <= 3 && sb >= 1 && p > pl.ma20, early = (sig('macdUp') || sig('golden')) && rs20 > -5;
        if (!cat && !candidate && !nearBrk && !early) return { skip: 1 };
        if (cat !== 'avoid' || ctx.mreg === 0) await ratios(s.s).catch(() => null);
        const nsc = await stockNewsScore(s.s, cat !== 'avoid');
        const ss = scoreFor(s.s, bars, pl, a, ctx, q.quad, nsc);
        const ra = (cache.get('r:' + s.s) || {}).v;
        const qa = qualityFor(s.s, bars, pl, s, rs20);
        const chk = buyChecks({ pl, a, sb, rs20, quad: q.quad, ss, nsc, ra, mr: ctx.mreg, q: qa, mdist: ctx.mdist, fnet: fnetOf(s), tight, liq: LIQ.get(s.s) || 0 });
        const ld = longDip(bars, ra, s.s, ctx.mreg, nsc);
        if (ld && cat !== 'buy') { cat = 'diplong'; why = `Giảm ${Math.abs(ld.dd).toFixed(0)}% từ đỉnh, giá vẫn quanh MA200 ${ld.ma200.toFixed(2)}${ra && ra.roe != null ? `, ROE ${(ra.roe * 100).toFixed(0)}%` : ''}: tích luỹ dần, giữ 3–6 tháng${qa && qa.acc.strong ? '. ✓ Có dấu hiệu gom đã kiểm chứng (khối lượng chặn đà giảm): ưu tiên, nhưng ngắn hạn có thể còn giảm, mua chia lần' : ''}`; }
        if (nsc.severe || (cat === 'dip' && nsc.label === 'Tiêu cực')) { cat = 'avoid'; why = nsc.severe ? `Tin rất xấu: “${nsc.severe.title.slice(0, 80)}”` : 'Tin tiêu cực gần đây: không bắt đáy'; }
        else if (cat === 'dip' || cat === 'diplong') { /* giữ nhóm bắt đáy */ }
        else if (!cat && chk.all) { cat = 'buy'; why = chk.breakout ? `Vượt đỉnh 20 phiên, khối lượng ×${a.volRatio.toFixed(1)}` : `Nền chặt sát đỉnh ${pl.brk.entry.toFixed(2)} (còn ${((pl.brk.entry / p - 1) * 100).toFixed(1)}%): mua sớm, cắt lỗ ${pl.brk.stop.toFixed(2)}`; why += ` · đạt đủ ${chk.list.filter(x => !x.soft).length} điều kiện`; }
        else if (!cat && chk.onlyChase) { cat = 'wait'; why = `Chờ xác nhận, không mua đuổi: ${qa.chase.why.join(', ')}. Mua chia phần theo kế hoạch`; }
        else if (!cat && candidate && !chk.hardMiss.length && chk.miss.length <= 4) { cat = 'wait'; why = 'Còn thiếu: ' + chk.miss.map(x => x.t.split(' (')[0].toLowerCase()).join('; '); }
        else if (!cat && candidate && chk.hardMiss.some(x => x.k === 'thin')) { cat = 'watch'; why = qa.ceilRun >= 2 ? `Tăng trần ${qa.ceilRun} phiên liên tiếp: chỉ theo dõi, không đuổi` : 'Mã nhỏ/thanh khoản thấp: chỉ theo dõi'; }
        else if (!cat && candidate && chk.hardMiss.some(x => x.k === 'news')) { cat = 'avoid'; why = `Tin tiêu cực gần đây${nsc.flags[0] ? ': “' + nsc.flags[0].title.slice(0, 70) + '”' : ''}`; }
        else if (!cat && (nearBrk || early)) { cat = 'watch'; why = nearBrk ? `Cách điểm vượt ${pl.brk.entry.toFixed(2)} chỉ ${pl.brk.dist.toFixed(1)}%` : sig('golden') ? 'MA20 vừa cắt lên MA50' : 'MACD vừa cắt lên'; if (chk.miss.length) why += ` · còn thiếu ${chk.miss.length} điều kiện`; }
        else if (!cat) return { skip: 1 };
        const pick = a.score + (rs20 != null ? Math.max(-3, Math.min(3, rs20 / 4)) : 0) + (exp5 != null ? exp5 * 2 : 0) + (q.quad === 'lead' ? 1 : q.quad === 'improve' ? 0.5 : q.quad === 'lag' ? -1 : 0) + (qa && qa.vcp ? 1 : 0) + (pl.trend !== 'down' && (!pl.brk || (pl.brk.entry / pl.price - 1) * 100 <= 5) ? 0.5 : 0);   // gần đỉnh: kiểm chứng 200 mã, cách đỉnh 60 phiên ≤5% 1 tháng +1,1–1,6% vs cách >10% +0,2%   // nền VCP: đã kiểm chứng 150 mã (3 tháng TB +5,2%, 56% vs nền +2,4%, 48%)
        return { s: s.s, ex: s.ex, n: s.n, sec: q.name || '', quad: q.quad, quadLabel: q.label || '', last: p, ref: s.ref, ceil: s.ceil, floor: s.floor, pct: s.pct, val: s.val,
          chg20: a.chg20, rs20, rsi: pl.rsi, verdict: a.verdict, score: a.score, exp5, cat, why, pick, trend: pl.trendLabel,
          sscore: ss.total, stier: ss.tier, stone: ss.tone, cmf: ss.cmf, wk: ss.wk && ss.wk.label, win: ss.sim && ss.sim.win,
          ok: chk.list.filter(x => !x.soft && x.ok).length, total: chk.list.filter(x => !x.soft).length,
          news: nsc.n ? { label: nsc.label, severe: !!nsc.severe, flag: nsc.flags[0] && nsc.flags[0].title } : null,
          pull: pl.pull && { lo: pl.pull.lo, hi: pl.pull.hi, stop: pl.pull.stop, t1: pl.pull.t1, rr: pl.pull.rr }, brk: pl.brk && { entry: pl.brk.entry, stop: pl.brk.stop, t1: pl.brk.t1, vol: Math.round(pl.brk.vol || 0), dist: +((pl.brk.entry / pl.price - 1) * 100).toFixed(2) }, vcp: !!(qa && qa.vcp), tight,
          // Tổ hợp đa yếu tố (nghiên cứu 16/12, 200 mã): dòng tiền vào đột biến + ngành đang/mới chạy + mạnh hơn VN-Index + xu hướng tăng
          run3: (() => { const sr = q.rs5 != null && q.rs5 >= 2, st2 = q.rs5 != null && q.rs20 != null && q.rs20 < 0 && q.rs5 >= 1, rng = s.high - s.low, pos = rng > 0 ? (s.last - s.low) / rng : 0.5;
            const mm = vnMin(), vr = boardIsToday(s, bars[bars.length - 2]) && mm >= 540 && mm < 890 ? TA.paceOf(s.val, LIQ.get(s.s) || 0, mm) : a.volRatio;   // trong phiên & nghỉ trưa: quy khối lượng ra cả ngày
            if (vr >= 2 && s.pct > 0) R3N.flow++; if (vr >= 2 && s.pct > 0 && (sr || st2)) R3N.flowSec++;
            const flow = vr != null && vr >= 2 && s.pct > 0 && pos >= 0.7;
            if (flow && (sr || st2) && rs20 > 0 && pl.trend === 'up') return { k: 'flow', sec: sr ? 'đang chạy' : 'mới mạnh lên', vr: +vr.toFixed(1), mkt: ctx.mreg != null && ctx.mreg >= 2 };
            if (qa && qa.acc.strong && st2) return { k: 'gom', sec: 'mới mạnh lên', mkt: ctx.mreg != null && ctx.mreg >= 2 };
            return null; })(),
          liq: LIQ.get(s.s) || 0, dist: !!(qa && qa.distStrong), mac: (() => { const m = macroFor(s.s, q.name); return m && m.lines.length ? { sc: m.score, t: m.lines.map(x => (x.e > 0 ? '▲ ' : '▼ ') + x.topic).join(', ') } : null; })(), accOk: !!(qa && qa.acc.strong), tt: qa ? qa.tt.pass + '/' + qa.tt.total : null, flags: qa ? qa.flags.map(f => f.t) : [], vcp: qa && qa.vcp, chase: qa ? qa.chase.on : false, small: qa && (qa.small || qa.ceilRun >= 2),
          stages: cat === 'diplong' ? longDipStages(p, ld) : cat === 'dip' ? dipStages(p) : stagePlan(pl, qa, s, q.quad, ctx.mreg, s.s), spk: spikeShort(qa && qa.spike) };
      } catch { return null; }
    });
    const scanned = rows.filter(Boolean).length, ok = rows.filter(r => r && !r.skip);
    const groups = CATS.map(c => ({ ...c, rows: ok.filter(r => r.cat === c.k).sort((x, y) => c.k === 'avoid' ? x.sscore - y.sscore : c.k === 'diplong' ? ((y.accOk ? 1 : 0) - (x.accOk ? 1 : 0)) || (y.sscore - x.sscore) : (y.sscore - x.sscore) || (y.pick - x.pick)) }));
    const mr = ctx.mreg;
    const dnote = ctx.mdist != null && ctx.mdist >= 7 ? ` VN-Index có ${ctx.mdist} phiên bị bán phân phối trong 5 tuần: lịch sử ~5 năm cho thấy từ 7 phiên trở lên VN-Index 1 tháng sau thường giảm (mẫu còn nhỏ), hạn chế mua mới.` : '';
    const note = (mr == null ? '' : mr <= 1 ? `VN-Index đang ở trạng thái ${TA.REG[mr]}: nếu mua chỉ nên mua thăm dò từng phần, tỷ trọng nhỏ, luôn đặt cắt lỗ.` : mr === 2 ? 'VN-Index đang đi ngang: ưu tiên mã mạnh hơn thị trường, giữ tỷ trọng vừa phải.' : `VN-Index đang ở trạng thái ${TA.REG[mr]}: bối cảnh thuận lợi cho mua theo xu hướng.`) + dnote;
    // "Sắp vượt đỉnh": mã đủ thanh khoản (≥ 20 tỷ), xu hướng tăng, giá còn cách điểm vượt đỉnh 0–3% → chuẩn bị TRƯỚC khi giá chạy
    // Chỉ lấy mã có nền chặt hoặc VCP: kiểm chứng 150 mã cho thấy chỉ "sát đỉnh" thôi không có lợi thế (≈ mua ngẫu nhiên)
    const pre = ok.filter(r => r.brk && !r.small && r.cat !== 'avoid' && r.cat !== 'dip' && (r.liq || 0) >= 20e9 && r.brk.dist > 0 && r.brk.dist <= 3 && /Tăng/.test(r.trend || '') && (r.tight || r.vcp) && !r.dist)   // không lấy mã đang có dấu hiệu xả (09/12: VC3 vừa ở Sắp vượt đỉnh vừa ở danh sách Xả)
      .sort((x, y) => ((y.vcp ? 1 : 0) + (y.tight ? 1 : 0) - (x.vcp ? 1 : 0) - (x.tight ? 1 : 0)) || (x.brk.dist - y.brk.dist)).slice(0, 12)
      .map(r => ({ s: r.s, sec: r.sec, last: r.last, pct: r.pct, sscore: r.sscore, vcp: r.vcp, tight: r.tight, cat: r.cat, entry: r.brk.entry, stop: r.brk.stop, t1: r.brk.t1, vol: r.brk.vol, dist: r.brk.dist, mac: r.mac }));
    const r3n = { ...R3N }; R3N.flow = 0; R3N.flowSec = 0;
    const run3 = ok.filter(r => r.run3 && !r.small && (r.liq || 0) >= 10e9 && !r.dist).sort((x, y) => (y.run3.k === 'gom') - (x.run3.k === 'gom') || y.sscore - x.sscore).slice(0, 12)
      .map(r => ({ s: r.s, sec: r.sec, last: r.last, pct: r.pct, sscore: r.sscore, cat: r.cat, ...r.run3, stop: r.brk ? r.brk.stop : null }));
    return { t: Date.now(), scanned, market: mr == null ? null : TA.REG[mr], marketIdx: mr, mdist: ctx.mdist, note, groups, pre, run3, r3n };
  });
}

/* ---------- báo cáo đánh giá toàn diện danh mục ---------- */
async function portfolioReport(raw) {
  await getBoard();
  const hold = (Array.isArray(raw) ? raw : []).slice(0, 30).map(h => ({ s: cleanSym(h.s), q: +h.q || 0, p: +h.p || 0, d: String(h.d || '').slice(0, 10) }))
    .filter(h => h.s && h.q > 0 && h.p > 0 && lastBoard.stocks.some(x => x.s === h.s));
  if (!hold.length) return { empty: true };
  const [mk, br, sc] = await Promise.all([market().catch(() => null), breadth().catch(() => null), sectors().catch(() => null)]);
  if (!cache.get('classify')) classify().catch(() => {});
  const items = await pool(hold, 4, h => tradePlan(h.s, h.p, h.d).then(tp => ({ h, tp })).catch(e => ({ h, err: e.message })));
  const ok = items.filter(x => x.tp);
  let value = 0, cost = 0, day = 0;
  for (const x of ok) {
    const s = lastBoard.stocks.find(z => z.s === x.h.s), px = x.tp.plan.price;
    x.price = px; x.value = x.h.q * px * 1000; x.cost = x.h.q * x.h.p * 1000;
    x.day = s && s.last ? x.h.q * (s.last - s.ref) * 1000 : 0;
    x.risk = x.tp.hold ? x.h.q * Math.max(0, px - x.tp.hold.stop) * 1000 : 0;
    value += x.value; cost += x.cost; day += x.day;
  }
  for (const x of ok) x.w = value ? x.value / value : 0;
  const wsum = f => ok.reduce((a, x) => a + x.w * (f(x) ?? 0), 0);
  const wScore = wsum(x => x.tp.score ? x.tp.score.total : 50);
  const wBeta = wsum(x => x.tp.beta ?? 1);
  const risk = ok.reduce((a, x) => a + x.risk, 0);
  const trendMix = { up: 0, side: 0, down: 0 }; for (const x of ok) trendMix[x.tp.plan.trend] += x.w;
  const top = ok.slice().sort((a, b) => b.w - a.w)[0];
  const hhi = ok.reduce((a, x) => a + x.w * x.w, 0);
  // ngành
  const secMap = new Map();
  for (const x of ok) {
    const k = x.tp.sector || 'Khác';
    if (!secMap.has(k)) { const info = sc && sc.sectors.find(z => z.name === k); secMap.set(k, { name: k, w: 0, syms: [], info: info ? { quad: info.quad, quadLabel: info.quadLabel, rs20: info.rs20, rs5: info.rs5, flow: info.flow, above20: info.above20, pct: info.pct } : null, sc: 0 }); }
    const g = secMap.get(k); g.w += x.w; g.syms.push(x.h.s); g.sc += x.w * (x.tp.score ? x.tp.score.total : 50);
  }
  const secs = [...secMap.values()].map(g => ({ ...g, score: g.w ? g.sc / g.w : null })).sort((a, b) => b.w - a.w);
  // nhận định
  const ins = [], add = (tone, text) => ins.push({ tone, text });
  if (mk && mk.regime != null) {
    const g5 = mk.byReg[mk.regime][2];
    add(mk.regime >= 3 ? 1 : mk.regime <= 1 ? -1 : 0, `Thị trường: VN-Index ${mk.label.toLowerCase()} (điểm ${mk.score > 0 ? '+' : ''}${mk.score}/${mk.max}).${g5.n ? ` Lịch sử từ ${mk.since}: sau trạng thái này VN-Index tăng sau 5 phiên ${g5.up.toFixed(0)}% số lần, trung bình ${sp(g5.avg)}.` : ''}`);
  }
  const mood = await newsMood().catch(() => null);
  if (mood && mood.n) add(mood.label === 'Lạc quan' ? 1 : mood.label === 'Bi quan' ? -1 : 0, `Tâm lý tin tức 2 ngày qua: ${mood.label.toLowerCase()} (${mood.pos} tin tích cực, ${mood.neg} tin tiêu cực / ${mood.n} tin).`);
  for (const x of ok) { const nz = x.tp.news; if (nz && nz.severe) add(-1, `${x.h.s} có tin rất xấu: “${nz.severe.title}”.`); else if (nz && nz.label === 'Tiêu cực' && nz.flags[0]) add(-1, `${x.h.s} có tin tiêu cực: “${nz.flags[0].title}”.`); }
  if (br && br.n) add(br.above20 >= 55 ? 1 : br.above20 <= 35 ? -1 : 0, `Độ rộng: ${br.above20.toFixed(0)}% cổ phiếu lớn trên MA20, ${br.above50.toFixed(0)}% trên MA50${br.above20 <= 35 ? ': đa số cổ phiếu đang yếu' : br.above20 >= 55 ? ': xu hướng tăng lan toả' : ''}.`);
  if (trendMix.down > 0.5) add(-1, `${(trendMix.down * 100).toFixed(0)}% giá trị danh mục nằm ở các mã xu hướng giảm: danh mục đang ngược pha, cần hạ rủi ro.`);
  else if (trendMix.up > 0.5) add(1, `${(trendMix.up * 100).toFixed(0)}% giá trị danh mục nằm ở các mã xu hướng tăng.`);
  const riskPct = value ? risk / value * 100 : 0;
  add(riskPct > 12 ? -1 : riskPct > 7 ? 0 : 1, `Nếu tất cả các mã chạm điểm dừng, danh mục mất khoảng ${riskPct.toFixed(1)}% giá trị (${Math.round(risk).toLocaleString('vi-VN')} đ).${riskPct > 12 ? ' Mức rủi ro cao: nên bán bớt hoặc nâng điểm dừng.' : ''}`);
  if (top && top.w > 0.35) add(-1, `${top.h.s} chiếm ${(top.w * 100).toFixed(0)}% danh mục: quá tập trung vào một mã.`);
  const bigSec = secs[0]; if (bigSec && bigSec.w > 0.45 && secs.length > 0) add(-1, `Ngành ${bigSec.name} chiếm ${(bigSec.w * 100).toFixed(0)}% danh mục: rủi ro tập trung ngành.`);
  const lagW = secs.filter(g => g.info && g.info.quad === 'lag').reduce((a, g) => a + g.w, 0);
  if (lagW > 0.4) add(-1, `${(lagW * 100).toFixed(0)}% danh mục nằm ở ngành tụt hậu (${secs.filter(g => g.info && g.info.quad === 'lag').map(g => g.name).join(', ')}): nên xoay dần sang ngành đang dẫn dắt.`);
  if (wBeta > 1.2 && mk && mk.regime != null && mk.regime <= 1) add(-1, `Beta bình quân ${wBeta.toFixed(2)}: danh mục biến động mạnh hơn thị trường trong lúc thị trường đang giảm.`);
  // cơ hội thay thế: mã điểm cao trong ngành dẫn dắt / mạnh lên mà danh mục chưa có
  const held = new Set(ok.map(x => x.h.s)), cl = cache.get('classify');
  const alts = cl ? cl.v.groups.filter(g => g.k !== 'avoid').flatMap(g => g.rows.map(r => ({ ...r, group: g.t })))
    .filter(r => !held.has(r.s) && (r.quad === 'lead' || r.quad === 'improve') && r.sscore >= 58).sort((a, b) => b.sscore - a.sscore).slice(0, 8)
    .map(r => ({ s: r.s, sec: r.sec, quadLabel: r.quadLabel, sscore: r.sscore, group: r.group, why: r.why, pull: r.pull })) : [];
  const leadSecs = sc ? sc.sectors.filter(g => g.quad === 'lead').map(g => g.name) : [];
  const missingLead = leadSecs.filter(n => !secMap.has(n));
  if (missingLead.length) add(0, `Ngành đang dẫn dắt mà danh mục chưa có: ${missingLead.slice(0, 4).join(', ')}.`);
  // việc cần làm theo thứ tự ưu tiên
  const actions = ok.filter(x => x.tp.hold).map(x => ({ s: x.h.s, action: x.tp.hold.action, tone: x.tp.hold.tone, why: x.tp.hold.why[0], stop: x.tp.hold.stop, takeProfit: x.tp.hold.takeProfit, w: x.w, t2: x.tp.hold.t2 }))
    .sort((a, b) => a.tone - b.tone || b.w - a.w);
  // kết luận
  const neg = actions.filter(a => a.tone <= -1).reduce((a, x) => a + x.w, 0);
  let grade, gtone;
  if (wScore >= 65 && neg < 0.2 && riskPct <= 10) { grade = 'Danh mục khoẻ'; gtone = 1; }
  else if (wScore >= 50 && neg < 0.4) { grade = 'Danh mục trung bình, cần theo dõi'; gtone = 0; }
  else { grade = 'Danh mục yếu, nên hạ rủi ro'; gtone = -1; }
  const summary = `${grade}: Điểm Sóng bình quân ${wScore.toFixed(0)}/100, ${(neg * 100).toFixed(0)}% giá trị ở các mã nên giảm/bán, rủi ro tới điểm dừng ${riskPct.toFixed(1)}%.${mk && mk.regime != null ? ` Bối cảnh: VN-Index ${mk.label.toLowerCase()}.` : ''}`;
  return {
    t: Date.now(), grade, gtone, summary,
    totals: { value, cost, pl: value - cost, plPct: cost ? (value / cost - 1) * 100 : 0, day, wScore, wBeta, risk, riskPct, topSym: top && top.h.s, topW: top && top.w, hhi, trendMix, n: ok.length },
    mood, market: mk && { label: mk.label, regime: mk.regime, score: mk.score, max: mk.max, comp: mk.comp, chg5: mk.chg5, chg20: mk.chg20, rsi: mk.rsi, streak: mk.streak, outlook: mk.regime != null ? mk.byReg[mk.regime] : null, H: mk.H },
    breadth: br, sectors: secs, insights: ins, actions, alternatives: alts,
    items: items.map(x => x.tp ? { s: x.h.s, tp: x.tp, w: x.w, value: x.value, risk: x.risk } : { s: x.h.s, err: x.err }),
  };
}

/* ---------- chatbot "Hỏi Sóng" ---------- */
const f2 = x => x == null || !isFinite(x) ? '—' : (+x).toFixed(2);
const sp = x => x == null || !isFinite(x) ? '—' : (x > 0 ? '+' : '') + x.toFixed(2) + '%';
const ty = x => (x / 1e9).toLocaleString('vi-VN', { maximumFractionDigits: 1 }) + ' tỷ';
const STOP = new Set(['CO', 'NEN', 'MUA', 'BAN', 'KHONG', 'THE', 'NAO', 'HOM', 'NAY', 'VA', 'VOI', 'SO', 'SANH', 'GIA', 'MA', 'CP', 'TOI', 'EM', 'CHI', 'ANH', 'OK', 'AI', 'API', 'USD', 'VND', 'MACD', 'RSI', 'MA20', 'MA50', 'ATR', 'PE', 'PB', 'EPS', 'ROE', 'NN', 'TOP', 'VN', 'HNX', 'HOSE', 'UPCOM', 'VNINDEX', 'VN30', 'T', 'DI', 'LEN', 'XUONG', 'SAO', 'LAM', 'NHU', 'DAU', 'CHO', 'THI', 'LAI', 'NAM', 'TOT', 'XAU', 'NEN', 'MOT', 'HAI', 'BAO', 'LOI', 'CON', 'GIU', 'BAY', 'GIO', 'LUC', 'QUA', 'RAT', 'HAY', 'CUA', 'TAI', 'VAY', 'NHE', 'NHI', 'ROI', 'SAP', 'DEN', 'VAO', 'TRE', 'SOM', 'DAY', 'KIA', 'MAY', 'TUI', 'BEN', 'TIN', 'LON', 'NHO', 'MOI', 'CAO', 'DAN', 'HET', 'SAN', 'TOP', 'GAP', 'VUA', 'TAN', 'BAT', 'TAT']);
const fold = t => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');

function findSyms(q) {
  if (!lastBoard) return [];
  const have = new Set(lastBoard.stocks.map(x => x.s));
  const raw = fold(q).match(/[A-Za-z0-9]+/g) || [];
  const upper = raw.filter(w => w.length >= 3 && w.length <= 8 && w === w.toUpperCase() && have.has(w));
  const cand = upper.length ? upper : raw.map(w => w.toUpperCase()).filter(w => w.length === 3 && have.has(w) && !STOP.has(w));
  return [...new Set(cand)].slice(0, 4);
}

async function stockFacts(sym) {
  const s = lastBoard.stocks.find(x => x.s === sym);
  const [st, ra, nw, tp] = await Promise.all([stockStat(sym).catch(() => null), ratios(sym).catch(() => ({})), stockNews(sym).catch(() => []), tradePlan(sym).catch(() => null)]);
  const h = await history(sym, '1D', 420).catch(() => null);
  const a = h ? TA.analyze(mergeLive(h.bars, s)) : null;
  const sm = cache.get('sectors'), sec = sm ? sm.v.names[sm.v.bySym[sym]] : '';
  let secInfo = null;
  if (sec) { try { const sc = await sectors(); secInfo = sc.sectors.find(x => x.name === sec) || null; } catch {} }
  return { s, st, ra, a, nw: nw.slice(0, 5), sec, secInfo, tp };
}

function stockText({ s, st, ra, a }) {
  const L = [];
  const px = s.last || s.ref;
  const x0 = arguments[0];
  L.push(`**${s.s}** (${s.n || s.ex}, sàn ${s.ex}${x0.sec ? ', ngành ' + x0.sec : ''}) đang ở **${f2(px)}** nghìn đồng, ${s.last ? sp(s.pct) + ' so với tham chiếu' : 'chưa có giao dịch hôm nay'}. KL ${Math.round(s.vol).toLocaleString('vi-VN')} CP, GT ${ty(s.val)}.`);
  const fn = (s.fbv || 0) - (s.fsv || 0);
  if (s.fbv || s.fsv) L.push(`Khối ngoại hôm nay ${fn >= 0 ? 'mua ròng' : 'bán ròng'} ${ty(Math.abs(fn))}.`);
  if (a) {
    L.push(`**Kỹ thuật (nến ngày):** ${a.verdict} (điểm ${a.score > 0 ? '+' : ''}${a.score}). RSI ${f2(a.rsi)}, giá ${a.ma20 && px > a.ma20 ? 'trên' : 'dưới'} MA20 (${f2(a.ma20)}) và ${a.ma50 && px > a.ma50 ? 'trên' : 'dưới'} MA50 (${f2(a.ma50)}). 1 tuần ${sp(a.chg5)}, 1 tháng ${sp(a.chg20)}.`);
    if (a.signals.length) L.push('Tín hiệu: ' + a.signals.map(x => x.t).join('; ') + '.');
  }
  if (st) {
    L.push(`**So với thị trường:** VN-Index đang ở trạng thái **${st.marketLabel || '—'}**. ${st.rs20 != null ? `20 phiên qua mã ${st.rs20 >= 0 ? 'mạnh hơn' : 'yếu hơn'} VN-Index ${Math.abs(st.rs20).toFixed(1)} điểm %.` : ''} ${st.beta != null ? `Beta ${f2(st.beta)} (${st.beta > 1.2 ? 'biến động mạnh hơn thị trường' : st.beta < 0.8 ? 'ít biến động hơn thị trường' : 'biến động gần bằng thị trường'}), tương quan ${f2(st.corr)}.` : ''}`);
    if (st.marketRegime != null) {
      const g = st.byReg[st.marketRegime][1];
      if (g.n >= 20) L.push(`Lịch sử: những lần VN-Index ở trạng thái "${st.marketLabel}", ${s.s} tăng sau 5 phiên **${g.up.toFixed(0)}%** số lần, trung bình ${sp(g.avg)} (${g.n} lần).`);
    }
    if (st.combo && st.combo.h5.n >= 100) L.push(`Kiểm định ${st.combo.used} mã HOSE (${st.combo.from} → ${st.combo.to}): khi VN-Index "${st.marketLabel}" và mã ở nhóm "${st.stockLabel}", mua giữ 5 phiên lãi TB **${sp(st.combo.h5.avg)}**, thắng ${st.combo.h5.up.toFixed(0)}% (đối chứng mọi phiên: ${sp(st.combo.base5.avg)}).`);
    L.push(`**Đánh giá tham khảo:** ${st.action}.${st.stop ? ` Nếu mua, điểm cắt lỗ tham khảo quanh **${f2(st.stop)}** (${sp(st.stopPct)}, theo 2×ATR).` : ''}`);
  }
  const fu = [];
  if (ra.pe) fu.push(`P/E ${f2(ra.pe)}`); if (ra.pb) fu.push(`P/B ${f2(ra.pb)}`); if (ra.marketCap) fu.push(`vốn hoá ${ty(ra.marketCap)}`); if (ra.divYield) fu.push(`cổ tức ${(ra.divYield * 100).toFixed(1)}%`);
  if (fu.length) L.push('**Cơ bản:** ' + fu.join(', ') + '.');
  if (x0.tp && x0.tp.score) {
    const sc = x0.tp.score;
    L.push(`**Điểm Sóng: ${sc.total}/100 → ${sc.tier}.** ${sc.parts.map(p => `${p.k} ${p.v}/${p.max}`).join(' · ')}.${x0.tp.weekly ? ` Xu hướng tuần: ${x0.tp.weekly.label.toLowerCase()}.` : ''}${x0.tp.cmf != null ? ` Dòng tiền 20 phiên (CMF) ${x0.tp.cmf.toFixed(2)}.` : ''}`);
    if (x0.tp.simPull) L.push(`Lịch sử ${x0.s.s}: mua theo kiểu vùng mua hiện tại thì chạm mục tiêu trước cắt lỗ **${x0.tp.simPull.win.toFixed(0)}%** số lần, kỳ vọng ${sp(x0.tp.simPull.exp)}/lệnh (${x0.tp.simPull.n} lần, ${x0.tp.simPull.scope}).`);
  }
  if (x0.tp) {
    const pl = x0.tp.plan, f = v => v.toFixed(2);
    const k = [`**Kế hoạch giao dịch tham khảo** (xu hướng ${pl.trendLabel.toLowerCase()}; ${x0.tp.buyView.toLowerCase()}):`];
    if (x0.tp.checks) { const miss = x0.tp.checks.filter(c => !c.ok && !c.soft); k.push(`• Điều kiện mua: đạt ${x0.tp.checks.filter(c => c.ok && !c.soft).length}/${x0.tp.checks.filter(c => !c.soft).length}${miss.length ? '; còn thiếu: ' + miss.map(c => c.t.split(' (')[0].toLowerCase()).join(', ') : ''}.`); }
    if (pl.pull) k.push(`• Mua khi điều chỉnh về **${f(pl.pull.lo)}–${f(pl.pull.hi)}** (${pl.pull.ref}), cắt lỗ ${f(pl.pull.stop)}, mục tiêu ${f(pl.pull.t1)} / ${f(pl.pull.t2)} (lãi/rủi ro ${pl.pull.rr.toFixed(1)}).`);
    if (pl.brk) k.push(`• Mua khi vượt **${f(pl.brk.entry)}** (${pl.brk.ref}) kèm khối lượng ≥ ${Math.round(pl.brk.vol).toLocaleString('vi-VN')} CP, cắt lỗ ${f(pl.brk.stop)}, mục tiêu ${f(pl.brk.t1)}.`);
    if (pl.resistances.length) k.push(`• Vùng bán / chốt lời: ${pl.resistances.map(x => f(x.p)).join(', ')}.`);
    k.push(...pl.notes.slice(0, 2).map(n => '• ' + n));
    L.push(k.join('\n'));
  }
  if (x0.secInfo) L.push(`**Ngành ${x0.sec}:** ${x0.secInfo.quadLabel}${x0.secInfo.rs20 != null ? `, 20 phiên ${x0.secInfo.rs20 >= 0 ? 'mạnh hơn' : 'yếu hơn'} VN-Index ${Math.abs(x0.secInfo.rs20).toFixed(1)} điểm %` : ''}, hôm nay ${sp(x0.secInfo.pct)}${x0.secInfo.flow ? `, dòng tiền bằng ${x0.secInfo.flow.toFixed(1)} lần trung bình 20 phiên` : ''}.`);
  if (x0.tp && x0.tp.news && x0.tp.news.n) L.push(`**Đánh giá tin tức 14 ngày:** ${x0.tp.news.label}${x0.tp.news.severe ? ` ⚠ có tin rất xấu (“${x0.tp.news.severe.kw}”)` : ''}.`);
  if (x0.nw && x0.nw.length) L.push('**Tin gần đây:**\n' + x0.nw.slice(0, 3).map(n => `• ${n.title} (${n.src}, ${new Date(n.t).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })})`).join('\n'));
  return L.join('\n');
}

function marketText(mk, br) {
  const L = [`**VN-Index** ${f2(mk.close)} (${sp(mk.pct)}), trạng thái xu hướng: **${mk.label}** (điểm ${mk.score > 0 ? '+' : ''}${mk.score}/${mk.max}).`];
  L.push(mk.comp.map(([k, v]) => (v ? '✓ ' : '✗ ') + k).join(' · '));
  if (mk.regime != null) { const g = mk.byReg[mk.regime][2]; if (g.n) L.push(`Lịch sử từ ${mk.since}: sau những phiên ở trạng thái này, VN-Index tăng sau 5 phiên **${g.up.toFixed(0)}%** số lần, trung bình ${sp(g.avg)} (${g.n} lần).`); }
  if (mk.streak) { const ss = mk.streakStats; L.push(`VN-Index đã ${mk.streak > 0 ? 'tăng' : 'giảm'} ${Math.abs(mk.streak)} phiên liên tiếp${ss.next1.n ? `; trong quá khứ phiên kế tiếp tăng ${ss.next1.up.toFixed(0)}% số lần (${ss.next1.n} lần)` : ''}.`); }
  const md = cache.get('mood'); if (md && md.v.n) L.push(`Tâm lý tin tức 2 ngày qua: **${md.v.label}** (${md.v.pos} tích cực / ${md.v.neg} tiêu cực).`);
  if (br && br.n) L.push(`Độ rộng (${br.n} mã HOSE thanh khoản cao): ${br.above20.toFixed(0)}% trên MA20, ${br.above50.toFixed(0)}% trên MA50.`);
  return L.join('\n');
}

const DISC = '\n\n_Thông tin tự động từ dữ liệu thời gian thực, chỉ để tham khảo, không phải khuyến nghị đầu tư._';

async function askClaude(q, hist, ctx) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) return null;
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 45000);
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctl.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5', max_tokens: 900,
        system: `Bạn là "Sóng", trợ lý phân tích chứng khoán Việt Nam trong một web cá nhân. Trả lời bằng tiếng Việt, ngắn gọn, rõ ràng, xưng "em", gọi người dùng là "anh/chị".
Chỉ dùng số liệu trong phần DỮ LIỆU bên dưới (lấy thời gian thực lúc ${new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}); không bịa số liệu, tin tức hay sự kiện. Nếu dữ liệu không có thông tin được hỏi, nói rõ là không có.
Giá tính theo nghìn đồng. Khi được hỏi nên mua/bán: trình bày luận điểm ủng hộ và rủi ro dựa trên xu hướng thị trường, tín hiệu kỹ thuật, sức mạnh tương đối, thống kê lịch sử và điểm cắt lỗ; đưa ra nhận định tham khảo, không khẳng định chắc chắn, và nhắc rằng đây không phải khuyến nghị đầu tư của chuyên gia được cấp phép. Lưu ý cổ phiếu mua về T+2 mới bán được.
DỮ LIỆU:
${JSON.stringify(ctx).slice(0, 60000)}`,
        messages: [...hist.slice(-6), { role: 'user', content: q }],
      }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error((j.error && j.error.message) || 'HTTP ' + r.status);
    return (j.content || []).map(x => x.text || '').join('').trim();
  } finally { clearTimeout(tm); }
}

async function chat(q, hist, port) {
  q = String(q || '').slice(0, 500).trim();
  if (!q) return { text: 'Anh/chị hỏi em về một mã cổ phiếu nhé, ví dụ "FPT có nên mua không?"' };
  await getBoard();
  const syms = findSyms(q), f = fold(q).toLowerCase();
  const wantMarket = !syms.length || /thi truong|vn-?index|xu huong chung|toan canh/.test(f);
  const mk = await market().catch(() => null);
  const br = wantMarket ? await breadth().catch(() => null) : null;
  const wantPort = /danh muc|dang giu|dang nam|cua toi|cua minh|portfolio/.test(f) && Array.isArray(port) && port.length;
  let portAdv = null, portRep = null;
  if (wantPort) { portRep = await portfolioReport(port).catch(() => null); portAdv = portRep && !portRep.empty ? portRep.items.filter(x => x.tp).map(x => x.tp) : null; }
  const facts = await Promise.all(syms.filter(x => !portAdv).map(stockFacts));
  const wantCls = /nen mua|goi y|ma nao|co phieu nao|phan loai|danh sach mua/.test(f) && !/nganh/.test(f) && !syms.length;
  const cls = wantCls ? await classify().catch(() => null) : null;
  const tops = /tang manh|giam manh|top|nong|dang chu y/.test(f) && !/nganh/.test(f) && !cls;
  const wantSec = /nganh|dong tien|nhom|sector|song nganh/.test(f);
  const wantNews = /\btin\b|tin tuc|news|su kien|thong tin moi/.test(f);
  const sec = wantSec ? await sectors().catch(() => null) : null;
  const picks = wantSec && /chon|ma nao|goi y|nen mua|co phieu nao/.test(f) ? await sectorPicks(['lead', 'improve']).catch(() => null) : null;
  const nws = wantNews && !syms.length ? await news().catch(() => null) : null;
  let topList = null;
  if (tops) {
    const liq = lastBoard.stocks.filter(s => s.last > 0 && s.val >= 5e9);
    topList = { up: liq.slice().sort((a, b) => b.pct - a.pct).slice(0, 8).map(s => ({ s: s.s, pct: s.pct, val: s.val })), down: liq.slice().sort((a, b) => a.pct - b.pct).slice(0, 8).map(s => ({ s: s.s, pct: s.pct, val: s.val })), value: liq.slice().sort((a, b) => b.val - a.val).slice(0, 8).map(s => ({ s: s.s, pct: s.pct, val: s.val })) };
  }
  // Có khoá Claude: để AI trả lời dựa trên dữ liệu
  try {
    const ctx = { thi_truong: mk && { ...mk, series: undefined }, do_rong: br,
      ma: facts.map(x => ({ bang_gia: x.s, ke_hoach_giao_dich: x.tp, nganh: x.sec, nganh_xu_huong: x.secInfo, phan_tich: x.a, so_voi_thi_truong: x.st, co_ban: x.ra, tin_tuc: x.nw.map(n => ({ tieu_de: n.title, tom_tat: n.desc, nguon: n.src, ngay: new Date(n.t).toISOString().slice(0, 10) })) })),
      bao_cao_danh_muc: portRep && !portRep.empty ? { ket_luan: portRep.summary, tong: portRep.totals, nhan_dinh: portRep.insights.map(i => i.text), nganh: portRep.sectors, viec_can_lam: portRep.actions, co_hoi_thay_the: portRep.alternatives } : null,
      danh_muc_nguoi_dung: portAdv && portAdv.map(x => ({ ma: x.symbol, so_luong: (port.find(h => cleanSym(h.s) === x.symbol) || {}).q, gia_von: x.hold && x.hold.cost, lai_lo_pct: x.hold && x.hold.plp, khuyen_nghi: x.hold && x.hold.action, ly_do: x.hold && x.hold.why, diem_dung: x.hold && x.hold.stop, chot_loi: x.hold && x.hold.takeProfit, xu_huong: x.plan.trendLabel })),
      phan_loai_co_phieu: cls && { boi_canh: cls.note, nhom: cls.groups.filter(g => g.k !== 'avoid').map(g => ({ nhom: g.t, ma: g.rows.slice(0, 10).map(r => ({ ma: r.s, nganh: r.sec, ly_do: r.why, gia: r.last, vung_mua: r.pull, diem_vuot: r.brk, rs20: r.rs20, rsi: r.rsi })) })) },
      top: topList, nganh: sec && sec.sectors.map(x => ({ ...x, leaders: x.leaders.map(l => l.s) })),
      ma_trong_nganh_manh: picks && picks.rows.slice(0, 15).map(r => ({ ma: r.s, nganh: r.sec, trang_thai_nganh: r.quadLabel, danh_gia: r.verdict, diem: r.score, rs20: r.rs20, chg20: r.chg20, rsi: r.rsi, ky_vong_5p: r.exp5, tin_hieu: r.signals.map(x => x.t) })),
      tin_thi_truong: nws && nws.items.slice(0, 15).map(n => ({ tieu_de: n.title, tom_tat: n.desc, nguon: n.src, ngay: new Date(n.t).toISOString().slice(0, 16) })) };
    const ai = await askClaude(q, Array.isArray(hist) ? hist.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') : [], ctx);
    if (ai) return { text: ai + DISC, syms, mode: 'ai' };
  } catch (e) { log('⚠ Claude lỗi:', e.message, '→ trả lời theo mẫu'); }
  // Không có khoá: trả lời theo mẫu
  const parts = [];
  if (facts.length) parts.push(...facts.map(stockText));
  if (facts.length > 1 && facts.every(x => x.a)) {
    const best = facts.slice().sort((a, b) => (b.a.score + (b.st ? b.st.rs20 / 10 : 0)) - (a.a.score + (a.st ? a.st.rs20 / 10 : 0)))[0];
    parts.push(`**So sánh nhanh:** theo điểm kỹ thuật và sức mạnh so với thị trường, **${best.s.s}** đang nhỉnh hơn.`);
  }
  if (topList) parts.push('**Tăng mạnh (GT ≥ 5 tỷ):** ' + topList.up.map(x => `${x.s} ${sp(x.pct)}`).join(', ') + '\n**Giảm mạnh:** ' + topList.down.map(x => `${x.s} ${sp(x.pct)}`).join(', ') + '\n**Dòng tiền lớn nhất:** ' + topList.value.map(x => `${x.s} (${ty(x.val)})`).join(', '));
  if (sec && sec.sectors.length) {
    const g = q => sec.sectors.filter(x => x.quad === q).map(x => `${x.name} (${x.leaders.slice(0, 2).map(l => l.s).join(', ')})`);
    parts.push(`**Ngành theo dòng tiền & sức mạnh so với VN-Index:**\n• Dẫn dắt: ${g('lead').join('; ') || '—'}\n• Đang mạnh lên: ${g('improve').join('; ') || '—'}\n• Đang suy yếu: ${g('weak').join('; ') || '—'}\n• Tụt hậu: ${g('lag').join('; ') || '—'}\nNgành nổi bật nhất lúc này: **${sec.sectors[0].name}**, hôm nay ${sp(sec.sectors[0].pct)}${sec.sectors[0].flow ? `, dòng tiền bằng ${sec.sectors[0].flow.toFixed(1)} lần trung bình` : ''}.`);
  }
  if (cls) {
    const g = k => cls.groups.find(x => x.k === k).rows, f2b = v => v.toFixed(2);
    const line = r => `• **${r.s}** (${r.sec || r.ex}): ${r.why}${r.pull ? `; vùng mua ${f2b(r.pull.lo)}–${f2b(r.pull.hi)}, cắt lỗ ${f2b(r.pull.stop)}, mục tiêu ${f2b(r.pull.t1)}` : ''}`;
    parts.push(`**Phân loại cổ phiếu** (${cls.scanned} mã thanh khoản cao). ${cls.note}\n\n**Đủ điều kiện mua:**\n${g('buy').slice(0, 6).map(line).join('\n') || '• Hiện chưa có mã nào đủ điều kiện.'}\n\n**Chờ điểm mua:**\n${g('wait').slice(0, 5).map(line).join('\n') || '• —'}\n\n**Theo dõi, sắp có tín hiệu:**\n${g('watch').slice(0, 5).map(r => `• **${r.s}**: ${r.why}`).join('\n') || '• —'}\n\nXem đầy đủ ở tab "Gợi ý mua".`);
  }
  if (portRep && !portRep.empty) {
    const R = portRep, T = R.totals;
    parts.push(`**Đánh giá toàn diện danh mục của Anh/chị**\n**${R.summary}**`);
    parts.push('**1. Thị trường & rủi ro chung:**\n' + R.insights.map(i => `• ${i.text}`).join('\n'));
    parts.push('**2. Ngành trong danh mục:**\n' + R.sectors.map(g => `• ${g.name} (${(g.w * 100).toFixed(0)}%: ${g.syms.join(', ')}): ${g.info ? `${g.info.quadLabel}${g.info.rs20 != null ? `, RS 20 phiên ${g.info.rs20 > 0 ? '+' : ''}${g.info.rs20.toFixed(1)}` : ''}` : 'chưa có dữ liệu ngành'}`).join('\n'));
    parts.push('**3. Từng mã (ưu tiên xử lý từ trên xuống):**\n' + R.actions.map(a => { const it = R.items.find(x => x.s === a.s); const tp = it && it.tp; return `• **${a.s}** (${(a.w * 100).toFixed(0)}% danh mục, Điểm Sóng ${tp && tp.score ? tp.score.total : '—'}, xu hướng ngày ${tp ? tp.plan.trendLabel.toLowerCase() : '—'} / tuần ${tp && tp.weekly ? tp.weekly.label.toLowerCase() : '—'}): **${a.action}**. ${a.why} Điểm dừng ${a.stop.toFixed(2)}${a.takeProfit.length ? `, chốt lời quanh ${a.takeProfit.map(v => v.toFixed(2)).join(' / ')}` : ''}.`; }).join('\n'));
    if (R.alternatives.length) parts.push('**4. Cơ hội thay thế (ngành dẫn dắt / mạnh lên):** ' + R.alternatives.slice(0, 5).map(a => `${a.s} (${a.sec}, điểm ${a.sscore})`).join(', ') + '.');
  }
  if (picks && picks.rows.length) parts.push('**Mã nổi bật trong nhóm ngành Dẫn dắt / Đang mạnh lên** (xếp theo kỹ thuật, sức mạnh so với thị trường và kiểm định):\n' + picks.rows.slice(0, 6).map(r => `• **${r.s}** (${r.sec}, ${r.quadLabel}): ${r.verdict}, 1 tháng ${sp(r.chg20)}, RS ${r.rs20 != null ? (r.rs20 > 0 ? '+' : '') + r.rs20.toFixed(1) : '—'}${r.exp5 != null ? `, kỳ vọng 5 phiên ${sp(r.exp5)}` : ''}`).join('\n'));
  if (nws) parts.push('**Tin thị trường mới nhất:**\n' + nws.items.slice(0, 6).map(n => `• ${n.title} (${n.src})`).join('\n'));
  if (wantMarket && mk && !sec && !nws && !portAdv && !cls && (!facts.length || /thi truong|vn-?index/.test(f))) parts.unshift(marketText(mk, br));
  if (!facts.length && !topList && !sec && !nws && !portAdv && !cls && !/thi truong|vn-?index|xu huong|toan canh/.test(f))
    parts.unshift('Em chưa thấy mã cổ phiếu nào trong câu hỏi, nên em tóm tắt thị trường trước nhé. Anh/chị gõ mã 3 chữ cái (ví dụ "HPG có nên mua không?") để em phân tích riêng từng mã.');
  if (!parts.length) return { text: 'Em chưa nhận ra mã cổ phiếu trong câu hỏi. Anh/chị gõ mã 3 chữ cái nhé, ví dụ: "HPG có nên mua không?", "so sánh FPT và CMG", "thị trường hôm nay thế nào?", "mã nào đang tăng mạnh?"' };
  return { text: parts.join('\n\n') + DISC, syms, mode: 'rule' };
}

/* ---------- luồng thời gian thực (SSE) ---------- */
const clients = new Set();
let loopTimer = null, lastSent = 0;
const sentState = new Map();
function broadcast(ev, data) { const msg = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(msg); }
function startLoop() {
  if (loopTimer) return;
  const tick = async () => {
    if (!clients.size && !pushCount()) { loopTimer = null; return; }   // vẫn chạy nền nếu có thiết bị đăng ký thông báo
    try {
      const b = await getBoard();
      if (b.t !== lastSent) {
        lastSent = b.t;
        try { radarTick(b); holdScan(b).catch(e => log('⚠ Quét danh mục lỗi:', e.message)); } catch (e) { log('⚠ Radar lỗi:', e.message); }
        // chỉ gửi những mã thay đổi để nhẹ đường truyền
        const changed = [];
        for (const x of b.stocks) { const k = JSON.stringify(x); if (sentState.get(x.s) !== k) { sentState.set(x.s, k); changed.push(x); } }
        const meta = { t: b.t, src: b.src, session: b.session, indices: b.indices, secNames: b.secNames };
        if (changed.length > b.stocks.length * 0.6) broadcast('board', b);
        else broadcast('delta', { ...meta, stocks: changed });
      }
    } catch (e) { broadcast('err', { message: e.message }); }
    loopTimer = setTimeout(tick, inSession() ? 3000 : 30000);
  };
  loopTimer = setTimeout(tick, 0);
}

/* ---------- tài khoản & đồng bộ dữ liệu giữa các thiết bị ----------
   Lưu trữ: GitHub Gist bí mật (đặt biến môi trường GITHUB_TOKEN có quyền "gist" trên Render) — bền vững, miễn phí.
   Không có GITHUB_TOKEN: lưu vào tệp data/song-data.json (có thể mất khi Render khởi động lại). */
const crypto2 = require('crypto');
const ACC = { data: null, gistId: null, saving: null, dirty: false, mode: process.env.GITHUB_TOKEN ? 'gist' : 'file' };
const GH = 'https://api.github.com', GIST_DESC = 'song-data (Sóng – dữ liệu tài khoản, đừng xoá)';
const ghHeaders = () => ({ Authorization: 'Bearer ' + process.env.GITHUB_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'song-app', 'X-GitHub-Api-Version': '2022-11-28' });
const DATA_FILE = path.join(__dirname, 'data', 'song-data.json');
async function accLoad() {
  if (ACC.data) return ACC.data;
  let d = null;
  try {
    if (ACC.mode === 'gist') {
      for (let page = 1; page <= 5 && !ACC.gistId; page++) {
        const r = await fetch(`${GH}/gists?per_page=100&page=${page}`, { headers: ghHeaders() });
        if (!r.ok) throw new Error('GitHub ' + r.status);
        const list = await r.json(); if (!list.length) break;
        const g = list.find(x => x.description === GIST_DESC); if (g) ACC.gistId = g.id;
      }
      if (ACC.gistId) {
        const g = await (await fetch(`${GH}/gists/${ACC.gistId}`, { headers: ghHeaders() })).json();
        const f = g.files && g.files['song-data.json'];
        if (f) d = JSON.parse(f.truncated ? await (await fetch(f.raw_url, { headers: ghHeaders() })).text() : f.content);
      }
    } else if (fs.existsSync(DATA_FILE)) d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) { log('⚠ Không đọc được dữ liệu tài khoản:', e.message); if (ACC.mode === 'gist') throw e; }
  ACC.data = d && d.users ? d : { users: {}, data: {}, secret: crypto2.randomBytes(32).toString('hex') };
  if (!ACC.data.secret) ACC.data.secret = crypto2.randomBytes(32).toString('hex');
  return ACC.data;
}
function accSave() {
  ACC.dirty = true;
  if (ACC.saving) return ACC.saving;
  ACC.saving = new Promise(r => setTimeout(r, 1500)).then(async () => {
    while (ACC.dirty) {
      ACC.dirty = false;
      const body = JSON.stringify(ACC.data);
      try {
        if (ACC.mode === 'gist') {
          const payload = { description: GIST_DESC, files: { 'song-data.json': { content: body } } };
          const r = await fetch(ACC.gistId ? `${GH}/gists/${ACC.gistId}` : `${GH}/gists`, { method: ACC.gistId ? 'PATCH' : 'POST', headers: { ...ghHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(ACC.gistId ? payload : { ...payload, public: false }) });
          if (!r.ok) throw new Error('GitHub ' + r.status);
          if (!ACC.gistId) ACC.gistId = (await r.json()).id;
        } else { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, body); }
      } catch (e) { log('⚠ Lưu dữ liệu tài khoản lỗi:', e.message); ACC.dirty = true; await new Promise(r => setTimeout(r, 10000)); }
    }
  }).finally(() => { ACC.saving = null; });
  return ACC.saving;
}
const hashPw = (pw, salt) => crypto2.scryptSync(String(pw), salt, 32).toString('hex');
const b64u = x => Buffer.from(x).toString('base64url');
function makeToken(user) {
  const body = b64u(JSON.stringify({ u: user, exp: Date.now() + 180 * 864e5 }));
  return body + '.' + crypto2.createHmac('sha256', ACC.data.secret).update(body).digest('base64url');
}
function readToken(req) {
  const h = req.headers['x-song-token'] || ''; const [body, sig] = String(h).split('.');
  if (!body || !sig || !ACC.data) return null;
  const good = crypto2.createHmac('sha256', ACC.data.secret).update(body).digest('base64url');
  if (good.length !== sig.length || !crypto2.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString()); return o.exp > Date.now() && ACC.data.users[o.u] ? o.u : null; } catch { return null; }
}
const tries = new Map();
function tooMany(ip) {
  const now = Date.now(), a = (tries.get(ip) || []).filter(t => now - t < 10 * 60e3); a.push(now); tries.set(ip, a);
  return a.length > 15;
}
async function readBody(req, max) {
  let body = ''; for await (const ch of req) { body += ch; if (body.length > max) throw new Error('Dữ liệu quá lớn'); }
  try { return JSON.parse(body || '{}'); } catch { return {}; }
}
async function handleAccount(req, res, p) {
  await accLoad();
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (p === '/api/auth/register' || p === '/api/auth/login') {
    if (req.method !== 'POST') return json(res, { error: 'POST' }, 405);
    if (tooMany(ip)) return json(res, { error: 'Thử quá nhiều lần, vui lòng đợi 10 phút' }, 429);
    const j = await readBody(req, 5000);
    const user = String(j.user || '').trim().toLowerCase(), pw = String(j.pass || '');
    if (!/^[a-z0-9_.-]{3,30}$/.test(user)) return json(res, { error: 'Tên đăng nhập 3–30 ký tự, chỉ gồm chữ không dấu, số, dấu . _ -' }, 400);
    if (pw.length < 6) return json(res, { error: 'Mật khẩu tối thiểu 6 ký tự' }, 400);
    if (p === '/api/auth/register') {
      if (process.env.ALLOW_SIGNUP === 'off' && Object.keys(ACC.data.users).length) return json(res, { error: 'Web đã tắt đăng ký tài khoản mới' }, 403);
      if (ACC.data.users[user]) return json(res, { error: 'Tên đăng nhập đã có người dùng' }, 409);
      const salt = crypto2.randomBytes(16).toString('hex');
      ACC.data.users[user] = { salt, hash: hashPw(pw, salt), created: Date.now() };
      await accSave();
      return json(res, { token: makeToken(user), user, mode: ACC.mode });
    }
    const u = ACC.data.users[user];
    if (!u || !crypto2.timingSafeEqual(Buffer.from(u.hash, 'hex'), Buffer.from(hashPw(pw, u.salt), 'hex'))) return json(res, { error: 'Sai tên đăng nhập hoặc mật khẩu' }, 401);
    return json(res, { token: makeToken(user), user, mode: ACC.mode });
  }
  const user = readToken(req);
  if (!user) return json(res, { error: 'Phiên đăng nhập hết hạn, vui lòng đăng nhập lại' }, 401);
  if (p === '/api/auth/me') return json(res, { user, mode: ACC.mode });
  if (p === '/api/sync') {
    if (req.method === 'GET') { const d = ACC.data.data[user] || null; return json(res, { data: d ? d.v : null, updatedAt: d ? d.t : 0, mode: ACC.mode }); }
    if (req.method === 'PUT') {
      const j = await readBody(req, 800000);
      if (!j.data || typeof j.data !== 'object') return json(res, { error: 'Thiếu dữ liệu' }, 400);
      const cur = ACC.data.data[user];
      if (j.base != null && cur && cur.t > j.base && !j.force) return json(res, { conflict: true, data: cur.v, updatedAt: cur.t }, 409);
      const t = Date.now(); ACC.data.data[user] = { v: j.data, t };
      accSave(); return json(res, { ok: true, updatedAt: t, mode: ACC.mode });
    }
  }
  if (p === '/api/auth/password' && req.method === 'POST') {
    const j = await readBody(req, 5000), u = ACC.data.users[user];
    if (!crypto2.timingSafeEqual(Buffer.from(u.hash, 'hex'), Buffer.from(hashPw(j.old || '', u.salt), 'hex'))) return json(res, { error: 'Mật khẩu cũ không đúng' }, 401);
    if (String(j.pass || '').length < 6) return json(res, { error: 'Mật khẩu mới tối thiểu 6 ký tự' }, 400);
    u.salt = crypto2.randomBytes(16).toString('hex'); u.hash = hashPw(j.pass, u.salt); await accSave();
    return json(res, { ok: true });
  }
  return json(res, { error: 'Không có' }, 404);
}

/* ---------- Radar: báo mua mã đang chạy + cảnh báo danh mục (chạy nền trong phiên) ----------
   - Mỗi lần bảng giá cập nhật: ghi lại giá để đo biến động 15 phút.
   - Báo mua: mã trong danh sách phân loại vượt điểm mua kèm khối lượng, về vùng mua, hoặc tăng nhanh kèm khối lượng lớn.
   - Cảnh báo danh mục và cảnh báo giá: gửi về điện thoại bằng Web Push (kể cả khi đã đóng web). */
const RING = new Map();
const vnMin = () => { const d = vnNow(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const RADAR = { day: '', list: [], seen: new Set() };
const pushCount = () => (ACC.data && ACC.data.push ? Object.keys(ACC.data.push).length : 0);
/* ---------- Cảnh báo THỊ TRƯỜNG CHUNG (09/12, chị yêu cầu): (a) VN-Index bị bán tháo / mua ồ ạt trong phiên, (b) tin nóng toàn thị trường ---------- */
const MKT = { day: '', seen: new Set(), nNews: { dn: 0, up: 0 } };
function mktSeen(key) {
  const day = vnDay(Date.now());
  if (MKT.day !== day) { MKT.day = day; MKT.seen.clear(); MKT.nNews = { dn: 0, up: 0 }; for (const x of ((ACC.data && ACC.data.mktLog) || [])) if (x.d === day) MKT.seen.add(x.k); }
  if (MKT.seen.has(key)) return true;
  MKT.seen.add(key); if (ACC.data) { const L = ACC.data.mktLog = ACC.data.mktLog || []; L.push({ d: day, k: key, t: Date.now() }); if (L.length > 500) L.splice(0, L.length - 500); accSave(); }
  return false;
}
async function mktPush(ev) {
  broadcast('radar', { ...ev, id: vnDay(Date.now()) + ':' + ev.k, t: Date.now(), s: 'VNINDEX', mkt: 1 });
  RADAR.list.unshift({ ...ev, id: vnDay(Date.now()) + ':' + ev.k, t: Date.now(), s: 'VNINDEX', mkt: 1 }); if (RADAR.list.length > 60) RADAR.list.length = 60;
  if (!pushCount()) return;
  for (const [id, x] of Object.entries(ACC.data.push)) if (x.mkt !== false && pushOnce(id, 'm:' + ev.k)) await pushSend(id, { title: ev.title, body: ev.body, tag: 'mkt-' + ev.k, s: 'VNINDEX' });
}
// (a) Giá: VN-Index và độ rộng (tỷ lệ mã giảm/tăng trong nhóm thanh khoản ≥ 10 tỷ)
function mktTick(b) {
  const ix = (b.indices || []).find(x => x.code === '10'); if (!ix || !(ix.ref > 0) || !(ix.value > 0)) return;
  const L = b.stocks.filter(s => (LIQ.get(s.s) || 0) >= 10e9 && s.last > 0), n = L.length; if (n < 30) return;
  const dec = L.filter(s => s.pct < 0).length / n * 100, adv = L.filter(s => s.pct > 0).length / n * 100, pct = ix.pct, P = x => x.toFixed(2).replace('.', ','), f = x => (+x).toFixed(2);
  const st = MKT_STUDY;
  if (pct <= -2.5 && !mktSeen('dn2')) mktPush({ k: 'dn2', tone: 'dn', title: `🚨 THỊ TRƯỜNG BÁN THÁO · VN-Index ${P(pct)}%`, body: `VN-Index ${f(ix.value)} (${P(pct)}%), ${dec.toFixed(0)}% mã thanh khoản lớn đang giảm. ${st.dn2 || ''}Việc nên làm: mã đã thủng điểm dừng thì bán theo kế hoạch (có thể đặt ATC), không mua mới đuổi bắt; mã còn khoẻ, chưa thủng điểm dừng thì không cần bán tháo theo đám đông.` });
  else if ((pct <= -1.5 || (pct <= -1 && dec >= 75)) && !mktSeen('dn1')) mktPush({ k: 'dn1', tone: 'dn', title: `🔴 THỊ TRƯỜNG GIẢM MẠNH · VN-Index ${P(pct)}%`, body: `VN-Index ${f(ix.value)} (${P(pct)}%), ${dec.toFixed(0)}% mã thanh khoản lớn đang giảm. ${st.dn1 || ''}Việc nên làm: kiểm tra danh mục, mã sát hoặc thủng điểm dừng thì bán theo kế hoạch; tạm dừng mua mới.` });
  if (pct >= 2.5 && adv >= 60 && !mktSeen('up2')) mktPush({ k: 'up2', tone: 'up', title: `🟢 THỊ TRƯỜNG TĂNG BÙNG NỔ · VN-Index +${P(pct)}%`, body: `VN-Index ${f(ix.value)} (+${P(pct)}%), ${adv.toFixed(0)}% mã thanh khoản lớn đang tăng. ${st.up2 || ''}Việc nên làm: xem tab Gợi ý và bảng "Sắp vượt đỉnh" để chọn mã khoẻ có điểm mua; không mua mã đã tăng trần hay mã nhỏ chạy theo.` });
  else if (pct >= 1.5 && adv >= 65 && !mktSeen('up1')) mktPush({ k: 'up1', tone: 'up', title: `🟢 THỊ TRƯỜNG TĂNG MẠNH · VN-Index +${P(pct)}%`, body: `VN-Index ${f(ix.value)} (+${P(pct)}%), ${adv.toFixed(0)}% mã thanh khoản lớn đang tăng. ${st.up1 || ''}Việc nên làm: xem tab Gợi ý, ưu tiên mã vừa vượt đỉnh kèm khối lượng hoặc nền chặt sát đỉnh; đừng đuổi mã đã chạy xa.` });
}
// (c) XU HƯỚNG thị trường đổi chiều (chị yêu cầu 09/12): so trạng thái VN-Index cuối phiên (14:40) với lần lưu trước
function mktRegimeTick(mr, m) {
  if (mr == null || m < 880 || !ACC.data) return;
  const day = vnDay(Date.now()), H = ACC.data.mktReg = ACC.data.mktReg || [];
  if (H.length && H[H.length - 1].d === day) return;
  const prev = H.length ? H[H.length - 1].r : null;
  H.push({ d: day, r: mr }); if (H.length > 400) H.splice(0, H.length - 400); accSave();
  if (prev == null || prev === mr) return;
  const R = TA.REG, up = mr > prev;
  const turnUp = prev <= 1 && mr >= 2, turnDn = prev >= 2 && mr <= 1;          // đổi chiều thật: từ giảm sang không giảm, hoặc ngược lại
  if (!turnUp && !turnDn && Math.abs(mr - prev) < 2) return;                     // thay đổi nhỏ trong cùng chiều: không báo
  mktPush({ k: 'reg' + mr, tone: up ? 'up' : 'dn',
    title: up ? `📈 XU HƯỚNG THỊ TRƯỜNG CHUYỂN TỐT · ${R[prev]} → ${R[mr]}` : `📉 XU HƯỚNG THỊ TRƯỜNG CHUYỂN XẤU · ${R[prev]} → ${R[mr]}`,
    body: up ? `VN-Index cuối phiên chuyển từ "${R[prev]}" sang "${R[mr]}". Việc nên làm: bắt đầu xem lại tab Gợi ý và bảng "Sắp vượt đỉnh"; có thể mua dần mã có điểm mua, tăng tỷ trọng từng bước, không dồn hết một lần.`
      : `VN-Index cuối phiên chuyển từ "${R[prev]}" sang "${R[mr]}". Việc nên làm: rà danh mục, mã yếu hoặc sát điểm dừng thì hạ tỷ trọng; hạn chế mua mới, giữ nhiều tiền mặt hơn. Mã còn khoẻ, chưa thủng điểm dừng thì chưa cần bán.` });
}
// Báo mã MỚI vào tổ hợp "Gom + ngành mới mạnh lên" (tổ hợp tốt nhất tìm được 16/12: 10 phiên TB +3,1%, 64% có lãi, mẫu 182) — 1 lần/ngày lúc 14:40
function gomAlertTick(cls, m) {
  if (m < 880 || !ACC.data) return;
  const day = vnDay(Date.now()), J = ACC.data.journal || [];
  const prevDay = [...new Set(J.filter(x => x.d < day).map(x => x.d))].pop(), prev = new Set(J.filter(x => x.d === prevDay && x.k === 'r3gom').map(x => x.s));
  for (const r of (cls.run3 || []).filter(x => x.k === 'gom' && !prev.has(x.s)).slice(0, 3))
    radarAdd({ s: r.s, k: 'gom', tone: 'up', px: r.last, title: `🔥 GOM + NGÀNH MỚI MẠNH LÊN · ${r.s}`,
      body: `${r.s} (${r.sec || 'ngành'}) giá ${(+r.last).toFixed(2)}: có khối lượng chặn đà giảm trong 10 phiên và ngành vừa chuyển mạnh lên. Lịch sử 5 năm (182 lần): giữ khoảng 2 tuần TB +3,1%, 64% có lãi; ngắn 2–3 phiên thì gần như hoà. Hợp mua chia lần, giữ ~2 tuần, cắt lỗ${r.stop ? ' ' + (+r.stop).toFixed(2) : ' khoảng −5%'}.${r.mkt ? '' : ' Thị trường chung đang yếu: chỉ đánh nhỏ.'} Mẫu còn nhỏ, đang theo dõi thêm.` });
}
// Báo THÔNG TIN (chị yêu cầu 16/12 "cứ báo đi, chị muốn biết"): mã tăng trần & mã có dòng tiền đột biến — không phải khuyến nghị mua
const INFO = { day: '', n: { ceil: 0, flow: 0 } };
function infoTick(b, cls, m) {
  const day = vnDay(Date.now()); if (INFO.day !== day) { INFO.day = day; INFO.n = { ceil: 0, flow: 0 }; }
  const rows = new Map(); for (const g of (cls && cls.groups) || []) for (const r of g.rows) rows.set(r.s, r);
  const J = (ACC.data && ACC.data.journal) || [], days = [...new Set(J.filter(x => x.d < day).map(x => x.d))].slice(-5).reverse();
  const CAT = { buy: 'Đủ điều kiện mua', wait: 'Chờ điểm mua', watch: 'Chỉ theo dõi', avoid: 'Chưa nên mua', dip: 'Bắt đáy ngắn', diplong: 'Tích luỹ dài hạn' };
  for (const s of [...b.stocks].sort((x, y) => (LIQ.get(y.s) || 0) - (LIQ.get(x.s) || 0))) {   // ưu tiên mã thanh khoản lớn
    if (!(s.last > 0)) continue;
    const liq = LIQ.get(s.s) || 0, r = rows.get(s.s), verdict = r ? `Web chấm: ${CAT[r.cat] || r.cat}${r.small ? ', mã nhỏ' : ''}.` : 'Web chưa chấm mã này.', secN = (r && r.sec) || (lastBoard && lastBoard.secNames && lastBoard.secNames[s.sec]) || '', sec = secN ? ` (${secN})` : '';
    if (s.ceil > 0 && s.last >= s.ceil * 0.999 && liq >= 10e9 && INFO.n.ceil < 5) {
      let run = 1;
      const H = cache.get(`h:${s.s}:1D:420`), lim = s.ex === 'HNX' ? 0.10 : s.ex === 'UPCOM' ? 0.15 : 0.07;
      if (H && H.v && H.v.bars && H.v.bars.length > 6) {                                 // đếm số phiên trần liên tiếp trước hôm nay từ dữ liệu giá
        const bb = H.v.bars.filter(x => dayKey(x.t) < day);
        for (let k = bb.length - 1; k > 0 && run < 30; k--) { if (bb[k].c / bb[k - 1].c - 1 >= lim * 0.92) run++; else break; }
      } else for (const d of days) { if (J.some(x => x.d === d && x.k === 'ceil' && x.s === s.s)) run++; else break; }
      if (radarAdd({ s: s.s, k: 'iceil', tone: 'up', px: s.last, info: 1, nopush: true, title: `📊 TĂNG TRẦN · ${s.s}${sec}: trần phiên thứ ${run}`,
        body: `${s.s} đang ở giá trần ${(+s.last).toFixed(2)} (+${(+s.pct).toFixed(1)}%). ${verdict} Số liệu 5 năm: mua giá mở cửa phiên sau trần đầu tiên, 3 phiên sau TB −0,9%, 39% có lãi; khoảng 1/10 mã chạy tiếp nhiều phiên trần. Đây là thông tin để chị biết, không phải khuyến nghị mua.` })) { INFO.n.ceil++; infoPush(s.s, 'iceil'); }
    }
    const pace = TA.paceOf(s.val, liq, m), rng = s.high - s.low, pos = rng > 0 ? (s.last - s.low) / rng : 0.5;
    if (!(s.ceil > 0 && s.last >= s.ceil * 0.999) && liq >= 20e9 && pace >= 2.5 && s.pct >= 2 && pos >= 0.7 && INFO.n.flow < 5) {
      if (radarAdd({ s: s.s, k: 'iflow', tone: 'up', px: s.last, info: 1, nopush: true, title: `📊 DÒNG TIỀN ĐỘT BIẾN · ${s.s}${sec}: khối lượng ×${pace.toFixed(1)}`,
        body: `${s.s} ${(+s.last).toFixed(2)} (+${(+s.pct).toFixed(1)}%), khối lượng dự kiến gấp ${pace.toFixed(1)} lần trung bình, giá đang gần đỉnh phiên. ${verdict}${r && r.run3 ? ' Ngành đang/mới chạy: thuộc bảng Dòng tiền + ngành.' : ''} Số liệu 5 năm: dòng tiền đột biến đơn lẻ, lướt T+2 TB ≈ −0,5%; giữ ~2 tuần khá hơn nếu ngành cũng đang lên. Thông tin để chị biết, không phải khuyến nghị mua.` })) { INFO.n.flow++; infoPush(s.s, 'iflow'); }
    }
  }
}
async function infoPush(sym, k) {
  if (!pushCount()) return; const ev = RADAR.list.find(x => x.s === sym && x.k === k); if (!ev) return;
  for (const [id, x] of Object.entries(ACC.data.push)) if (x.info !== false && pushOnce(id, 'i:' + ev.id)) await pushSend(id, { title: ev.title, body: ev.body, tag: 'info-' + ev.id, s: sym });
}
let MKT_STUDY = {};   // câu số liệu lịch sử đính kèm thông báo, nạp từ mktMoveStudy
async function mktStudyLoad() { try { const r = await mktMoveStudy(), g = r.groups, T = (k, w) => { const x = g[k]; return x && x.d10 && x.d10.n >= 10 ? `Lịch sử ${x.d10.n} lần VN-Index ${w}: 10 phiên sau TB ${x.d10.avg > 0 ? '+' : ''}${x.d10.avg.toFixed(1).replace('.', ',')}%, ${x.d10.win}% số lần tăng${x.dd10 && x.dd10.avg != null ? `, có lúc giảm sâu thêm TB ${x.dd10.avg.toFixed(1).replace('.', ',')}%` : ''}. ` : ''; };
  MKT_STUDY = { dn1: T('down1.5', 'giảm ≥ 1,5%'), dn2: T('down2.5', 'giảm ≥ 2,5%'), up1: T('up1.5', 'tăng ≥ 1,5%'), up2: T('up2.5', 'tăng ≥ 2,5%') }; } catch {} }
// (b) Tin nóng toàn thị trường: từ khoá "sốc", thuộc chủ đề vĩ mô, ít nhất 2 nguồn khác nhau cùng chiều trong 3 giờ, tối đa 2 lần/ngày/chiều
const SHOCK_NEG = ['lao doc', 'ban thao', 'sup do', 'khung hoang', 'chien tranh', 'vo no', 'tang lai suat bat ngo', 'tang thue', 'ap thue', 'trung phat', 'plunge', 'plunges', 'crash', 'crashes', 'tumble', 'tumbles', 'selloff', 'sell off', 'rout', 'war', 'default', 'emergency', 'surprise hike', 'tariffs', 'tariff'];
const SHOCK_POS = ['nang hang chinh thuc', 'chinh thuc nang hang', 'cat giam lai suat', 'ha lai suat', 'bom tien', 'dat thoa thuan', 'rate cut', 'cuts rates', 'ceasefire', 'truce', 'trade deal', 'record high', 'soar', 'soars', 'surge', 'surges'];
const MKT_TOPICS = ['fed', 'usstock', 'tariff', 'geo', 'sbv', 'inflation', 'upgrade', 'vnmacro'];
async function mktNewsTick() {
  const m = vnMin(); if (m < 360 || m > 1320) return;                       // 6:00–22:00
  let mc; try { mc = await macroNews(); } catch { return; } if (!mc || !mc.topics) return;
  const now = Date.now(), items = new Map();
  for (const tp of mc.topics) for (const it of tp.items) if (now - it.t < 3 * 3600e3 && MKT_TOPICS.includes(tp.k)) items.set(it.url, { ...it, k: tp.k, tt: tp.t, impact: tp.impact });
  const fold = x => ' ' + foldL(x) + ' ', hit = (it, L) => L.some(k => fold(it.title).includes(' ' + k + ' '));
  for (const [dir, L, sgn] of [['dn', SHOCK_NEG, -1], ['up', SHOCK_POS, 1]]) {
    const H = [...items.values()].filter(it => Math.sign(it.s) === sgn && Math.abs(it.s) >= 1 && hit(it, L));
    if (new Set(H.map(x => x.src)).size < 2) continue;                        // cần ≥ 2 nguồn khác nhau để tránh báo động giả
    const top = H.sort((a, b) => b.t - a.t)[0], key = 'n' + dir + ':' + foldL(top.title).slice(0, 40);
    mktSeen('day');   // khởi tạo ngày
    if (MKT.nNews[dir] >= 2 || mktSeen(key)) continue;
    MKT.nNews[dir]++;
    mktPush({ k: key, tone: dir === 'dn' ? 'dn' : 'up', title: dir === 'dn' ? `⚠️ TIN XẤU TOÀN THỊ TRƯỜNG · ${top.tt}` : `🟢 TIN TỐT TOÀN THỊ TRƯỜNG · ${top.tt}`,
      body: `“${top.title.slice(0, 120)}” (${top.src}${H.length > 1 ? ` và ${H.length - 1} tin cùng chiều` : ''}). ${top.impact || ''} Lưu ý: tin tức chưa được kiểm chứng là báo trước giá; hãy xem phản ứng của VN-Index, ${dir === 'dn' ? 'chỉ bán khi giá xác nhận (VN-Index giảm mạnh hoặc mã thủng điểm dừng)' : 'chỉ mua mã có tín hiệu mua trên web'}.` });
  }
}
setInterval(() => { mktNewsTick().catch(() => {}); }, 10 * 60e3).unref();
setTimeout(() => { mktStudyLoad(); }, 60e3).unref();

// Chỉ gọi là "mua" khi mã ở nhóm Nên mua / Chờ và không phải mã nhỏ (08/12: radar từng báo "cân nhắc mua" CTR, DMX dù web chấm "Chưa nên mua")
const okBuy = r => !!(r && !r.small && (r.cat === 'buy' || r.cat === 'wait'));
function radarAdd(ev) {
  const day = vnDay(Date.now());
  if (RADAR.day !== day) {
    RADAR.day = day; RADAR.list = []; RADAR.seen.clear();
    // khởi động lại máy chủ giữa phiên: nạp lại các thông báo đã gửi hôm nay để không báo trùng (08/12: CTR bị báo 2 lần sau khi cập nhật web)
    for (const x of ((ACC.data && ACC.data.radarLog) || [])) if (x.d === day) RADAR.seen.add(x.s + '|' + x.k);
  }
  const key = ev.s + '|' + ev.k; if (RADAR.seen.has(key)) return null;
  if (ev.k === 'run' && RADAR.list.filter(x => x.k === 'run').length >= 15) return null;
  RADAR.seen.add(key); ev.id = day + ':' + key; ev.t = Date.now();
  RADAR.list.unshift(ev); if (RADAR.list.length > 60) RADAR.list.length = 60;
  if (ACC.data) { const R = ACC.data.radarLog = ACC.data.radarLog || []; R.push({ d: day, s: ev.s, k: ev.k, px: ev.px, t: ev.t }); if (R.length > 3000) R.splice(0, R.length - 3000); accSave(); }   // để chấm kết quả thật của từng loại thông báo
  broadcast('radar', ev); if (!ev.nopush) pushBuy(ev).catch(() => {});
  return ev;
}
function radarTick(b) {
  const now = Date.now();
  for (const s of b.stocks) if (s.last > 0) { let r = RING.get(s.s); if (!r) RING.set(s.s, r = []); TA.ringPush(r, now, s.last); }
  if (!b.session || !inSession()) return;
  const m = vnMin(); if (m < 555) return;                           // bỏ qua 15 phút đầu phiên (ATO, giá chưa ổn định)
  try { mktTick(b); } catch {}                                       // cảnh báo thị trường chung
  const c = cache.get('classify');
  if ((!c || now - c.t > 150e3) && !inflight.has('classify')) classify().catch(() => {});
  if (!c) return;
  const cls = c.v, rows = new Map();
  for (const g of cls.groups) for (const r of g.rows) rows.set(r.s, r);
  journalSnap(cls, m);
  try { mktRegimeTick(cls.marketIdx, m); } catch {}
  try { gomAlertTick(cls, m); } catch {}
  try { infoTick(b, cls, m); } catch {}
  if (m >= 880) fhistSnap(b);
  const weak = cls.marketIdx != null && cls.marketIdx <= 1 ? ' Thị trường đang yếu: chỉ mua thăm dò, tỷ trọng nhỏ, luôn đặt cắt lỗ.' : '';
  const f = x => (+x).toFixed(2);
  const bySym = new Map(b.stocks.map(x => [x.s, x]));
  const chase = (s, r) => {                                         // nhắc kỷ luật khi giá đã chạy xa
    const far = r && r.pull && s.last > r.pull.hi * 1.03;
    if (!(s.pct >= 5) && !far) return '';
    const st = Math.max(s.low || 0, r && r.pull ? r.pull.stop : 0);
    return ` Giá đã ${s.pct >= 5 ? `tăng ${s.pct.toFixed(1)}% trong phiên` : 'cách xa vùng mua'}: nếu mua đuổi chỉ vào khoảng 1/3 số tiền, cắt lỗ chặt dưới ${f(st || s.last * 0.95)}; muốn an toàn hơn thì chờ lùi về ${r && r.pull ? f(r.pull.lo) + '–' + f(r.pull.hi) : 'gần MA20'}.`;
  };
  const stTxt = r => r && r.stages && (r.stages.mode === 'chase' || r.stages.mode === 'hot') ? ' Kế hoạch: ' + r.stages.steps.map(x => x.t).join(' ') : '';
  // Mã VỪA chuyển sang "đủ điều kiện mua" trong phiên (so với lần chấm trước)
  if (RADAR.clsT !== c.t) {
    const buyNow = new Set((cls.groups.find(g => g.k === 'buy') || { rows: [] }).rows.map(r => r.s));
    const day = vnDay(now);
    if (RADAR.buyDay === day && RADAR.buySet) for (const sym of buyNow) if (!RADAR.buySet.has(sym)) {
      const r = rows.get(sym), s = bySym.get(sym); if (!r || !s || !(s.last > 0) || (s.ceil && s.last >= s.ceil)) continue;
      const pace = TA.paceOf(s.val, LIQ.get(sym) || 0, m);
      const inZone = r.pull && s.last >= r.pull.lo && s.last <= r.pull.hi;
      radarAdd({ s: sym, k: 'newbuy', tone: 'up', px: s.last, title: `🟢 KHUYẾN NGHỊ MUA · ${sym}: vừa đủ điều kiện mua`, body: `Giá ${f(s.last)} (${s.pct >= 0 ? '+' : ''}${s.pct.toFixed(1)}% hôm nay), khối lượng gấp ${pace.toFixed(1)} lần bình thường, đạt ${r.ok}/${r.total} điều kiện, điểm Sóng ${r.sscore}.${inZone ? ` Giá đang trong vùng mua ${f(r.pull.lo)}–${f(r.pull.hi)}, cắt lỗ ${f(r.pull.stop)}.` : r.brk && s.last >= r.brk.entry ? ` Đang vượt đỉnh ${f(r.brk.entry)}, cắt lỗ ${f(r.brk.stop)}, mục tiêu ${f(r.brk.t1)}.` : r.pull ? ` Cắt lỗ tham khảo ${f(r.pull.stop)}, mục tiêu ${f(r.pull.t1)}.` : ''}${chase(s, r)}${weak}` });
    }
    RADAR.clsT = c.t; RADAR.buyDay = day; RADAR.buySet = buyNow;
  }
  // Báo SỚM: mã trong danh sách "sắp vượt đỉnh" tiến sát điểm vượt (còn ≤ 1,5%) và khối lượng không yếu → kịp đặt lệnh chờ
  for (const x of cls.pre || []) {
    const s = bySym.get(x.s); if (!s || !(s.last > 0)) continue;
    const d = (x.entry / s.last - 1) * 100, pace = TA.paceOf(s.val, LIQ.get(x.s) || 0, m);
    if (d > 0 && d <= 1.5 && pace >= 1 && s.pct < 5)
      radarAdd({ s: x.s, k: 'pre', tone: 'up', px: s.last, title: `⏰ CHUẨN BỊ MUA · ${x.s}: sắp vượt đỉnh ${f(x.entry)}`, body: `Giá ${f(s.last)}, còn ${d.toFixed(1)}% nữa tới đỉnh ${f(x.entry)}${x.vcp ? ' (nền tích luỹ co hẹp – VCP)' : x.tight ? ' (nền chặt, khối lượng cạn)' : ''}. Có thể đặt sẵn lệnh chờ mua quanh ${f(x.entry)}–${f(x.entry * 1.02)}, chỉ mua khi giá vượt đỉnh kèm khối lượng (cả phiên cần ≥ ${Math.round(x.vol).toLocaleString('vi-VN')} cp). Cắt lỗ ${f(x.stop)}, mục tiêu ${f(x.t1)}.${weak}` });
  }
  for (const s of b.stocks) {
    if (!(s.last > 0)) continue;
    const r = rows.get(s.s), liq = LIQ.get(s.s) || 0, pace = TA.paceOf(s.val, liq, m);
    const atCeil = s.ceil && s.last >= s.ceil;
    if (r && r.cat !== 'avoid' && !r.small) {
      if (r.brk && s.last >= r.brk.entry && s.last <= r.brk.entry * 1.03 && pace >= 1.2 && !atCeil)
        radarAdd({ s: s.s, k: 'brk', tone: 'up', px: s.last, nopush: !okBuy(r), title: `${r.cat === 'buy' ? '🟢 KHUYẾN NGHỊ MUA' : !okBuy(r) ? '⚡ THEO DÕI' : r.chase ? '🟣 CÂN NHẮC MUA CHIA PHẦN' : '🟣 CÂN NHẮC MUA'} · ${s.s}: vượt đỉnh kèm khối lượng`, body: `Giá ${f(s.last)} đã vượt ${f(r.brk.entry)}, khối lượng đang gấp ${pace.toFixed(1)} lần bình thường. Cắt lỗ ${f(r.brk.stop)}, mục tiêu ${f(r.brk.t1)}. Điểm Sóng ${r.sscore}, đạt ${r.ok}/${r.total} điều kiện.${stTxt(r) || chase(s, r)}${r.spk || ''}${weak}` });
      else if (r.pull && (r.cat === 'buy' || (r.cat === 'wait' && r.total - r.ok <= 2)) && s.last >= r.pull.lo && s.last <= r.pull.hi)
        radarAdd({ s: s.s, k: 'zone', tone: 'up', px: s.last, nopush: true, title: `⚡ THEO DÕI · ${s.s}: về vùng hỗ trợ (chưa phải điểm mua)`, body: `Giá ${f(s.last)} đang trong vùng mua ${f(r.pull.lo)}–${f(r.pull.hi)}. Cắt lỗ ${f(r.pull.stop)}, mục tiêu ${f(r.pull.t1)}. ${r.cat === 'buy' ? 'Đủ điều kiện mua.' : (/vùng mua/.test(r.why || '') && r.total - r.ok <= 1 ? `Điều kiện còn thiếu duy nhất là vị trí giá, nay đã đạt: đủ ${r.total}/${r.total} điều kiện.` : `Đạt ${r.ok}/${r.total} điều kiện, ${String(r.why || '').toLowerCase()}.`)}${weak}` });
    }
    if (m >= 560 && liq >= 3e9 && r && r.cat !== 'avoid' && !r.small && !atCeil && pace >= 2.5 && s.pct >= 1 && s.pct < 5)
      radarAdd({ s: s.s, k: 'flow', tone: 'up', px: s.last, nopush: !okBuy(r), title: `${r.cat === 'buy' ? '🟢 KHUYẾN NGHỊ MUA' : okBuy(r) ? '🟣 CÂN NHẮC MUA' : '⚡ THEO DÕI'} · ${s.s}: dòng tiền vào đột biến${okBuy(r) ? '' : ' (chưa đủ điều kiện mua)'}`, body: `Khối lượng đang gấp ${pace.toFixed(1)} lần bình thường, giá ${f(s.last)} (+${s.pct.toFixed(1)}%), giá chưa chạy xa. ${r.cat === 'buy' ? 'Mã đủ điều kiện mua.' : `Đạt ${r.ok}/${r.total} điều kiện${r.why ? ': ' + String(r.why).toLowerCase() : ''}.`}${r.pull ? ` Cắt lỗ tham khảo ${f(r.pull.stop)}.` : ''}${weak} Số liệu 200 mã: mua ngày đầu sóng rồi bán sau 3 phiên (vừa đủ T+2) TB −0,3%, chỉ 43% có lãi; mã lớn có lợi hơn nếu giữ ~2 tuần.` });
    if (m >= 560 && liq >= 5e9 && !(r && r.cat === 'avoid') && !atCeil) {
      const c15 = TA.ringChg(RING.get(s.s), now, 15);
      if (c15 != null && c15 >= 2.5 && s.pct >= 3 && pace >= 1.5)
        radarAdd({ s: s.s, k: 'run', tone: 'up', px: s.last, nopush: !okBuy(r), title: `${r && r.cat === 'buy' ? '🟢 KHUYẾN NGHỊ MUA' : okBuy(r) ? '🟣 CÂN NHẮC MUA' : '⚡ THEO DÕI'} · ${s.s}: đang chạy +${c15.toFixed(1)}% trong 15 phút`, body: `Giá ${f(s.last)} (+${s.pct.toFixed(1)}% hôm nay), khối lượng gấp ${pace.toFixed(1)} lần bình thường. ${r ? (r.cat === 'buy' ? 'Mã đủ điều kiện mua.' : `Đạt ${r.ok}/${r.total} điều kiện mua${r.why ? ': ' + r.why : ''}.`) : 'Mã chưa qua bộ lọc của Sóng: xem kỹ trước khi mua, tránh mua đuổi giá quá cao.'}${r ? stTxt(r) || chase(s, r) : ''}${r && r.spk ? r.spk : ''}${weak} Số liệu 200 mã: mua ngày đầu sóng rồi bán sau 3 phiên (vừa đủ T+2) TB −0,3%, chỉ 43% có lãi; mã lớn có lợi hơn nếu giữ ~2 tuần.` });
    }
  }
}

/* --- Lịch sử khối ngoại mua/bán ròng mỗi phiên (lưu từ 08/12/2026 để kiểm chứng "tiền lớn gom trước khi chạy") --- */
function fhistSnap(b) {
  if (!ACC.data) return;
  const day = vnDay(Date.now()), H = ACC.data.fhist = ACC.data.fhist || [];
  if (H.length && H[H.length - 1].d === day) return;
  const f = {};
  for (const s of b.stocks) { if ((LIQ.get(s.s) || 0) < 3e9 || !(s.fbv >= 0) || !(s.fsv >= 0)) continue; const net = (s.fbv - s.fsv) / 1e9; if (Math.abs(net) >= 0.05) f[s.s] = +net.toFixed(2); }
  H.push({ d: day, f }); if (H.length > 150) H.splice(0, H.length - 150); accSave();
}
// Kết quả thật của các thông báo radar: giá sau 3 phiên (vừa đủ T+2) và 10 phiên so với giá lúc báo
async function radarStudy() {
  return cached('radarstudy', 30 * 60e3, async () => {
    const R = (ACC.data && ACC.data.radarLog) || [], by = {};
    const syms = [...new Set(R.map(x => x.s))];
    const H = new Map(); await pool(syms, 6, async s => { try { H.set(s, (await history(s, '1D', 120)).bars); } catch {} });
    for (const e of R) {
      const bars = H.get(e.s); if (!bars || !(e.px > 0)) continue;
      const i = bars.findIndex(x => dayKey(x.t) === e.d); if (i < 0) continue;
      const g = by[e.k] = by[e.k] || { n: 0, r3: [], r10: [] }; g.n++;
      if (i + 3 < bars.length) g.r3.push((bars[i + 3].c / e.px - 1) * 100);
      if (i + 10 < bars.length) g.r10.push((bars[i + 10].c / e.px - 1) * 100);
    }
    const sm = L => L.length ? { n: L.length, avg: +(L.reduce((a, x) => a + x, 0) / L.length).toFixed(2), win: Math.round(L.filter(x => x > 0).length / L.length * 100) } : null;
    return { t: Date.now(), events: R.length, since: R[0] ? R[0].d : null, kinds: Object.fromEntries(Object.entries(by).map(([k, g]) => [k, { n: g.n, r3: sm(g.r3), r10: sm(g.r10) }])),
      note: 'pre = chuẩn bị mua (sắp vượt đỉnh), brk = vượt đỉnh, zone = về vùng mua, flow = dòng tiền đột biến, run = đang chạy, newbuy = vừa đủ điều kiện. r3 = giá đóng cửa sau 3 phiên so với giá lúc báo.' };
  });
}

/* --- Nhật ký khuyến nghị: tự ghi lúc 14:40 mỗi ngày, tự chấm kết quả sau 1 tuần / 2 tuần / 1, 3, 6 tháng --- */
function journalSnap(cls, m) {
  if (m < 880 || !ACC.data) return;                     // 14:40 trở đi
  const day = vnDay(Date.now()), J = ACC.data.journal = ACC.data.journal || [];
  if (J.length && J[J.length - 1].d === day) return;
  const pick = [];
  for (const g of cls.groups) if (g.k === 'buy' || g.k === 'dip' || g.k === 'diplong') for (const r of g.rows.slice(0, 15)) pick.push({ d: day, s: r.s, k: g.k, m: r.stages ? r.stages.mode : '', p: r.last, sc: r.sscore });
  for (const r of (cls.pre || []).slice(0, 12)) pick.push({ d: day, s: r.s, k: 'pre', p: r.last, sc: r.sscore });   // bảng Sắp vượt đỉnh
  for (const r of (cls.run3 || []).slice(0, 12)) pick.push({ d: day, s: r.s, k: r.k === 'gom' ? 'r3gom' : 'r3flow', p: r.last, sc: r.sscore });   // bảng Dòng tiền + ngành
  // phiên tăng trần (HOSE, ≥5 tỷ/phiên): để kiểm chứng trên dữ liệu thật kết luận "đuổi theo mã tăng trần thì lỗ" (16/12)
  if (lastBoard) for (const x of lastBoard.stocks) if (x.ex === 'HOSE' && x.ceil > 0 && x.last >= x.ceil * 0.999 && (LIQ.get(x.s) || 0) >= 5e9) pick.push({ d: day, s: x.s, k: 'ceil', p: x.last });
  if (!pick.length) pick.push({ d: day, s: '-', k: 'none', p: 0 });    // đánh dấu ngày đã ghi
  // ghi thêm danh sách Gom / Xả để chấm kết quả thật (09/12)
  accDist().then(a => { const add = []; for (const r of a.gom || []) add.push({ d: day, s: r.s, k: 'gom', p: r.last }); for (const r of a.xa || []) add.push({ d: day, s: r.s, k: 'xa', p: r.last });
    if (add.length && ACC.data.journal) { ACC.data.journal.push(...add); accSave(); } }).catch(() => {});
  J.push(...pick); if (J.length > 6000) J.splice(0, J.length - 6000);
  accSave(); log(`Nhật ký: ghi ${pick.length} khuyến nghị ngày ${day}`);
  macroNews().then(moodSnap).catch(() => {});
}
// Bỏ 2 bản ghi sinh ra do lỗi lệch thang giá ngày 07/12/2026 (MSB, BID: DNSE điều chỉnh trước ngày GDKHQ)
function journalClean() {
  const J = ACC.data && ACC.data.journal; if (!J) return;
  const n = J.length; ACC.data.journal = J.filter(x => !(x.d === '2026-12-07' && (x.s === 'MSB' || x.s === 'BID')));
  if (ACC.data.journal.length !== n) { accSave(); log('Nhật ký: đã bỏ bản ghi lỗi dữ liệu 07/12'); }
}
async function journalReport() {
  // ghi bù khi phiên đã đóng mà nhật ký chưa có hôm nay (chỉ khi hôm nay thật sự có phiên giao dịch)
  try {
    await accLoad(); journalClean(); const c = cache.get('classify'), ib = await indexBars();
    if (c && ib.length && dayKey(ib[ib.length - 1].t) === vnDay(Date.now()) && vnMin() >= 900) journalSnap(c.v, vnMin());
  } catch {}
  return cached('journal', 30 * 60e3, async () => {
    await accLoad(); const J = (ACC.data.journal || []).filter(x => x.s !== '-' && x.p > 0);
    const H = { w1: 5, w2: 10, m1: 21, m3: 63, m6: 126 }, bySym = new Map();
    for (const x of J) if (!bySym.has(x.s)) bySym.set(x.s, null);
    await pool([...bySym.keys()], 6, async sym => { try { bySym.set(sym, (await history(sym, '1D', 400)).bars); } catch {} });
    const G = {}, recent = [];
    for (const x of J) {
      const bars = bySym.get(x.s); if (!bars) continue;
      const i = bars.findIndex(b => dayKey(b.t) === x.d);
      if (i < 0) { const st = lastBoard && lastBoard.stocks.find(z => z.s === x.s), cur = st && (st.last || st.ref); recent.push({ ...x, now: cur ? +((cur / x.p - 1) * 100).toFixed(1) : null }); continue; }
      const key = x.k + (x.m === 'hot' ? '_hot' : ''), g = G[key] = G[key] || Object.fromEntries(Object.keys(H).map(h => [h, []]));
      const res = {};
      for (const [h, n] of Object.entries(H)) if (i + n < bars.length) { const r = (bars[i + n].c / bars[i].c - 1) * 100; g[h].push(r); res[h] = +r.toFixed(1); }
      const st = lastBoard && lastBoard.stocks.find(z => z.s === x.s), cur = st && (st.last || st.ref);
      recent.push({ ...x, now: cur ? +((cur / x.p - 1) * 100).toFixed(1) : null, ...res });
    }
    const sum = L => L.length ? { n: L.length, avg: +(L.reduce((a, z) => a + z, 0) / L.length).toFixed(2), win: Math.round(L.filter(z => z > 0).length / L.length * 100) } : null;
    const groups = Object.fromEntries(Object.entries(G).map(([k, g]) => [k, Object.fromEntries(Object.entries(g).map(([h, L]) => [h, sum(L)]))]));
    return { t: Date.now(), since: J.length ? J[0].d : null, entries: J.length, groups, recent: recent.slice(-40).reverse() };
  });
}

/* --- Web Push (chuẩn VAPID + mã hoá aes128gcm, không cần thư viện) --- */
const PUSH = { sent: new Map(), day: '', plans: new Map(), busy: false, vk: null };
const PUSH_HOST = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
function vapid() {
  if (process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE) return { pub: process.env.VAPID_PUBLIC, priv: process.env.VAPID_PRIVATE };
  if (!ACC.data.vapid) {
    const e = crypto2.createECDH('prime256v1'); e.generateKeys();
    ACC.data.vapid = { pub: e.getPublicKey().toString('base64url'), priv: e.getPrivateKey().toString('base64url') }; accSave();
  }
  return ACC.data.vapid;
}
function vapidAuth(endpoint) {
  const v = vapid();
  if (!PUSH.vk || PUSH.vk.pub !== v.pub) {
    const P = Buffer.from(v.pub, 'base64url'); let D = Buffer.from(v.priv, 'base64url');
    if (D.length < 32) D = Buffer.concat([Buffer.alloc(32 - D.length), D]);
    PUSH.vk = { pub: v.pub, key: crypto2.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(P.subarray(1, 33)), y: b64u(P.subarray(33, 65)), d: b64u(D) }, format: 'jwk' }) };
  }
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: process.env.VAPID_SUBJECT || process.env.RENDER_EXTERNAL_URL || 'mailto:song@nhipsong.vn' }));
  const sig = crypto2.sign('sha256', Buffer.from(head + '.' + body), { key: PUSH.vk.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.pub}`;
}
function wpEncrypt(sub, text) {                                       // RFC 8291
  const ua = Buffer.from(sub.keys.p256dh, 'base64url'), auth = Buffer.from(sub.keys.auth, 'base64url');
  const e = crypto2.createECDH('prime256v1'), asPub = e.generateKeys(), secret = e.computeSecret(ua);
  const ikm = Buffer.from(crypto2.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32));
  const salt = crypto2.randomBytes(16);
  const cek = Buffer.from(crypto2.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto2.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto2.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head[20] = 65;
  return Buffer.concat([head, asPub, ct]);
}
async function pushSend(id, msg) {
  const x = ACC.data.push && ACC.data.push[id]; if (!x) return false;
  try {
    const r = await fetch(x.sub.endpoint, { method: 'POST', body: wpEncrypt(x.sub, JSON.stringify(msg)), signal: AbortSignal.timeout(10000),
      headers: { Authorization: vapidAuth(x.sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '1800', Urgency: 'high' } });
    if (r.status === 404 || r.status === 410) { delete ACC.data.push[id]; if (ACC.data.notiLog) delete ACC.data.notiLog[id]; accSave(); log('Push: thiết bị đã huỷ đăng ký', id); return false; }
    if (!r.ok) { log('⚠ Push', r.status, (await r.text().catch(() => '')).slice(0, 150)); return false; }
    if (msg.tag !== 'test') notiLog(id, msg);
    return true;
  } catch (e) { log('⚠ Push lỗi:', e.message); return false; }
}
// Lịch sử thông báo đã gửi tới từng thiết bị (giữ 30 ngày, tối đa 200), để xem lại ở mục Thông báo
function notiLog(id, msg) {
  const L = ACC.data.notiLog = ACC.data.notiLog || {}, now = Date.now();
  const a = (L[id] || []).filter(x => now - x.t < 30 * 864e5);
  a.unshift({ t: now, title: String(msg.title || '').slice(0, 160), body: String(msg.body || '').slice(0, 400), s: msg.s || '' });
  L[id] = a.slice(0, 200); accSave();
}
function pushOnce(id, key) {                                           // mỗi cảnh báo chỉ gửi 1 lần/ngày/thiết bị
  const day = vnDay(Date.now()); if (PUSH.day !== day) { PUSH.day = day; PUSH.sent.clear(); }
  const k = id + '|' + key; if (PUSH.sent.has(k)) return false; PUSH.sent.set(k, 1); return true;
}
async function pushBuy(ev) {
  if (!pushCount()) return;
  for (const [id, x] of Object.entries(ACC.data.push)) {
    if (x.buy === false || !pushOnce(id, 'r:' + ev.id)) continue;
    const n = [...PUSH.sent.keys()].filter(k => k.startsWith(id + '|r:')).length; if (n > 12) continue;   // tối đa ~12 báo mua/ngày
    await pushSend(id, { title: ev.title, body: ev.body, tag: ev.s + '-' + ev.k, s: ev.s });
  }
}
async function holdPlan(h) {
  const key = h.s + '|' + h.p + '|' + h.d, c = PUSH.plans.get(key);
  if (c && Date.now() - c.t < 10 * 60e3) return c.v;
  const tp = await tradePlan(h.s, h.p, h.d), H = tp.hold;
  const v = H ? { s: h.s, cost: h.p, stop: H.stop, tp: H.takeProfit, t2: H.t2, mode: H.mode, act: H.action, dist: tp.quality && tp.quality.distStrong ? tp.quality.flags.map(f => f.t) : [] } : null;
  PUSH.plans.set(key, { t: Date.now(), v }); return v;
}
const ALT_TXT = { up: 'Giá ≥', down: 'Giá ≤', pup: 'Tăng ≥', pdn: 'Giảm ≥' };
async function holdScan(b) {
  if (PUSH.busy || !b.session || !inSession() || !pushCount()) return;
  PUSH.busy = true;
  try {
    const m = vnMin(), now = Date.now(), bySym = new Map(b.stocks.map(s => [s.s, s]));
    for (const [id, x] of Object.entries(ACC.data.push)) {
      if (x.holdOn !== false) for (const h of x.hold || []) {
        const st = bySym.get(h.s); if (!st || !(st.last > 0)) continue;
        let hp; try { hp = await holdPlan(h); } catch { continue; } if (!hp) continue;
        for (const e of TA.holdEvents(hp, st, TA.ringChg(RING.get(h.s), now, 15), m))
          if (pushOnce(id, `h:${h.s}:${e.k}`)) await pushSend(id, { title: e.title, body: e.body, tag: h.s + '-' + e.k, s: h.s });
      }
      for (const a of x.alerts || []) {
        const st = bySym.get(a.s); if (!st || !(st.last > 0)) continue;
        const hit = a.t === 'up' ? st.last >= a.v : a.t === 'down' ? st.last <= a.v : a.t === 'pup' ? st.pct >= a.v : a.t === 'pdn' ? st.pct <= -a.v : false;
        if (hit && pushOnce(id, 'a:' + a.id)) await pushSend(id, { title: `🔔 CẢNH BÁO GIÁ · ${a.s} ${ALT_TXT[a.t]} ${a.t === 'pup' || a.t === 'pdn' ? a.v + '%' : (+a.v).toFixed(2)}`, body: `${a.s} đang ở ${st.last.toFixed(2)} (${st.pct >= 0 ? '+' : ''}${st.pct.toFixed(2)}%)`, tag: 'al-' + a.id, s: a.s });
      }
    }
  } finally { PUSH.busy = false; }
}
function pushCfgClean(j) {
  const hold = (Array.isArray(j.hold) ? j.hold : []).slice(0, 30).map(h => ({ s: cleanSym(h.s), q: +h.q || 0, p: +h.p || 0, d: String(h.d || '').slice(0, 10) })).filter(h => h.s && h.p > 0);
  const alerts = (Array.isArray(j.alerts) ? j.alerts : []).slice(0, 50).map(a => ({ id: String(a.id).slice(0, 30), s: cleanSym(a.s), t: String(a.t), v: +a.v })).filter(a => a.s && ALT_TXT[a.t] && a.v > 0);
  return { buy: j.buy !== false, holdOn: j.holdOn !== false, mkt: j.mkt !== false, info: j.info !== false, hold, alerts };
}
const pushId = ep => crypto2.createHash('sha256').update(String(ep)).digest('hex').slice(0, 20);
async function handlePush(req, res, p) {
  await accLoad();
  if (p === '/api/push/key') return json(res, { key: vapid().pub });
  const j = await readBody(req, 30000);
  const ep = String((j.sub && j.sub.endpoint) || j.endpoint || ''), id = pushId(ep);
  ACC.data.push = ACC.data.push || {};
  if (p === '/api/push/sub' && req.method === 'POST') {
    let host = ''; try { const u = new URL(ep); if (u.protocol === 'https:') host = u.hostname; } catch {}
    if (!PUSH_HOST.test(host) && host !== process.env.PUSH_TEST_HOST) return json(res, { error: 'Dịch vụ thông báo không được hỗ trợ' }, 400);
    const k = (j.sub && j.sub.keys) || {};
    if (!/^[A-Za-z0-9_-]{80,100}=*$/.test(k.p256dh || '') || !/^[A-Za-z0-9_-]{16,30}=*$/.test(k.auth || '')) return json(res, { error: 'Khoá thông báo không hợp lệ' }, 400);
    if (!ACC.data.push[id] && pushCount() >= 300) return json(res, { error: 'Quá nhiều thiết bị đăng ký' }, 429);
    ACC.data.push[id] = { sub: { endpoint: ep, keys: { p256dh: k.p256dh, auth: k.auth } }, ...pushCfgClean(j), t: Date.now(), key: vapid().pub };
    await accSave(); startLoop();
    return json(res, { ok: true, id });
  }
  const x = ACC.data.push[id];
  if (p === '/api/push/cfg' && req.method === 'POST') {
    if (!x) return json(res, { ok: false, known: false });
    const nx = pushCfgClean(j), changed = JSON.stringify([x.buy, x.holdOn, x.hold, x.alerts]) !== JSON.stringify([nx.buy, nx.holdOn, nx.hold, nx.alerts]);
    if (changed) { Object.assign(x, nx, { t: Date.now() }); accSave(); }
    return json(res, { ok: true, known: true, key: vapid().pub });
  }
  if (p === '/api/push/unsub' && req.method === 'POST') { if (x) { delete ACC.data.push[id]; await accSave(); } return json(res, { ok: true }); }
  if (p === '/api/push/log' && req.method === 'POST') {
    const L = (ACC.data.notiLog || {})[id] || [];
    if (j.clear) { if (L.length) { delete ACC.data.notiLog[id]; await accSave(); } return json(res, { ok: true, list: [] }); }
    return json(res, { ok: true, list: L });
  }
  if (p === '/api/push/test' && req.method === 'POST') {
    if (!x) return json(res, { ok: false, known: false });
    const ok = await pushSend(id, { title: '✅ Sóng · Thông báo đã hoạt động', body: 'Từ giờ Sóng sẽ báo cho Anh/chị khi mã trong danh mục cần bán và khi có mã đang chạy để mua kịp giá.', tag: 'test' });
    return json(res, { ok });
  }
  return json(res, { error: 'Không có' }, 404);
}

/* ---------- HTTP ---------- */
const MIME = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const json = (res, obj, code = 200) => {
  let body = Buffer.from(JSON.stringify(obj));
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (body.length > 1024 && res.req && /\bgzip\b/.test(res.req.headers['accept-encoding'] || '')) { body = zlib.gzipSync(body, { level: 6 }); h['Content-Encoding'] = 'gzip'; h.Vary = 'Accept-Encoding'; }
  res.writeHead(code, h); res.end(body);
};
const cleanSym = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);

// Mật khẩu tuỳ chọn: đặt biến môi trường SITE_PASSWORD trên Render (tên đăng nhập gõ gì cũng được)
const crypto = require('crypto');
function authOK(req) {
  const pw = process.env.SITE_PASSWORD; if (!pw) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const given = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(pw).digest();
  return crypto.timingSafeEqual(a, b);
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname, q = u.searchParams;
  if (p !== '/api/health' && !authOK(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Song", charset="UTF-8"', 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Cần mật khẩu để vào Sóng');
  }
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
    if (p === '/api/market') { const m = await market(); const mood = await newsMood().catch(() => null); return json(res, { ...m, mood }); }
    if (p === '/api/sectors') return json(res, await sectors());
    if (p === '/api/classify') return json(res, await classify());
    if (p === '/api/plan') return json(res, await tradePlan(cleanSym(q.get('symbol')), parseFloat(q.get('cost')) || 0, String(q.get('date') || '').slice(0, 10)));
    if (p === '/api/sectorpicks') {
      const qs = String(q.get('quad') || 'lead,improve').split(',').filter(x => ['lead', 'improve', 'weak', 'lag'].includes(x));
      return json(res, await sectorPicks(qs.length ? qs : ['lead', 'improve']));
    }
    if (p === '/api/news') { const sym = cleanSym(q.get('symbol')); return json(res, sym ? { items: await stockNews(sym) } : await news()); }
    if (p === '/api/analyze') {
      const sym = cleanSym(q.get('symbol')); await getBoard();
      const st = lastBoard.stocks.find(x => x.s === sym);
      if (!st) return json(res, { error: `Không tìm thấy mã ${sym}` }, 404);
      const r = await evalStock(st, await evalCtx());
      return r ? json(res, r) : json(res, { error: 'Chưa đủ dữ liệu lịch sử' }, 404);
    }
    if (p === '/api/breadth') return json(res, await breadth());
    if (p === '/api/stockstat') return json(res, await stockStat(cleanSym(q.get('symbol'))));
    if (p === '/api/backtest') {
      const ex = ['HOSE', 'HNX', 'UPCOM'].includes(q.get('ex')) ? q.get('ex') : 'HOSE';
      const top = Math.min(300, Math.max(20, parseInt(q.get('top')) || 100));
      return json(res, await backtest(ex, top));
    }
    if (p.startsWith('/api/auth/') || p === '/api/sync') return await handleAccount(req, res, p);
    if (p.startsWith('/api/push/')) return await handlePush(req, res, p);
    if (p === '/api/journal') return json(res, await journalReport());
    if (p === '/api/research/dist') return json(res, await distStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 150))));
    if (p === '/api/macro') return json(res, await macroNews());
    if (p === '/api/research/mood') return json(res, await moodStudy());
    if (p === '/api/accdist') return json(res, await accDist());
    if (p === '/api/research/accum') return json(res, await accumStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 150))));
    if (p === '/api/research/ceil') return json(res, await ceilStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 250))));
    if (p === '/api/research/run3') return json(res, await run3Study(Math.max(20, Math.min(300, +u.searchParams.get('top') || 200))));
    if (p === '/api/research/buyrule') return json(res, await buyRuleStudy(Math.max(20, Math.min(300, +u.searchParams.get('top') || 150))));
    if (p === '/api/research/mktmove') return json(res, await mktMoveStudy());
    if (p === '/api/research/pull') return json(res, await pullStudy(Math.max(20, Math.min(300, +u.searchParams.get('top') || 120))));
    if (p === '/api/research/radar') return json(res, await radarStudy());
    if (p === '/api/research/entry') return json(res, await entryStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 200))));
    if (p === '/api/research/prerun') return json(res, await preRunStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 200))));
    if (p === '/api/research/prebrk') return json(res, await preBrkStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 150))));
    if (p === '/api/research/trend') return json(res, await trendStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 150))));
    if (p === '/api/research/diplong') return json(res, await dipLongStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 150))));
    if (p === '/api/research/dip') return json(res, await dipStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 150))));
    if (p === '/api/research/ratios') return json(res, await ratiosRaw(cleanSym(u.searchParams.get('symbol') || 'FPT')));
    if (p === '/api/research/chase') return json(res, await chaseStudy(Math.max(20, Math.min(400, +u.searchParams.get('top') || 150))));
    if (p === '/api/radar') return json(res, { day: RADAR.day, list: RADAR.day === vnDay(Date.now()) ? RADAR.list : [] });
    if (p === '/api/portfolio' && req.method === 'POST') {
      let body = ''; for await (const ch of req) { body += ch; if (body.length > 50000) break; }
      let j = {}; try { j = JSON.parse(body); } catch {}
      return json(res, await portfolioReport(j.holdings));
    }
    if (p === '/api/chat' && req.method === 'POST') {
      let body = ''; for await (const ch of req) { body += ch; if (body.length > 20000) break; }
      let j = {}; try { j = JSON.parse(body); } catch {}
      return json(res, await chat(j.q, j.history, j.portfolio));
    }
    if (p === '/api/health') return json(res, { ok: true, session: inSession(), lastBoard: lastBoard && lastBoard.t, src: lastBoard && lastBoard.src, ai: !!process.env.ANTHROPIC_API_KEY, accounts: ACC.mode, push: pushCount() });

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
    // Giữ web thức trong giờ giao dịch (gói miễn phí của Render ngủ sau 15 phút không có truy cập)
    const self = process.env.RENDER_EXTERNAL_URL;
    if (self && process.env.KEEPALIVE !== 'off') setInterval(() => {
      const d = vnNow(), wd = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (wd && wd !== 6 && m >= 510 && m <= 920) fetch(self + '/api/health').catch(() => {});
    }, 10 * 60e3);
    getBoard().then(b => {
      log(`Bảng giá sẵn sàng: ${b.stocks.length} mã, nguồn ${b.src}`);
      // chạy sẵn kiểm định để thẻ "Theo xu hướng chung" và chatbot có số liệu
      setTimeout(async () => {
        await sectorMap().catch(() => {});
        await backtest('HOSE', 100).then(r => log(`Kiểm định sẵn sàng: ${r.used} mã`)).catch(e => log('⚠ Kiểm định lỗi:', e.message));
        await Promise.allSettled([sectors(), scan('HOSE', 100), news(), market(), breadth()]);
        await newsMood().catch(() => {});
        await sectorPicks(['lead', 'improve']).catch(() => {});
        await classify().catch(() => {});
        log('Đã chạy sẵn: ngành, bộ lọc, tin tức, xu hướng');
        await accLoad().then(() => { if (pushCount()) { log(`Thông báo: ${pushCount()} thiết bị đã đăng ký, bật quét nền`); startLoop(); } }).catch(() => {});
      }, 2000);
    }).catch(e => log('⚠ Chưa tải được bảng giá:', e.message));
  });
}
module.exports = { handle, _mkt: { mktTick: (b) => mktTick(b), mktNewsTick: () => mktNewsTick(), mktRegimeTick: (a, b) => mktRegimeTick(a, b), gomAlertTick: (a, b) => gomAlertTick(a, b), infoTick: (a, b, c) => infoTick(a, b, c), MKT }, tradePlan, prevStopOf, _setBoard: b => { lastBoard = b; }, normVPS, mergeLive, analyze: TA.analyze, _cache: cache, _acc: ACC, _macro: { macroGroups, macroFor, imgOf }, _radarAdd: radarAdd, _radar: { radarTick, RADAR, RING, LIQ } };
