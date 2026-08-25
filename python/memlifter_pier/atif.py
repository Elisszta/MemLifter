from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from pier.models.trajectories import (
    Agent,
    FinalMetrics,
    Metrics,
    Observation,
    ObservationResult,
    Step,
    ToolCall,
    Trajectory,
)


def _text(blocks: Any, *types: str) -> str:
    if isinstance(blocks, str):
        return blocks
    if not isinstance(blocks, list):
        return ""
    selected = set(types or ("text",))
    return "\n".join(
        str(block.get("text", ""))
        for block in blocks
        if isinstance(block, dict)
        and block.get("type") in selected
        and isinstance(block.get("text"), str)
    )


def read_dsh_jsonl(path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    raw = path.read_bytes()
    if raw and not raw.endswith(b"\n"):
        raise ValueError("DSH JSONL has a torn final line")
    records: list[dict[str, Any]] = []
    for line_number, line in enumerate(raw.decode("utf-8").splitlines(), 1):
        if not line:
            raise ValueError(f"DSH JSONL contains an empty line at {line_number}")
        value = json.loads(line)
        if not isinstance(value, dict):
            raise ValueError(f"DSH JSONL line {line_number} is not an object")
        records.append(value)
    if not records or records[0].get("type") != "session":
        raise ValueError("DSH JSONL has no session header")
    events = records[1:]
    for index, event in enumerate(events):
        if event.get("seq", index) != index:
            raise ValueError(f"DSH JSONL seq gap at {index}")
    return records[0], events


def _tool_results(events: list[dict[str, Any]]) -> dict[tuple[int, int], list[ObservationResult]]:
    results: dict[tuple[int, int], list[ObservationResult]] = {}
    for event in events:
        if event.get("type") != "tool/result":
            continue
        data = event.get("data")
        if not isinstance(data, dict):
            continue
        turn, step = data.get("turn"), data.get("step")
        message = data.get("message")
        if not isinstance(turn, int) or not isinstance(step, int) or not isinstance(message, dict):
            continue
        for block in message.get("content", []):
            if not isinstance(block, dict) or block.get("type") != "tool-result":
                continue
            call_id = block.get("toolCallId")
            results.setdefault((turn, step), []).append(
                ObservationResult(
                    source_call_id=call_id if isinstance(call_id, str) else None,
                    content=_text(block.get("content"), "text"),
                    extra={"is_error": bool(block.get("isError", False))},
                )
            )
    return results


def _usage(data: dict[str, Any]) -> tuple[Metrics | None, dict[str, int]]:
    usage = data.get("usage")
    if not isinstance(usage, dict):
        return None, {"input": 0, "cache_read": 0, "cache_write": 0, "output": 0, "reasoning": 0}
    buckets = {
        "input": int(usage.get("inputTokens", 0) or 0),
        "cache_read": int(usage.get("cacheReadTokens", 0) or 0),
        "cache_write": int(usage.get("cacheWriteTokens", 0) or 0),
        "output": int(usage.get("outputTokens", 0) or 0),
        "reasoning": int(usage.get("reasoningTokens", 0) or 0),
    }
    return Metrics(
        prompt_tokens=buckets["input"] + buckets["cache_read"] + buckets["cache_write"],
        completion_tokens=buckets["output"],
        cached_tokens=buckets["cache_read"],
        extra={
            "cache_write_tokens": buckets["cache_write"],
            "reasoning_tokens_non_additive": buckets["reasoning"],
        },
    ), buckets


def convert_dsh_to_atif(path: Path, *, model_name: str, dsh_version: str = "0.1.1-rc.2") -> Trajectory:
    header, events = read_dsh_jsonl(path)
    observations = _tool_results(events)
    steps: list[Step] = []
    totals = {"input": 0, "cache_read": 0, "cache_write": 0, "output": 0, "reasoning": 0}

    for event in events:
        event_type = event.get("type")
        data = event.get("data")
        if not isinstance(data, dict):
            continue
        if event_type == "user/message":
            source = data.get("source")
            source_kind = source.get("kind") if isinstance(source, dict) else None
            steps.append(
                Step(
                    step_id=len(steps) + 1,
                    source="user",
                    message=_text(data.get("content"), "text"),
                    extra={"dsh_seq": event.get("seq"), "source_kind": source_kind},
                )
            )
            continue
        if event_type != "assistant/message":
            continue
        message = data.get("message")
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        calls: list[ToolCall] = []
        if isinstance(content, list):
            for block in content:
                if not isinstance(block, dict) or block.get("type") != "tool-call":
                    continue
                arguments = block.get("arguments", "{}")
                try:
                    parsed_arguments = json.loads(arguments) if isinstance(arguments, str) else arguments
                except json.JSONDecodeError:
                    parsed_arguments = {"_raw": arguments}
                if not isinstance(parsed_arguments, dict):
                    parsed_arguments = {"value": parsed_arguments}
                calls.append(
                    ToolCall(
                        tool_call_id=str(block.get("id", "unknown")),
                        function_name=str(block.get("name", "unknown")),
                        arguments=parsed_arguments,
                    )
                )
        metrics, buckets = _usage(data)
        for key in totals:
            totals[key] += buckets[key]
        turn, dsh_step = data.get("turn"), data.get("step")
        observation_rows = observations.get((turn, dsh_step), []) if isinstance(turn, int) and isinstance(dsh_step, int) else []
        steps.append(
            Step(
                step_id=len(steps) + 1,
                source="agent",
                model_name=model_name,
                message=_text(content, "text"),
                reasoning_content=_text(content, "reasoning") or None,
                tool_calls=calls or None,
                observation=Observation(results=observation_rows) if observation_rows else None,
                metrics=metrics,
                llm_call_count=1,
                extra={"dsh_seq": event.get("seq"), "turn": turn, "step": dsh_step},
            )
        )

    if not steps:
        raise ValueError("DSH session contains no ATIF-visible steps")
    session_id = str(header.get("id", "unknown"))
    return Trajectory(
        schema_version="ATIF-v1.7",
        session_id=session_id,
        trajectory_id=f"{session_id}:dsh",
        agent=Agent(name="dsh", version=dsh_version, model_name=model_name),
        steps=steps,
        notes="Derived display artifact; DSH raw JSONL remains the replay fact source.",
        final_metrics=FinalMetrics(
            total_prompt_tokens=totals["input"] + totals["cache_read"] + totals["cache_write"],
            total_completion_tokens=totals["output"],
            total_cached_tokens=totals["cache_read"],
            total_steps=len(steps),
            extra={
                "cache_write_tokens": totals["cache_write"],
                "reasoning_tokens_non_additive": totals["reasoning"],
            },
        ),
    )

