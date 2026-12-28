#ifndef LOCAL_UI_H
#define LOCAL_UI_H

#include <Arduino.h>

// Stored in Flash (PROGMEM) so serving the local LAN remote uses ~0 heap RAM,
// preserving memory for BearSSL WebSocket TLS when internet is online.
static const char LOCAL_UI_HTML[] PROGMEM = R"rawliteral(<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="theme-color" content="#0d1117">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="LG AC Remote">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" href="/icon-192.png">
<title>LG AC Local Remote</title>
<style>
:root{--bg:#0d1117;--card:#161b22;--border:#30363d;--text:#e6edf3;--muted:#8b949e;--accent:#2f81f7;--ok:#3fb950;--warn:#d29922;--danger:#f85149}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);display:flex;justify-content:center}
.wrap{width:100%;max-width:420px;display:flex;flex-direction:column;gap:14px}
.top{display:flex;justify-content:space-between;align-items:center}
h1{font-size:18px;margin:0;font-weight:600}
.sub{font-size:12px;color:var(--muted);margin-top:2px}
.badge{font-size:11px;font-weight:600;padding:4px 9px;border-radius:999px;border:1px solid var(--border);background:var(--card)}
.badge.ok{color:var(--ok);border-color:rgba(63,185,80,.4)}
.badge.warn{color:var(--warn);border-color:rgba(210,153,34,.4)}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:16px}
.power-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.btn{appearance:none;border:1px solid var(--border);background:#21262d;color:var(--text);border-radius:10px;padding:10px 14px;font-size:14px;font-weight:600;cursor:pointer;transition:.12s}
.btn:active{transform:scale(.97)}
.btn.on{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.power{width:100%;padding:14px;font-size:16px;border-radius:12px}
.btn.power.on{background:var(--ok);border-color:var(--ok);color:#0d1117}
.temp-box{display:flex;align-items:center;justify-content:space-between;margin-top:4px}
.temp-val{font-size:48px;font-weight:700;letter-spacing:-1px;text-align:center;flex:1}
.temp-btn{width:64px;height:64px;font-size:28px;border-radius:14px;display:flex;align-items:center;justify-content:center}
.label{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.6px;margin:0 0 10px}
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.grid4{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.meta{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);padding:0 4px}
.toast{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:#21262d;border:1px solid var(--border);color:var(--text);padding:8px 14px;border-radius:999px;font-size:12px;opacity:0;pointer-events:none;transition:opacity .2s}
.toast.show{opacity:1}
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div>
      <h1>LG AC Local Remote</h1>
      <div class="sub" id="ipInfo">LAN Direct Control</div>
    </div>
    <span class="badge warn" id="cloudBadge">Checking…</span>
  </div>

  <div class="card">
    <button class="btn power" id="btnPower" onclick="togglePower()">Power OFF</button>
  </div>

  <div class="card">
    <div class="label">Temperature</div>
    <div class="temp-box">
      <button class="btn temp-btn" onclick="stepTemp(-1)">−</button>
      <div class="temp-val" id="tempVal">--°C</div>
      <button class="btn temp-btn" onclick="stepTemp(1)">+</button>
    </div>
  </div>

  <div class="card">
    <div class="label">Mode</div>
    <div class="grid3">
      <button class="btn" id="mode-cool" onclick="setMode('cool')">Cool</button>
      <button class="btn" id="mode-fan-only" onclick="setMode('fan-only')">Fan</button>
      <button class="btn" id="mode-dry" onclick="setMode('dry')">Dry</button>
    </div>
  </div>

  <div class="card">
    <div class="label">Fan Speed</div>
    <div class="grid4">
      <button class="btn" id="fan-high_key" onclick="setFan('high_key')">High</button>
      <button class="btn" id="fan-medium_key" onclick="setFan('medium_key')">Med</button>
      <button class="btn" id="fan-low_key" onclick="setFan('low_key')">Low</button>
      <button class="btn" id="fan-auto_key" onclick="setFan('auto_key')">Auto</button>
    </div>
  </div>

  <div class="card">
    <div class="label">Toggles</div>
    <div class="grid3">
      <button class="btn" id="tog-swing" onclick="toggleOpt('swing')">Swing</button>
      <button class="btn" id="tog-high_cool" onclick="toggleOpt('high_cool')">High Cool</button>
      <button class="btn" id="tog-light" onclick="pulseLight()">Light</button>
    </div>
  </div>

  <div class="meta">
    <span id="verInfo">v--</span>
    <span id="rssiInfo">WiFi -- dBm</span>
  </div>
  <button class="btn" id="btnInstall" style="display:none" onclick="installApp()">Install App</button>
</div>
<div class="toast" id="toast"></div>

<script>
let st = {
  on: false,
  mode: 'cool',
  temperature: 24,
  fanSpeed: 'high_key',
  toggles: { swing: false, high_cool: false, light: true }
};
let busy = false;
let fetching = false;
let fetchCtrl = null;
let toastTimer = null;

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

function render(meta) {
  const p = document.getElementById('btnPower');
  p.textContent = st.on ? 'Power ON' : 'Power OFF';
  p.classList.toggle('on', !!st.on);

  document.getElementById('tempVal').textContent = st.temperature + '°C';

  ['cool', 'fan-only', 'dry'].forEach(m => {
    document.getElementById('mode-' + m).classList.toggle('on', st.mode === m);
  });
  ['high_key', 'medium_key', 'low_key', 'auto_key'].forEach(f => {
    document.getElementById('fan-' + f).classList.toggle('on', st.fanSpeed === f);
  });

  document.getElementById('tog-swing').classList.toggle('on', !!(st.toggles && st.toggles.swing));
  document.getElementById('tog-high_cool').classList.toggle('on', !!(st.toggles && st.toggles.high_cool));
  document.getElementById('tog-light').classList.toggle('on', !!(st.toggles && st.toggles.light));

  if (meta) {
    const b = document.getElementById('cloudBadge');
    if (meta.cloudConnected ?? meta.wsConnected) {
      b.textContent = meta.localDirty ? 'Syncing Cloud…' : 'Cloud Online';
      b.className = 'badge ok';
    } else {
      b.textContent = 'Offline · Local Only';
      b.className = 'badge warn';
    }
    document.getElementById('ipInfo').textContent = (meta.ip || location.hostname) + ' · FW ' + (meta.firmwareVersion || '');
    document.getElementById('verInfo').textContent = 'v' + (meta.appliedVersion || 0) + (meta.localDirty ? ' (pending cloud sync)' : '');
    document.getElementById('rssiInfo').textContent = 'WiFi ' + (meta.rssi ?? '--') + ' dBm';
  }
}

async function fetchState() {
  if (busy || fetching || document.hidden) return;
  fetching = true;
  const ctrl = new AbortController();
  fetchCtrl = ctrl;
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const r = await fetch('/api/state', { cache: 'no-store', signal: ctrl.signal });
    if (!r.ok) return;
    const d = await r.json();
    if (!busy) {
      if (d.state) st = d.state;
      render(d);
    }
  } catch (e) {
  } finally {
    clearTimeout(timer);
    if (fetchCtrl === ctrl) fetchCtrl = null;
    fetching = false;
  }
}

async function sendPatch(patch) {
  if (fetchCtrl) {
    fetchCtrl.abort();
    fetchCtrl = null;
  }
  busy = true;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: ctrl.signal
    });
    const d = await r.json();
    if (d.state) st = d.state;
    render(d);
    showToast('Sent to AC');
  } catch (e) {
    showToast('Failed to reach ESP8266');
  } finally {
    clearTimeout(timer);
    busy = false;
  }
}

