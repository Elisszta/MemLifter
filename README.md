# MemLifter Project Seed v0.1

MemLifter Phase -1/L0 implements a runnable, fail-closed validation chain:

`DSH -> Pier -> DeepSWE task container -> append-only ledger -> deterministic replay`

This phase validates the experiment infrastructure only. It does **not** estimate memory effectiveness, treatment uplift, propensity, CATE, or any causal effect, and it does not implement a judge or a memory lifecycle policy.

## Frozen matrix and toolchain

The four logical units run serially and in this order:

1. `anko-default-function-arguments--control`
2. `anko-default-function-arguments--treatment`
3. `happy-dom-abort-pending-body-reads--control`
4. `happy-dom-abort-pending-body-reads--treatment`

The version and source pins, task base commits, and DeepSWE image references are in [`configs/phase-minus-1.json`](configs/phase-minus-1.json). The dependency graphs are fully locked by `pnpm-lock.yaml` and `uv.lock`. The supported execution environment is Ubuntu 24.04 under WSL2, with Node 22.21.1, pnpm 11.7.0, Python 3.12.3, and a reachable local Docker engine with Docker Compose v2.

Formal task containers never install from npm or PyPI. Preflight builds an offline Linux runtime tarball containing the pinned Node binary, pnpm, DSH, the compiled Cordis plugin, relay, profile, and production dependencies. Its SHA-256, byte size, and input-tree hash are frozen into the immutable experiment manifest.

## Deployment inputs

Copy `.env.example` to the ignored repository-local `.env` file and set all five values:

```dotenv
MEMLIFTER_UPSTREAM_BASE_URL=https://gateway.example/v1
MEMLIFTER_UPSTREAM_API_KEY=...
MEMLIFTER_MODEL_ID=...
MEMLIFTER_MODEL_CONTEXT_WINDOW=65536
MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS=8192
```

The PowerShell entry point loads the five required names from `.env`, without shell expansion, and existing process-level environment variables take precedence. It also accepts the optional `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY` names for a Windows loopback proxy mirrored into WSL. Loaded values are removed from the PowerShell process after the WSL command exits. `.env` is Git-ignored and must never be committed; credentials are not written to run artifacts. Formal execution requires HTTPS. Loopback HTTP is accepted only by local contract tests. Pier supplies its own allowlisted egress proxy to the trusted relay inside task containers, so the host proxy values are not exposed to DSH or Bash.

The gateway must implement streamed OpenAI Chat Completions, streamed OpenAI-format function tool calls, and a final usage object. Preflight sends an explicit tool-call probe and refuses to create the immutable manifest if any capability or deployment input is absent.

## Single entry point

All operator workflows go through one PowerShell entry point:

```powershell
# Fetch/check source pins and images, probe the gateway, compile fixtures,
# build the offline runtime, and create or verify runs/manifest.json.
.\scripts\memlifter.ps1 preflight

# Re-run formal preflight, then execute the four logical units serially.
.\scripts\memlifter.ps1 run-l0

# Reconstruct one retained run from raw facts.
.\scripts\memlifter.ps1 replay <run-id>

# Replay every selected run twice and evaluate the complete L0 gate.
.\scripts\memlifter.ps1 verify-l0
```

`run-l0` records each infrastructure attempt under a new, non-overwriting run ID. A replacement explicitly names the superseded run in `runs/l0-index.json`. A low verifier reward, empty patch, unchanged HEAD, or no commit is retained as a valid outcome when the observation chain itself is sound. Infrastructure failures and an unreached exposure slot are retained but cannot pass L0.

## Trust and lifecycle boundaries

- Pier is the trusted allocator. It materializes one pinned DeepSWE task, freezes one `DecisionArtifact`, and uploads only that assigned arm plus the offline runtime and generated DSH settings.
- The DeepSWE task image starts at the manifest base commit and runs DSH in `/app` as UID/GID 10001. `/tests` and `/solution` must be absent before Agent execution.
- The DSH profile exposes exactly `bash` and `str_replace_editor`. Web, subagents, skills, compaction, plan/todo, jobs, automatic LLM retry, and interactive approval are disabled.
- A root-only loopback relay owns the long-lived upstream key. UID 10001 receives only an ephemeral local relay token. Container probes verify that the upstream key file, relay `/proc` environment, and root-only capture log are unreadable to the Agent. The capture remains on the container-native `/run/memlifter` filesystem until DSH and the relay stop, then root exports it to run artifacts; relay shutdown deletes the key before verifier execution.
- The native Cordis plugin validates and deletes its plaintext in-container `DecisionArtifact` before headless startup. A post-run probe verifies deletion. The assigned content remains only in trusted plugin memory while active.
- Pier supplies the sole external hostname allowlist. The configured DSH provider targets only `127.0.0.1`; the relay injects upstream Authorization and writes a redacted capture of the exact request JSON.

