from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from uuid import uuid4

from pier.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, TrialConfig
from pier.trial.trial import Trial


EXPECTED_UNITS = (
    "anko-default-function-arguments--control",
    "anko-default-function-arguments--treatment",
    "happy-dom-abort-pending-body-reads--control",
    "happy-dom-abort-pending-body-reads--treatment",
)


def project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _json(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{path} must contain a JSON object")
    return value


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _atomic_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temporary.replace(path)


def _require_deployment(manifest: dict[str, Any]) -> dict[str, str]:
    names = (
        "MEMLIFTER_UPSTREAM_BASE_URL",
        "MEMLIFTER_UPSTREAM_API_KEY",
        "MEMLIFTER_MODEL_ID",
        "MEMLIFTER_MODEL_CONTEXT_WINDOW",
        "MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS",
    )
    values = {name: os.environ.get(name, "").strip() for name in names}
    missing = [name for name, value in values.items() if not value]
    if missing:
        raise RuntimeError("missing formal deployment inputs: " + ", ".join(missing))
    gateway = manifest["gateway"]
    if values["MEMLIFTER_MODEL_ID"] != gateway["model_id"]:
        raise RuntimeError("current model ID differs from the immutable manifest")
    if int(values["MEMLIFTER_MODEL_CONTEXT_WINDOW"]) != gateway["context_window"]:
        raise RuntimeError("current context window differs from the immutable manifest")
    if int(values["MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS"]) != gateway["max_output_tokens"]:
        raise RuntimeError("current output cap differs from the immutable manifest")
    parsed = urlparse(values["MEMLIFTER_UPSTREAM_BASE_URL"])
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise RuntimeError("current upstream URL contains forbidden credentials, query, or fragment")
    if parsed.hostname != gateway["upstream_hostname"]:
        raise RuntimeError("current upstream hostname differs from the immutable manifest")
    if parsed.scheme != "https":
        raise RuntimeError("formal runs require an HTTPS upstream")
    return values


def _verify_preflight(root: Path) -> tuple[dict[str, Any], dict[str, Any], dict[str, str]]:
    report = _json(root / "runs" / "preflight.json")
    if report.get("formal") is not True or report.get("passed") is not True:
        raise RuntimeError("formal preflight has not passed")
    manifest = _json(root / "runs" / "manifest.json")
    if report.get("manifest_hash") != manifest.get("manifest_hash"):
        raise RuntimeError("preflight report and immutable manifest disagree")
    return report, manifest, _require_deployment(manifest)


def _runtime_metadata(root: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    metadata = _json(root / ".cache" / "runtime-bundle.json")
    artifact = Path(metadata["artifact_path"]).resolve()
    if not artifact.is_file() or _sha256(artifact) != metadata.get("artifact_sha256"):
        raise RuntimeError("offline runtime bundle is absent or changed after preflight")
    frozen = manifest.get("runtime_bundle")
    if not isinstance(frozen, dict) or (
        frozen.get("content_sha256") != metadata.get("artifact_sha256")
        or frozen.get("bytes") != artifact.stat().st_size
        or frozen.get("input_hash") != metadata.get("input_hash")
    ):
        raise RuntimeError("offline runtime bundle differs from the immutable manifest")
    metadata["artifact_path"] = str(artifact)
    return metadata


def _materialize_task(root: Path, task: dict[str, Any], deep_swe_sha: str) -> Path:
    bare = root / ".cache" / "source-pins" / "deep_swe.git"
    if not bare.is_dir():
        raise RuntimeError("DeepSWE source cache is missing; run formal preflight first")
    destination = root / ".cache" / "tasks" / deep_swe_sha / task["task_id"]
    marker = destination / ".memlifter-source.json"
    expected_marker = {
        "deep_swe_sha": deep_swe_sha,
        "task_id": task["task_id"],
        "image_digest": task["image_digest"],
    }
    if marker.exists() and _json(marker) == expected_marker:
        return destination
    if destination.exists():
        shutil.rmtree(destination)
    destination.mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix="memlifter-task-") as temporary:
        archive = Path(temporary) / "task.tar"
        subprocess.run(
            ["git", "--git-dir", str(bare), "archive", "--format=tar", "--output", str(archive), f"{deep_swe_sha}:tasks/{task['task_id']}"],
            check=True,
        )
        with tarfile.open(archive) as stream:
            stream.extractall(destination, filter="data")
    config_path = destination / "task.toml"
    source = config_path.read_text(encoding="utf-8")
    exact_image = f"{task['image_ref']}@{task['image_digest']}"
    replaced, count = re.subn(r'(?m)^docker_image\s*=\s*"[^"]+"$', f'docker_image = "{exact_image}"', source)
    if count != 1:
        raise RuntimeError(f"cannot pin the execution image for {task['task_id']}")
    config_path.write_text(replaced, encoding="utf-8")
    _atomic_json(marker, expected_marker)
    return destination


def _assert_local_image(task: dict[str, Any]) -> None:
    result = subprocess.run(
        ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", task["image_ref"]],
        check=True,
        capture_output=True,
        text=True,
    )
    digests = json.loads(result.stdout)
    if not isinstance(digests, list) or not any(str(value).endswith("@" + task["image_digest"]) for value in digests):
        raise RuntimeError(f"local image digest changed for {task['task_id']}")


def _decision(root: Path, manifest: dict[str, Any], unit: dict[str, Any], run_id: str) -> dict[str, Any]:
    fixture_index = _json(root / "fixtures" / "compiled" / "index.json")
    if fixture_index.get("fixture_set_hash") != manifest.get("fixture_set_hash"):
        raise RuntimeError("compiled fixture set differs from the immutable manifest")
    fixtures = fixture_index.get("fixtures")
    if not isinstance(fixtures, list):
        raise RuntimeError("compiled fixture index is malformed")
    descriptor = next(
        (
            fixture
            for fixture in fixtures
            if fixture.get("task_id") == unit["task_id"] and fixture.get("arm") == unit["arm"]
        ),
        None,
    )
    if not isinstance(descriptor, dict):
        raise RuntimeError(f"fixture not found for {unit['logical_unit_id']}")
    manifest_descriptor = next(
        (
            fixture
            for fixture in manifest.get("fixtures", [])
            if fixture.get("task_id") == unit["task_id"] and fixture.get("arm") == unit["arm"]
        ),
        None,
    )
    if not isinstance(manifest_descriptor, dict) or any(
        descriptor.get(key) != manifest_descriptor.get(key)
        for key in ("task_id", "arm", "uri", "content_sha256", "token_count")
    ):
        raise RuntimeError("assigned fixture differs from the immutable manifest")
    content_path = root / "fixtures" / "compiled" / f"{unit['task_id']}.{unit['arm']}.txt"
    content = content_path.read_text(encoding="utf-8")
    content_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
    if content_hash != descriptor.get("content_sha256") or descriptor.get("token_count") != 256:
        raise RuntimeError("compiled fixture changed after preflight")
    return {
        "schema_version": "memlifter.decision-artifact.v0.1",
        "decision_id": f"{run_id}:decision",
        "run_id": run_id,
        "logical_unit_id": unit["logical_unit_id"],
        "task_id": unit["task_id"],
        "arm": unit["arm"],
        "assignment_mode": "fixed_fixture",
        "slot": "first_pre_step_after_completed_tool_step",
        "delivery": "message_batch_tail",
        "authority": "experiment_context/advisory",
        "renderer": "memlifter-advisory-card@0.1.0",
        "tokenizer": "cl100k_base",
        "token_count": 256,
        "content": content,
        "content_sha256": content_hash,
        "manifest_hash": manifest["manifest_hash"],
    }


def _new_index(manifest: dict[str, Any]) -> dict[str, Any]:
    return {
        "schema_version": "memlifter.l0-run-index.v0.1",
        "manifest_hash": manifest["manifest_hash"],
        "logical_units": [
            {"logical_unit_id": logical_unit_id, "attempts": []} for logical_unit_id in EXPECTED_UNITS
        ],
    }


def _load_index(root: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    path = root / "runs" / "l0-index.json"
    index = _json(path) if path.exists() else _new_index(manifest)
    if index.get("schema_version") != "memlifter.l0-run-index.v0.1":
        raise RuntimeError("existing L0 index has the wrong schema")
    if index.get("manifest_hash") != manifest.get("manifest_hash"):
        raise RuntimeError("existing L0 index belongs to another immutable manifest")
    ids = [unit.get("logical_unit_id") for unit in index.get("logical_units", [])]
    if ids != list(EXPECTED_UNITS):
        raise RuntimeError("existing L0 index does not contain the frozen logical-unit order")
    return index


def _run_id(logical_unit_id: str, attempt: int) -> str:
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    return f"{logical_unit_id}--a{attempt}--{stamp}-{uuid4().hex[:8]}"


def _copy_if_present(source: Path, destination: Path) -> bool:
    if not source.is_file():
        return False
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    return True


def _file_descriptors(root: Path, paths: list[Path]) -> list[dict[str, Any]]:
    descriptors = []
    for path in sorted(paths):
        if path.is_symlink():
            raise RuntimeError(f"verifier artifact symlink is forbidden: {path}")
        if path.is_file():
            descriptors.append(
                {
                    "uri": f"artifact://run/{path.relative_to(root).as_posix()}",
                    "content_sha256": _sha256(path),
                    "bytes": path.stat().st_size,
                }
            )
    return descriptors


def _collect_run(run_dir: Path, run_id: str, result: Any) -> None:
    raw = run_dir / "raw"
    raw.mkdir(exist_ok=True)
    sessions = sorted((run_dir / "agent" / "dsh-sessions").rglob("*.jsonl"))
    if len(sessions) == 1:
        _copy_if_present(sessions[0], raw / "dsh-session.jsonl")
    _copy_if_present(run_dir / "agent" / "memlifter-events.jsonl", raw / "memlifter-events.jsonl")
    _copy_if_present(run_dir / "agent" / "relay-capture.jsonl", raw / "relay-capture.jsonl")
    _copy_if_present(run_dir / "agent" / "terminal.json", raw / "terminal.json")
    _copy_if_present(run_dir / "agent" / "security-probe.json", raw / "security-probe.json")
    _copy_if_present(run_dir / "agent" / "dsh-config.yaml", raw / "dsh-config.yaml")
    _copy_if_present(run_dir / "agent" / "dsh.stdout.txt", raw / "dsh.stdout.txt")
    _copy_if_present(run_dir / "agent" / "dsh.stderr.txt", raw / "dsh.stderr.txt")
    _copy_if_present(run_dir / "agent" / "relay.stdout.txt", raw / "relay.stdout.txt")
    _copy_if_present(run_dir / "agent" / "relay.stderr.txt", raw / "relay.stderr.txt")

    pier_value = result.model_dump(mode="json") if result is not None else {"trial_name": run_id}
    _atomic_json(raw / "pier-trial.json", pier_value)
    verifier_files = [path for base in (run_dir / "verifier", run_dir / "artifacts") if base.exists() for path in base.rglob("*")]
    verifier_result = getattr(result, "verifier_result", None) if result is not None else None
    verifier = {
        "schema_version": "memlifter.verifier-artifact.v0.1",
        "run_id": run_id,
        "completed": verifier_result is not None,
        "rewards": verifier_result.rewards if verifier_result is not None else None,
        "files": _file_descriptors(run_dir, verifier_files),
    }
    _atomic_json(raw / "verifier.json", verifier)


def _host_infrastructure_terminal(run_dir: Path, run_id: str) -> None:
    path = run_dir / "raw" / "terminal.json"
    if path.exists():
        return
    _atomic_json(
        path,
        {
            "schema_version": "memlifter.terminal.v0.1",
            "run_id": run_id,
            "agent_exit_code": None,
            "termination": "infrastructure_error",
            "wall_time_ms": 0,
            "git_head": None,
            "git_status_porcelain": "agent did not reach its terminal writer",
            "commit_created": False,
            "slot_delivered": False,
            "unexpected_retry": False,
            "budget_overshoot_tokens": 0,
        },
    )


def _replay_valid(root: Path, run_dir: Path) -> bool:
    if not run_dir.is_dir():
        return False
    output = run_dir / "replay"
    result = subprocess.run(
        ["pnpm", "exec", "tsx", "packages/core/src/cli.ts", "replay", str(run_dir), "--output", str(output)],
        cwd=root,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        (run_dir / "replay-error.txt").write_text((result.stderr or result.stdout)[-8000:], encoding="utf-8")
        return False
    outcome = _json(output / "outcome-table.json")
    return outcome.get("infrastructure_valid") is True


async def _execute_attempt(
    root: Path,
    manifest: dict[str, Any],
    deployment: dict[str, str],
    runtime: dict[str, Any],
    unit: dict[str, Any],
    run_id: str,
) -> bool:
    tasks = {task["task_id"]: task for task in manifest["tasks"]}
    task = tasks[unit["task_id"]]
    _assert_local_image(task)
    task_path = _materialize_task(root, task, manifest["pins"]["deep_swe"]["source_sha"])
    run_dir = root / "runs" / run_id
    run_dir.mkdir(parents=False, exist_ok=False)
    shutil.copy2(root / "runs" / "manifest.json", run_dir / "manifest.json")
    decision = _decision(root, manifest, unit, run_id)
    decision_path = run_dir / "decision-artifact.json"
    with decision_path.open("x", encoding="utf-8") as stream:
        json.dump(decision, stream, indent=2)
        stream.write("\n")
    decision_path.chmod(0o444)

    config = TrialConfig(
        task=TaskConfig(path=task_path, source=f"deep-swe@{manifest['pins']['deep_swe']['source_sha']}"),
        trial_name=run_id,
        trials_dir=root / "runs",
        agent=AgentConfig(
            import_path="memlifter_pier.agent:DshAgent",
            model_name=manifest["gateway"]["model_id"],
            override_timeout_sec=5425,
            override_setup_timeout_sec=900,
            kwargs={
                "runtime_bundle_path": runtime["artifact_path"],
                "runtime_bundle_sha256": runtime["artifact_sha256"],
                "decision_artifact_path": str(decision_path),
                "settings_template_path": str(root / "dsh" / "settings.template.yaml"),
                "run_id": run_id,
                "base_commit": task["base_commit"],
                "upstream_base_url": deployment["MEMLIFTER_UPSTREAM_BASE_URL"],
                "upstream_hostname": manifest["gateway"]["upstream_hostname"],
                "model_context_window": manifest["gateway"]["context_window"],
                "model_max_output_tokens": manifest["gateway"]["max_output_tokens"],
            },
        ),
        environment=EnvironmentConfig(type="docker", delete=True, force_build=False),
    )
    trial = await Trial.create(config)
    try:
        result = await trial.run()
    except Exception:
        try:
            result = trial.result
        except RuntimeError:
            result = None
        _collect_run(run_dir, run_id, result)
        _host_infrastructure_terminal(run_dir, run_id)
        raise
    _collect_run(run_dir, run_id, result)
    _host_infrastructure_terminal(run_dir, run_id)
    return _replay_valid(root, run_dir)


async def run_l0(root: Path | None = None, *, max_infrastructure_attempts: int = 2) -> int:
    root = (root or project_root()).resolve()
    _, manifest, deployment = _verify_preflight(root)
    runtime = _runtime_metadata(root, manifest)
    index_path = root / "runs" / "l0-index.json"
    index = _load_index(root, manifest)
    config = _json(root / "configs" / "phase-minus-1.json")
    units = {unit["logical_unit_id"]: unit for unit in config["logical_units"]}

    for indexed in index["logical_units"]:
        logical_unit_id = indexed["logical_unit_id"]
        attempts = indexed["attempts"]
        if attempts:
            latest = root / "runs" / attempts[-1]["directory"]
            if _replay_valid(root, latest):
                continue
        while len(attempts) < max_infrastructure_attempts:
            attempt = len(attempts) + 1
            run_id = _run_id(logical_unit_id, attempt)
            record = {"run_id": run_id, "attempt": attempt, "directory": run_id}
            if attempts:
                record["supersedes_run_id"] = attempts[-1]["run_id"]
            attempts.append(record)
            _atomic_json(index_path, index)
            valid = False
            try:
                valid = await _execute_attempt(root, manifest, deployment, runtime, units[logical_unit_id], run_id)
            except Exception as exc:
                run_dir = root / "runs" / run_id
                run_dir.mkdir(exist_ok=True)
                (run_dir / "orchestrator-error.txt").write_text(str(exc) + "\n", encoding="utf-8")
                (run_dir / "raw").mkdir(exist_ok=True)
                _host_infrastructure_terminal(run_dir, run_id)
            if valid:
                break
        if not attempts or not _replay_valid(root, root / "runs" / attempts[-1]["directory"]):
            return 1

    verification = subprocess.run(
        ["pnpm", "exec", "tsx", "packages/core/src/cli.ts", "verify-l0", str(root / "runs")],
        cwd=root,
    )
    return verification.returncode
