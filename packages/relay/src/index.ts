import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici'
import { CanonicalJsonlWriter, SCHEMA, canonicalHash, type RelayCapture } from '@memlifter/core'

const MAX_REQUEST_BYTES = 16 * 1024 * 1024
const MAX_CAPTURED_RESPONSE_BYTES = 16 * 1024 * 1024

export interface RelayOptions {
  runId: string
  upstreamBaseUrl: string
  upstreamApiKey?: string
  upstreamApiKeyFile?: string
  inboundToken: string
  capturePath: string
  host?: '127.0.0.1'
  port?: number
  fetchImpl?: typeof fetch
}

export interface RunningRelay {
  server: Server
  origin: string
  close(): Promise<void>
}

function secretFrom(options: RelayOptions): string {
  if (options.upstreamApiKey !== undefined && options.upstreamApiKeyFile !== undefined) {
    throw new Error('provide upstreamApiKey or upstreamApiKeyFile, not both')
  }
  const value = options.upstreamApiKeyFile === undefined
    ? options.upstreamApiKey
    : readFileSync(options.upstreamApiKeyFile, 'utf8')
  const trimmed = value?.trim()
  if (!trimmed) throw new Error('relay requires a non-empty upstream API key')
  if (/\r|\n/.test(trimmed)) throw new Error('relay upstream API key contains an invalid newline')
  return trimmed
}

