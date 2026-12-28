import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'
import type { AppConfig } from '../src/config/index.js'
import {
  type ACRemoteServerBundle,
  createACRemoteServer,
} from '../src/createServer.js'
import {
  type MqttPublishRequest,
  resolveEmqxPublishUrl,
} from '../src/modules/mqtt/index.js'
import { MemoryStorageAdapter } from '../src/modules/storage/memoryAdapter.js'
import { TieredStorageAdapter } from '../src/modules/storage/tieredAdapter.js'
import type { KVStorageAdapter } from '../src/modules/storage/types.js'
import type { MqttDesiredPayload } from '../src/shared/protocol.js'

const TEST_CONFIG: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  admin: {
    email: 'admin@acremote.test',
    password: 'super-secret-admin-pass',
  },
  jwtSecret: 'test-jwt-secret-key-0123456789abcdef',
  oauth: {
    clientId: 'google-home-client',
    clientSecret: 'test-google-oauth-secret',
    redirectUris: [
      'https://oauth-redirect.googleusercontent.com/r/test-project-id',
    ],
  },
  storage: {
    blobAccess: 'public',
  },
  mqtt: {
    apiUrl: 'https://test.emqxsl.com:8443/api/v5',
    appId: 'test-app-id',
    appSecret: 'test-app-secret',
    webhookSecret: 'test-mqtt-webhook-secret',
    topicPrefix: 'acremote',
    deviceId: 'esp8266-lg-ac',
  },
}

async function startTestServer(
  sharedStorage?: KVStorageAdapter,
  configOverride?: AppConfig
): Promise<{
  bundle: ACRemoteServerBundle
  baseUrl: string
  published: MqttPublishRequest[]
}> {
  const storage =
    sharedStorage ?? new MemoryStorageAdapter({ persistFilePath: null })
  const published: MqttPublishRequest[] = []
  const bundle = createACRemoteServer({
    config: configOverride ?? TEST_CONFIG,
    storage,
    mqttTransport: async (req) => {
      published.push(req)
    },
  })

  await new Promise<void>((resolve) => {
    bundle.server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = bundle.server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${addr.port}`
  return { bundle, baseUrl, published }
}

async function signInAdmin(baseUrl: string): Promise<string> {
  const signInRes = await fetch(`${baseUrl}/api/auth/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: TEST_CONFIG.admin.email,
      password: TEST_CONFIG.admin.password,
    }),
  })
  assert.equal(signInRes.status, 200)
  const signInBody = (await signInRes.json()) as { token: string }
  return signInBody.token
}

async function postWebhook(
  baseUrl: string,
  body: Record<string, unknown>,
  secret = TEST_CONFIG.mqtt.webhookSecret
): Promise<Response> {
  return fetch(`${baseUrl}/api/mqtt/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Secret': secret,
    },
    body: JSON.stringify(body),
  })
}

async function completeOAuthFlow(baseUrl: string): Promise<{
  accessToken: string
  refreshToken: string
}> {
  // 1. Admin sign in
  const signInRes = await fetch(`${baseUrl}/api/auth/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: TEST_CONFIG.admin.email,
      password: TEST_CONFIG.admin.password,
    }),
  })
  assert.equal(signInRes.status, 200)
  const signInBody = (await signInRes.json()) as { token: string }

  // 2. Request OAuth authorization code
  const redirectUri = TEST_CONFIG.oauth.redirectUris[0]
  const grantRes = await fetch(`${baseUrl}/oauth/grant`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${signInBody.token}`,
    },
    body: JSON.stringify({
      client_id: TEST_CONFIG.oauth.clientId,
      redirect_uri: redirectUri,
      state: 'xyz-state-123',
    }),
  })
  assert.equal(grantRes.status, 200)
  const grantBody = (await grantRes.json()) as { redirect_url: string }
  const code = new URL(grantBody.redirect_url).searchParams.get('code')
  assert.ok(code)

  // 3. Exchange code for tokens using HTTP Basic Auth (as Google Home often sends)
  const basicAuth = Buffer.from(
    `${TEST_CONFIG.oauth.clientId}:${TEST_CONFIG.oauth.clientSecret}`
  ).toString('base64')

  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basicAuth}`,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }),
  })
  assert.equal(tokenRes.status, 200)
  const tokenBody = (await tokenRes.json()) as {
    access_token: string
    refresh_token: string
  }
  assert.ok(tokenBody.access_token)
  assert.ok(tokenBody.refresh_token)

  return {
    accessToken: tokenBody.access_token,
    refreshToken: tokenBody.refresh_token,
  }
}

