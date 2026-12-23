// アプリの画面（HTML・JS・CSS）だけをキャッシュする。GitHub API の応答は扱わない（常にネットから）。
// 画面はネット優先: 更新をすぐ反映し、つながらないときだけキャッシュで開く。
const CACHE = "todo-app-v13";
const SHELL = ["./", "index.html", "style.css", "md.js", "attach.js", "app.js", "manifest.webmanifest", "icons/mi-180.png", "icons/mi-192.png", "chara/normal.webp", "chara/joy.webp", "chara/worry.webp"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  e.respondWith(
    // GitHub Pages は10分キャッシュさせるので、毎回サーバーに確かめる（古い app.js のままにならないように）
    fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" })
      .then((r) => {
        if (r.ok) {
          const copy = r.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});

// ---- 通知（Web Push）。送るのは Air の always-on/todo-runner/push.py ----
self.addEventListener("push", (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch (_) {
    d = { title: "To Do", body: e.data ? e.data.text() : "" };
  }
  const jobs = [
    self.registration.showNotification(d.title || "To Do", {
      body: d.body || "",
      tag: d.tag || undefined,
      icon: "icons/mi-192.png",
      badge: "icons/mi-badge.png",
      data: { url: d.url || "#/" },
    }),
  ];
  if (typeof d.badge === "number" && self.navigator && self.navigator.setAppBadge) {
    jobs.push((d.badge ? self.navigator.setAppBadge(d.badge) : self.navigator.clearAppBadge()).catch(() => {}));
  }
  e.waitUntil(Promise.all(jobs));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const hash = (e.notification.data && e.notification.data.url) || "#/";
  const url = new URL(hash, self.registration.scope).href;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
      const c = cs.find((x) => x.url.startsWith(self.registration.scope));
      if (c) {
        c.postMessage({ type: "open", hash });
        return c.focus();
      }
      return self.clients.openWindow(url);
    })
  );
});
