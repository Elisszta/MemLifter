#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { startRelay } from './index.js'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`missing required environment variable ${name}`)
  return value
}

const relay = await startRelay({
  runId: required('MEMLIFTER_RUN_ID'),
  upstreamBaseUrl: required('MEMLIFTER_UPSTREAM_BASE_URL'),
  upstreamApiKeyFile: required('MEMLIFTER_UPSTREAM_API_KEY_FILE'),
  inboundToken: readFileSync(required('MEMLIFTER_RELAY_API_KEY_FILE'), 'utf8').trim(),
  capturePath: required('MEMLIFTER_RELAY_CAPTURE_PATH'),
  port: Number(process.env.MEMLIFTER_RELAY_PORT ?? '43127'),
})

process.stdout.write(`${JSON.stringify({ ready: true, origin: relay.origin })}\n`)

const stop = async (): Promise<void> => {
  await relay.close()
  process.exit(0)
}
process.once('SIGINT', () => void stop())
process.once('SIGTERM', () => void stop())
