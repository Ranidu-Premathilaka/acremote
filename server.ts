import { fileURLToPath } from 'node:url'
import express from 'express'
import { createACRemoteServer } from './src/createServer.js'

const app = express()
const bundle = createACRemoteServer({ app })

// Start HTTP listener when run directly (local dev / self-hosted)
const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]

if (isDirectRun && !process.env.VERCEL) {
  const { port } = bundle.config
  bundle.server.listen(port, () => {
    const mqttStatus = bundle.mqttPublisher.isConfigured
      ? 'configured'
      : 'unconfigured'
    console.log(
      `🌡️  AC Remote Server listening on http://localhost:${port} (storage: ${bundle.storage.name}, mqtt: ${mqttStatus})`
    )
    console.log(`🪝 MQTT webhook endpoint: http://localhost:${port}/api/mqtt/webhook`)
  })
}

// Export Express app for Vercel Serverless Functions (zero persistent connections)
export default bundle.app
