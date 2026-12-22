# SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
# SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

"""Process-local fingerprint scheduling with append-only JSONL history."""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import secrets
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

_MAX_RETAINED_TASKS = 50
_DAY_FILE = re.compile(r"^(\d{4}-\d{2}-\d{2})\.jsonl$")
_TERMINAL_STATES = {"succeeded", "failed"}
_TASK_STATES = {"queued", "running", *_TERMINAL_STATES}
_ITEM_STATES = _TASK_STATES
_RECORD_FIELDS = {
    "schemaVersion", "taskId", "kind", "recordType", "seq", "occurredAt", "logDay", "state",
    "createdAt", "startedAt", "finishedAt", "progress", "items",
}
_ITEM_FIELDS = {"virtualPath", "algorithm", "state", "code", "message"}
_PROGRESS_FIELDS = {"total", "completed", "succeeded", "failed"}
logger = logging.getLogger(__name__)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _timestamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds")


@dataclass
class TaskItem:
    virtual_path: str
    algorithm: str
    state: str = "queued"
    code: str | None = None
    message: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "virtualPath": self.virtual_path,
            "algorithm": self.algorithm,
            "state": self.state,
            "code": self.code,
            "message": self.message,
        }


@dataclass
class BackgroundTask:
    id: str
    items: list[TaskItem]
    created_at: str
    log_day: str
    state: str = "queued"
    started_at: str | None = None
    finished_at: str | None = None
    seq: int = 0
    last_occurred_at: str | None = None

    def progress(self) -> dict[str, int]:
        return {
            "total": len(self.items),
            "completed": sum(item.state in _TERMINAL_STATES for item in self.items),
            "succeeded": sum(item.state == "succeeded" for item in self.items),
            "failed": sum(item.state == "failed" for item in self.items),
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": "fingerprints",
            "state": self.state,
            "createdAt": self.created_at,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            **self.progress(),
            "items": [item.to_dict() for item in self.items],
        }