function equalToken(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false
  const prefix = 'Bearer '
  if (!actual.startsWith(prefix)) return false
  const left = Buffer.from(actual.slice(prefix.length))
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

async function readBoundedBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const raw of request) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    total += chunk.length
    if (total > MAX_REQUEST_BYTES) throw new Error(`request exceeds ${MAX_REQUEST_BYTES} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function joinUpstream(baseUrl: string, incomingPath: string): URL {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  const suffix = incomingPath.replace(/^\/v1\/?/, '').replace(/^\//, '')
  return new URL(suffix, base)
}

function assertWireDialect(body: Record<string, unknown>): void {
  if (body.stream !== true) throw new Error('formal relay requests must set stream=true')
  if (typeof body.stream_options !== 'object' || body.stream_options === null
    || (body.stream_options as { include_usage?: unknown }).include_usage !== true) {
    throw new Error('formal relay requests must request streamed usage')
  }
  if (body.temperature !== 0) throw new Error('formal relay requests must set temperature=0')
  if (!Number.isInteger(body.max_tokens) || Number(body.max_tokens) <= 0) {
    throw new Error('formal relay requests must carry a positive max_tokens field')
  }
  const forbidden = ['developer', 'reasoning', 'reasoning_effort', 'thinking', 'top_p', 'stop', 'max_completion_tokens']
  for (const key of forbidden.slice(1)) {
    if (Object.hasOwn(body, key)) throw new Error(`forbidden Chat Completions field: ${key}`)
  }
  const messages = body.messages
  if (!Array.isArray(messages)) throw new Error('Chat Completions request has no messages array')
  if (messages.some(message => typeof message === 'object' && message !== null && (message as { role?: unknown }).role === forbidden[0])) {
    throw new Error('developer role is forbidden by the frozen gateway dialect')
  }
}

function usageFromResponse(contentType: string, body: Buffer): Record<string, unknown> | null {
  if (contentType.includes('text/event-stream')) {
    let lastUsage: Record<string, unknown> | null = null
    for (const line of body.toString('utf8').split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      try {
        const parsed = JSON.parse(data) as { usage?: unknown }
        if (typeof parsed.usage === 'object' && parsed.usage !== null) lastUsage = parsed.usage as Record<string, unknown>
      } catch {
        // Protocol validation belongs to DSH; capture only extracts observable usage.
      }
    }
    return lastUsage
  }
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { usage?: unknown }
    return typeof parsed.usage === 'object' && parsed.usage !== null ? parsed.usage as Record<string, unknown> : null
  } catch {
    return null
  }
}

async function writeChunk(response: ServerResponse, chunk: Buffer): Promise<void> {
  if (!response.write(chunk)) await once(response, 'drain')
}

export async function startRelay(options: RelayOptions): Promise<RunningRelay> {
  const host = options.host ?? '127.0.0.1'
  if (!options.inboundToken || /\r|\n/.test(options.inboundToken)) throw new Error('relay requires a valid non-empty inbound token')
  const upstream = new URL(options.upstreamBaseUrl)
  if (upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error('relay upstream URL must not contain credentials, query parameters, or a fragment')
  }
  if (upstream.protocol !== 'https:' && !(upstream.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(upstream.hostname))) {
    throw new Error('relay upstream must use HTTPS except for a loopback mock')
  }
  const upstreamApiKey = secretFrom(options)
  const writer = new CanonicalJsonlWriter(options.capturePath)
  const proxyConfigured = process.env.HTTPS_PROXY !== undefined
    || process.env.https_proxy !== undefined
    || process.env.HTTP_PROXY !== undefined
    || process.env.http_proxy !== undefined
  const upstreamDispatcher = options.fetchImpl === undefined
    ? proxyConfigured
      ? new EnvHttpProxyAgent({ connectTimeout: 30_000 })
      : new Agent({ connectTimeout: 30_000 })
    : undefined
  const fetchImpl: typeof fetch = options.fetchImpl ?? (async (input, init) => {
    const target = input instanceof URL
      ? input
      : new URL(typeof input === 'string' ? input : input.url)
    return undiciFetch(target, {
      ...init,
      ...(upstreamDispatcher === undefined ? {} : { dispatcher: upstreamDispatcher }),
    } as unknown as Parameters<typeof undiciFetch>[1]) as unknown as Response
  })
  let ordinal = 0

  const server = createServer(async (request, response) => {
    let responseStatus = 500
    try {
      const incomingUrl = request.url === undefined ? undefined : new URL(request.url, 'http://127.0.0.1')
      if (request.method !== 'POST' || incomingUrl === undefined
        || incomingUrl.pathname !== '/v1/chat/completions' || incomingUrl.search !== '') {
        response.writeHead(404).end('not found')
        return
      }
      if (!equalToken(request.headers.authorization, options.inboundToken)) {
        response.writeHead(401).end('unauthorized')
        return
      }
      const bytes = await readBoundedBody(request)
      const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
      assertWireDialect(parsed)
      ordinal += 1
      const upstreamUrl = joinUpstream(options.upstreamBaseUrl, incomingUrl.pathname)
      const upstreamResponse = await fetchImpl(upstreamUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${upstreamApiKey}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'user-agent': 'memlifter-relay/0.1.0',
        },
        body: bytes.toString('utf8'),
      })
      responseStatus = upstreamResponse.status
      const contentType = upstreamResponse.headers.get('content-type') ?? 'application/octet-stream'
      response.writeHead(upstreamResponse.status, { 'content-type': contentType, 'cache-control': 'no-store' })
      const captured: Buffer[] = []
      let capturedBytes = 0
      if (upstreamResponse.body !== null) {
        const reader = upstreamResponse.body.getReader()
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          const chunk = Buffer.from(part.value)
          if (capturedBytes + chunk.length <= MAX_CAPTURED_RESPONSE_BYTES) {
            captured.push(chunk)
            capturedBytes += chunk.length
          }
          await writeChunk(response, chunk)
        }
      }
      response.end()
      const capture: RelayCapture = {
        schema_version: SCHEMA.relayCapture,
        run_id: options.runId,
        request_ordinal: ordinal,
        received_at: new Date().toISOString(),
        method: 'POST',
        path: '/v1/chat/completions',
        upstream_hostname: upstream.hostname,
        // Chat Completions credentials live only in HTTP headers. Preserve the
        // body byte-semantically so replay hashes the request DSH really sent.
        request: parsed,
        request_sha256: canonicalHash(parsed),
        inbound_authorization_present: true,
        upstream_authorization_redacted: true,
        response_status: responseStatus,
        usage: usageFromResponse(contentType, Buffer.concat(captured, capturedBytes)),
      }
      writer.append(capture, true)
    } catch (error) {
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error), type: 'memlifter_relay_error' } }))
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('relay did not bind a TCP port')
  return {
    server,
    origin: `http://${host}:${address.port}`,
    async close() {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      await upstreamDispatcher?.close()
      writer.close()
    },
  }
}
