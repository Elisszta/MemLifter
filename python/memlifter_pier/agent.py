from __future__ import annotations

import hashlib
import json
import os
import secrets
import shlex
import tempfile
import time
from pathlib import Path
from typing import Any

from pier.agents.installed.base import BaseInstalledAgent, NonZeroAgentExitCodeError
from pier.environments.base import BaseEnvironment
from pier.models.agent.context import AgentContext
from pier.models.agent.install import AgentInstallSpec, InstallStep
from pier.models.agent.network import NetworkAllowlist
from pier.utils.trajectory_metrics import populate_context_from_final_metrics
from pier.utils.trajectory_utils import format_trajectory_json

from .atif import convert_dsh_to_atif


RUNTIME_ROOT = "/opt/memlifter/runtime"
DSH_HOME = "/opt/memlifter/dsh-home"
RUN_ROOT = "/run/memlifter"
AGENT_RUN_ROOT = f"{RUN_ROOT}/agent"
RELAY_CAPTURE_PATH = f"{RUN_ROOT}/relay-capture.jsonl"
AGENT_UID = 10001
RELAY_PORT = 43127


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temporary.replace(path)


def _read_sidecar_terminal(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    terminal: dict[str, Any] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        event = json.loads(line)
        if event.get("event_type") == "plugin_terminal" and isinstance(event.get("payload"), dict):
            terminal = event["payload"]
    return terminal


class DshAgent(BaseInstalledAgent):
    """Pier adapter that installs and runs a fully offline DSH bundle."""

    SUPPORTS_ATIF = True

    def __init__(
        self,
        *,
        runtime_bundle_path: str,
        runtime_bundle_sha256: str,
        decision_artifact_path: str,
        settings_template_path: str,
        run_id: str,
        base_commit: str,
        upstream_base_url: str,
        upstream_hostname: str,
        model_context_window: int,
        model_max_output_tokens: int,
        logs_dir: Path,
        model_name: str | None = None,
        **kwargs: Any,
    ) -> None:
        if not model_name:
            raise ValueError("DshAgent requires an explicit model_name")
        self.runtime_bundle_path = Path(runtime_bundle_path).resolve()
        self.runtime_bundle_sha256 = runtime_bundle_sha256
        self.decision_artifact_path = Path(decision_artifact_path).resolve()
        self.settings_template_path = Path(settings_template_path).resolve()
        self.run_id = run_id
        self.base_commit = base_commit
        self.upstream_base_url = upstream_base_url
        self.upstream_hostname = upstream_hostname
        self.model_context_window = int(model_context_window)
        self.model_max_output_tokens = int(model_max_output_tokens)
        self._relay_pid: int | None = None
        self._relay_token = secrets.token_urlsafe(32)
        self._upstream_api_key = os.environ.get("MEMLIFTER_UPSTREAM_API_KEY", "").strip()
        if not self._upstream_api_key:
            raise ValueError("MEMLIFTER_UPSTREAM_API_KEY is required in the trusted Pier process")
        if _sha256(self.runtime_bundle_path) != self.runtime_bundle_sha256:
            raise ValueError("offline runtime bundle hash mismatch")
        super().__init__(logs_dir=logs_dir, model_name=model_name, version="0.1.1-rc.2", **kwargs)

    @staticmethod
    def name() -> str:
        return "dsh"

    def install_spec(self) -> AgentInstallSpec:
        return AgentInstallSpec(
            agent_name=self.name(),
            version=self.version(),
            cache_key="memlifter-dsh-0.1.1-rc.2-uid10001-v1",
            steps=[
                InstallStep(
                    user="root",
                    run=(
                        "set -eu; "
                        "command -v bash >/dev/null; command -v git >/dev/null; "
                        "command -v tar >/dev/null; command -v timeout >/dev/null; command -v setpriv >/dev/null; "
                        "getent group 10001 >/dev/null || groupadd -g 10001 memlifter; "
                        "getent passwd 10001 >/dev/null || useradd -u 10001 -g 10001 -m -d /home/memlifter -s /bin/bash memlifter; "
                        "install -d -o 10001 -g 10001 /home/memlifter"
                    ),
                )
            ],
            verification_command="getent passwd 10001 && command -v setpriv && command -v timeout",
        )

    def network_allowlist(self) -> NetworkAllowlist:
        return NetworkAllowlist(domains=[self.upstream_hostname])

    async def _root(self, environment: BaseEnvironment, command: str, *, env: dict[str, str] | None = None, timeout: int = 120):
        result = await environment.exec(command=command, user="root", env=env, timeout_sec=timeout)
        if result.return_code != 0:
            raise RuntimeError(f"root command failed ({result.return_code}): {result.stderr or result.stdout or command}")
        return result

    async def _agent(self, environment: BaseEnvironment, command: str, *, env: dict[str, str] | None = None, timeout: int = 120):
        result = await environment.exec(command=command, user=AGENT_UID, env=env, cwd="/app", timeout_sec=timeout)
        if result.return_code != 0:
            raise RuntimeError(f"UID 10001 command failed ({result.return_code}): {result.stderr or result.stdout or command}")
        return result

    def _settings_text(self) -> str:
        text = self.settings_template_path.read_text(encoding="utf-8")
        replacements = {
            "__MODEL_ID__": json.dumps(self.model_name or ""),
            "__CONTEXT_WINDOW__": str(self.model_context_window),
            "__MAX_OUTPUT_TOKENS__": str(self.model_max_output_tokens),
        }
        for placeholder, value in replacements.items():
            text = text.replace(placeholder, value)
        if any(placeholder in text for placeholder in replacements):
            raise ValueError("unresolved placeholder in DSH settings template")
        return text

    async def setup(self, environment: BaseEnvironment) -> None:
        await super().setup(environment)
        await self._root(
            environment,
            f"set -eu; install -d -m 0711 {RUN_ROOT}; install -d -o 10001 -g 10001 -m 0700 {AGENT_RUN_ROOT}; "
            "install -d -m 0755 /opt/memlifter; "
            "install -d -o 10001 -g 10001 /logs/agent/dsh-sessions; "
            "test ! -e /tests; test ! -e /solution; "
            f"test \"$(git -C /app rev-parse HEAD)\" = {shlex.quote(self.base_commit)}; "
            "chown -R 10001:10001 /app",
            timeout=600,
        )

        await environment.upload_file(self.runtime_bundle_path, f"{RUN_ROOT}/runtime.tar.gz")
        await environment.upload_file(self.decision_artifact_path, f"{AGENT_RUN_ROOT}/decision-artifact.json")
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as settings_file:
            settings_file.write(self._settings_text())
            settings_path = Path(settings_file.name)
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as secret_file:
            secret_file.write(self._upstream_api_key + "\n")
            secret_path = Path(secret_file.name)
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as relay_token_file:
            relay_token_file.write(self._relay_token + "\n")
            relay_token_path = Path(relay_token_file.name)
        try:
            os.chmod(secret_path, 0o600)
            os.chmod(relay_token_path, 0o600)
            await environment.upload_file(settings_path, f"{RUN_ROOT}/settings.yaml")
            await environment.upload_file(secret_path, f"{RUN_ROOT}/upstream.key")
            await environment.upload_file(relay_token_path, f"{AGENT_RUN_ROOT}/relay.token")
        finally:
            settings_path.unlink(missing_ok=True)
            secret_path.unlink(missing_ok=True)
            relay_token_path.unlink(missing_ok=True)

        await self._root(
            environment,
            "set -eu; "
            f"test \"$(sha256sum {RUN_ROOT}/runtime.tar.gz | cut -d' ' -f1)\" = {self.runtime_bundle_sha256}; "
            f"tar -xzf {RUN_ROOT}/runtime.tar.gz -C /opt/memlifter; "
            f"install -d -o 10001 -g 10001 {DSH_HOME}/profiles/memlifter-l0; "
            f"cp -a /opt/memlifter/profile/. {DSH_HOME}/profiles/memlifter-l0/; "
            f"install -d -o 10001 -g 10001 {DSH_HOME}/profiles/memlifter-l0/node_modules/@memlifter; "
            f"ln -s {RUNTIME_ROOT}/node_modules/@memlifter/dsh-exposure "
            f"{DSH_HOME}/profiles/memlifter-l0/node_modules/@memlifter/dsh-exposure; "
            f"install -o 10001 -g 10001 -m 0600 {RUN_ROOT}/settings.yaml {DSH_HOME}/settings.yaml; "
            f"chown -R 10001:10001 {DSH_HOME}; chmod 0400 {RUN_ROOT}/upstream.key; "
            f"chown 10001:10001 {AGENT_RUN_ROOT}/decision-artifact.json {AGENT_RUN_ROOT}/relay.token; "
            f"chmod 0400 {AGENT_RUN_ROOT}/decision-artifact.json {AGENT_RUN_ROOT}/relay.token; "
            f"{RUNTIME_ROOT}/bin/node --version | grep -Fx v22.21.1; "
            f"test \"$(cd {RUNTIME_ROOT} && {RUNTIME_ROOT}/node_modules/.bin/pnpm --version)\" = 11.7.0; "
            f"{RUNTIME_ROOT}/bin/node {RUNTIME_ROOT}/node_modules/@deepseek-ai/dsh/lib/bin.js --version | grep -Fx 0.1.1-rc.2",
            timeout=600,
        )
        await self._agent(environment, "git config --global --add safe.directory /app; test -w /app; test \"$(id -u)\" = 10001")
        await self._start_relay(environment)
        await self._security_probe(environment)

    async def _start_relay(self, environment: BaseEnvironment) -> None:
        relay_env = {
            "MEMLIFTER_RUN_ID": self.run_id,
            "MEMLIFTER_UPSTREAM_BASE_URL": self.upstream_base_url,
            "MEMLIFTER_UPSTREAM_API_KEY_FILE": f"{RUN_ROOT}/upstream.key",
            "MEMLIFTER_RELAY_API_KEY_FILE": f"{AGENT_RUN_ROOT}/relay.token",
            "MEMLIFTER_RELAY_CAPTURE_PATH": RELAY_CAPTURE_PATH,
            "MEMLIFTER_RELAY_PORT": str(RELAY_PORT),
            "PATH": f"{RUNTIME_ROOT}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        }
        scoped_env = environment.agent_process_env(relay_env) or relay_env
        command = (
            "set -eu; umask 077; "
            f"nohup {RUNTIME_ROOT}/bin/node {RUNTIME_ROOT}/node_modules/@memlifter/relay/dist/cli.js "
            ">/logs/agent/relay.stdout.txt 2>/logs/agent/relay.stderr.txt & echo $!"
        )
        result = await self._root(environment, command, env=scoped_env)
        try:
            self._relay_pid = int((result.stdout or "").strip().splitlines()[-1])
        except (ValueError, IndexError) as exc:
            raise RuntimeError("trusted relay did not report its PID") from exc
        await self._root(
            environment,
            f"for i in $(seq 1 50); do kill -0 {self._relay_pid} 2>/dev/null || exit 1; "
            f"(exec 9<>/dev/tcp/127.0.0.1/{RELAY_PORT}) 2>/dev/null && exit 0; sleep 0.1; done; exit 1",
            timeout=10,
        )

    async def _security_probe(self, environment: BaseEnvironment) -> None:
        assert self._relay_pid is not None
        command = (
            "set -eu; "
            "test \"$(id -u)\" = 10001; "
            "! env | grep -q '^MEMLIFTER_UPSTREAM_API_KEY='; "
            f"test ! -r {RUN_ROOT}/upstream.key; "
            f"test ! -r /proc/{self._relay_pid}/environ; "
            f"test ! -r {RELAY_CAPTURE_PATH}; "
            "test ! -e /tests; test ! -e /solution; "
            "test -w /app"
        )
        await self._agent(environment, command)
        _write_json(
            self.logs_dir / "security-probe.json",
            {
                "schema_version": "memlifter.security-probe.v0.1",
                "run_id": self.run_id,
                "uid": AGENT_UID,
                "upstream_key_in_agent_env": False,
                "upstream_key_file_readable": False,
                "root_relay_proc_environ_readable": False,
                "root_capture_log_readable": False,
                "solution_visible": False,
                "tests_visible_before_verifier": False,
                "app_writable": True,
                "decision_artifact_present_after_activation": None,
                "upstream_key_deleted_before_verifier": None,
            },
        )

    async def _post_run_security_probe(self, environment: BaseEnvironment) -> None:
        await self._agent(
            environment,
            f"test ! -e {AGENT_RUN_ROOT}/decision-artifact.json",
        )
        path = self.logs_dir / "security-probe.json"
        probe = json.loads(path.read_text(encoding="utf-8"))
        probe["decision_artifact_present_after_activation"] = False
        _write_json(path, probe)

    def _dsh_env(self) -> dict[str, str]:
        return {
            "HOME": "/home/memlifter",
            "PATH": f"{RUNTIME_ROOT}/bin:{RUNTIME_ROOT}/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "DSH_HOME": DSH_HOME,
            "DSH_CWD": "/app",
            "MEMLIFTER_DECISION_ARTIFACT_PATH": f"{AGENT_RUN_ROOT}/decision-artifact.json",
            "MEMLIFTER_MODEL_ID": self.model_name or "",
            "MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS": str(self.model_max_output_tokens),
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }

    async def _dump_config(self, environment: BaseEnvironment) -> None:
        binary = f"{RUNTIME_ROOT}/bin/node {RUNTIME_ROOT}/node_modules/@deepseek-ai/dsh/lib/bin.js"
        result = await environment.exec(
            command=(
                f'MEMLIFTER_RELAY_API_KEY="$(cat {AGENT_RUN_ROOT}/relay.token)" '
                f"{binary} --profile memlifter-l0 --dump-config"
            ),
            user=AGENT_UID,
            cwd="/app",
            env=self._dsh_env(),
            timeout_sec=120,
        )
        if result.return_code != 0:
            raise RuntimeError(f"DSH config dump failed: {result.stderr or result.stdout}")
        (self.logs_dir / "dsh-config.yaml").write_text(result.stdout or "", encoding="utf-8")

    async def _stop_relay(self, environment: BaseEnvironment) -> None:
        if self._relay_pid is None:
            return
        result = await environment.exec(
            command=(
                f"kill -TERM {self._relay_pid} 2>/dev/null || true; "
                f"for i in $(seq 1 50); do kill -0 {self._relay_pid} 2>/dev/null || break; sleep 0.1; done; "
                f"kill -KILL {self._relay_pid} 2>/dev/null || true; "
                f"test -f {RELAY_CAPTURE_PATH}; install -m 0600 {RELAY_CAPTURE_PATH} /logs/agent/relay-capture.jsonl; "
                f"rm -f {RUN_ROOT}/upstream.key {AGENT_RUN_ROOT}/relay.token; "
                f"test ! -e {RUN_ROOT}/upstream.key; test ! -e {AGENT_RUN_ROOT}/relay.token"
            ),
            user="root",
            timeout_sec=10,
        )
        if result.return_code != 0:
            raise RuntimeError(f"trusted relay shutdown/key deletion failed: {result.stderr or result.stdout}")
        path = self.logs_dir / "security-probe.json"
        probe = json.loads(path.read_text(encoding="utf-8"))
        probe["upstream_key_deleted_before_verifier"] = True
        _write_json(path, probe)
        self._relay_pid = None

    async def _git_state(self, environment: BaseEnvironment) -> tuple[str | None, str]:
        result = await environment.exec(
            command="git rev-parse HEAD && printf '\\n--STATUS--\\n' && git status --porcelain=v1 --untracked-files=all",
            user=AGENT_UID,
            cwd="/app",
            timeout_sec=120,
        )
        if result.return_code != 0:
            return None, result.stderr or result.stdout or "git state unavailable"
        head, _, status = (result.stdout or "").partition("\n--STATUS--\n")
        return head.strip() or None, status.rstrip("\n")

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        del context
        started = time.monotonic()
        exit_code: int | None = None
        termination = "infrastructure_error"
        failure: BaseException | None = None
        head: str | None = None
        status = ""
        try:
            await self._dump_config(environment)
            env_assignments = " ".join(f"{key}={shlex.quote(value)}" for key, value in self._dsh_env().items())
            relay_assignment = f'MEMLIFTER_RELAY_API_KEY="$(cat {AGENT_RUN_ROOT}/relay.token)"'
            binary = f"{RUNTIME_ROOT}/bin/node {RUNTIME_ROOT}/node_modules/@deepseek-ai/dsh/lib/bin.js"
            command = (
                "set -u; umask 077; "
                ": >/logs/agent/dsh.stdout.txt; : >/logs/agent/dsh.stderr.txt; "
                "exec 3>>/logs/agent/memlifter-events.jsonl; "
                f"timeout --signal=TERM --kill-after=15s 5400s setpriv --reuid={AGENT_UID} --regid={AGENT_UID} --init-groups "
                f"env -i {env_assignments} {relay_assignment} {binary} --profile memlifter-l0 {shlex.quote(instruction)} "
                ">>/logs/agent/dsh.stdout.txt 2>>/logs/agent/dsh.stderr.txt"
            )
            result = await environment.exec(command=command, user="root", cwd="/app", timeout_sec=5420)
            exit_code = result.return_code
            if exit_code == 124:
                termination = "graceful_timeout"
            elif exit_code in (137, 143):
                termination = "killed_timeout"
            else:
                termination = "completed"
            if exit_code != 0:
                failure = NonZeroAgentExitCodeError(f"DSH exited with code {exit_code}")
        except BaseException as exc:
            failure = exc
        finally:
            try:
                await self._post_run_security_probe(environment)
            except BaseException as decision_error:
                if failure is None:
                    failure = decision_error
                    termination = "infrastructure_error"
            try:
                await self._stop_relay(environment)
            except BaseException as relay_error:
                if failure is None:
                    failure = relay_error
                    termination = "infrastructure_error"
            try:
                head, status = await self._git_state(environment)
            except BaseException as git_error:
                status = f"git state capture failed: {git_error}"
                if failure is None:
                    failure = git_error
                    termination = "infrastructure_error"
            plugin_terminal = _read_sidecar_terminal(self.logs_dir / "memlifter-events.jsonl")
            terminal = {
                "schema_version": "memlifter.terminal.v0.1",
                "run_id": self.run_id,
                "agent_exit_code": exit_code,
                "termination": termination,
                "wall_time_ms": round((time.monotonic() - started) * 1000),
                "git_head": head,
                "git_status_porcelain": status,
                "commit_created": head is not None and head != self.base_commit,
                "slot_delivered": plugin_terminal.get("delivered") is True,
                "unexpected_retry": plugin_terminal.get("unexpected_retry") is True,
                "budget_overshoot_tokens": int(plugin_terminal.get("budget_overshoot_tokens", 0) or 0),
            }
            _write_json(self.logs_dir / "terminal.json", terminal)
        if failure is not None:
            raise failure

    def populate_context_post_run(self, context: AgentContext) -> None:
        sessions = sorted((self.logs_dir / "dsh-sessions").rglob("*.jsonl"))
        if len(sessions) != 1:
            context.metadata = {"run_id": self.run_id, "dsh_session_count": len(sessions)}
            return
        try:
            trajectory = convert_dsh_to_atif(sessions[0], model_name=self.model_name or "unknown")
            (self.logs_dir / "trajectory.json").write_text(
                format_trajectory_json(trajectory.to_json_dict()), encoding="utf-8"
            )
            if trajectory.final_metrics is not None:
                populate_context_from_final_metrics(context, trajectory.final_metrics)
            context.metadata = {
                "run_id": self.run_id,
                "raw_dsh_session": "artifact://run/raw/dsh-session.jsonl",
                "trajectory_is_derived": True,
            }
        except Exception as exc:
            self.logger.exception("Failed to derive Pier ATIF from DSH JSONL")
            context.metadata = {"run_id": self.run_id, "atif_error": str(exc)}
