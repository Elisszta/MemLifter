import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js'
import manifestSchema from './schemas/experiment-manifest.schema.json' with { type: 'json' }
import decisionSchema from './schemas/decision-artifact.schema.json' with { type: 'json' }
import exposureSchema from './schemas/exposure-receipt.schema.json' with { type: 'json' }
import eventSchema from './schemas/canonical-event-envelope.schema.json' with { type: 'json' }
import type { CanonicalEventEnvelope, DecisionArtifact, ExperimentManifest, ExposureReceipt } from './types.js'

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, formats: {
  'date-time': true,
} })

const validators = {
  manifest: ajv.compile(manifestSchema),
  decision: ajv.compile(decisionSchema),
  exposure: ajv.compile(exposureSchema),
  event: ajv.compile(eventSchema),
}

function describe(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? []).map(error => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`).join('; ')
}

function assertWith<T>(name: string, validate: ValidateFunction, value: unknown): asserts value is T {
  if (!validate(value)) throw new Error(`${name} schema validation failed: ${describe(validate.errors)}`)
}

export function assertManifest(value: unknown): asserts value is ExperimentManifest {
  assertWith<ExperimentManifest>('ExperimentManifest v0.1', validators.manifest, value)
}

export function assertDecisionArtifact(value: unknown): asserts value is DecisionArtifact {
  assertWith<DecisionArtifact>('DecisionArtifact v0.1', validators.decision, value)
}

export function assertExposureReceipt(value: unknown): asserts value is ExposureReceipt {
  assertWith<ExposureReceipt>('ExposureReceipt v0.1', validators.exposure, value)
}

export function assertCanonicalEvent(value: unknown): asserts value is CanonicalEventEnvelope {
  assertWith<CanonicalEventEnvelope>('CanonicalEventEnvelope v0.1', validators.event, value)
}
