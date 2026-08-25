import { createHash } from 'node:crypto'
import { canonicalize } from 'json-canonicalize'
import type { CanonicalEventEnvelope, EventSource } from './types.js'
import { SCHEMA } from './types.js'

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export function canonicalJson(value: unknown): string {
  return canonicalize(value as JsonValue)
}

export function sha256Text(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function canonicalHash(value: unknown): string {
  return sha256Text(canonicalJson(value))
}

export function withoutVolatileFields<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  const copy = structuredClone(value) as Record<string, unknown>
  delete copy.generated_at
  delete copy.created_at
  delete copy.received_at
  delete copy.manifest_hash
  return copy
}

export function makeEnvelope(
  runId: string,
  seq: number,
  eventType: string,
  source: EventSource,
  payload: Record<string, unknown>,
): CanonicalEventEnvelope {
  const unsigned = {
    schema_version: SCHEMA.event,
    run_id: runId,
    seq,
    event_type: eventType,
    source,
    payload,
  } as const
  return { ...unsigned, content_sha256: canonicalHash(unsigned) }
}

export function verifyEnvelopeHash(envelope: CanonicalEventEnvelope): boolean {
  const { content_sha256, ...unsigned } = envelope
  return canonicalHash(unsigned) === content_sha256
}

