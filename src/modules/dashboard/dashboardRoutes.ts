import { Router, type Request, type Response } from 'express'
import type { AppConfig } from '../../config/index.js'
import type { ACStateService } from '../ac-state/stateService.js'
import type { AuthService } from '../auth/authService.js'
import type { KVStorageAdapter } from '../storage/types.js'
import type { DeviceHub } from '../ws-hub/deviceHub.js'

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function createDashboardRoutes(deps: {
  config: AppConfig
  storage: KVStorageAdapter
  authService: AuthService
  stateService: ACStateService
  deviceHub: DeviceHub
}): Router {
  const router = Router()

  /**
   * GET /healthz
   * Lightweight unauthenticated health probe.
   */
  router.get('/healthz', (_req: Request, res: Response) => {
    const diag = deps.deviceHub.getDiagnostics()
    res.status(200).json({
      status: 'ok',
      storage: deps.storage.name,
      deviceConnected: diag.deviceConnected,
      timestamp: new Date().toISOString(),
    })
  })

  /**
   * GET /ws
   * Plain HTTP fallback when /ws is visited without WebSocket Upgrade headers
   * (also ensures Express route introspection registers /ws on Vercel).
   */
  router.get('/ws', (_req: Request, res: Response) => {
    res.status(426).json({
      error: 'Upgrade Required',
      message: 'Connect using WebSocket protocol (wss://) on /ws',
    })
  })

  /**
   * GET /api/status
   * JSON status endpoint for admin diagnostics.
   */
  router.get('/api/status', async (req: Request, res: Response) => {
    const secretHeader =
      (req.headers['x-device-secret'] as string | undefined) ||
      (req.headers['x-secret-key'] as string | undefined)

    const isDeviceAuth = deps.authService.verifyDeviceSecret(secretHeader)
    const isAdminAuth = Boolean(deps.authService.extractAdminFromRequest(req))

    if (!isDeviceAuth && !isAdminAuth) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const record = deps.deviceHub.enrichRecordWithLivePresence(
      await deps.stateService.getRecord()
    )
    const hub = deps.deviceHub.getDiagnostics()

    res.json({
      storage: deps.storage.name,
      hub,
      ac: record,
    })
  })

  /**
   * GET /
   * Minimal protected Status & Admin dashboard (live-updated via WebSocket).
   */
  router.get(
    '/',
    deps.authService.requireAdminPage,
    async (req: Request, res: Response) => {
      const record = deps.deviceHub.enrichRecordWithLivePresence(
        await deps.stateService.getRecord()
      )
      const hub = deps.deviceHub.getDiagnostics()
      const proto =
        req.headers['x-forwarded-proto'] === 'https' || req.secure
          ? 'https'
          : 'http'
      const wsProto = proto === 'https' ? 'wss' : 'ws'
      const host = req.headers.host || `localhost:${deps.config.port}`
      const baseUrl = `${proto}://${host}`
      const wsUrl = `${wsProto}://${host}/ws`

      const initialPayload = JSON.stringify({
        deviceConnected: hub.deviceConnected,
        connectedDevices: hub.connectedDevices.length,
        record,
      }).replace(/</g, '\\u003c')

      res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>AC Remote · System Status</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <div class="container">
      <header class="topbar">
        <div>
          <h1>AC Remote Status</h1>
          <p class="muted">Google Home ↔ Vercel WebSockets ↔ ESP8266</p>
        </div>
        <div class="topbar-actions">
          <span id="wsBadge" class="badge badge-neutral">Connecting…</span>
          <button id="signOutBtn" class="btn-secondary" type="button">Sign Out</button>
        </div>
      </header>

      <section class="grid">
        <div class="card">
          <h2>ESP8266 Device</h2>
          <dl class="kv-list">
            <div>
              <dt>WebSocket Link</dt>
              <dd><span id="deviceStatus" class="badge badge-neutral">—</span></dd>
            </div>
            <div>
              <dt>State Sync</dt>
              <dd id="syncStatus">—</dd>
            </div>
            <div>
              <dt>Last Device Activity</dt>
              <dd id="lastSeen">—</dd>
            </div>
            <div>
              <dt>Storage Backend</dt>
              <dd><code>${escapeHtml(deps.storage.name)}</code></dd>
            </div>
          </dl>
        </div>

        <div class="card">
          <h2>Current AC State</h2>
          <dl class="kv-list">
            <div>
              <dt>Power</dt>
              <dd><span id="acPower" class="badge badge-neutral">—</span></dd>
            </div>
            <div>
              <dt>Mode</dt>
              <dd id="acMode">—</dd>
            </div>
            <div>
              <dt>Setpoint Temp</dt>
              <dd id="acTemp">—</dd>
            </div>
            <div>
              <dt>Fan Speed</dt>
              <dd id="acFan">—</dd>
            </div>
            <div>
              <dt>Toggles</dt>
              <dd id="acToggles">—</dd>
            </div>
            <div>
              <dt>Last Updated</dt>
              <dd id="acUpdated">—</dd>
            </div>
          </dl>
        </div>
      </section>

      <section class="card">
        <h2>Integration Endpoints</h2>
        <dl class="kv-list endpoints">
          <div>
            <dt>ESP8266 WebSocket</dt>
            <dd><code>${escapeHtml(wsUrl)}</code></dd>
          </div>
          <div>
            <dt>Google OAuth Authorize</dt>
            <dd><code>${escapeHtml(baseUrl)}/oauth/authorize</code></dd>
          </div>
          <div>
            <dt>Google OAuth Token</dt>
            <dd><code>${escapeHtml(baseUrl)}/oauth/token</code></dd>
          </div>
          <div>
            <dt>Google Fulfillment</dt>
            <dd><code>${escapeHtml(baseUrl)}/fulfillment</code></dd>
          </div>
          <div>
            <dt>OAuth Client ID</dt>
            <dd><code>${escapeHtml(deps.config.oauth.clientId)}</code></dd>
          </div>
        </dl>
      </section>
    </div>

    <script>
      const initial = ${initialPayload};

      function fmtFan(key) {
        return String(key || '').replace('_key', '').toUpperCase();
      }

      function fmtTime(iso) {
        if (!iso) return 'Never';
        try {
          return new Date(iso).toLocaleString();
        } catch {
          return iso;
        }
      }

      function render(snapshot) {
        const rec = snapshot.record;
        const st = rec.state;

        const devEl = document.getElementById('deviceStatus');
        if (snapshot.deviceConnected) {
          devEl.textContent = 'Connected (' + snapshot.connectedDevices + ')';
          devEl.className = 'badge badge-ok';
        } else {
          devEl.textContent = 'Offline (awaiting WS)';
          devEl.className = 'badge badge-warn';
        }

        const synced = rec.lastAckedVersion >= rec.version;
        document.getElementById('syncStatus').textContent =
          'v' + rec.version + (synced ? ' (ACKed)' : ' (Pending ACK · last v' + rec.lastAckedVersion + ')');
        document.getElementById('lastSeen').textContent = fmtTime(rec.lastDeviceSeenAt);

        const pwrEl = document.getElementById('acPower');
        pwrEl.textContent = st.on ? 'ON' : 'OFF';
        pwrEl.className = st.on ? 'badge badge-ok' : 'badge badge-neutral';

        document.getElementById('acMode').textContent =
          st.mode.toUpperCase() + (st.on ? '' : ' (standby)');
        document.getElementById('acTemp').textContent = st.temperature + ' °C';
        document.getElementById('acFan').textContent = fmtFan(st.fanSpeed);

        const activeToggles = [];
        if (st.toggles.swing) activeToggles.push('Swing');
        if (st.toggles.high_cool) activeToggles.push('High Cool');
        activeToggles.push(st.toggles.light ? 'Light ON' : 'Light OFF');
        document.getElementById('acToggles').textContent = activeToggles.join(' · ');

        document.getElementById('acUpdated').textContent =
          fmtTime(rec.updatedAt) + ' (' + rec.updatedBy + ')';
      }

      render(initial);

      // Live WebSocket subscription (with exponential backoff reconnect)
      let delay = 1000;
      const wsBadge = document.getElementById('wsBadge');

      function connectAdminWs() {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(proto + '//' + location.host + '/ws?role=admin');

        ws.addEventListener('open', () => {
          delay = 1000;
          wsBadge.textContent = 'Live WS';
          wsBadge.className = 'badge badge-ok';
        });

        ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'status') {
              render(msg);
            }
          } catch {}
        });

        ws.addEventListener('close', () => {
          wsBadge.textContent = 'Reconnecting…';
          wsBadge.className = 'badge badge-warn';
          setTimeout(connectAdminWs, delay);
          delay = Math.min(delay * 2, 15000);
        });
      }

      connectAdminWs();

      document.getElementById('signOutBtn').addEventListener('click', async () => {
        await fetch('/api/auth/signout', { method: 'POST' });
        window.location.href = '/api/auth/signin-page';
      });
    </script>
  </body>
</html>`)
    }
  )

  return router
}
