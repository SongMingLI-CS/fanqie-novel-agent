"""Cross-process event bus backed by SQLite.

The HTTP server and the worker are separate processes, so live progress
(chapter saved, token deltas, agent stage changes) cannot travel over an
in-memory channel. This repository appends structured events to the ``events``
table whose auto-increment ``id`` is a strict cursor: an SSE subscriber asks for
``id > since``. Resume requires a retained cursor for this novel. After pruning
or recovery the client may need a fresh snapshot. Writes use explicit
``BEGIN IMMEDIATE`` transactions, exactly like every other DAO in this project.

Event types used by the worker and consumed by the web console:
``agent.stage`` / ``agent.run`` / ``checkpoint.saved`` / ``llm.delta`` /
``llm.done`` / ``chapter.ready`` / ``job.status``.
"""
import json

from .store import dumps, now


class EventRepository:
    def __init__(self, store):
        self.store = store

    @property
    def db(self):
        return self.store.db

    def tx(self):
        return self.store.tx()

    def publish(self, novel_id, run_id, event_type, payload=None):
        """Append one event and return its row as a dict."""
        if payload is None:
            payload = {}
        elif not isinstance(payload, dict):
            try:
                payload = dict(payload)
            except (TypeError, ValueError):
                payload = {}
        try:
            chapter = int(payload.get("chapter"))
        except (TypeError, ValueError):
            chapter = None
        row = (novel_id, run_id, event_type, dumps(payload), chapter, now())
        with self.tx():
            if payload.get("generation") and payload.get("job_id"):
                row_owner = self.db.execute(
                    "SELECT 1 FROM generation_claims g JOIN jobs j ON g.job_id=j.id "
                    "WHERE j.id=? AND j.novel_id=? AND g.generation=? AND j.status!='CANCELLED' "
                    "AND (j.status!='RUNNING' OR j.locked_until>?)",
                    (payload["job_id"], novel_id, payload["generation"], now())
                ).fetchone()
                if not row_owner:
                    return None
            cursor = self.db.execute(
                "INSERT INTO events(novel_id, run_id, type, payload, chapter, created_at) "
                "VALUES (?,?,?,?,?,?)",
                row,
            )
            event_id = cursor.lastrowid
        return self.get(event_id)

    def get(self, event_id):
        row = self.db.execute(
            "SELECT * FROM events WHERE id=?", (event_id,)
        ).fetchone()
        return self._hydrate(row) if row else None

    @staticmethod
    def _hydrate(row):
        event = dict(row)
        event.pop("chapter", None)
        try:
            event["payload"] = json.loads(event["payload"] or "{}")
        except (TypeError, ValueError):
            event["payload"] = {}
        return event

    def stream_cursor(self, novel_id, since=0, *, since_at=None, tail=None):
        """Return (exclusive cursor, reset needed) before sending SSE headers.

        IDs can have gaps for other novels. Never infer a loss from the gap
        alone. A timestamp disambiguates reused IDs after a workspace restore.
        """
        try:
            cursor = int(since or 0)
        except (TypeError, ValueError):
            cursor = -1
        if cursor == 0:
            if tail is None:
                return 0, False
            # LIMIT/OFFSET on the per-novel index bounds optional startup replay.
            row = self.db.execute(
                "SELECT id FROM events WHERE novel_id=? ORDER BY id DESC LIMIT 1 OFFSET ?",
                (novel_id, max(1, min(int(tail), 1000))),
            ).fetchone()
            return (row[0] if row else 0), False
        if 0 < cursor <= 2 ** 53 - 1:
            row = self.db.execute(
                "SELECT created_at FROM events WHERE novel_id=? AND id=?", (novel_id, cursor)
            ).fetchone()
            if row and (not since_at or since_at == row[0]):
                return cursor, False
        latest = self.db.execute(
            "SELECT max(id) FROM events WHERE novel_id=?", (novel_id,)
        ).fetchone()[0]
        return latest or 0, True

    def read_since(self, novel_id, since=0, limit=200):
        """Return events for ``novel_id`` with ``id > since``, oldest first."""
        rows = self.db.execute(
            "SELECT * FROM events WHERE novel_id=? AND id>? "
            "ORDER BY id ASC LIMIT ?",
            (novel_id, int(since or 0), max(1, min(int(limit), 1000))),
        ).fetchall()
        return [self._hydrate(r) for r in rows]

    def chapter_events(self, novel_id, chapter_number, since=0, limit=300):
        """Events whose payload belongs to one chapter (used to replay a run)."""
        rows = self.db.execute(
            "SELECT * FROM events WHERE novel_id=? AND chapter=? AND id>? "
            "ORDER BY id ASC LIMIT ?",
            (
                novel_id,
                int(chapter_number),
                int(since or 0),
                max(1, min(int(limit), 10000)),
            ),
        ).fetchall()
        return [self._hydrate(r) for r in rows]

    def prune(self, keep_days=7):
        """Delete events older than ``keep_days`` (best-effort housekeeping)."""
        try:
            from datetime import datetime, timedelta, timezone

            older = (
                datetime.now(timezone.utc) - timedelta(days=max(1, int(keep_days)))
            ).isoformat()
            with self.tx():
                return self.db.execute(
                    "DELETE FROM events WHERE created_at < ?", (older,)
                ).rowcount
        except Exception:  # noqa: BLE001 - pruning is best-effort
            return 0
