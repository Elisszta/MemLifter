import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { readStrictJsonl, type RelayCapture } from '@memlifter/core'
import { startRelay } from '../src/index.js'

const directories: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function upstream(): Promise<{ origin: string; requests: Array<{ authorization?: string; body: Record<string, unknown> }> }> {
  const requests: Array<{ authorization?: string; body: Record<string, unknown> }> = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    requests.push({
      ...(request.headers.authorization === undefined ? {} : { authorization: request.headers.authorization }),
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
    })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: {"id":"chatcmpl-test","choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n')
    response.write('data: {"id":"chatcmpl-test","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n')
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock server has no port')
  return { origin: `http://127.0.0.1:${address.port}/v1`, requests }
}

function requestBody(content: string): Record<string, unknown> {
  return {
    model: 'mock',
    messages: [{ role: 'user', content }],
    tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    stream: true,
    stream_options: { include_usage: true },
    temperature: 0,
    max_tokens: 100,
  }
}

describe('trusted relay', () => {
  it('injects only the upstream key, streams responses, captures request JSON, and redacts secrets', async () => {
    const mock = await upstream()
    const directory = mkdtempSync(join(tmpdir(), 'memlifter-relay-'))
    directories.push(directory)
    const capturePath = join(directory, 'capture.jsonl')
    const relay = await startRelay({
      runId: 'run-relay-test',
      upstreamBaseUrl: mock.origin,
      upstreamApiKey: 'upstream-secret-value',
      inboundToken: 'local-run-token',
      capturePath,
    })
    try {
      const first = await fetch(`${relay.origin}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: 'Bearer local-run-token', 'content-type': 'application/json' }, body: JSON.stringify(requestBody('first')),
      })
      expect(await first.text()).toContain('[DONE]')
      const secondBody = requestBody('experiment exposure')
      const second = await fetch(`${relay.origin}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: 'Bearer local-run-token', 'content-type': 'application/json' }, body: JSON.stringify(secondBody),
      })
      expect(second.status).toBe(200)
      await second.text()
    } finally {
      await relay.close()
    }
    expect(mock.requests).toHaveLength(2)
    expect(mock.requests.every(request => request.authorization === 'Bearer upstream-secret-value')).toBe(true)
    const captures = readStrictJsonl<RelayCapture>(capturePath)
    expect(captures.torn_tail).toBe(false)
    expect(captures.records.map(record => record.request_ordinal)).toEqual([1, 2])
    expect(captures.records[1]?.request).toEqual(requestBody('experiment exposure'))
    expect(captures.records[1]?.usage).toEqual({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 })
    expect(readFileSync(capturePath, 'utf8')).not.toContain('upstream-secret-value')
    expect(readFileSync(capturePath, 'utf8')).not.toContain('local-run-token')
  })

  it('fails closed on forbidden reasoning fields before upstream I/O', async () => {
    const mock = await upstream()
    const directory = mkdtempSync(join(tmpdir(), 'memlifter-relay-dialect-'))
    directories.push(directory)
    const relay = await startRelay({
      runId: 'run-relay-dialect',
      upstreamBaseUrl: mock.origin,
      upstreamApiKey: 'secret',
      inboundToken: 'local',
      capturePath: join(directory, 'capture.jsonl'),
    })
    try {
      const response = await fetch(`${relay.origin}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' },
        body: JSON.stringify({ ...requestBody('bad'), reasoning_effort: 'high' }),
      })
      expect(response.status).toBe(502)
      expect(await response.text()).toContain('forbidden Chat Completions field')
      expect(mock.requests).toHaveLength(0)
    } finally {
      await relay.close()
    }
  })
})

