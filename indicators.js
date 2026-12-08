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

  /* ---- Kế hoạch giao dịch theo kỹ thuật ----
     Hỗ trợ/kháng cự = đỉnh/đáy cục bộ (gộp các mức gần nhau trong 0,6×ATR) + MA20/MA50 + đỉnh 52 tuần */
  function tickOf(p, ex) { return ex && ex !== 'HOSE' ? 0.1 : p < 10 ? 0.01 : p < 50 ? 0.05 : 0.1; }
  const rDown = (p, t) => +(Math.floor(p / t + 1e-6) * t).toFixed(2);
  const rUp = (p, t) => +(Math.ceil(p / t - 1e-6) * t).toFixed(2);
  function pivots(bars, k = 3, look = 160) {
    const n = bars.length, lows = [], highs = [];
    for (let i = Math.max(k, n - look); i < n - k; i++) {
      let L = true, Hh = true;
      for (let j = i - k; j <= i + k; j++) { if (bars[j].l < bars[i].l) L = false; if (bars[j].h > bars[i].h) Hh = false; }
      if (L) lows.push({ p: bars[i].l, i, src: 'đáy cũ' }); if (Hh) highs.push({ p: bars[i].h, i, src: 'đỉnh cũ' });
    }
    return { lows, highs };
  }
  function cluster(lv, tol) {
    const s = lv.slice().sort((a, b) => a.p - b.p), out = [];
    for (const x of s) {
      const g = out[out.length - 1];
      if (g && x.p - g.hiP <= tol) { g.n++; g.sum += x.p; g.hiP = x.p; g.last = Math.max(g.last, x.i || 0); if (x.src !== 'đáy cũ' && x.src !== 'đỉnh cũ') g.src = x.src; }
      else out.push({ n: 1, sum: x.p, hiP: x.p, last: x.i || 0, src: x.src });
    }
    return out.map(g => ({ p: g.sum / g.n, n: g.n, src: g.src, last: g.last }));
  }
  function plan(bars, ex) {
    if (!bars || bars.length < 60) return null;
    const c = bars.map(b => b.c), i = c.length - 1, p = c[i];
    const m20 = sma(c, 20)[i], m50 = sma(c, 50)[i], at = atr(bars)[i], r = rsi(c)[i];
    if (!at) return null;
    const t = tickOf(p, ex), tol = 0.6 * at;
    const pv = pivots(bars);
    const supRaw = pv.lows.filter(x => x.p < p - 0.15 * at);
    if (m20 < p) supRaw.push({ p: m20, i, src: 'MA20' }); if (m50 && m50 < p) supRaw.push({ p: m50, i, src: 'MA50' });
    const resRaw = pv.highs.filter(x => x.p > p + 0.15 * at);
    const hi52 = Math.max(...bars.slice(-250).map(b => b.h));
    if (hi52 > p + 0.15 * at) resRaw.push({ p: hi52, i, src: 'đỉnh 52 tuần' });
    if (m20 > p) resRaw.push({ p: m20, i, src: 'MA20' }); if (m50 && m50 > p) resRaw.push({ p: m50, i, src: 'MA50' });
    const sup = cluster(supRaw, tol).sort((a, b) => b.p - a.p), res = cluster(resRaw, tol).sort((a, b) => a.p - b.p);
    const trend = p > m20 && m20 > m50 ? 'up' : p < m20 && m20 < m50 ? 'down' : 'side';
    const vols = bars.slice(-21, -1).map(b => b.v), avgV = vols.reduce((a, b) => a + b, 0) / (vols.length || 1);
    const after = (lv, x) => lv.filter(v => v.p > x).sort((a, b) => a.p - b.p);
    const mkTargets = (entry, stop) => {
      const risk = entry - stop, up = after(res, entry + 0.8 * risk);
      const t1 = up[0] ? up[0].p : entry + 2 * risk;
      const t2 = up.find(v => v.p > t1 + 0.5 * at)?.p || Math.max(t1 + risk, entry + 3 * risk);
      return { t1: rDown(t1, t), t2: rDown(t2, t), rr: (t1 - entry) / risk };
    };
    // 1) mua khi điều chỉnh về hỗ trợ gần nhất (trong khoảng 0,2–3 ATR dưới giá)
    let pull = null;
    const s1 = sup.find(s => p - s.p >= 0.2 * at && p - s.p <= 3 * at) || sup[0];
    if (s1) {
      const lo = rUp(s1.p, t), hi = rDown(Math.min(s1.p + 0.5 * at, p), t), entry = (lo + hi) / 2;
      const stop = rDown(Math.max(s1.p - at, entry * 0.92), t);
      pull = { lo, hi, ref: s1.src, stop, risk: (entry - stop) / entry * 100, dist: (hi / p - 1) * 100, ...mkTargets(entry, stop) };
    }
    // 2) mua khi vượt kháng cự gần nhất kèm khối lượng lớn
    let brk = null;
    const r1 = res[0];
    if (r1 && r1.p - p <= 4 * at) {
      const entry = rUp(r1.p + 0.1 * at, t), stop = rDown(Math.max(r1.p - 1.5 * at, entry * 0.93), t);
      brk = { entry, ref: r1.src, stop, risk: (entry - stop) / entry * 100, dist: (entry / p - 1) * 100, vol: avgV * 1.5, ...mkTargets(entry, stop) };
    }
    const notes = [];
    if (trend === 'up') notes.push('Xu hướng tăng (giá > MA20 > MA50): ưu tiên mua khi giá điều chỉnh về vùng hỗ trợ, hoặc khi vượt kháng cự kèm khối lượng lớn.');
    else if (trend === 'down') notes.push(`Xu hướng giảm (giá < MA20 < MA50): chưa nên mua mới. Tín hiệu xác nhận đảo chiều là giá đóng cửa trên MA20 (${m20.toFixed(2)})${m50 ? ` và sau đó trên MA50 (${m50.toFixed(2)})` : ''}.`);
    else notes.push('Xu hướng chưa rõ: nếu mua thì mua gần hỗ trợ, bán bớt gần kháng cự, giữ tỷ trọng nhỏ.');
    if (r > 75) notes.push(`RSI ${r.toFixed(0)}: đang quá mua, tránh mua đuổi, nên chờ điều chỉnh.`);
    else if (r < 30) notes.push(`RSI ${r.toFixed(0)}: đang quá bán, có thể có nhịp hồi nhưng chưa phải tín hiệu đảo chiều.`);
    if (pull && pull.rr < 1.5) notes.push('Tỷ lệ lãi/rủi ro của điểm mua điều chỉnh thấp (< 1,5): kháng cự phía trên khá gần.');
    return {
      price: p, ex, tick: t, trend, trendLabel: { up: 'Tăng', side: 'Đi ngang', down: 'Giảm' }[trend], ma20: m20, ma50: m50, atr: at, rsi: r, avgVol20: avgV,
      supports: sup.slice(0, 3).map(s => ({ p: rDown(s.p, t), src: s.src, n: s.n })), resistances: res.slice(0, 3).map(s => ({ p: rDown(s.p, t), src: s.src, n: s.n })),
      pull, brk, notes,
    };
  }

  /* ---- Dòng tiền: Chaikin Money Flow & độ dốc OBV ---- */
  function cmf(bars, n = 20) {
    const i = bars.length - 1; if (i < n) return null;
    let mfv = 0, v = 0;
    for (let k = i - n + 1; k <= i; k++) { const b = bars[k], r = b.h - b.l; mfv += (r > 0 ? ((b.c - b.l) - (b.h - b.c)) / r : 0) * b.v; v += b.v; }
    return v ? mfv / v : null;
  }
  function obvTrend(bars, n = 20) {
    const i = bars.length - 1; if (i < n + 1) return null;
    let o = 0, sv = 0; const arr = [0];
    for (let k = 1; k <= i; k++) { o += Math.sign(bars[k].c - bars[k - 1].c) * bars[k].v; arr.push(o); }
    for (let k = i - n + 1; k <= i; k++) sv += bars[k].v;
    return sv ? (arr[i] - arr[i - n]) / sv : null;           // −1..1: tỷ lệ khối lượng nghiêng về phiên tăng
  }
  /* ---- Xu hướng khung tuần: MA10 tuần & MA30 tuần ---- */
  function weekly(bars) {
    const wk = new Map();
    for (const b of bars) { const d = new Date(b.t * 1000 + 7 * 3600e3); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); wk.set(d.toISOString().slice(0, 10), b.c); }
    const c = [...wk.values()], i = c.length - 1; if (i < 12) return null;
    const m10 = sma(c, 10)[i], m30 = c.length >= 30 ? sma(c, 30)[i] : null, m10p = sma(c, 10)[i - 2];
    const up = c[i] > m10 && (m30 == null ? m10 > m10p : m10 > m30), down = c[i] < m10 && (m30 == null ? m10 < m10p : m10 < m30);
    return { up, down, label: up ? 'Tăng' : down ? 'Giảm' : 'Đi ngang', ma10: m10, ma30: m30, weeks: c.length };
  }
  /* ---- Mô phỏng lịch sử của chính mã này: mua ở giá đóng cửa, chốt lời +up / cắt lỗ −dn, tối đa H phiên.
     Chỉ được bán từ phiên T+2. Nếu cùng phiên chạm cả hai mức thì tính là lỗ (thận trọng). ---- */
  function simPlan(bars, up, dn, H = 20, sameTrend = null) {
    const n = bars.length, c = bars.map(b => b.c), m20 = sma(c, 20), m50 = sma(c, 50);
    const st = i => m50[i] == null ? null : c[i] > m20[i] && m20[i] > m50[i] ? 'up' : c[i] < m20[i] && m20[i] < m50[i] ? 'down' : 'side';
    const run = cond => {
      const rets = [];
      for (let i = Math.max(60, n - 420); i < n - 3; i++) {
        if (cond && st(i) !== cond) continue;
        const e = c[i], tp = e * (1 + up), sl = e * (1 - dn); let r = null;
        for (let j = i + 2; j <= Math.min(i + H, n - 1); j++) { if (bars[j].l <= sl) { r = -dn; break; } if (bars[j].h >= tp) { r = up; break; } }
        if (r === null) { if (i + H > n - 1) continue; r = c[i + H] / e - 1; }
        rets.push(r);
      }
      return rets;
    };
    let rets = sameTrend ? run(sameTrend) : [], scope = 'cùng xu hướng';
    if (rets.length < 30) { rets = run(null); scope = 'mọi phiên'; }
    if (!rets.length) return null;
    return { n: rets.length, win: rets.filter(x => x > 0).length / rets.length * 100, exp: rets.reduce((a, b) => a + b, 0) / rets.length * 100, scope };
  }
  /* ---- Điểm Sóng 0–100 ---- */
  // Nhãn mức điểm chỉ mô tả SỨC MẠNH, không phải lệnh mua/bán (quyết định mua nằm ở phần Điều kiện mua) — tránh nhầm "điểm 76 = Mua" khi mã chưa đủ điều kiện
  const TIERS = [[75, 'Rất mạnh', 2], [62, 'Khá mạnh', 1], [48, 'Trung tính', 0], [35, 'Yếu', -1], [-1, 'Rất yếu', -2]];
  function songScore(o) {
    const p = o.plan, cl = (x, a, b) => Math.max(a, Math.min(b, x)), parts = [];
    // 1. Xu hướng (25)
    let tr = 0; if (p) { if (p.price > p.ma20) tr += 7; if (p.ma20 > p.ma50) tr += 6; if (p.price > p.ma50) tr += 6; }
    if (o.wk && o.wk.up) tr += 6; else if (o.wk && !o.wk.down) tr += 3;
    parts.push({ k: 'Xu hướng ngày & tuần', v: tr, max: 25 });
    // 2. Động lượng & sức mạnh tương đối (20)
    let mo = o.rs20 == null ? 6 : cl((o.rs20 + 10) / 20, 0, 1) * 12;
    if (o.macdHist != null && o.macdHist > 0) mo += 4;
    if (p && p.rsi != null) mo += p.rsi >= 45 && p.rsi <= 70 ? 4 : p.rsi > 75 || p.rsi < 35 ? 0 : 2;
    parts.push({ k: 'Động lượng & sức mạnh so với VN-Index', v: mo, max: 20 });
    // 3. Dòng tiền (15)
    let mf = o.cmf == null ? 5 : cl((o.cmf + 0.2) / 0.4, 0, 1) * 10; if (o.obv != null) mf += o.obv > 0.05 ? 5 : o.obv > -0.05 ? 2.5 : 0;
    parts.push({ k: 'Dòng tiền (CMF, OBV)', v: mf, max: 15 });
    // 4. Bối cảnh thị trường & ngành (20)
    const cx = (o.mreg == null ? 5 : o.mreg * 2.5) + ({ lead: 10, improve: 7, weak: 4, lag: 0 }[o.quad] ?? 5);
    parts.push({ k: 'Thị trường & ngành', v: cx, max: 20 });
    // 5. Chất lượng kế hoạch (10)
    let pq = o.sim ? cl((o.sim.win - 35) / 30, 0, 1) * 6 : 3; const rr = p && p.pull ? p.pull.rr : null; pq += rr == null ? 1 : rr >= 2 ? 4 : rr >= 1.5 ? 2 : 0;
    parts.push({ k: 'Kế hoạch: xác suất lịch sử & lãi/rủi ro', v: pq, max: 10 });
    // 6. Cơ bản (10)
    let fu = 5;
    if (o.pe != null || o.pb != null) {
      const pe = o.pe, pb = o.pb;
      const a = pe == null ? 2.5 : pe <= 0 ? 0 : pe <= 12 ? 5 : pe <= 20 ? 4 : pe <= 30 ? 2 : 1;
      const b = pb == null ? 2.5 : pb < 1.5 ? 5 : pb < 3 ? 3 : pb < 5 ? 1.5 : 0;
      fu = a + b;
    }
    parts.push({ k: 'Định giá cơ bản (P/E, P/B)', v: fu, max: 10 });
    // 7. Tin tức: cộng/trừ tối đa 8 điểm; tin rất xấu (khởi tố, huỷ niêm yết…) giới hạn tổng điểm ở mức "Tránh"
    if (o.news && o.news.n) parts.push({ k: 'Tin tức gần đây (±8)', v: Math.max(-8, Math.min(8, o.news.score * 8)), max: 8, signed: true });
    let total = Math.round(Math.max(0, Math.min(100, parts.reduce((s, x) => s + x.v, 0))));
    if (o.news && o.news.severe) total = Math.min(total, 30);
    const t = TIERS.find(x => total >= x[0]);
    return { total, tier: t[1], tone: t[2], parts: parts.map(x => ({ ...x, v: Math.round(x.v * 10) / 10 })) };
  }

  /* ---------- cảnh báo biến động trong phiên (dùng chung máy chủ & trình duyệt) ---------- */
  // Ghi giá vào "chuỗi" theo thời gian (mỗi ≥ 20 giây một mẫu, giữ 40 phút gần nhất)
  function ringPush(r, t, p) {
    if (!r || !(p > 0)) return;
    const l = r[r.length - 1];
    if (l && t - l.t < 20e3) { l.p = p; return; }
    r.push({ t, p });
    while (r.length && t - r[0].t > 40 * 60e3) r.shift();
  }
  // % thay đổi trong `mins` phút gần nhất; null nếu chưa đủ dữ liệu (cần ít nhất 60% khoảng thời gian)
  function ringChg(r, t, mins) {
    if (!r || r.length < 2) return null;
    const from = t - mins * 60e3; let i = 0;
    while (i < r.length - 1 && r[i].t < from) i++;
    if (i > 0 && r[i].t > from) i--;                    // lấy mẫu ngay trước mốc thời gian
    const a = r[i], b = r[r.length - 1];
    if (b.t - a.t < mins * 60e3 * 0.6 || !(a.p > 0)) return null;
    return (b.p / a.p - 1) * 100;
  }
  // Số phút giao dịch đã trôi qua (9:00–11:30, 13:00–14:45; m = phút trong ngày, giờ VN)
  function sessMin(m) { return Math.max(0, Math.min(m, 690) - 540) + Math.max(0, Math.min(m, 885) - 780); }
  // Nhịp khối lượng: GT khớp hôm nay so với mức "lẽ ra phải có" tới giờ này theo trung bình 20 phiên
  function paceOf(val, avg, m) {
    if (!(val > 0) || !(avg > 0)) return 0;
    const frac = Math.max(0.08, Math.min(1, sessMin(m) / 255));
    return val / (avg * frac);
  }
  // Cảnh báo cho 1 mã đang nắm giữ. h: {s, cost, stop, tp[], t2, mode, act}; st: giá trên bảng; chg15: % 15 phút; m: phút trong ngày
  function holdEvents(h, st, chg15, m) {
    const out = [], p = st && st.last; if (!h || !(p > 0)) return out;
    const f = x => (+x).toFixed(2);
    const pl = h.cost > 0 ? (p / h.cost - 1) * 100 : null;
    const plTxt = pl == null ? '' : ` Đang ${pl >= 0 ? 'lãi' : 'lỗ'} ${Math.abs(pl).toFixed(1)}% so với giá vốn.`;
    const wait = h.t2 ? ' Cổ phiếu chưa về tài khoản (chưa đủ T+2): đặt lệnh ngay khi hàng về.' : '';
    const late = m >= 855;                               // sau 14:15: sắp đóng cửa
    if (h.stop > 0 && p < h.stop) {
      const body = h.mode === 'new'
        ? `Giá ${f(p)} đã thủng điểm dừng ${f(h.stop)} (đặt theo giá vốn). Kỷ luật: bán cắt lỗ để giữ vốn.`
        : late ? `Sắp đóng cửa mà giá ${f(p)} vẫn dưới điểm dừng ${f(h.stop)}: theo kế hoạch nên bán (có thể đặt lệnh ATC).`
          : `Giá ${f(p)} đang dưới điểm dừng ${f(h.stop)}. Nếu tới gần cuối phiên vẫn dưới mức này thì bán cắt lỗ; nếu rơi thêm nhanh có thể bán trước một nửa.`;
      out.push({ k: late && h.mode !== 'new' ? 'stopclose' : 'stop', tone: 'dn', title: `🔴 KHUYẾN NGHỊ BÁN · ${h.s}: cắt lỗ`, body: body + plTxt + wait });
    } else if (h.stop > 0 && p <= h.stop * 1.015) {
      out.push({ k: 'near', tone: 'dn', title: `⚠️ CẢNH BÁO · ${h.s}: sắp chạm điểm dừng`, body: `Giá ${f(p)}, chỉ còn cách điểm dừng ${f(h.stop)} khoảng ${((p / h.stop - 1) * 100).toFixed(1)}%. Chuẩn bị sẵn lệnh bán nếu thủng.${plTxt}` });
    }
    const tp = (h.tp || []).filter(x => x > 0);
    const rebound = /hồi/.test(h.act || '');
    if (tp[0] && p >= tp[0] && rebound) {
      out.push({ k: 'rebound', tone: 'up', title: `🟠 KHUYẾN NGHỊ BÁN · ${h.s}: bán bớt khi hồi`, body: `Giá ${f(p)} đã hồi lên ${f(tp[0])} như kế hoạch "${h.act}". Tận dụng nhịp hồi để bán bớt.${plTxt}${wait}` });
    } else if (tp[1] && p >= tp[1] && (pl == null || pl > 0)) {
      out.push({ k: 'tp2', tone: 'up', title: `🟢 KHUYẾN NGHỊ BÁN · ${h.s}: chốt lời phần lớn`, body: `Giá ${f(p)} đã vượt mục tiêu thứ hai ${f(tp[1])}. Có thể chốt phần lớn, phần còn lại giữ với điểm dừng nâng lên.${plTxt}${wait}` });
    } else if (tp[0] && p >= tp[0] && (pl == null || pl > 0)) {
      out.push({ k: 'tp1', tone: 'up', title: `🟢 KHUYẾN NGHỊ BÁN · ${h.s}: chốt lời một phần`, body: `Giá ${f(p)} chạm kháng cự/mục tiêu ${f(tp[0])}. Có thể bán 1/3–1/2, phần còn lại giữ tiếp.${plTxt}${wait}` });
    }
    if (h.dist && h.dist.length) out.push({ k: 'distrib', tone: 'dn', title: `⚠️ CẢNH BÁO · ${h.s}: tín hiệu xả đáng chú ý`, body: `${h.dist.join('. ')}. Lịch sử 150 mã: sau tín hiệu này 3 tháng thường kém hơn mặt bằng. Nâng điểm dừng, không mua thêm; bán bớt nếu thủng hỗ trợ.${plTxt}${wait}` });
    if (st.floor && p <= st.floor) out.push({ k: 'drop', tone: 'dn', title: `⚠️ CẢNH BÁO · ${h.s}: giảm sàn`, body: `Giá ${f(p)} đang nằm sàn. Đừng bán hoảng loạn ở giá sàn nếu chưa thủng điểm dừng; nếu đã thủng, ưu tiên giữ kỷ luật.${plTxt}` });
    else if ((chg15 != null && chg15 <= -3) || st.pct <= -5) out.push({ k: 'drop', tone: 'dn', title: `⚠️ CẢNH BÁO · ${h.s}: rơi mạnh bất ngờ`, body: `Giá ${f(p)}, ${chg15 != null && chg15 <= -3 ? `giảm ${Math.abs(chg15).toFixed(1)}% chỉ trong 15 phút` : `giảm ${Math.abs(st.pct).toFixed(1)}% trong phiên`}. Xem tin tức và điểm dừng${h.stop ? ` (${f(h.stop)})` : ''} để quyết định.${plTxt}` });
    if (st.ceil && p >= st.ceil && (pl == null || pl > 0)) out.push({ k: 'ceil', tone: 'up', title: `💡 CÂN NHẮC CHỐT LỜI · ${h.s}: tăng trần`, body: `Giá ${f(p)} chạm trần. Nếu lãi đã tốt có thể chốt một phần; nếu dư mua trần lớn thì giữ tiếp.${plTxt}${wait}` });
    else if (((chg15 != null && chg15 >= 3) || st.pct >= 5) && (pl == null || pl > 0)) out.push({ k: 'spike', tone: 'up', title: `💡 CÂN NHẮC CHỐT LỜI · ${h.s}: tăng mạnh bất ngờ`, body: `Giá ${f(p)}, ${chg15 != null && chg15 >= 3 ? `tăng ${chg15.toFixed(1)}% trong 15 phút` : `tăng ${st.pct.toFixed(1)}% trong phiên`}. Cân nhắc chốt lời một phần hoặc nâng điểm dừng.${plTxt}${wait}` });
    return out;
  }

  /* ---------- Chất lượng xu hướng & chống "lùa gà" (tổng hợp Minervini, O'Neil, Wyckoff/VSA) ----------
     bars: [{t,o,h,l,c,v}] theo ngày; o: { rs (mạnh hơn VN-Index, % 20 phiên), atr, pivot (điểm bứt phá), liq (GT TB 20 phiên, đồng), ex } */
  const LIMIT = { HOSE: 7, HNX: 10, UPCOM: 15 };
  const dmy = t => { const d = new Date((t + 7 * 3600) * 1000); return ('0' + d.getUTCDate()).slice(-2) + '/' + ('0' + (d.getUTCMonth() + 1)).slice(-2); };
  // Thói quen giá của chính mã sau các phiên bứt phá (tăng ≥ 4%, khối lượng ≥ 1,5 lần TB 20 phiên)
  function spikeStats(bars, th = 4) {
    const n = bars.length, ev = [];
    for (let i = 21; i < n - 3; i++) {
      const pc = bars[i - 1].c; if (!(pc > 0)) continue;
      const ch = (bars[i].c / pc - 1) * 100; let av = 0; for (let k = i - 20; k < i; k++) av += bars[k].v; av /= 20;
      if (ch < th || !(av > 0) || bars[i].v < 1.5 * av) continue;
      const c0 = bars[i].c, nx = bars.slice(i + 1, i + 11);
      let streak = 0; for (let k = 0; k < nx.length && nx[k].c > (k ? nx[k - 1].c : c0); k++) streak++;
      const r = m => i + m < n ? (bars[i + m].c / c0 - 1) * 100 : null;
      const mx = Math.max(...nx.map(x => x.c)), pk = nx.findIndex(x => x.c === mx) + 1;
      const dip = nx.slice(0, 5).some(x => x.c < c0);
      ev.push({ t: bars[i].t, ch, streak, r3: r(3), r5: r(5), r10: r(10), peak: (mx / c0 - 1) * 100, pk, dip });
    }
    if (!ev.length) return { n: 0 };
    const avg = a => { const v = a.filter(x => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
    const win = k => { const v = ev.filter(e => e[k] != null); return v.length ? Math.round(v.filter(e => e[k] > 0).length / v.length * 100) : null; };
    return { n: ev.length, streak: avg(ev.map(e => e.streak)), r3: avg(ev.map(e => e.r3)), r5: avg(ev.map(e => e.r5)), r10: avg(ev.map(e => e.r10)),
      w3: win('r3'), w5: win('r5'), w10: win('r10'), peak: avg(ev.map(e => e.peak)), pk: avg(ev.map(e => e.pk)),
      dip: Math.round(ev.filter(e => e.dip).length / ev.length * 100), last: dmy(ev[ev.length - 1].t) };
  }
  function spikeText(sp, sym) {
    if (!sp || sp.n < 3) return '';
    const p = x => (x >= 0 ? '+' : '') + x.toFixed(1) + '%';
    return `Lịch sử ${sym}: ${sp.n} lần bứt phá tương tự, sau đó trung bình chỉ tăng liền thêm ${sp.streak.toFixed(1)} phiên; ${sp.dip}% số lần có nhịp lùi trong 5 phiên; giữ 3 phiên ${p(sp.r3)} (lãi ${sp.w3}% số lần), 10 phiên ${p(sp.r10)} (lãi ${sp.w10}% số lần); đỉnh trung bình ${p(sp.peak)} sau khoảng ${Math.round(sp.pk)} phiên.`;
  }
  // Đếm phiên phân phối (kiểu O'Neil): giảm ≥ 0,5% với khối lượng cao hơn phiên trước — dùng cho VN-Index
  function distDays(bars, look = 25) {
    let n = 0; for (let i = Math.max(1, bars.length - look); i < bars.length; i++) { const x = bars[i], p = bars[i - 1]; if (x.c < p.c * 0.995 && x.v > p.v && x.v > 0) n++; }
    return n;
  }
  /* Dấu hiệu GOM HÀNG tại phiên i (dùng cho cả hiển thị lẫn nghiên cứu):
     spring (Wyckoff): thủng đáy 30 phiên rồi đóng cửa lại trên đáy đó; pocket pivot (Morales & Kacher): phiên tăng có KL > mọi phiên giảm 10 phiên trước, giá trên MA50;
     updn (IBD): tổng KL phiên tăng / phiên giảm 50 phiên ≥ 1,3 khi giá chưa chạy (cách đáy 50 phiên ≤ 15%); obvDiv: giá 20 phiên đi ngang/giảm nhưng OBV tăng;
     stopVol (VSA): phiên giảm KL ≥ 2× TB mà đóng cửa nửa trên cây nến, sau nhịp giảm ≥ 10%. */
  function accumAt(bars, i) {
    if (i < 60) return null;
    const x = bars[i], C = k => bars[k].c, V = k => bars[k].v;
    let av20 = 0; for (let k = i - 20; k < i; k++) av20 += V(k); av20 /= 20;
    const ma50 = (() => { let s = 0; for (let k = i - 49; k <= i; k++) s += C(k); return s / 50; })();
    const lo30 = Math.min(...bars.slice(i - 30, i).map(z => z.l)), rg = x.h - x.l, up = x.c > C(i - 1);
    const out = {};
    out.spring = x.l < lo30 && x.c > lo30 && rg > 0 && (x.c - x.l) / rg >= 0.5;
    let maxDn = 0; for (let k = i - 10; k < i; k++) if (C(k) < C(k - 1)) maxDn = Math.max(maxDn, V(k));
    out.pocket = up && maxDn > 0 && x.v > maxDn && x.c >= ma50 && x.c <= ma50 * 1.1;
    let vu = 0, vd = 0; for (let k = i - 49; k <= i; k++) { if (C(k) > C(k - 1)) vu += V(k); else if (C(k) < C(k - 1)) vd += V(k); }
    const lo50 = Math.min(...bars.slice(i - 49, i + 1).map(z => z.l));
    out.updnRatio = vd > 0 ? vu / vd : null;
    out.updn = out.updnRatio != null && out.updnRatio >= 1.3 && x.c <= lo50 * 1.15;
    let obv = 0, obv20 = 0; for (let k = i - 19; k <= i; k++) { const d = C(k) > C(k - 1) ? V(k) : C(k) < C(k - 1) ? -V(k) : 0; obv += d; }
    obv20 = obv / (av20 * 20 || 1);
    out.obvDiv = C(i) <= C(i - 20) * 1.01 && obv20 > 0.15;
    const hi20 = Math.max(...bars.slice(i - 20, i).map(z => z.h));
    out.stopVol = x.c < C(i - 1) && av20 > 0 && x.v >= 2 * av20 && rg > 0 && (x.c - x.l) / rg >= 0.5 && x.c <= hi20 * 0.9;
    return out;
  }
  // Dấu hiệu XẢ HÀNG tại phiên i (cùng logic với quality(), dùng cho nghiên cứu)
  function distAt(bars, i) {
    if (i < 70) return null;
    const C = k => bars[k].c, V = k => bars[k].v;
    const avgV = (k, j) => { let s = 0, c = 0; for (let z = Math.max(0, j - k); z < j; z++) { s += V(z); c++; } return c ? s / c : 0; };
    const hiBefore = j => Math.max(...bars.slice(Math.max(0, j - 20), j).map(z => z.h));
    let dd = 0; for (let j = i - 14; j <= i; j++) if (C(j) < C(j - 1) * 0.995 && V(j) > V(j - 1) && V(j) > avgV(50, j)) dd++;
    const out = { ddays: dd >= 4, wick: false, churn: false, failbrk: false };
    for (let j = i; j >= i - 4; j--) { const x = bars[j], rg = x.h - x.l, av = avgV(20, j); if (rg > 0 && av > 0 && x.v > av * 1.5 && (x.h - Math.max(x.o, x.c)) >= rg * 0.5 && x.h >= hiBefore(j) * 0.98) { out.wick = true; break; } }
    for (let j = i; j >= i - 4; j--) { const x = bars[j], av = avgV(20, j); if (av > 0 && x.v > av * 2.5 && Math.abs(x.c / C(j - 1) - 1) < 0.01 && x.h >= hiBefore(j) * 0.97) { out.churn = true; break; } }
    for (let j = i - 1; j >= i - 6; j--) { const lv = hiBefore(j); if (C(j) > lv && C(i) < lv * 0.98) { out.failbrk = true; break; } }
    return out;
  }
  const ACC_TXT = { spring: 'Rũ bỏ (Wyckoff spring): thủng đáy 30 phiên rồi kéo lên đóng cửa lại trên đáy', pocket: 'Pocket pivot: phiên tăng có khối lượng lớn hơn mọi phiên giảm 10 phiên trước', updn: 'Khối lượng phiên tăng áp đảo phiên giảm (≥ 1,3 lần) trong 50 phiên khi giá còn gần đáy', obvDiv: 'Gom âm thầm: giá 20 phiên đi ngang/giảm nhưng dòng tiền OBV vẫn tăng', stopVol: 'Khối lượng chặn đà giảm: phiên giảm khối lượng đột biến nhưng đóng cửa ở nửa trên cây nến' };
  function accumSum(bars) {
    const n = bars.length - 1, list = [], seen = new Set();
    for (let i = n; i >= Math.max(60, n - 9); i--) {
      const a = accumAt(bars, i); if (!a) continue;
      for (const k of Object.keys(ACC_TXT)) if (a[k] && !seen.has(k)) { seen.add(k); list.push({ k, d: dmy(bars[i].t), t: ACC_TXT[k], ev: k === 'stopVol' ? 'ok' : k === 'spring' ? 'neg' : 'weak' }); }
    }
    return { list, n: list.length, strong: list.some(x => x.ev === 'ok') };
  }
  function quality(bars, o = {}) {
    const n = bars.length - 1; if (n < 60) return null;
    const C = bars.map(b => b.c), V = bars.map(b => b.v), p = C[n], b = bars[n];
    const ma = (k, i = n) => i - k + 1 < 0 ? null : C.slice(i - k + 1, i + 1).reduce((s, x) => s + x, 0) / k;
    const avgV = (k, i = n) => { const s = V.slice(Math.max(0, i - k), i); return s.length ? s.reduce((a, x) => a + x, 0) / s.length : 0; };
    // 1) Mẫu xu hướng 8 tiêu chí (Minervini)
    const m50 = ma(50), m150 = ma(150), m200 = ma(200), m200p = n >= 219 ? ma(200, n - 20) : null;
    const yr = bars.slice(Math.max(0, n - 250)), hi52 = Math.max(...yr.map(x => x.h)), lo52 = Math.min(...yr.map(x => x.l));
    const tt = [
      { t: 'Giá trên MA150 và MA200', ok: m200 != null ? p > m150 && p > m200 : null },
      { t: 'MA150 trên MA200', ok: m200 != null ? m150 > m200 : null },
      { t: 'MA200 đi lên ít nhất 1 tháng', ok: m200p != null ? m200 > m200p : null },
      { t: 'MA50 trên MA150 và MA200', ok: m200 != null ? m50 > m150 && m50 > m200 : null },
      { t: 'Giá trên MA50', ok: p > m50 },
      { t: 'Cao hơn đáy 52 tuần ít nhất 30%', ok: p >= lo52 * 1.3 },
      { t: 'Cách đỉnh 52 tuần không quá 25%', ok: p >= hi52 * 0.75 },
      { t: 'Mạnh hơn VN-Index', ok: o.rs != null ? o.rs > 0 : null },
    ];
    const ttKnown = tt.filter(x => x.ok != null), ttPass = ttKnown.filter(x => x.ok).length;
    // 2) Dấu hiệu phân phối / xả hàng (Wyckoff, VSA, O'Neil)
    const flags = [];
    let dd = 0; for (let i = Math.max(1, n - 14); i <= n; i++) if (C[i] < C[i - 1] * 0.995 && V[i] > V[i - 1] && V[i] > avgV(50, i)) dd++;
    if (dd >= 4) flags.push({ k: 'ddays', sev: dd >= 5 ? 2 : 1, t: `${dd}/15 phiên gần nhất giảm kèm khối lượng lớn: đang bị bán ra liên tục` });
    const hiBefore = i => Math.max(...bars.slice(Math.max(0, i - 20), i).map(z => z.h));
    for (let i = n; i >= Math.max(21, n - 4); i--) {
      const x = bars[i], rg = x.h - x.l, av = avgV(20, i);
      if (rg > 0 && av > 0 && x.v > av * 1.5 && (x.h - Math.max(x.o, x.c)) >= rg * 0.5 && x.h >= hiBefore(i) * 0.98) { flags.push({ k: 'wick', sev: 1, t: `Phiên ${dmy(x.t)}: râu trên dài kèm khối lượng lớn ở vùng đỉnh (bị bán dội xuống)` }); break; }
    }
    for (let i = n; i >= Math.max(21, n - 4); i--) {
      const x = bars[i], av = avgV(20, i);
      if (av > 0 && x.v > av * 2.5 && Math.abs(x.c / C[i - 1] - 1) < 0.01 && x.h >= hiBefore(i) * 0.97) { flags.push({ k: 'churn', sev: 1, t: `Phiên ${dmy(x.t)}: khối lượng gấp ${(x.v / av).toFixed(1)} lần mà giá gần như đứng yên ở vùng cao (dấu hiệu phân phối)` }); break; }
    }
    for (let i = n - 1; i >= Math.max(21, n - 6); i--) {
      const lv = hiBefore(i);
      if (bars[i].c > lv && p < lv * 0.98) { flags.push({ k: 'failbrk', sev: 2, t: `Vừa vượt đỉnh ${lv.toFixed(2)} (phiên ${dmy(bars[i].t)}) rồi thủng lại: bứt phá thất bại, dễ là bẫy giá` }); break; }
    }
    // 3) Mua đuổi? (O'Neil: không mua quá 5% trên điểm bứt phá; phiên tăng nóng; giá cách MA20 quá xa)
    const pct = C[n - 1] ? (p / C[n - 1] - 1) * 100 : 0, m20 = ma(20);
    const extAtr = o.atr ? (p - m20) / o.atr : null, pivotDist = o.pivot && p > o.pivot ? (p / o.pivot - 1) * 100 : null;
    const closeLoc = b.h > b.l ? (b.c - b.l) / (b.h - b.l) : 0.5;
    const why = [];
    const bigLiq = o.liq != null && o.liq >= 20e9;   // nghiên cứu 80 mã: mua phiên bứt phá ở mã ≥ 20 tỷ/phiên vẫn lãi hơn chờ
    if (pct >= 4 && !bigLiq) why.push(`vừa tăng ${pct.toFixed(1)}% trong phiên ở mã thanh khoản thấp`);
    // Kiểm chứng 200 mã ~5 năm: mã ≥ 10 tỷ/phiên đang tăng mà giá cách MA20 > 3 ATR lại lãi hơn (1 tháng +2,5–3,8%, 55–57%) so với mua sát MA20 (−0,3 đến +1,1%)
    // → chỉ coi là mua đuổi khi mã thanh khoản thấp (> 2,5 ATR) hoặc mã lớn tăng cực đoan (> 5 ATR, ngoài vùng đã kiểm chứng)
    if (extAtr != null && (bigLiq ? extAtr > 5 : extAtr > 2.5) && !(pct >= 4 && bigLiq)) why.push(`giá cách MA20 tới ${extAtr.toFixed(1)} lần biên độ ngày${bigLiq ? ' (tăng cực đoan)' : ''}`);
    if (pivotDist != null && pivotDist > 5) why.push(`đã cao hơn điểm bứt phá ${pivotDist.toFixed(1)}%`);
    // 4) Nền tích luỹ co hẹp dần, khối lượng cạn (VCP)
    const rng = (a, z) => { const s = bars.slice(a, z + 1); const lo = Math.min(...s.map(x => x.l)); return lo > 0 ? (Math.max(...s.map(x => x.h)) / lo - 1) * 100 : 99; };
    const r1 = rng(n - 29, n - 20), r2 = rng(n - 19, n - 10), r3 = rng(n - 9, n);
    const vcp = n > 60 && r1 > r2 && r2 > r3 && r3 < 8 && avgV(10, n + 1) < avgV(50, n - 9) * 0.85 && p > (m50 || 0);
    // 5) Mã nhỏ, thanh khoản thấp, tăng trần liên tiếp
    const lim = (LIMIT[o.ex] || 7) - 0.5; let ceilRun = 0;
    for (let i = n; i > 0 && (C[i] / C[i - 1] - 1) * 100 >= lim; i--) ceilRun++;
    const small = (o.liq != null && o.liq < 10e9) || p < 5;
    // Mức bằng chứng (nghiên cứu 150 mã, 2021–2026): chỉ 'bứt phá thất bại' và '≥ 2 dấu hiệu cùng lúc' kém hơn mặt bằng sau 3 tháng
    for (const f of flags) f.ev = f.k === 'failbrk' ? 'ok' : 'weak';
    const distStrong = flags.some(f => f.k === 'failbrk') || flags.length >= 2;
    return { distStrong, tt: { list: tt, pass: ttPass, total: ttKnown.length }, flags, distSev: flags.reduce((s, f) => s + f.sev, 0),
      chase: { on: why.length > 0, why, pct, extAtr, pivotDist, closeLoc, hot: pct >= 4 && bigLiq }, vcp, vcpTxt: vcp ? `Nền tích luỹ co hẹp dần (${r1.toFixed(0)}% → ${r2.toFixed(0)}% → ${r3.toFixed(0)}%), khối lượng cạn: kiểu nền đẹp trước bứt phá (VCP). Đã kiểm chứng 150 mã: 3 tháng sau TB +5,2%, 56% có lãi (mặt bằng +2,4%, 48%)` : '',
      small, ceilRun, spike: spikeStats(bars), dayHigh: b.h, dayLow: b.l, acc: accumSum(bars) };
  }

  const api = { sma, ema, rsi, macd, bollinger, atr, analyze, plan, tickOf, cmf, obvTrend, weekly, simPlan, songScore, TIERS, REG, regIdx, regimeSeries, SB, sbIdx, stockScoreSeries, stats, ringPush, ringChg, sessMin, paceOf, holdEvents, quality, spikeStats, spikeText, distDays, accumAt, accumSum, distAt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TA = api;
})(this);