function togglePower() { sendPatch({ on: !st.on }); }
function stepTemp(delta) {
  const next = Math.max(18, Math.min(30, (st.temperature || 24) + delta));
  const patch = { temperature: next };
  if (st.toggles && st.toggles.high_cool) patch.toggles = { high_cool: false };
  sendPatch(patch);
}
function setMode(m) { sendPatch({ on: true, mode: m }); }
function setFan(f) { sendPatch({ fanSpeed: f }); }
function toggleOpt(k) {
  const cur = !!(st.toggles && st.toggles[k]);
  const patch = { toggles: {} };
  patch.toggles[k] = !cur;
  if (k === 'high_cool' && !cur) patch.forceHighCool = true;
  sendPatch(patch);
}
function pulseLight() {
  const cur = !!(st.toggles && st.toggles.light);
  sendPatch({ toggles: { light: !cur }, forceLight: true });
}

fetchState();
setInterval(fetchState, 4000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) fetchState();
});

let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  document.getElementById('btnInstall').style.display = 'block';
});
window.addEventListener('appinstalled', () => {
  deferredPrompt = null;
  document.getElementById('btnInstall').style.display = 'none';
});
async function installApp() {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  document.getElementById('btnInstall').style.display = 'none';
}
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
</script>
</body>
</html>)rawliteral";

static const char LOCAL_UI_MANIFEST[] PROGMEM = R"rawliteral({
  "id": "/",
  "name": "LG AC Local Remote",
  "short_name": "LG AC",
  "description": "Direct LAN remote control for LG AC (works offline)",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "orientation": "portrait",
  "background_color": "#0d1117",
  "theme_color": "#0d1117",
  "icons": [
    {
      "src": "/icon-192.png",
      "sizes": "192x192",
      "type": "image/png",
      "purpose": "any maskable"
    },
    {
      "src": "/icon-512.png",
      "sizes": "512x512",
      "type": "image/png",
      "purpose": "any maskable"
    }
  ]
})rawliteral";

static const char LOCAL_UI_SW_JS[] PROGMEM = R"rawliteral(const CACHE = 'lg-ac-local-v2';
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon-192.png'])).catch(() => {})
  );
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') {
    return;
  }
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/')) {
    return;
  }
  e.respondWith(
    caches.match(e.request).then((cached) => {
      const net = fetch(e.request).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
      return cached || net;
    })
  );
});
)rawliteral";

#endif // LOCAL_UI_H
