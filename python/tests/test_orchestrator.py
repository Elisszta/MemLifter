import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

from memlifter_pier.agent import DshAgent, RELAY_CAPTURE_PATH
from memlifter_pier.orchestrator import (
    _decision,
    _host_infrastructure_terminal,
    _replay_valid,
    project_root,
)


class _RecordingEnvironment:
    def __init__(self) -> None:
        self.commands: list[str] = []

    async def exec(self, **kwargs):
        self.commands.append(kwargs["command"])
        return SimpleNamespace(return_code=0, stderr="", stdout="")


def test_decision_contains_only_the_selected_arm() -> None:
    root = project_root()
    fixture_index = json.loads((root / "fixtures/compiled/index.json").read_text(encoding="utf-8"))
    manifest = {
        "manifest_hash": "a" * 64,
        "fixture_set_hash": fixture_index["fixture_set_hash"],
        "fixtures": [
            {key: value for key, value in fixture.items() if key in {"task_id", "arm", "uri", "content_sha256", "token_count"}}
            for fixture in fixture_index["fixtures"]
        ],
    }
    unit = {
        "logical_unit_id": "anko-default-function-arguments--treatment",
        "task_id": "anko-default-function-arguments",
        "arm": "treatment",
    }
    decision = _decision(root, manifest, unit, "run-test")
    control = (root / "fixtures/compiled/anko-default-function-arguments.control.txt").read_text(encoding="utf-8")
    assert decision["arm"] == "treatment"
    assert decision["assignment_mode"] == "fixed_fixture"
    assert "propensity" not in decision
    assert "seed" not in decision
    assert decision["content"] != control


def test_host_terminal_truthfully_marks_pre_agent_failure(tmp_path: Path) -> None:
    (tmp_path / "raw").mkdir()
    _host_infrastructure_terminal(tmp_path, "run-failed")
    terminal = (tmp_path / "raw/terminal.json").read_text(encoding="utf-8")
    assert '"termination": "infrastructure_error"' in terminal
    assert '"agent_exit_code": null' in terminal


def test_missing_crash_window_run_is_invalid_without_hiding_the_index_record(tmp_path: Path) -> None:
    assert _replay_valid(project_root(), tmp_path / "never-created-run") is False


def test_relay_capture_is_private_until_root_exports_it_after_shutdown(tmp_path: Path) -> None:
    agent = DshAgent.__new__(DshAgent)
    agent._relay_pid = 42
    agent.run_id = "run-test"
    agent.logs_dir = tmp_path
    environment = _RecordingEnvironment()

    asyncio.run(agent._security_probe(environment))
    probe_command = environment.commands[-1]
    assert f"test ! -r {RELAY_CAPTURE_PATH}" in probe_command
    assert "/logs/agent/relay-capture.jsonl" not in probe_command

    asyncio.run(agent._stop_relay(environment))
    shutdown_command = environment.commands[-1]
    assert shutdown_command.index("kill -TERM 42") < shutdown_command.index(
        f"install -m 0600 {RELAY_CAPTURE_PATH} /logs/agent/relay-capture.jsonl"
    )
