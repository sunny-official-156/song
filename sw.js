/* Sóng – service worker: cài lên màn hình chính, mở nhanh giao diện, nhận thông báo đẩy (kể cả khi đã đóng web).
   Dữ liệu giá luôn lấy mới từ máy chủ. */
const C = 'song-v5';
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(['./', 'indicators.js', 'manifest.json', 'icon-192.png'])).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;   // dữ liệu: không lưu đệm
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); } return r; })
    .catch(() => caches.match(e.request).then(r => r || caches.match('./'))));
});

// Thông báo đẩy từ máy chủ Sóng
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data && e.data.text() }; }
  const title = d.title || 'Sóng';
  self.clients.matchAll({ type: 'window' }).then(l => l.forEach(c => c.postMessage({ noti: 1 }))).catch(() => {});   // trang đang mở: cập nhật mục Thông báo
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || '', tag: d.tag || undefined, renotify: !!d.tag, icon: 'icon-192.png', badge: 'icon-192.png',
    data: { s: d.s || '' }, vibrate: [180, 80, 180], requireInteraction: /KHUYẾN NGHỊ/.test(title)
  }));
});
// Bấm vào thông báo: mở web (hoặc chuyển sang tab đang mở) và hiện chi tiết mã
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const s = (e.notification.data && e.notification.data.s) || '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const w = list.find(c => new URL(c.url).origin === location.origin);
    if (w) { w.postMessage({ open: s }); return w.focus(); }
    return self.clients.openWindow('./' + (s ? '?open=' + encodeURIComponent(s) : ''));
  }));
});
