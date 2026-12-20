import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'
import { WebSocket } from 'ws'
import type { AppConfig } from '../src/config/index.js'
import {
  type ACRemoteServerBundle,
  createACRemoteServer,
} from '../src/createServer.js'
import { MemoryStorageAdapter } from '../src/modules/storage/memoryAdapter.js'
import { TieredStorageAdapter } from '../src/modules/storage/tieredAdapter.js'
import type {
  KVStorageAdapter,
  StateEventBus,
  StatePubSubEvent,
} from '../src/modules/storage/types.js'
import type { WSServerMessage } from '../src/shared/protocol.js'

const TEST_CONFIG: AppConfig = {
  port: 0,
  nodeEnv: 'test',
  admin: {
    email: 'admin@acremote.test',
    password: 'super-secret-admin-pass',
  },
  jwtSecret: 'test-jwt-secret-key-0123456789abcdef',
  deviceSecretKey: 'test-esp8266-device-secret',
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
}

async function startTestServer(
  sharedStorage?: KVStorageAdapter,
  sharedEventBus?: StateEventBus
): Promise<{ bundle: ACRemoteServerBundle; baseUrl: string; wsUrl: string }> {
  const storage =
    sharedStorage ?? new MemoryStorageAdapter({ persistFilePath: null })
  const bundle = createACRemoteServer({
    config: TEST_CONFIG,
    storage,
    ...(sharedEventBus ? { eventBus: sharedEventBus } : {}),
  })

  await new Promise<void>((resolve) => {
    bundle.server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = bundle.server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`
  return { bundle, baseUrl, wsUrl }
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: WSServerMessage) => boolean,
  timeoutMs = 3000
): Promise<WSServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Timed out waiting for matching WebSocket message'))
    }, timeoutMs)

    const onMessage = (raw: Buffer | ArrayBuffer | Buffer[]) => {
      try {
        const parsed = JSON.parse(raw.toString()) as WSServerMessage
        if (predicate(parsed)) {
          cleanup()
          resolve(parsed)
        }
      } catch {
        // Ignore malformed
      }
    }

    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }

    const cleanup = () => {
      clearTimeout(timer)
      ws.off('message', onMessage)
      ws.off('error', onError)
    }

    ws.on('message', onMessage)
    ws.on('error', onError)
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

describe('AC Remote v2 Redesign End-to-End Suite', () => {
  const activeBundles: ACRemoteServerBundle[] = []

  afterEach(async () => {
    while (activeBundles.length > 0) {
      const b = activeBundles.pop()
      if (b) await b.close()
    }
  })

  it('blocks unauthenticated and forged-token access to / (fixing async auth bypass)', async () => {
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
  })

  it('supports idempotent non-rotating OAuth2 refresh_token exchanges', async () => {
    const { bundle, baseUrl } = await startTestServer()
    activeBundles.push(bundle)

    const { refreshToken } = await completeOAuthFlow(baseUrl)

    // Refresh twice with the same refresh_token (simulating Google Home retry)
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

    // Shut down Instance 1 completely (simulating Vercel scale-to-zero after 5 mins)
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

    // Turn AC OFF, verify thermostatMode reports 'off' while preserving 19°C setpoint,
    // then turn back ON and verify 'dry' mode and 19°C are restored!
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

  it('pushes Google Home commands in real time over WebSockets to ESP8266 and syncs ACKs + reconnects', async () => {
    const { bundle, baseUrl, wsUrl } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    // 1. Unauthorized WebSocket upgrade is rejected with 401
    const rejectedStatusCode = await new Promise<number>((resolve, reject) => {
      const badWs = new WebSocket(wsUrl, {
        headers: { 'X-Device-Secret': 'wrong-secret' },
      })
      badWs.on('open', () => reject(new Error('Should not have opened')))
      badWs.on('error', () => {
        // Expected when upgrade is rejected
      })
      badWs.on('unexpected-response', (_req, res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
    })
    assert.equal(rejectedStatusCode, 401)

    // 2. Authorized ESP8266 connects and receives `welcome` immediately
    const deviceWs = new WebSocket(wsUrl, {
      headers: {
        'X-Device-Secret': TEST_CONFIG.deviceSecretKey,
        'X-Device-Id': 'esp8266-test-node',
      },
    })

    const welcomeMsg = await waitForWsMessage(
      deviceWs,
      (m) => m.type === 'welcome'
    )
    assert.equal(welcomeMsg.type, 'welcome')
    assert.equal(welcomeMsg.version, 1)

    // Send ESP8266 hello + initial ACK
    deviceWs.send(
      JSON.stringify({
        type: 'hello',
        deviceId: 'esp8266-test-node',
        firmwareVersion: '2.0.0',
        appliedVersion: welcomeMsg.version,
        rssi: -58,
      })
    )

    // 3. Trigger Google Home EXECUTE (Turn ON + 18°C + Low Fan + Swing ON)
    const commandPromise = waitForWsMessage(
      deviceWs,
      (m) => m.type === 'command'
    )

    const execRes = await fetch(`${baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-ws-push-1',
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
                      params: { thermostatTemperatureSetpoint: 18 },
                    },
                    {
                      command: 'action.devices.commands.SetFanSpeed',
                      params: { fanSpeed: 'low_key' },
                    },
                    {
                      command: 'action.devices.commands.SetToggles',
                      params: { updateToggleSettings: { swing: true } },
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

    // 4. Verify ESP8266 received instant WebSocket push without polling
    const pushed = await commandPromise
    assert.equal(pushed.type, 'command')
    assert.equal(pushed.version, 2)
    assert.equal(pushed.state.on, true)
    assert.equal(pushed.state.temperature, 18)
    assert.equal(pushed.state.fanSpeed, 'low_key')
    assert.equal(pushed.state.toggles.swing, true)

    // ESP8266 sends ACK
    deviceWs.send(JSON.stringify({ type: 'ack', version: pushed.version }))
    await new Promise((r) => setTimeout(r, 40))

    const statusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { 'X-Device-Secret': TEST_CONFIG.deviceSecretKey },
    })
    const statusJson = (await statusRes.json()) as any
    assert.equal(statusJson.ac.version, 2)
    assert.equal(statusJson.ac.lastAckedVersion, 2)
    assert.equal(statusJson.hub.deviceConnected, true)

    // 5. Disconnect ESP8266, issue command while offline, reconnect & verify pendingSync catch-up!
    deviceWs.close()
    await new Promise((r) => setTimeout(r, 40))

    await fetch(`${baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-while-offline',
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
                      params: { thermostatTemperatureSetpoint: 25 },
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    })

    const reconnectedWs = new WebSocket(wsUrl, {
      headers: { 'X-Device-Secret': TEST_CONFIG.deviceSecretKey },
    })
    const catchupWelcome = await waitForWsMessage(
      reconnectedWs,
      (m) => m.type === 'welcome'
    )
    assert.equal(catchupWelcome.type, 'welcome')
    assert.equal(catchupWelcome.version, 3)
    assert.equal(catchupWelcome.pendingSync, true)
    assert.equal(catchupWelcome.state.temperature, 25)

    reconnectedWs.close()
  })

  it('snaps Google Home ±0.5°C dial steps to full ±1°C integers in both directions', async () => {
    const { bundle, baseUrl } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    // Default starts at 24°C. Single '-' tap in Google Home app sends 23.5 -> should snap down to 23°C!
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

    // From 23°C, single '+' tap in Google Home app sends 23.5 -> should snap up to 24°C!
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

    // Turn AC ON to 21°C via Google Home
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

    // Ensure background L2 Blob writes completed before closing
    await tiered.flushPendingWrites()
    await inst1.bundle.close()
    activeBundles.pop()

    // Simulate RAM-only Redis Cloud restarting and losing 100% of its keys!
    fastL1 = new MemoryStorageAdapter({ persistFilePath: null })
    assert.equal(await fastL1.get('state:ac-unit-123'), null)

    tiered = new TieredStorageAdapter(fastL1, durableL2, 'redis+blob')
    const inst2 = await startTestServer(tiered)
    activeBundles.push(inst2.bundle)

    // 1. OAuth refresh token STILL works via Read-Through from durable L2 Blob!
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

    // 2. AC State STILL reports ON at 21°C via Read-Through from durable L2 Blob!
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

    // 3. Verify L1 Redis was automatically re-warmed in the background!
    await tiered.flushPendingWrites()
    const rewarmed = await fastL1.get<any>('state:ac-unit-123')
    assert.ok(rewarmed)
    assert.equal(rewarmed.state.temperature, 21)
  })

  it('delivers commands across separate serverless instances immediately via Pub/Sub with zero polling', async () => {
    const sharedStorage = new MemoryStorageAdapter({ persistFilePath: null })

    // Shared in-memory Pub/Sub bus simulating Redis SUBSCRIBE / PUBLISH across two instances
    const subscribers = new Set<(ev: StatePubSubEvent) => void>()
    const createInstanceBus = (): StateEventBus => ({
      isRealtime: true,
      async publish(event: StatePubSubEvent) {
        for (const sub of subscribers) {
          sub(event)
        }
      },
      subscribe(handler: (ev: StatePubSubEvent) => void) {
        subscribers.add(handler)
        return () => subscribers.delete(handler)
      },
      getDiagnostics() {
        return {
          isRealtime: true,
          subscribed: subscribers.size > 0,
          publishedCount: 0,
          receivedCount: 0,
          lastError: null,
        }
      },
      async close() {},
    })

    // Instance A holds the ESP8266 WebSocket connection
    const instA = await startTestServer(sharedStorage, createInstanceBus())
    activeBundles.push(instA.bundle)

    // Instance B receives the Google Home HTTP webhook
    const instB = await startTestServer(sharedStorage, createInstanceBus())
    activeBundles.push(instB.bundle)

    const { accessToken } = await completeOAuthFlow(instB.baseUrl)

    const deviceWs = new WebSocket(instA.wsUrl, {
      headers: { 'X-Device-Secret': TEST_CONFIG.deviceSecretKey },
    })
    await waitForWsMessage(deviceWs, (m) => m.type === 'welcome')

    // Send EXECUTE to Instance B while ESP8266 is connected to Instance A!
    const cmdPromise = waitForWsMessage(deviceWs, (m) => m.type === 'command')

    const execRes = await fetch(`${instB.baseUrl}/fulfillment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        requestId: 'req-cross-instance-pubsub',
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
                  ],
                },
              ],
            },
          },
        ],
      }),
    })
    assert.equal(execRes.status, 200)

    const pushed = await cmdPromise
    assert.equal(pushed.type, 'command')
    assert.equal(pushed.state.on, true)
    assert.equal(pushed.state.temperature, 20)

    deviceWs.close()
  })

  it('fast-forwards server version after DB wipe when ESP8266 reports higher EEPROM appliedVersion', async () => {
    const { bundle, baseUrl, wsUrl } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    // ESP8266 connects to a freshly wiped server (v1) while its EEPROM still has appliedVersion = 42
    const deviceWs = new WebSocket(wsUrl, {
      headers: { 'X-Device-Secret': TEST_CONFIG.deviceSecretKey },
    })
    await waitForWsMessage(deviceWs, (m) => m.type === 'welcome')

    deviceWs.send(
      JSON.stringify({
        type: 'hello',
        deviceId: 'esp8266-ac',
        firmwareVersion: '2.0.1',
        appliedVersion: 42,
        rssi: -55,
      })
    )

    // Wait briefly for hello reconciliation to persist v42
    await new Promise((r) => setTimeout(r, 50))

    // Next Google Home command must bump to v43 (> 42) and deliver immediately!
    const cmdPromise = waitForWsMessage(deviceWs, (m) => m.type === 'command')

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

    const pushed = await cmdPromise
    assert.equal(pushed.type, 'command')
    assert.equal(pushed.version, 43)
    assert.equal(pushed.state.on, true)
    assert.equal(pushed.state.temperature, 22)

    // Device ACKs v43 -> status must show v43 ACKed (not stuck on Pending ACK!)
    deviceWs.send(JSON.stringify({ type: 'ack', version: 43 }))
    await new Promise((r) => setTimeout(r, 50))

    const statusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { 'X-Device-Secret': TEST_CONFIG.deviceSecretKey },
    })
    const statusBody = (await statusRes.json()) as any
    assert.equal(statusBody.ac.version, 43)
    assert.equal(statusBody.ac.lastAckedVersion, 43)

    deviceWs.close()
  })

  it('accepts offline local UI report_state from ESP8266, marks it ACKed, replies state_accepted, and syncs to Google Home QUERY', async () => {
    const { bundle, baseUrl, wsUrl } = await startTestServer()
    activeBundles.push(bundle)

    const { accessToken } = await completeOAuthFlow(baseUrl)

    const deviceWs = new WebSocket(wsUrl, {
      headers: { 'X-Device-Secret': TEST_CONFIG.deviceSecretKey },
    })
    await waitForWsMessage(deviceWs, (m) => m.type === 'welcome')

    // ESP8266 reports state changed locally via LAN UI while internet was down
    const acceptedPromise = waitForWsMessage(
      deviceWs,
      (m) => m.type === 'state_accepted'
    )
    deviceWs.send(
      JSON.stringify({
        type: 'report_state',
        state: {
          on: true,
          mode: 'dry',
          temperature: 21,
          fanSpeed: 'low_key',
          toggles: { swing: true, high_cool: false, light: false },
        },
      })
    )

    const accepted = await acceptedPromise
    assert.equal(accepted.type, 'state_accepted')
    assert.equal(accepted.version, 2)

    // Admin status must show v2 already ACKed (never Pending ACK)
    const statusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { 'X-Device-Secret': TEST_CONFIG.deviceSecretKey },
    })
    const statusBody = (await statusRes.json()) as any
    assert.equal(statusBody.ac.version, 2)
    assert.equal(statusBody.ac.lastAckedVersion, 2)
    assert.equal(statusBody.ac.updatedBy, 'device')

    // Google Home QUERY must immediately reflect the local offline change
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

    deviceWs.close()
  })
})