class BackgroundTaskRegistry:
    """Single-process FIFO scheduler backed by non-replayable JSONL history."""

    def __init__(self, log_directory: str | Path, *, clock: Callable[[], datetime] = _utc_now) -> None:
        self._log_directory = Path(log_directory)
        self._log_directory.mkdir(parents=True, exist_ok=True)
        self._clock = clock
        self._tasks: list[BackgroundTask] = []
        self._pending: deque[tuple[BackgroundTask, Any, asyncio.Task[None]]] = deque()
        self._queued_logs: dict[str, asyncio.Task[None]] = {}
        self._active_ids: set[str] = set()
        self._worker: asyncio.Task[None] | None = None
        # All reads, repairs, and appends in this process are serialized. Files
        # for separate creation days remain physically independent.
        self._log_lock = asyncio.Lock()

    def enqueue_fingerprints(self, lifecycle: Any, algorithms_by_path: dict[str, tuple[str, ...]]) -> dict[str, Any] | None:
        items = [TaskItem(path, algorithm) for path, algorithms in algorithms_by_path.items() for algorithm in algorithms]
        if not items:
            return None
        created = self._clock().astimezone(timezone.utc)
        task = BackgroundTask(
            id=f"task-{created.strftime('%Y%m%dT%H%M%S%fZ')}-{secrets.token_hex(4)}",
            items=items,
            created_at=_timestamp(created),
            log_day=created.date().isoformat(),
        )
        self._tasks.append(task)
        self._active_ids.add(task.id)
        self._trim_terminal_history()
        try:
            queued_log = asyncio.create_task(self._append(task, "status"))
            self._queued_logs[task.id] = queued_log
            self._pending.append((task, lifecycle, queued_log))
            if self._worker is None or self._worker.done():
                self._worker = asyncio.create_task(self._run_worker())
        except Exception as error:
            self._active_ids.discard(task.id)
            self._fail_task(task, error)
            logger.exception("could not start fingerprint queue worker")
            return None
        return task.to_dict()

    async def history(self, *, before: str | None = None, limit_days: int = 3) -> dict[str, Any]:
        """Read log-day pages and atomically repair abandoned active records."""
        # Enqueue is synchronous for post-commit callers, but its non-blocking
        # disk write is scheduled immediately. A read waits for those initial
        # facts so every returned task can come from JSONL rather than memory.
        queued_logs = list(self._queued_logs.items())
        if queued_logs:
            results = await asyncio.gather(*(queued_log for _, queued_log in queued_logs), return_exceptions=True)
            for (task_id, queued_log), result in zip(queued_logs, results):
                if isinstance(result, BaseException):
                    if self._queued_logs.get(task_id) is queued_log:
                        self._queued_logs.pop(task_id, None)
                    logger.warning("initial queued task log failed for %s: %s", task_id, result)
        async with self._log_lock:
            days = await asyncio.to_thread(self._existing_days)
            eligible = [day for day in days if before is None or day < before]
            selected = eligible[:limit_days]
            active_ids = set(self._active_ids)
            grouped: list[dict[str, Any]] = []
            for day in selected:
                records = await asyncio.to_thread(self._read_day, day)
                records = await self._repair_interrupted(day, records, active_ids)
                latest: dict[str, dict[str, Any]] = {}
                for record in records:
                    task_id = record.get("taskId")
                    if record.get("recordType") == "status" and isinstance(task_id, str) and (
                        task_id not in latest or record["seq"] > latest[task_id]["seq"]
                    ):
                        latest[task_id] = record
                tasks = [self._task_record(record) for record in latest.values()]
                tasks.sort(
                    key=lambda task: (
                        task["createdAt"] if isinstance(task["createdAt"], str) else "",
                        task["id"] if isinstance(task["id"], str) else "",
                    ),
                    reverse=True,
                )
                grouped.append({"date": day, "tasks": tasks})
            has_more = len(eligible) > len(selected)
            return {
                "days": grouped,
                "nextCursor": selected[-1] if has_more and selected else None,
                "hasMore": has_more,
            }

    async def shutdown(self) -> None:
        """Stop work without replay; its last queued/running status is repaired on a later read."""
        if self._worker is not None:
            self._worker.cancel()
            try:
                await self._worker
            except asyncio.CancelledError:
                pass
            except Exception:
                logger.exception("fingerprint queue worker failed during shutdown")
            self._worker = None
        if self._queued_logs:
            await asyncio.gather(*self._queued_logs.values(), return_exceptions=True)
            self._queued_logs.clear()
        self._active_ids.clear()

    async def _run_worker(self) -> None:
        while self._pending:
            task, lifecycle, queued_log = self._pending.popleft()
            try:
                await asyncio.shield(queued_log)
                self._queued_logs.pop(task.id, None)
                task.state = "running"
                task.started_at = self._task_timestamp(task)
                for item in task.items:
                    item.state = "running"
                await self._append(task, "status")
                for item in task.items:
                    try:
                        job = await lifecycle.capture_automatic_fingerprint(item.virtual_path, (item.algorithm,))
                        response = await lifecycle.automatic_fingerprints(job)
                        result = response["results"][0]
                        if result.get("status") == "succeeded" and result.get("persisted"):
                            item.state = "succeeded"
                        else:
                            item.state = "failed"
                            item.code = str(result.get("code") or "hash_failed")
                            item.message = item.code
                    except Exception as error:
                        item.state = "failed"
                        item.code = str(getattr(error, "code", "task_error"))
                        item.message = str(getattr(error, "message", error))
                    await self._append(task, "status")
                task.finished_at = self._task_timestamp(task)
                task.state = "failed" if any(item.state == "failed" for item in task.items) else "succeeded"
                await self._append(task, "status")
                await self._append(task, "result")
            except asyncio.CancelledError:
                raise
            except Exception as error:
                logger.exception("fingerprint task %s queue worker encountered an error", task.id)
                # A terminal business outcome must not be reclassified because
                # its status/result could not be logged. History can supplement
                # the persisted facts, but never replay the business operation.
                if task.state in _TERMINAL_STATES:
                    continue
                try:
                    self._fail_task(task, error)
                except Exception:
                    logger.exception("could not update failed fingerprint task %s in memory", task.id)
                for record_type in ("status", "result"):
                    try:
                        await self._append(task, record_type)
                    except Exception:
                        logger.exception("could not append %s record for failed fingerprint task %s", record_type, task.id)
            finally:
                self._active_ids.discard(task.id)
                self._queued_logs.pop(task.id, None)
                self._trim_terminal_history()

    async def _append(self, task: BackgroundTask, record_type: str) -> None:
        async with self._log_lock:
            task.seq += 1
            task.last_occurred_at = self._task_timestamp(task)
            record = self._record(
                task_id=task.id,
                record_type=record_type,
                seq=task.seq,
                occurred_at=task.last_occurred_at,
                log_day=task.log_day,
                state=task.state,
                created_at=task.created_at,
                started_at=task.started_at,
                finished_at=task.finished_at,
                progress=task.progress(),
                items=[item.to_dict() for item in task.items],
            )
            reason = self._validate_record(record, task.log_day)
            if reason is not None:
                raise ValueError(f"refusing to append invalid task record: {reason}")
            await asyncio.to_thread(self._append_sync, task.log_day, record)

    def _task_timestamp(self, task: BackgroundTask) -> str:
        """Clamp the wall clock to this task's already known timestamps."""
        known = [self._clock().astimezone(timezone.utc)]
        for value in (task.created_at, task.started_at, task.finished_at, task.last_occurred_at):
            parsed = self._parse_utc(value)
            if parsed is not None:
                known.append(parsed)
        return _timestamp(max(known))

    async def _repair_interrupted(
        self, day: str, records: list[dict[str, Any]], active_ids: set[str],
    ) -> list[dict[str, Any]]:
        latest_status: dict[str, dict[str, Any]] = {}
        max_seq: dict[str, int] = {}
        result_ids: set[str] = set()
        valid_records: list[dict[str, Any]] = []
        latest_record: dict[str, dict[str, Any]] = {}
        for record in records:
            reason = self._validate_record(record, day)
            task_id = record.get("taskId")
            if reason is None and isinstance(task_id, str):
                reason = self._validate_history_record(
                    latest_record.get(task_id), latest_status.get(task_id), record,
                )
            if reason is not None:
                logger.warning(
                    "skipping invalid task history record %s in %s during repair: %s",
                    record.get("taskId"), day, reason,
                )
                continue
            task_id = record["taskId"]
            seq = record["seq"]
            valid_records.append(record)
            latest_record[task_id] = record
            max_seq[task_id] = seq
            if record.get("recordType") == "status":
                latest_status[task_id] = record
            elif record.get("recordType") == "result":
                result_ids.add(task_id)
        for task_id, status in latest_status.items():
            state = status.get("state")
            if state in _TERMINAL_STATES:
                if task_id in result_ids or task_id in active_ids:
                    continue
                result = self._record(
                    task_id=task_id, record_type="result", seq=max_seq[task_id] + 1,
                    occurred_at=_timestamp(max(
                        self._clock().astimezone(timezone.utc),
                        self._parse_utc(status["occurredAt"]),
                        self._parse_utc(status["finishedAt"]),
                    )), log_day=day, state=state,
                    created_at=status["createdAt"], started_at=status.get("startedAt"),
                    finished_at=status.get("finishedAt"),
                    progress=self._safe_progress(status), items=status["items"],
                )
                if not self._validate_generated_record(result, day) or self._validate_history_record(
                    latest_record.get(task_id), status, result,
                ) is not None:
                    continue
                await asyncio.to_thread(self._append_sync, day, result)
                valid_records.append(result)
                result_ids.add(task_id)
                max_seq[task_id] += 1
                continue
            if state not in {"queued", "running"} or task_id in active_ids:
                continue
            now = self._clock().astimezone(timezone.utc)
            created = self._parse_utc(status["createdAt"])
            started = self._parse_utc(status["startedAt"]) if status["startedAt"] is not None else created
            previous_occurred = self._parse_utc(latest_record[task_id]["occurredAt"])
            assert created is not None and started is not None and previous_occurred is not None
            started = max(created, started)
            finished = max(now, started, previous_occurred)
            occurred = _timestamp(finished)
            items = []
            for original in status["items"]:
                item = dict(original)
                if item.get("state") not in _TERMINAL_STATES:
                    item.update(
                        state="failed", code="task_interrupted",
                        message="Task interrupted; results for unfinished work could not be confirmed.",
                    )
                items.append(item)
            progress = {
                "total": len(items),
                "completed": sum(item.get("state") in _TERMINAL_STATES for item in items),
                "succeeded": sum(item.get("state") == "succeeded" for item in items),
                "failed": sum(item.get("state") == "failed" for item in items),
            }
            common = dict(
                task_id=task_id, occurred_at=occurred, log_day=day, state="failed",
                created_at=status["createdAt"], started_at=_timestamp(started),
                finished_at=occurred, progress=progress, items=items,
            )
            failed = self._record(record_type="status", seq=max_seq[task_id] + 1, **common)
            result = self._record(record_type="result", seq=max_seq[task_id] + 2, **common)
            if not self._validate_generated_record(failed, day) or not self._validate_generated_record(result, day):
                continue
            if self._validate_history_record(latest_record.get(task_id), status, failed) is not None:
                continue
            if self._validate_history_record(failed, failed, result) is not None:
                continue
            await asyncio.to_thread(self._append_sync, day, failed)
            await asyncio.to_thread(self._append_sync, day, result)
            valid_records.extend((failed, result))
        return valid_records

    @staticmethod
    def _safe_progress(record: dict[str, Any]) -> dict[str, int]:
        progress = record.get("progress")
        if not isinstance(progress, dict):
            items = record.get("items", [])
            return {
                "total": len(items),
                "completed": sum(item.get("state") in _TERMINAL_STATES for item in items),
                "succeeded": sum(item.get("state") == "succeeded" for item in items),
                "failed": sum(item.get("state") == "failed" for item in items),
            }
        return {
            key: value if isinstance(value, int) else 0
            for key, value in ((key, progress.get(key)) for key in ("total", "completed", "succeeded", "failed"))
        }

    @staticmethod
    def _record(*, task_id: str, record_type: str, seq: int, occurred_at: str, log_day: str,
                state: str, created_at: str, started_at: str | None, finished_at: str | None,
                progress: dict[str, int], items: list[dict[str, Any]]) -> dict[str, Any]:
        record: dict[str, Any] = {
            "schemaVersion": 1,
            "taskId": task_id,
            "kind": "fingerprints",
            "recordType": record_type,
            "seq": seq,
            "occurredAt": occurred_at,
            "logDay": log_day,
            "state": state,
            "createdAt": created_at,
            "startedAt": started_at,
            "finishedAt": finished_at,
            "progress": progress,
            "items": items,
        }
        if record_type == "result":
            record.update(outcome=state, summary=dict(progress))
        return record

    def _append_sync(self, day: str, record: dict[str, Any]) -> None:
        path = self._log_directory / f"{day}.jsonl"
        prefix = b""
        try:
            with path.open("rb") as existing:
                existing.seek(-1, os.SEEK_END)
                if existing.read(1) != b"\n":
                    prefix = b"\n"
        except (FileNotFoundError, OSError):
            pass
        line = prefix + json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            if os.write(descriptor, line) != len(line):
                raise OSError("short append while writing task log")
        finally:
            os.close(descriptor)

    def _existing_days(self) -> list[str]:
        days = [match.group(1) for path in self._log_directory.iterdir() if (match := _DAY_FILE.fullmatch(path.name))]
        return sorted(days, reverse=True)

    def _read_day(self, day: str) -> list[dict[str, Any]]:
        records: list[dict[str, Any]] = []
        with (self._log_directory / f"{day}.jsonl").open("rb") as stream:
            for line_number, line in enumerate(stream, 1):
                try:
                    record = json.loads(line.decode("utf-8"))
                except (ValueError, RecursionError) as error:
                    logger.warning(
                        "skipping malformed task record in %s line %d: %s", day, line_number, error,
                    )
                    continue
                if not isinstance(record, dict):
                    logger.warning(
                        "skipping malformed task record in %s line %d: record must be an object", day, line_number,
                    )
                    continue
                try:
                    reason = self._validate_record(record, day)
                except (ValueError, RecursionError) as error:
                    reason = f"record validation failed: {error}"
                if reason is not None:
                    logger.warning(
                        "skipping malformed task record in %s line %d: %s", day, line_number, reason,
                    )
                    continue
                records.append(record)
        return records

    @staticmethod
    def _parse_utc(value: Any) -> datetime | None:
        if not isinstance(value, str) or not value:
            return None
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            return None
        if parsed.tzinfo is None or parsed.utcoffset() != timezone.utc.utcoffset(parsed):
            return None
        return parsed.astimezone(timezone.utc)

    @classmethod
    def _is_finite_json(cls, value: Any, seen: set[int] | None = None) -> bool:
        if value is None or isinstance(value, (str, bool)):
            return True
        if isinstance(value, int):
            return True
        if isinstance(value, float):
            return math.isfinite(value)
        if not isinstance(value, (list, dict)):
            return False
        seen = set() if seen is None else seen
        identity = id(value)
        if identity in seen:
            return False
        seen.add(identity)
        try:
            if isinstance(value, list):
                return all(cls._is_finite_json(item, seen) for item in value)
            return all(isinstance(key, str) and cls._is_finite_json(item, seen) for key, item in value.items())
        except RecursionError:
            return False
        finally:
            seen.remove(identity)

    @classmethod
    def _validate_record(cls, record: dict[str, Any], day: str) -> str | None:
        record_type = record.get("recordType")
        allowed_fields = _RECORD_FIELDS | ({"outcome", "summary"} if record_type == "result" else set())
        if set(record) != allowed_fields and not (
            record_type == "result" and _RECORD_FIELDS <= set(record) <= allowed_fields
        ):
            missing = _RECORD_FIELDS - set(record)
            extra = set(record) - allowed_fields
            return f"invalid fields (missing={sorted(missing)}, extra={sorted(extra)})"
        if type(record.get("schemaVersion")) is not int or record["schemaVersion"] != 1:
            return "invalid schemaVersion"
        if not isinstance(record.get("taskId"), str) or not record["taskId"]:
            return "invalid taskId"
        if record.get("kind") != "fingerprints":
            return "invalid kind"
        if not isinstance(record_type, str) or record_type not in {"status", "result"}:
            return "invalid recordType"
        seq = record.get("seq")
        if type(seq) is not int or seq < 1:
            return "invalid seq"
        if record.get("logDay") != day or _DAY_FILE.fullmatch(f"{day}.jsonl") is None:
            return "invalid logDay"

        occurred = cls._parse_utc(record.get("occurredAt"))
        created = cls._parse_utc(record.get("createdAt"))
        if occurred is None:
            return "invalid occurredAt"
        if created is None or created.date().isoformat() != day:
            return "invalid createdAt"
        if occurred < created:
            return "occurredAt precedes createdAt"

        state = record.get("state")
        if not isinstance(state, str) or state not in _TASK_STATES:
            return "invalid state"
        started_value, finished_value = record.get("startedAt"), record.get("finishedAt")
        started = cls._parse_utc(started_value) if started_value is not None else None
        finished = cls._parse_utc(finished_value) if finished_value is not None else None
        if (started_value is not None and started is None) or (finished_value is not None and finished is None):
            return "invalid task timestamp"
        if state == "queued" and (started is not None or finished is not None):
            return "invalid queued timestamps"
        if state == "running" and (started is None or finished is not None):
            return "invalid running timestamps"
        if state == "running" and started is not None and started < created:
            return "invalid running timestamp order"
        if state in _TERMINAL_STATES and (
            started is None or finished is None or not (created <= started <= finished)
        ):
            return "invalid terminal timestamps"

        progress = record.get("progress")
        if not isinstance(progress, dict) or set(progress) != _PROGRESS_FIELDS:
            return "invalid progress fields"
        if any(type(progress.get(key)) is not int or progress[key] < 0 for key in _PROGRESS_FIELDS):
            return "invalid progress value"
        items = record.get("items")
        if not isinstance(items, list):
            return "invalid items"
        item_counts = {"succeeded": 0, "failed": 0, "completed": 0}
        item_states: list[str] = []
        item_keys: set[tuple[str, str]] = set()
        for item in items:
            if not isinstance(item, dict) or set(item) != _ITEM_FIELDS:
                return "invalid item fields"
            if any(not isinstance(item.get(key), str) or not item[key] for key in ("virtualPath", "algorithm")):
                return "invalid item identity"
            item_key = (item["virtualPath"], item["algorithm"])
            if item_key in item_keys:
                return "duplicate item identity"
            item_keys.add(item_key)
            item_state = item.get("state")
            if not isinstance(item_state, str) or item_state not in _ITEM_STATES:
                return "invalid item state"
            if any(
                item.get(key) is not None and (not isinstance(item[key], str) or not item[key])
                for key in ("code", "message")
            ):
                return "invalid item detail"
            item_states.append(item_state)
            if item_state in _TERMINAL_STATES:
                item_counts["completed"] += 1
                item_counts[item_state] += 1
        if progress["total"] != len(items):
            return "progress total does not match items"
        if progress["completed"] != progress["succeeded"] + progress["failed"]:
            return "invalid progress totals"
        if any(progress[key] != item_counts[key] for key in item_counts):
            return "progress does not match item states"
        if state == "queued" and any(item_state != "queued" for item_state in item_states):
            return "queued task has incompatible items"
        if state == "running" and any(item_state not in {"running", *_TERMINAL_STATES} for item_state in item_states):
            return "running task has incompatible items"
        if state in _TERMINAL_STATES and (
            progress["completed"] != progress["total"]
            or any(item_state not in _TERMINAL_STATES for item_state in item_states)
        ):
            return "terminal task has incomplete items"
        if state == "succeeded" and (progress["failed"] != 0 or any(s != "succeeded" for s in item_states)):
            return "succeeded task has failed items"
        # Task-level failure can mean the overall result is unconfirmed even
        # when every persisted item succeeded. Counts still describe only items.

        if record_type == "result":
            for field in ("outcome", "summary"):
                if field in record and not cls._is_finite_json(record[field]):
                    return f"invalid non-finite {field}"
        return None

    @classmethod
    def _validate_history_record(
        cls,
        previous: dict[str, Any] | None,
        previous_status: dict[str, Any] | None,
        record: dict[str, Any],
    ) -> str | None:
        """Validate invariants that only make sense across accepted snapshots."""
        def item_map(snapshot: dict[str, Any]) -> dict[tuple[str, str], dict[str, Any]]:
            return {
                (item["virtualPath"], item["algorithm"]): item
                for item in snapshot["items"]
            }

        if previous is not None:
            if record["seq"] <= previous["seq"]:
                return f"non-increasing seq ({record['seq']} after {previous['seq']})"
            previous_occurred = cls._parse_utc(previous["occurredAt"])
            occurred = cls._parse_utc(record["occurredAt"])
            assert previous_occurred is not None and occurred is not None
            if occurred < previous_occurred:
                return "occurredAt became earlier"
            if record["kind"] != previous["kind"]:
                return "kind changed"
            if record["createdAt"] != previous["createdAt"]:
                return "createdAt changed"
            old_items = item_map(previous)
            new_items = item_map(record)
            if set(new_items) != set(old_items):
                return "item key set changed"
            if record["progress"]["total"] != previous["progress"]["total"]:
                return "progress total changed"

        if record["recordType"] == "result":
            if previous_status is None:
                return "result has no accepted status"
            if record["seq"] <= previous_status["seq"]:
                return "result seq does not follow latest status"
            status_occurred = cls._parse_utc(previous_status["occurredAt"])
            result_occurred = cls._parse_utc(record["occurredAt"])
            assert status_occurred is not None and result_occurred is not None
            if result_occurred < status_occurred:
                return "result occurredAt precedes latest status"
            if record["kind"] != previous_status["kind"] or record["createdAt"] != previous_status["createdAt"]:
                return "result identity does not match latest status"
            if (
                record["progress"]["total"] != previous_status["progress"]["total"]
                or set(item_map(record)) != set(item_map(previous_status))
            ):
                return "result identity does not match latest status"
            if record["state"] not in _TERMINAL_STATES or record["state"] != previous_status["state"]:
                return "result state does not match latest status"
            if any(
                record[field] != previous_status[field]
                for field in ("startedAt", "finishedAt", "progress", "items")
            ):
                return "result snapshot does not match latest status"
            return None

        if previous_status is None:
            return None

        old_state, new_state = previous_status["state"], record["state"]
        if old_state in _TERMINAL_STATES and new_state != old_state:
            return "terminal task state changed"
        if old_state == "running" and new_state == "queued":
            return "task state regressed"
        new_items = item_map(record)
        old_status_items = item_map(previous_status)
        item_reason: str | None = None
        for key, old_item in old_status_items.items():
            old_item_state = old_item["state"]
            new_item_state = new_items[key]["state"]
            if old_item_state in _TERMINAL_STATES and new_item_state != old_item_state:
                if new_item_state in _TERMINAL_STATES:
                    item_reason = "terminal item state changed"
                else:
                    item_reason = "item state regressed"
                break
            if old_item_state == "running" and new_item_state == "queued":
                item_reason = "item state regressed"
                break

        progress_decreased = old_state == new_state and any(
            record["progress"][key] < previous_status["progress"][key]
            for key in ("completed", "succeeded", "failed")
        )
        if progress_decreased:
            return "progress decreased" + (f"; {item_reason}" if item_reason else "")
        if item_reason is not None:
            return item_reason

        for field in ("startedAt", "finishedAt"):
            old_value, new_value = previous_status[field], record[field]
            if old_value is not None and new_value is None:
                return f"{field} cleared"
            if old_value is not None and new_value is not None:
                old_time = cls._parse_utc(old_value)
                new_time = cls._parse_utc(new_value)
                assert old_time is not None and new_time is not None
                if new_time < old_time:
                    return f"{field} became earlier"
        return None

    @classmethod
    def _validate_generated_record(cls, record: dict[str, Any], day: str) -> bool:
        reason = cls._validate_record(record, day)
        if reason is None:
            return True
        logger.warning("skipping invalid generated task record %s in %s: %s", record.get("taskId"), day, reason)
        return False

    @staticmethod
    def _task_record(record: dict[str, Any]) -> dict[str, Any]:
        progress = record.get("progress", {})
        if not isinstance(progress, dict):
            progress = {}
        return {
            "id": record.get("taskId"),
            "kind": record.get("kind", "fingerprints"),
            "state": record.get("state"),
            "createdAt": record.get("createdAt"),
            "startedAt": record.get("startedAt"),
            "finishedAt": record.get("finishedAt"),
            "total": progress.get("total", 0),
            "completed": progress.get("completed", 0),
            "succeeded": progress.get("succeeded", 0),
            "failed": progress.get("failed", 0),
            "items": record.get("items") if isinstance(record.get("items"), list) else [],
        }

    def _trim_terminal_history(self) -> None:
        terminal = [task for task in self._tasks if task.state in _TERMINAL_STATES]
        for task in terminal[:-_MAX_RETAINED_TASKS]:
            self._tasks.remove(task)

    def _fail_task(self, task: BackgroundTask, error: Exception) -> None:
        task.state = "failed"
        task.started_at = task.started_at or self._task_timestamp(task)
        task.finished_at = self._task_timestamp(task)
        for item in task.items:
            if item.state in _TERMINAL_STATES:
                continue
            item.state = "failed"
            item.code = str(getattr(error, "code", "task_error"))
            item.message = str(getattr(error, "message", error))