describe('AC Remote Serverless MQTT End-to-End Suite', () => {
  const activeBundles: ACRemoteServerBundle[] = []

  afterEach(async () => {
    while (activeBundles.length > 0) {
      const b = activeBundles.pop()
      if (b) await b.close()
    }
  })

  it('normalizes EMQX publish API URLs cleanly', () => {
    assert.equal(
      resolveEmqxPublishUrl('https://abc.emqxsl.com:8443'),
      'https://abc.emqxsl.com:8443/api/v5/publish'
    )
    assert.equal(
      resolveEmqxPublishUrl('https://abc.emqxsl.com:8443/api/v5/'),
      'https://abc.emqxsl.com:8443/api/v5/publish'
    )
    assert.equal(
      resolveEmqxPublishUrl('https://abc.emqxsl.com:8443/api/v5/publish'),
      'https://abc.emqxsl.com:8443/api/v5/publish'
    )
  })

  it('blocks unauthenticated and forged-token access to /, and serves polling dashboard', async () => {
    const { bundle, baseUrl } = await startTestServer()
    activeBundles.push(bundle)

    // Unauthenticated redirects to signin page
    const res1 = await fetch(`${baseUrl}/`, { redirect: 'manual' })
    assert.equal(res1.status, 302)
    assert.equal(res1.headers.get('location'), '/api/auth/signin-page')

    // Forged ?token=anything MUST NOT bypass auth
    const res2 = await fetch(`${baseUrl}/?token=forged-random-token`, {
      redirect: 'manual',
    })
    assert.equal(res2.status, 302)
    assert.equal(res2.headers.get('location'), '/api/auth/signin-page')

    // Valid signin sets HttpOnly cookie and grants access
    const signIn = await fetch(`${baseUrl}/api/auth/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: TEST_CONFIG.admin.email,
        password: TEST_CONFIG.admin.password,
      }),
    })
    assert.equal(signIn.status, 200)
    const cookie = signIn.headers.get('set-cookie')
    assert.ok(cookie && cookie.includes('acremote_session='))

    const homeRes = await fetch(`${baseUrl}/`, {
      headers: { Cookie: cookie.split(';')[0] },
    })
    assert.equal(homeRes.status, 200)
    const html = await homeRes.text()
    assert.ok(html.includes('AC Remote Status'))
    assert.ok(html.includes('/api/status'))
    assert.ok(html.includes('/api/mqtt/webhook'))
    assert.ok(!html.includes('new WebSocket('))
    assert.ok(!html.includes('/ws?role=admin'))
  })

  it('supports idempotent non-rotating OAuth2 refresh_token exchanges', async () => {
    const { bundle, baseUrl } = await startTestServer()
    activeBundles.push(bundle)

    const { refreshToken } = await completeOAuthFlow(baseUrl)

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: TEST_CONFIG.oauth.clientId,
          client_secret: TEST_CONFIG.oauth.clientSecret,
        }),
      })
      assert.equal(res.status, 200)
      const data = (await res.json()) as { access_token: string }
      assert.ok(data.access_token)
    }
  })

  it('persists AC power & temperature across serverless cold starts (never resets to OFF or 22C)', async () => {
    const sharedStorage = new MemoryStorageAdapter({ persistFilePath: null })

    // Instance 1 handles OAuth + turning AC ON to 19°C in dry mode
    const inst1 = await startTestServer(sharedStorage)
    activeBundles.push(inst1.bundle)
    const { accessToken } = await completeOAuthFlow(inst1.baseUrl)

    const execRes = await fetch(`${inst1.baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-exec-1',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command: 'action.devices.commands.ThermostatSetMode',
                      params: { thermostatMode: 'dry' },
                    },
                    {
                      command:
                        'action.devices.commands.ThermostatTemperatureSetpoint',
                      params: { thermostatTemperatureSetpoint: 19 },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    assert.equal(execRes.status, 200)
    const execBody = (await execRes.json()) as any
    assert.equal(execBody.payload.commands[0].status, 'SUCCESS')
    assert.equal(execBody.payload.commands[0].states.on, true)
    assert.equal(execBody.payload.commands[0].states.thermostatMode, 'dry')
    assert.equal(
      execBody.payload.commands[0].states.thermostatTemperatureSetpoint,
      19
    )

    // Shut down Instance 1 completely (simulating Vercel scale-to-zero)
    await inst1.bundle.close()
    activeBundles.pop()

    // Cold-start Instance 2 and issue Google Home QUERY
    const inst2 = await startTestServer(sharedStorage)
    activeBundles.push(inst2.bundle)

    const queryRes = await fetch(`${inst2.baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-query-after-cold-start',
        inputs: [
          {
            intent: 'action.devices.QUERY',
            payload: {
              devices: [{ id: 'ac-unit-123' }],
            },
          },
        ],
      }),
    })
    assert.equal(queryRes.status, 200)
    const queryBody = (await queryRes.json()) as any
    const acState = queryBody.payload.devices['ac-unit-123']

    assert.equal(acState.status, 'SUCCESS')
    assert.equal(acState.on, true)
    assert.equal(acState.thermostatMode, 'dry')
    assert.equal(acState.thermostatTemperatureSetpoint, 19)

    // Turn AC OFF then back ON -> preserves 'dry' mode and 19°C
    await fetch(`${inst2.baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-off',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command: 'action.devices.commands.OnOff',
                      params: { on: false },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })

    const reOnRes = await fetch(`${inst2.baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-on-again',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command: 'action.devices.commands.OnOff',
                      params: { on: true },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    const reOnBody = (await reOnRes.json()) as any
    assert.equal(reOnBody.payload.commands[0].states.on, true)
    assert.equal(reOnBody.payload.commands[0].states.thermostatMode, 'dry')
    assert.equal(
      reOnBody.payload.commands[0].states.thermostatTemperatureSetpoint,
      19
    )
  })

  it('publishes retained QoS 1 desired state on Google Home EXECUTE and records up/ack via webhook', async () => {
    const { bundle, baseUrl, published } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    const execRes = await fetch(`${baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-mqtt-exec',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command: 'action.devices.commands.OnOff',
                      params: { on: true },
                    },
                    {
                      command:
                        'action.devices.commands.ThermostatTemperatureSetpoint',
                      params: { thermostatTemperatureSetpoint: 20 },
                    },
                    {
                      command: 'action.devices.commands.SetToggles',
                      params: { updateToggleSettings: { light: false } },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    assert.equal(execRes.status, 200)
    assert.equal(published.length, 1)

    const msg = published[0]
    assert.equal(msg.topic, 'acremote/esp8266-lg-ac/down/desired')
    assert.equal(msg.qos, 1)
    assert.equal(msg.retain, true)
    assert.equal(msg.payload_encoding, 'plain')

    const parsed = JSON.parse(msg.payload) as MqttDesiredPayload
    assert.equal(parsed.version, 2)
    assert.equal(parsed.updatedBy, 'google-home')
    assert.equal(parsed.state.on, true)
    assert.equal(parsed.state.temperature, 20)
    assert.equal(parsed.state.toggles.light, false)
    assert.ok(parsed.actions.some((a) => a.type === 'toggle' && a.name === 'light'))

    // Simulate EMQX Rule 1 webhook for up/ack
    const ackRes = await postWebhook(baseUrl, {
      clientid: 'esp8266-lg-ac',
      topic: 'acremote/esp8266-lg-ac/up/ack',
      payload: JSON.stringify({ version: 2, rssi: -58 }),
      timestamp: Date.now(),
    })
    assert.equal(ackRes.status, 200)

    const adminToken = await signInAdmin(baseUrl)
    const statusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    assert.equal(statusRes.status, 200)
    const statusBody = (await statusRes.json()) as any
    assert.equal(statusBody.ac.version, 2)
    assert.equal(statusBody.ac.lastAckedVersion, 2)
    assert.equal(statusBody.deviceConnected, true)
    assert.equal(statusBody.presence.rssi, -58)
    assert.equal(statusBody.mqtt.configured, true)
    assert.equal(statusBody.mqtt.publishCount, 1)
  })

  it('rejects MQTT webhook requests with missing or invalid X-Webhook-Secret, and fails closed when unconfigured', async () => {
    const { bundle, baseUrl } = await startTestServer()
    activeBundles.push(bundle)

    const noHeaderRes = await fetch(`${baseUrl}/api/mqtt/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'client.connected',
        clientid: 'esp8266-lg-ac',
      }),
    })
    assert.equal(noHeaderRes.status, 401)

    const wrongRes = await postWebhook(
      baseUrl,
      { event: 'client.connected', clientid: 'esp8266-lg-ac' },
      'wrong-secret'
    )
    assert.equal(wrongRes.status, 401)

    // /api/status must reject legacy X-Device-Secret headers (including old default secret)
    const legacyStatusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { 'X-Device-Secret': 'your-secret-key-change-this' },
    })
    assert.equal(legacyStatusRes.status, 401)

    // Webhook must fail closed when MQTT_WEBHOOK_SECRET is unset/empty
    const unconfigured = await startTestServer(undefined, {
      ...TEST_CONFIG,
      mqtt: { ...TEST_CONFIG.mqtt, webhookSecret: '' },
    })
    activeBundles.push(unconfigured.bundle)
    const emptySecretRes = await postWebhook(
      unconfigured.baseUrl,
      { event: 'client.connected', clientid: 'esp8266-lg-ac' },
      ''
    )
    assert.equal(emptySecretRes.status, 401)
    const oldDefaultRes = await postWebhook(
      unconfigured.baseUrl,
      { event: 'client.connected', clientid: 'esp8266-lg-ac' },
      'your-secret-key-change-this'
    )
    assert.equal(oldDefaultRes.status, 401)
  })

  it('persists MQTT client connected/disconnected presence across serverless instances', async () => {
    const sharedStorage = new MemoryStorageAdapter({ persistFilePath: null })

    const inst1 = await startTestServer(sharedStorage)
    activeBundles.push(inst1.bundle)

    const connRes = await postWebhook(inst1.baseUrl, {
      event: 'client.connected',
      clientid: 'esp8266-lg-ac',
      timestamp: '2026-12-28T10:00:00.000Z',
    })
    assert.equal(connRes.status, 200)

    await inst1.bundle.close()
    activeBundles.pop()

    const inst2 = await startTestServer(sharedStorage)
    activeBundles.push(inst2.bundle)

    const health1 = (await (await fetch(`${inst2.baseUrl}/healthz`)).json()) as any
    assert.equal(health1.deviceConnected, true)
    assert.equal(health1.mqttConfigured, true)

    const discRes = await postWebhook(inst2.baseUrl, {
      event: 'client.disconnected',
      clientid: 'esp8266-lg-ac',
      reason: 'keepalive_timeout',
      timestamp: '2026-12-28T10:05:00.000Z',
    })
    assert.equal(discRes.status, 200)

    const adminToken = await signInAdmin(inst2.baseUrl)
    const statusRes = await fetch(`${inst2.baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    const statusBody = (await statusRes.json()) as any
    assert.equal(statusBody.deviceConnected, false)
    assert.equal(statusBody.presence.disconnectReason, 'keepalive_timeout')
  })

  it('snaps Google Home ±0.5°C dial steps to full ±1°C integers in both directions', async () => {
    const { bundle, baseUrl } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    // Default starts at 24°C. Single '-' tap sends 23.5 -> snaps down to 23°C
    const downRes = await fetch(`${baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-half-step-down',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command:
                        'action.devices.commands.ThermostatTemperatureSetpoint',
                      params: { thermostatTemperatureSetpoint: 23.5 },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    const downBody = (await downRes.json()) as any
    assert.equal(
      downBody.payload.commands[0].states.thermostatTemperatureSetpoint,
      23
    )

    // From 23°C, single '+' tap sends 23.5 -> snaps up to 24°C
    const upRes = await fetch(`${baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-half-step-up',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command:
                        'action.devices.commands.ThermostatTemperatureSetpoint',
                      params: { thermostatTemperatureSetpoint: 23.5 },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    const upBody = (await upRes.json()) as any
    assert.equal(
      upBody.payload.commands[0].states.thermostatTemperatureSetpoint,
      24
    )
  })

  it('recovers AC state & OAuth refresh grants from durable Blob when RAM-only Redis wipes, and re-warms Redis', async () => {
    let fastL1 = new MemoryStorageAdapter({ persistFilePath: null })
    const durableL2 = new MemoryStorageAdapter({ persistFilePath: null })
    let tiered = new TieredStorageAdapter(fastL1, durableL2, 'redis+blob')

    const inst1 = await startTestServer(tiered)
    activeBundles.push(inst1.bundle)

    const { accessToken, refreshToken } = await completeOAuthFlow(inst1.baseUrl)

    const execRes = await fetch(`${inst1.baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-tiered-write',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command: 'action.devices.commands.OnOff',
                      params: { on: true },
                    },
                    {
                      command:
                        'action.devices.commands.ThermostatTemperatureSetpoint',
                      params: { thermostatTemperatureSetpoint: 21 },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    assert.equal(execRes.status, 200)

    await tiered.flushPendingWrites()
    await inst1.bundle.close()
    activeBundles.pop()

    // Simulate RAM-only Redis restarting and losing 100% of its keys
    fastL1 = new MemoryStorageAdapter({ persistFilePath: null })
    assert.equal(await fastL1.get('state:ac-unit-123'), null)

    tiered = new TieredStorageAdapter(fastL1, durableL2, 'redis+blob')
    const inst2 = await startTestServer(tiered)
    activeBundles.push(inst2.bundle)

    const refreshRes = await fetch(`${inst2.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: TEST_CONFIG.oauth.clientId,
        client_secret: TEST_CONFIG.oauth.clientSecret,
      }),
    })
    assert.equal(refreshRes.status, 200)
    const { access_token: newAccessToken } = (await refreshRes.json()) as {
      access_token: string
    }

    const queryRes = await fetch(`${inst2.baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${newAccessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-tiered-read-after-wipe',
        inputs: [
          {
            intent: 'action.devices.QUERY',
            payload: { devices: [{ id: 'ac-unit-123' }] },
          },
        ],
      }),
    })
    assert.equal(queryRes.status, 200)
    const queryBody = (await queryRes.json()) as any
    assert.equal(queryBody.payload.devices['ac-unit-123'].on, true)
    assert.equal(
      queryBody.payload.devices['ac-unit-123'].thermostatTemperatureSetpoint,
      21
    )

    await tiered.flushPendingWrites()
    const rewarmed = await fastL1.get<any>('state:ac-unit-123')
    assert.ok(rewarmed)
    assert.equal(rewarmed.state.temperature, 21)
  })

  it('fast-forwards server version after DB wipe on up/hello and republishes pending desired state', async () => {
    const { bundle, baseUrl, published } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    // Fresh DB starts at v1; ESP8266 reports EEPROM appliedVersion = 42
    const helloRes = await postWebhook(baseUrl, {
      clientid: 'esp8266-lg-ac',
      topic: 'acremote/esp8266-lg-ac/up/hello',
      payload: JSON.stringify({
        deviceId: 'esp8266-lg-ac',
        firmwareVersion: '3.0.0',
        appliedVersion: 42,
        rssi: -55,
      }),
    })
    assert.equal(helloRes.status, 200)
    const helloBody = (await helloRes.json()) as any
    assert.equal(helloBody.version, 42)
    assert.equal(helloBody.lastAckedVersion, 42)

    // Next Google Home command must bump to v43 (> 42) and publish retained state
    const execRes = await fetch(`${baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-after-db-wipe',
        inputs: [
          {
            intent: 'action.devices.EXECUTE',
            payload: {
              commands: [
                {
                  devices: [{ id: 'ac-unit-123' }],
                  execution: [
                    {
                      command: 'action.devices.commands.OnOff',
                      params: { on: true },
                    },
                    {
                      command:
                        'action.devices.commands.ThermostatTemperatureSetpoint',
                      params: { thermostatTemperatureSetpoint: 22 },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    assert.equal(execRes.status, 200)
    assert.equal(published.length, 1)
    const desired = JSON.parse(published[0].payload) as MqttDesiredPayload
    assert.equal(desired.version, 43)

    // Simulate pending command while DB was wiped: device reports appliedVersion = 50 while v43 is un-ACKed
    const helloPendingRes = await postWebhook(baseUrl, {
      clientid: 'esp8266-lg-ac',
      topic: 'acremote/esp8266-lg-ac/up/hello',
      payload: JSON.stringify({
        deviceId: 'esp8266-lg-ac',
        firmwareVersion: '3.0.0',
        appliedVersion: 50,
        rssi: -54,
      }),
    })
    assert.equal(helloPendingRes.status, 200)
    assert.equal(published.length, 2)
    const republished = JSON.parse(published[1].payload) as MqttDesiredPayload
    assert.equal(republished.version, 51)

    const adminToken = await signInAdmin(baseUrl)
    const statusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    const statusBody = (await statusRes.json()) as any
    assert.equal(statusBody.presence.firmwareVersion, '3.0.0')
    assert.equal(statusBody.presence.rssi, -54)
    assert.equal(statusBody.ac.version, 51)
    assert.equal(statusBody.ac.lastAckedVersion, 50)
  })

  it('handles up/report_state by syncing Google Home QUERY and republishing retained state with acceptedReportId', async () => {
    const { bundle, baseUrl, published } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    // 1. Report changed local UI state
    const reportRes = await postWebhook(baseUrl, {
      clientid: 'esp8266-lg-ac',
      topic: 'acremote/esp8266-lg-ac/up/report_state',
      payload: JSON.stringify({
        reportId: 7,
        rssi: -61,
        state: {
          on: true,
          mode: 'dry',
          temperature: 21,
          fanSpeed: 'low_key',
          toggles: { swing: true, high_cool: false, light: false },
        },
      }),
    })
    assert.equal(reportRes.status, 200)
    const reportBody = (await reportRes.json()) as any
    assert.equal(reportBody.version, 2)
    assert.equal(reportBody.acceptedReportId, 7)

    assert.equal(published.length, 1)
    assert.equal(published[0].retain, true)
    const desired1 = JSON.parse(published[0].payload) as MqttDesiredPayload
    assert.equal(desired1.version, 2)
    assert.equal(desired1.updatedBy, 'device')
    assert.equal(desired1.acceptedReportId, 7)

    // 2. Duplicate/unchanged report MUST still republish acceptedReportId so ESP8266 clears localDirty
    const dupRes = await postWebhook(baseUrl, {
      clientid: 'esp8266-lg-ac',
      topic: 'acremote/esp8266-lg-ac/up/report_state',
      payload: JSON.stringify({
        reportId: 8,
        state: {
          on: true,
          mode: 'dry',
          temperature: 21,
          fanSpeed: 'low_key',
          toggles: { swing: true, high_cool: false, light: false },
        },
      }),
    })
    assert.equal(dupRes.status, 200)
    assert.equal(published.length, 2)
    const desired2 = JSON.parse(published[1].payload) as MqttDesiredPayload
    assert.equal(desired2.acceptedReportId, 8)

    // 3. Status shows v2 ACKed and Google Home QUERY matches reported local state
    const adminToken = await signInAdmin(baseUrl)
    const statusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    const statusBody = (await statusRes.json()) as any
    assert.equal(statusBody.ac.version, 2)
    assert.equal(statusBody.ac.lastAckedVersion, 2)
    assert.equal(statusBody.ac.updatedBy, 'device')

    const queryRes = await fetch(`${baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-query-after-local-report',
        inputs: [
          {
            intent: 'action.devices.QUERY',
            payload: { devices: [{ id: 'ac-unit-123' }] },
          },
        ],
      }),
    })
    const queryBody = (await queryRes.json()) as any
    const devState = queryBody.payload.devices['ac-unit-123']
    assert.equal(devState.on, true)
    assert.equal(devState.thermostatMode, 'dry')
    assert.equal(devState.thermostatTemperatureSetpoint, 21)
    assert.equal(devState.currentFanSpeedSetting, 'low_key')
    assert.equal(devState.currentToggleSettings.swing, true)
    assert.equal(devState.currentToggleSettings.light, false)
  })
})
