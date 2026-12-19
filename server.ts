import { fileURLToPath } from 'node:url'
import express from 'express'
import { createACRemoteServer } from './src/createServer.js'

const app = express()
const bundle = createACRemoteServer({ app })

// Start HTTP + WebSocket listener when run directly (local dev / self-hosted)
const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]

if (isDirectRun && !process.env.VERCEL) {
  const { port } = bundle.config
  bundle.server.listen(port, () => {
    console.log(
      `🌡️  AC Remote Server listening on http://localhost:${port} (storage: ${bundle.storage.name})`
    )
    console.log(`🔌 WebSocket endpoint: ws://localhost:${port}/ws`)
  })
}

// Export http.Server for Vercel Functions (Express + WebSockets on Fluid Compute)
export default bundle.server
