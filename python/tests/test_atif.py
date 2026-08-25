import json
from pathlib import Path

import pytest

from memlifter_pier.atif import convert_dsh_to_atif, read_dsh_jsonl


def _write_session(path: Path) -> None:
    records = [
        {"type": "session", "version": 0, "id": "session-test", "createdAt": 123, "cwd": "/app"},
        {
            "type": "user/message",
            "data": {
                "role": "user",
                "id": "user-1",
                "source": {"kind": "user"},
                "content": [{"type": "text", "text": "inspect"}],
            },
        },
        {
            "type": "assistant/message",
            "data": {
                "turn": 1,
                "step": 1,
                "message": {
                    "role": "assistant",
                    "id": "assistant-1",
                    "content": [
                        {"type": "reasoning", "text": "check first"},
                        {"type": "tool-call", "id": "call-1", "name": "bash", "arguments": "{\"command\":\"pwd\"}"},
                    ],
                },
                "usage": {
                    "inputTokens": 10,
                    "cacheReadTokens": 3,
                    "cacheWriteTokens": 2,
                    "outputTokens": 4,
                    "reasoningTokens": 1,
                },
            },
        },
        {
            "type": "tool/result",
            "data": {
                "turn": 1,
                "step": 1,
                "message": {
                    "content": [
                        {
                            "type": "tool-result",
                            "toolCallId": "call-1",
                            "content": [{"type": "text", "text": "/app\n"}],
                            "isError": False,
                        }
                    ]
                },
            },
        },
    ]
    path.write_text("".join(json.dumps(record) + "\n" for record in records), encoding="utf-8")


def test_converts_real_persistence_shape_and_disjoint_usage(tmp_path: Path) -> None:
    session = tmp_path / "session.jsonl"
    _write_session(session)
    trajectory = convert_dsh_to_atif(session, model_name="mock-model")
    assert trajectory.schema_version == "ATIF-v1.7"
    assert trajectory.session_id == "session-test"
    assert len(trajectory.steps) == 2
    assistant = trajectory.steps[1]
    assert assistant.tool_calls and assistant.tool_calls[0].function_name == "bash"
    assert assistant.observation and assistant.observation.results[0].content == "/app\n"
    assert assistant.metrics and assistant.metrics.prompt_tokens == 15
    assert trajectory.final_metrics and trajectory.final_metrics.total_prompt_tokens == 15
    assert trajectory.final_metrics.total_completion_tokens == 4


def test_rejects_torn_dsh_tail(tmp_path: Path) -> None:
    session = tmp_path / "session.jsonl"
    session.write_text('{"type":"session","version":0,"id":"x"}\n{"type":', encoding="utf-8")
    with pytest.raises(ValueError, match="torn final line"):
        read_dsh_jsonl(session)

