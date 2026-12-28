import { Router, type Request, type Response } from 'express'
import type { AppConfig } from '../../config/index.js'
import type { ACStateService } from '../ac-state/stateService.js'
import type { AuthService } from '../auth/authService.js'
import type { MqttPublisher, PresenceService } from '../mqtt/index.js'
import type { KVStorageAdapter } from '../storage/types.js'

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
  presenceService: PresenceService
  mqttPublisher: MqttPublisher
}): Router {
  const router = Router()

  /**
   * GET /healthz
   * Lightweight unauthenticated health probe.
   */
  router.get('/healthz', async (_req: Request, res: Response) => {
    const presence = await deps.presenceService.getPresence()
    const mqtt = deps.mqttPublisher.getDiagnostics()
    res.status(200).json({
      status: 'ok',
      storage: deps.storage.name,
      mqttConfigured: mqtt.configured,
      deviceConnected: presence.online,
      timestamp: new Date().toISOString(),
    })
  })

  /**
   * GET /api/status
   * JSON status endpoint for admin diagnostics and visibility-aware dashboard polling.
   */
  router.get(
    '/api/status',
    deps.authService.requireAdminApi,
    async (_req: Request, res: Response) => {
      const [record, presence] = await Promise.all([
        deps.stateService.getRecord(),
        deps.presenceService.getPresence(),
      ])
      const mqtt = deps.mqttPublisher.getDiagnostics()

      res.json({
        storage: deps.storage.name,
        mqtt,
        presence,
        deviceConnected: presence.online,
        ac: record,
      })
    }
  )

  /**
   * GET /
   * Minimal protected Status & Admin dashboard (polls /api/status only while tab is visible).
   */
  router.get(
    '/',
    deps.authService.requireAdminPage,
    async (req: Request, res: Response) => {
      const [record, presence] = await Promise.all([
        deps.stateService.getRecord(),
        deps.presenceService.getPresence(),
      ])
      const mqtt = deps.mqttPublisher.getDiagnostics()
      const proto =
        req.headers['x-forwarded-proto'] === 'https' || req.secure
          ? 'https'
          : 'http'
      const host = req.headers.host || `localhost:${deps.config.port}`
      const baseUrl = `${proto}://${host}`
      const webhookUrl = `${baseUrl}/api/mqtt/webhook`

      const initialPayload = JSON.stringify({
        deviceConnected: presence.online,
        presence,
        mqtt,
        ac: record,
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
          <p class="muted">Google Home ↔ Vercel Serverless ↔ EMQX MQTT ↔ ESP8266</p>
        </div>
        <div class="topbar-actions">
          <span id="pollBadge" class="badge badge-neutral">Polling (5s)</span>
          <button id="refreshBtn" class="btn-secondary" type="button">Refresh</button>
          <button id="signOutBtn" class="btn-secondary" type="button">Sign Out</button>
        </div>
      </header>

      <section class="grid">
        <div class="card">
          <h2>ESP8266 Device</h2>
          <dl class="kv-list">
            <div>
              <dt>MQTT Link</dt>
              <dd><span id="deviceStatus" class="badge badge-neutral">—</span></dd>
            </div>
            <div>
              <dt>Firmware / RSSI</dt>
              <dd id="deviceMeta">—</dd>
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
              <dt>MQTT Broker</dt>
              <dd><span id="mqttStatus" class="badge badge-neutral">—</span></dd>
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
            <dt>MQTT Webhook</dt>
            <dd><code>${escapeHtml(webhookUrl)}</code></dd>
          </div>
          <div>
            <dt>MQTT Desired Topic</dt>
            <dd><code>${escapeHtml(mqtt.desiredTopic)}</code></dd>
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
        const rec = snapshot.ac;
        const st = rec.state;
        const presence = snapshot.presence || {};
        const mqtt = snapshot.mqtt || {};

        const devEl = document.getElementById('deviceStatus');
        if (snapshot.deviceConnected) {
          devEl.textContent = 'Online';
          devEl.className = 'badge badge-ok';
        } else {
          devEl.textContent = 'Offline';
          devEl.className = 'badge badge-warn';
        }

        const fw = presence.firmwareVersion && presence.firmwareVersion !== 'unknown'
          ? 'v' + presence.firmwareVersion
          : 'Unknown FW';
        const rssi = typeof presence.rssi === 'number' ? presence.rssi + ' dBm' : '—';
        document.getElementById('deviceMeta').textContent = fw + ' · ' + rssi;

        const synced = rec.lastAckedVersion >= rec.version;
        document.getElementById('syncStatus').textContent =
          'v' + rec.version + (synced ? ' (ACKed)' : ' (Pending ACK · last v' + rec.lastAckedVersion + ')');
        document.getElementById('lastSeen').textContent = fmtTime(presence.lastSeenAt || rec.lastDeviceSeenAt);

        const mqttEl = document.getElementById('mqttStatus');
        if (mqtt.configured) {
          mqttEl.textContent = mqtt.lastPublishError ? 'Publish Error' : 'Configured';
          mqttEl.className = mqtt.lastPublishError ? 'badge badge-warn' : 'badge badge-ok';
        } else {
          mqttEl.textContent = 'Unconfigured';
          mqttEl.className = 'badge badge-warn';
        }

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

      const pollBadge = document.getElementById('pollBadge');
      let polling = false;

      async function fetchStatus() {
        if (polling) return;
        polling = true;
        try {
          const res = await fetch('/api/status', { cache: 'no-store' });
          if (res.status === 401) {
            window.location.href = '/api/auth/signin-page';
            return;
          }
          if (!res.ok) {
            pollBadge.textContent = 'Poll Error';
            pollBadge.className = 'badge badge-warn';
            return;
          }
          const data = await res.json();
          render(data);
          pollBadge.textContent = 'Synced · 5s poll';
          pollBadge.className = 'badge badge-ok';
        } catch {
          pollBadge.textContent = 'Offline';
          pollBadge.className = 'badge badge-warn';
        } finally {
          polling = false;
        }
      }

      setInterval(() => {
        if (!document.hidden) fetchStatus();
      }, 5000);

      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          fetchStatus();
        } else {
          pollBadge.textContent = 'Paused (hidden)';
          pollBadge.className = 'badge badge-neutral';
        }
      });

      document.getElementById('refreshBtn').addEventListener('click', fetchStatus);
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
