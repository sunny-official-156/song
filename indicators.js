/* Chỉ báo kỹ thuật dùng chung cho trình duyệt (window.TA) và máy chủ (require) */
(function (root) {
  'use strict';
  const nulls = n => new Array(n).fill(null);

  function sma(a, n) {
    const o = nulls(a.length); let s = 0;
    for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) o[i] = s / n; }
    return o;
  }
  function ema(a, n) {
    const o = nulls(a.length), k = 2 / (n + 1); let e = null, s = 0;
    for (let i = 0; i < a.length; i++) {
      if (i < n - 1) { s += a[i]; continue; }
      if (i === n - 1) { s += a[i]; e = s / n; } else e = a[i] * k + e * (1 - k);
      o[i] = e;
    }
    return o;
  }
  function rsi(a, n = 14) {
    const o = nulls(a.length); if (a.length <= n) return o;
    let g = 0, l = 0;
    for (let i = 1; i <= n; i++) { const d = a[i] - a[i - 1]; if (d > 0) g += d; else l -= d; }
    g /= n; l /= n; o[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    for (let i = n + 1; i < a.length; i++) {
      const d = a[i] - a[i - 1];
      g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
      o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    }
    return o;
  }
  function macd(a, f = 12, s = 26, sg = 9) {
    const ef = ema(a, f), es = ema(a, s);
    const m = a.map((_, i) => ef[i] != null && es[i] != null ? ef[i] - es[i] : null);
    const st = m.findIndex(x => x != null), sig = nulls(a.length);
    if (st >= 0) ema(m.slice(st), sg).forEach((v, i) => { sig[st + i] = v; });
    return { macd: m, signal: sig, hist: m.map((v, i) => v != null && sig[i] != null ? v - sig[i] : null) };
  }
  function bollinger(a, n = 20, k = 2) {
    const mid = sma(a, n), up = nulls(a.length), lo = nulls(a.length);
    for (let i = n - 1; i < a.length; i++) {
      let s = 0; for (let j = i - n + 1; j <= i; j++) s += (a[j] - mid[i]) ** 2;
      const sd = Math.sqrt(s / n); up[i] = mid[i] + k * sd; lo[i] = mid[i] - k * sd;
    }
    return { mid, up, lo };
  }

  // Tổng hợp tín hiệu từ nến ngày. Trả null nếu chưa đủ 30 phiên.
  function analyze(bars) {
    if (!bars || bars.length < 30) return null;
    const c = bars.map(b => b.c), v = bars.map(b => b.v), i = c.length - 1, p = c[i];
    const ma20 = sma(c, 20), ma50 = sma(c, 50), r = rsi(c), m = macd(c);
    const prevV = v.slice(Math.max(0, i - 20), i), avgV20 = prevV.reduce((x, y) => x + y, 0) / (prevV.length || 1);
    const win = bars.slice(Math.max(0, i - 20), i);
    const hi20 = Math.max(...win.map(b => b.h)), lo20 = Math.min(...win.map(b => b.l));
    const volRatio = avgV20 > 0 ? v[i] / avgV20 : null;
    const sig = []; let score = 0;
    const add = (k, t, w) => { sig.push({ k, t, pos: Math.sign(w) }); score += w; };

    if (ma20[i] != null) score += p > ma20[i] ? 1 : -1;
    if (ma50[i] != null) score += p > ma50[i] ? 1 : -1;
    if (ma50[i] != null && ma50[i - 1] != null) {
      if (ma20[i] > ma50[i] && ma20[i - 1] <= ma50[i - 1]) add('golden', 'MA20 cắt lên MA50', 2);
      if (ma20[i] < ma50[i] && ma20[i - 1] >= ma50[i - 1]) add('death', 'MA20 cắt xuống MA50', -2);
    }
    let cross = 0;
    for (let j = Math.max(1, i - 2); j <= i; j++) {
      const h0 = m.hist[j - 1], h1 = m.hist[j];
      if (h0 == null || h1 == null) continue;
      if (h1 > 0 && h0 <= 0) cross = 1; else if (h1 < 0 && h0 >= 0) cross = -1;
    }
    if (cross > 0) add('macdUp', 'MACD cắt lên đường tín hiệu', 2);
    else if (cross < 0) add('macdDown', 'MACD cắt xuống đường tín hiệu', -2);
    else if (m.hist[i] != null) score += m.hist[i] > 0 ? 1 : -1;
    if (r[i] != null && r[i] < 30) add('oversold', 'RSI quá bán (<30)', 1);
    if (r[i] != null && r[i] > 70) add('overbought', 'RSI quá mua (>70)', -1);
    if (volRatio != null && volRatio >= 2) {
      if (p >= c[i - 1]) add('volUp', `Khối lượng đột biến ×${volRatio.toFixed(1)} kèm tăng giá`, 1);
      else add('volDown', `Khối lượng đột biến ×${volRatio.toFixed(1)} kèm giảm giá`, -1);
    }
    if (p > hi20) add('breakout', 'Vượt đỉnh 20 phiên', 2);
    if (p < lo20) add('breakdown', 'Thủng đáy 20 phiên', -2);

    const verdict = score >= 4 ? 'Tích cực mạnh' : score >= 2 ? 'Tích cực' : score <= -4 ? 'Tiêu cực mạnh' : score <= -2 ? 'Tiêu cực' : 'Trung tính';
    const pctFrom = k => c[i - k] ? (p / c[i - k] - 1) * 100 : null;
    return {
      price: p, rsi: r[i], ma20: ma20[i], ma50: ma50[i], macd: m.macd[i], macdSig: m.signal[i], macdHist: m.hist[i],
      volRatio, hi20, lo20, chg5: pctFrom(5), chg20: pctFrom(20), chg60: pctFrom(60), score, verdict, signals: sig,
    };
  }

  function atr(bars, n = 14) {
    const o = nulls(bars.length); if (bars.length <= n) return o;
    const tr = bars.map((b, i) => i ? Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)) : b.h - b.l);
    let a = 0; for (let i = 1; i <= n; i++) a += tr[i]; a /= n; o[n] = a;
    for (let i = n + 1; i < bars.length; i++) { a = (a * (n - 1) + tr[i]) / n; o[i] = a; }
    return o;
  }

  /* ---- Xu hướng thị trường (áp cho VN-Index) ----
     Điểm -5..+5 = giá so MA20, giá so MA50, MA20 dốc lên/xuống (5 phiên), MACD so tín hiệu, giá so MA200 */
  const REG = ['Giảm mạnh', 'Giảm', 'Đi ngang', 'Tăng', 'Tăng mạnh'];
  const regIdx = s => s >= 4 ? 4 : s >= 2 ? 3 : s >= -1 ? 2 : s >= -3 ? 1 : 0;
  function regimeSeries(bars) {
    const c = bars.map(b => b.c), ma20 = sma(c, 20), ma50 = sma(c, 50), ma200 = sma(c, 200), h = macd(c).hist;
    return c.map((p, i) => {
      if (ma50[i] == null || i < 5 || ma20[i - 5] == null || h[i] == null) return null;
      let s = (p > ma20[i] ? 1 : -1) + (p > ma50[i] ? 1 : -1) + (ma20[i] > ma20[i - 5] ? 1 : -1) + (h[i] > 0 ? 1 : -1);
      if (ma200[i] != null) s += p > ma200[i] ? 1 : -1;
      return s;
    });
  }
  /* ---- Điểm kỹ thuật của từng mã theo từng phiên (để kiểm định) ----
     ±1 giá/MA20, ±1 giá/MA50, ±1 MACD, +2 vượt đỉnh 20 phiên, −2 thủng đáy 20 phiên */
  const SB = ['Tiêu cực', 'Trung tính', 'Tích cực'];
  const sbIdx = s => s >= 2 ? 2 : s <= -2 ? 0 : 1;
  function stockScoreSeries(bars) {
    const c = bars.map(b => b.c), ma20 = sma(c, 20), ma50 = sma(c, 50), h = macd(c).hist;
    return c.map((p, i) => {
      if (ma50[i] == null || h[i] == null || i < 21) return null;
      let hi = -Infinity, lo = Infinity;
      for (let j = i - 20; j < i; j++) { if (bars[j].h > hi) hi = bars[j].h; if (bars[j].l < lo) lo = bars[j].l; }
      return (p > ma20[i] ? 1 : -1) + (p > ma50[i] ? 1 : -1) + (h[i] > 0 ? 1 : -1) + (p > hi ? 2 : 0) - (p < lo ? 2 : 0);
    });
  }
  function stats(arr) {
    if (!arr.length) return { n: 0, up: null, avg: null, med: null };
    const s = arr.slice().sort((a, b) => a - b);
    return { n: arr.length, up: arr.filter(x => x > 0).length / arr.length * 100, avg: arr.reduce((a, b) => a + b, 0) / arr.length, med: s[s.length >> 1] };
  }

  const api = { sma, ema, rsi, macd, bollinger, atr, analyze, REG, regIdx, regimeSeries, SB, sbIdx, stockScoreSeries, stats };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TA = api;
})(this);
