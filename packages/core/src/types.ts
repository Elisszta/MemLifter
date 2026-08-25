export const SCHEMA = {
  manifest: 'memlifter.experiment-manifest.v0.1',
  decision: 'memlifter.decision-artifact.v0.1',
  exposure: 'memlifter.exposure-receipt.v0.1',
  event: 'memlifter.canonical-event-envelope.v0.1',
  relayCapture: 'memlifter.relay-capture.v0.1',
  terminal: 'memlifter.terminal.v0.1',
} as const

export type Arm = 'control' | 'treatment'

export interface SourcePin {
  name: string
  version: string
  source_sha: string
}

export interface TaskManifest {
  task_id: string
  repository: string
  base_commit: string
  image_ref: string
  image_digest: string
}

export interface FixtureDescriptor {
  task_id: string
  arm: Arm
  uri: string
  content_sha256: string
  token_count: 256
}

export interface ExperimentManifest {
  schema_version: typeof SCHEMA.manifest
  experiment_id: string
  generated_at: string
  assignment_mode: 'fixed_fixture'
  pins: {
    dsh: SourcePin
    pier: SourcePin
    deep_swe: SourcePin
    node: '22.21.1'
    pnpm: '11.7.0'
    python: '3.12.3'
  }
  gateway: {
    dialect: 'openai-completions'
    max_tokens_field: 'max_tokens'
    supports_developer: false
    supports_reasoning: false
    temperature: 0
    upstream_hostname: string
    model_id: string
    context_window: number
    max_output_tokens: number
  }
  budgets: {
    total_model_tokens: 65536
    wall_clock_seconds: 5400
    termination_grace_seconds: 15
    memory_slot_tokens: 256
    tokenizer: 'cl100k_base'
  }
  renderer: { name: 'memlifter-advisory-card'; version: '0.1.0' }
  profile: {
    name: 'memlifter-l0'
    working_directory: '/app'
    uid: 10001
    tools: ['bash', 'str_replace_editor']
    disabled_capabilities: string[]
    sandbox_mode: 'danger-full-access'
    approval_policy: 'never'
  }
  tasks: TaskManifest[]
  logical_units: Array<{ logical_unit_id: string; task_id: string; arm: Arm }>
  fixtures: FixtureDescriptor[]
  fixture_set_hash: string
  runtime_bundle: {
    uri: 'artifact://runtime/memlifter-runtime-v0.1.tar.gz'
    content_sha256: string
    bytes: number
    input_hash: string
  }
  pier_adapter: {
    name: 'memlifter-pier'
    version: '0.1.0'
    content_sha256: string
  }
  run_configuration: {
    serial: true
    slot: 'first_pre_step_after_completed_tool_step'
    automatic_model_retries: false
    runtime_registry_downloads: false
    artifact_root: 'artifact://runs'
  }
  manifest_hash: string
}

export interface DecisionArtifact {
  schema_version: typeof SCHEMA.decision
  decision_id: string
  run_id: string
  logical_unit_id: string
  task_id: string
  arm: Arm
  assignment_mode: 'fixed_fixture'
  slot: 'first_pre_step_after_completed_tool_step'
  delivery: 'message_batch_tail'
  authority: 'experiment_context/advisory'
  renderer: 'memlifter-advisory-card@0.1.0'
  tokenizer: 'cl100k_base'
  token_count: 256
  content: string
  content_sha256: string
  manifest_hash: string
}

export interface RequestRef {
  session_id: string
  turn: number
  step: number
  attempt: number
}

export type ExposureReceipt = {
  schema_version: typeof SCHEMA.exposure
  run_id: string
  decision_id: string
  arm: Arm
  delivery: 'message_batch_tail'
  authority: 'experiment_context/advisory'
  slot: 'first_pre_step_after_completed_tool_step'
  token_count: 256
  content_sha256: string
} & ({
  delivered: true
  session_id: string
  dsh_seq: number
  message_id: string
  request_ref: RequestRef
} | {
  delivered: false
  reason: 'slot_not_reached'
})

export interface EventSource {
  kind: 'dsh' | 'memlifter' | 'relay' | 'pier' | 'verifier'
  uri: string
  source_seq?: number
  content_sha256?: string
}

export interface CanonicalEventEnvelope {
  schema_version: typeof SCHEMA.event
  run_id: string
  seq: number
  event_type: string
  source: EventSource
  payload: Record<string, unknown>
  content_sha256: string
}

export interface RelayCapture {
  schema_version: typeof SCHEMA.relayCapture
  run_id: string
  request_ordinal: number
  received_at: string
  method: 'POST'
  path: string
  upstream_hostname: string
  request: Record<string, unknown>
  request_sha256: string
  inbound_authorization_present: boolean
  upstream_authorization_redacted: true
  response_status: number
  usage: Record<string, unknown> | null
}

export interface TerminalArtifact {
  schema_version: typeof SCHEMA.terminal
  run_id: string
  agent_exit_code: number | null
  termination: 'completed' | 'graceful_timeout' | 'killed_timeout' | 'infrastructure_error'
  wall_time_ms: number
  git_head: string | null
  git_status_porcelain: string
  commit_created: boolean
  slot_delivered: boolean
  unexpected_retry: boolean
  budget_overshoot_tokens: number
}