## Exposure and budget semantics

Both arms use one advisory `user` message at the returned message-batch tail. Each compiled fixture is exactly 256 `cl100k_base` tokens. The plugin injects once, at the first `agent/pre-step` whose immediately preceding persisted step contains both `tool/result` and `step/end`.

The plugin writes experiment facts to a separate canonical JSONL sidecar through a single inherited root-owned file descriptor. `decision`, `exposure_observed`, and `plugin_terminal` boundaries are fsynced. DSH session JSONL remains the Agent fact source; no custom DSH session event is introduced.

For each request the plugin assigns `{session_id, turn, step, attempt}`, forces `temperature=0`, removes forbidden Chat fields, and caps output at:

```text
min(model_output_cap, 65536 - cumulative_disjoint_usage)
```

Disjoint usage is `input + cacheRead + cacheWrite + output`; reasoning tokens are retained as non-additive metadata. Once cumulative usage reaches the budget, the next pre-step is rejected. Any unavoidable final-input excess is recorded separately as `budget_overshoot_tokens`. Multiple requests for one DSH step remain separate and make the run invalid as `unexpected_retry`.

Pier applies a 5,400-second hard wall clock, requests TERM at the deadline, and allows 15 seconds before KILL. Both paths retain the terminal and all artifacts already acquired.

## Contracts and artifacts

The versioned JSON Schemas are under `packages/core/src/schemas/`:

- `ExperimentManifest v0.1`
- `DecisionArtifact v0.1`
- `ExposureReceipt v0.1`
- `CanonicalEventEnvelope v0.1`

Canonical JSON uses RFC 8785 ordering and SHA-256. Generated timestamps and absolute host paths are removed from replay hashing; source artifacts are represented by logical `artifact://` URIs and hashes.

`runs/` is intentionally ignored by Git. A completed run retains, at minimum:

```text
runs/<run-id>/
  manifest.json
  decision-artifact.json
  raw/
    dsh-session.jsonl
    memlifter-events.jsonl
    relay-capture.jsonl
    pier-trial.json
    verifier.json
    terminal.json
    security-probe.json
  replay/
    canonical-events.jsonl
    checkpoint-table.json
    outcome-table.json
    exposure-receipt.json
```

Pier's ATIF `trajectory.json` is a derived display artifact and is never used as a replay or request-hash fact source.

`verify-l0` writes `runs/l0-report.json` and `runs/l0-report.md`. It requires four selected logical units, byte-identical replay in two independent temporary directories, continuous raw/sidecar/request sequences, one durable exposure linkage, matching cross-arm role/authority/slot/token pressure, a valid secret/reference/counterfactual boundary probe, and complete terminal/verifier association. The report intentionally contains no treatment-control delta.

## Development verification

The public entry point bootstraps the locked dependencies. For local development after bootstrap:

```bash
# Run inside Ubuntu-24.04 WSL from the repository root.
export PATH="$PWD/.cache/bin:$PATH"
CI=true pnpm test
.venv/bin/python -m pytest -q
CI=true pnpm test:dsh-contract
```

The real-DSH contract test uses a scripted loopback Chat gateway: request 1 returns an OpenAI function call to persistent Bash, request 2 returns the terminal text. The relay, upstream key file, and capture stay root-owned while DSH is actually launched as UID/GID 10001. The test asserts that the upstream key is absent from the Agent environment, the key file, relay `/proc` environment, and capture are unreadable, only `bash` and `str_replace_editor` are exposed, the experiment message is absent from request 1 and is the final user message in request 2, the plaintext decision is deleted, usage is disjointly accumulated, request JSON hashes match the actual relay captures, and neither the upstream nor local relay token appears in collected files.
