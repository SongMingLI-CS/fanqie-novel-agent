import hashlib
import json
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import checked_job_config
from .models import ACTIVE, ChapterStatus, TERMINAL

# Keep at most this many story_bibles rows per novel to stop unbounded table growth.
_KEEP_BIBLE_VERSIONS = 20

_BUSY_TIMEOUT_MS = 5000


def now():
    return datetime.now(timezone.utc).isoformat()


def dumps(value):
    return json.dumps(value, ensure_ascii=False)


SCHEMA = """
CREATE TABLE IF NOT EXISTS worker_signals (id TEXT PRIMARY KEY, expires_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS novels (id TEXT PRIMARY KEY, title TEXT NOT NULL, volume TEXT DEFAULT '', genre TEXT DEFAULT '', current_chapter INTEGER DEFAULT 0, paused INTEGER DEFAULT 0, story_bible_version INTEGER DEFAULT 1, skill_version TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS story_bibles (novel_id TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(novel_id,version), FOREIGN KEY(novel_id) REFERENCES novels(id));
CREATE TABLE IF NOT EXISTS chapters (id TEXT PRIMARY KEY, novel_id TEXT NOT NULL, number INTEGER NOT NULL, status TEXT NOT NULL, title TEXT DEFAULT '', goal TEXT DEFAULT '', beats TEXT DEFAULT '[]', content TEXT DEFAULT '', summary TEXT DEFAULT '', characters TEXT DEFAULT '[]', events TEXT DEFAULT '[]', foreshadowing_added TEXT DEFAULT '[]', foreshadowing_resolved TEXT DEFAULT '[]', state_changes TEXT DEFAULT '[]', hook TEXT DEFAULT '', raw_response TEXT DEFAULT '', review TEXT DEFAULT '{}', proposed_state TEXT DEFAULT '{}', model TEXT DEFAULT '', generated_at TEXT DEFAULT '', exported_at TEXT DEFAULT '', published_at TEXT DEFAULT '', publish_record TEXT DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(novel_id,number), FOREIGN KEY(novel_id) REFERENCES novels(id));
CREATE TABLE IF NOT EXISTS characters (novel_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(novel_id,key));
CREATE TABLE IF NOT EXISTS world_rules (novel_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(novel_id,key));
CREATE TABLE IF NOT EXISTS timeline_events (novel_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(novel_id,key));
CREATE TABLE IF NOT EXISTS foreshadowing (novel_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(novel_id,key));
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, novel_id TEXT NOT NULL, chapter_number INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, attempts INTEGER DEFAULT 0, locked_until TEXT, next_attempt_at TEXT, error TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(novel_id,chapter_number,kind,status));
CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY, job_id TEXT, model TEXT, prompt_version TEXT, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, duration_ms INTEGER DEFAULT 0, request_status TEXT, error TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chapter_drafts (id TEXT PRIMARY KEY, chapter_id TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL, raw_response TEXT DEFAULT '', proposed_state TEXT DEFAULT '{}', created_at TEXT NOT NULL, UNIQUE(chapter_id,version));
CREATE TABLE IF NOT EXISTS review_results (id TEXT PRIMARY KEY, draft_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS publish_records (id TEXT PRIMARY KEY, chapter_id TEXT NOT NULL, platform TEXT NOT NULL, external_url TEXT DEFAULT '', published_at TEXT NOT NULL, operator TEXT NOT NULL, notes TEXT DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chapter_approvals (
    chapter_id TEXT PRIMARY KEY, draft_id TEXT NOT NULL, bible_version INTEGER NOT NULL, approved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rewrite_sources (
    job_id TEXT PRIMARY KEY, chapter_id TEXT NOT NULL, draft_id TEXT NOT NULL, previous_status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS draft_targets (draft_id TEXT PRIMARY KEY, target_words INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS book_files (
    id TEXT PRIMARY KEY, novel_id TEXT NOT NULL, format TEXT NOT NULL, path TEXT NOT NULL,
    sha256 TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_results_draft ON review_results(draft_id, created_at);
CREATE TABLE IF NOT EXISTS export_integrity (
    job_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL, draft_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS export_jobs (id TEXT PRIMARY KEY, chapter_id TEXT NOT NULL, format TEXT NOT NULL, status TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, path TEXT DEFAULT '', error TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_exports_chapter ON export_jobs(chapter_id, status);
CREATE TABLE IF NOT EXISTS publish_jobs (id TEXT PRIMARY KEY, chapter_id TEXT NOT NULL, status TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, platform TEXT DEFAULT '', external_url TEXT DEFAULT '', error TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, novel_id TEXT, action TEXT NOT NULL, detail TEXT DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_context (
    usage_id TEXT PRIMARY KEY, stage TEXT NOT NULL, repair INTEGER NOT NULL,
    usage_known INTEGER NOT NULL, attempt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repair_usage (
    usage_id TEXT PRIMARY KEY REFERENCES usage(id), novel_id TEXT NOT NULL, chapter_id TEXT NOT NULL,
    application_status TEXT NOT NULL, locked_until REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_repair_inflight ON repair_usage(chapter_id)
    WHERE application_status='pending';
CREATE INDEX IF NOT EXISTS idx_repair_novel ON repair_usage(novel_id);
CREATE TABLE IF NOT EXISTS run_inputs (
    run_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS generation_claims (
    job_id TEXT PRIMARY KEY, generation TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, novel_id TEXT NOT NULL, chapter_number INTEGER NOT NULL, stages TEXT NOT NULL, target_words INTEGER DEFAULT 0, auto_export_txt INTEGER DEFAULT 1, status TEXT NOT NULL, current_stage TEXT DEFAULT '', error TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_stages (run_id TEXT NOT NULL, stage TEXT NOT NULL, state TEXT NOT NULL, payload TEXT DEFAULT '{}', raw TEXT DEFAULT '', error TEXT DEFAULT '', started_at TEXT DEFAULT '', finished_at TEXT DEFAULT '', PRIMARY KEY(run_id,stage), FOREIGN KEY(run_id) REFERENCES agent_runs(id));
CREATE TABLE IF NOT EXISTS checkpoints (run_id TEXT NOT NULL, stage TEXT NOT NULL, context TEXT DEFAULT '{}', memory TEXT DEFAULT '{}', created_at TEXT NOT NULL, PRIMARY KEY(run_id,stage), FOREIGN KEY(run_id) REFERENCES agent_runs(id));
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, novel_id TEXT NOT NULL, run_id TEXT, type TEXT NOT NULL, payload TEXT DEFAULT '{}', chapter INTEGER, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage(created_at);
"""


class Store:
    """SQLite persistence with per-thread connections (WAL + busy_timeout).

    A single sqlite3.Connection is never shared across threads: every thread
    lazily opens its own connection (kept in ``threading.local``) and explicit
    ``BEGIN IMMEDIATE`` transactions serialize writers, which removes the
    read/write interleaving and TOCTOU races of the previous shared connection.
    """

    def __init__(self, path: Path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._path = str(path)
        self._local = threading.local()
        # First connection is created/owned by the constructing thread and
        # applies the schema to the database file.
        conn = self.db
        conn.executescript(SCHEMA)
        self._ensure_column(conn, 'chapters', 'beats', "TEXT DEFAULT '[]'")
        self._ensure_column(conn, 'jobs', 'next_attempt_at', "TEXT")
        self._ensure_column(conn, 'jobs', 'config', "TEXT DEFAULT ''")
        # events: denormalised chapter column + indexes so replay/SSE reads never
        # scan the whole bus or json-extract every row.
        self._ensure_column(conn, 'events', 'chapter', 'INTEGER')
        conn.execute("CREATE INDEX IF NOT EXISTS idx_events_novel ON events(novel_id, id)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_events_chapter ON events(novel_id, chapter, id)")
        # Retention pruning deletes by created_at; without this index it is a
        # full scan of the event bus on every server/worker start.
        conn.execute("CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at)")
        conn.execute(
            "UPDATE events SET chapter=CAST(json_extract(payload,'$.chapter') AS INTEGER) "
            "WHERE chapter IS NULL AND json_extract(payload,'$.chapter') IS NOT NULL"
        )
        conn.commit()

    # -- connections ---------------------------------------------------------

    @classmethod
    @contextmanager
    def read_only(cls, path):
        """Read metrics on one thread without initializing or altering the schema."""
        store = cls.__new__(cls)
        store._path = str(path)
        store._local = threading.local()
        db = sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)
        store._local.conn = db
        try:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA query_only=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("BEGIN")
            yield store
        finally:
            store.close()

    def _connect(self):
        # isolation_level=None disables sqlite3's implicit transaction handling;
        # every transaction is opened/committed explicitly. timeout + busy_timeout
        # make concurrent writers wait instead of failing instantly.
        conn = sqlite3.connect(self._path, timeout=5.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute(f"PRAGMA busy_timeout={_BUSY_TIMEOUT_MS}")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    @property
    def db(self):
        """Return the connection owned by the current thread (create if needed)."""
        conn = getattr(self._local, 'conn', None)
        if conn is None:
            conn = self._connect()
            self._local.conn = conn
        return conn

    def close(self):
        """Close the current thread's connection."""
        conn = getattr(self._local, 'conn', None)
        if conn is not None:
            try:
                conn.close()
            finally:
                self._local.conn = None

    def release_thread(self):
        """Alias used by the HTTP server to drop per-request connections."""
        self.close()

    def _ensure_column(self, conn, table, name, definition):
        columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
        if name not in columns:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {definition}")

    def _prune_bible_versions(self, conn, nid):
        # story_bibles rows are append-only; keep only the most recent versions.
        conn.execute(
            "DELETE FROM story_bibles WHERE novel_id=? AND version < "
            "(SELECT MAX(version) FROM story_bibles WHERE novel_id=?) - ?",
            (nid, nid, _KEEP_BIBLE_VERSIONS - 1),
        )

    def _sync_bible(self, conn, nid, bible, *, retain_omitted=False):
        mappings = (
            ('characters', 'characters'),
            ('world_rules', 'worldRules'),
            ('timeline_events', 'timeline'),
            ('foreshadowing', 'foreshadowing'),
        )
        for table, key in mappings:
            # Unversioned clients historically keep omitted collections in
            # the index. An explicit empty list always clears the collection.
            if retain_omitted and key not in bible:
                continue
            conn.execute(f"DELETE FROM {table} WHERE novel_id=?", (nid,))
            values = bible.get(key, []) or []
            for index, item in enumerate(values):
                item = item if isinstance(item, dict) else {'value': item}
                item_key = str(item.get('key') or item.get('name') or item.get('id') or index)
                conn.execute(
                    f"INSERT INTO {table}(novel_id,key,data) VALUES (?,?,?) "
                    "ON CONFLICT(novel_id,key) DO UPDATE SET data=excluded.data",
                    (nid, item_key, dumps(item)),
                )

    # -- transactions --------------------------------------------------------

    @contextmanager
    def tx(self):
        """Explicit ``BEGIN IMMEDIATE`` transaction (writer lock up front)."""
        conn = self.db
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield
        except BaseException:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            raise
        else:
            conn.commit()

    def announce_worker(self, name, at=None):
        """Record process presence separately from any particular job's lease."""
        instant = time.time() if at is None else at
        with self.tx():
            self.db.execute("DELETE FROM worker_signals WHERE expires_at<=?", (instant,))
            self.db.execute(
                "INSERT INTO worker_signals(id, expires_at) VALUES(?, ?) "
                "ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at",
                (name, instant + 45),
            )

    def withdraw_worker(self, name):
        with self.tx():
            self.db.execute("DELETE FROM worker_signals WHERE id=?", (name,))

    def worker_online(self, at=None):
        instant = time.time() if at is None else at
        return self.db.execute(
            "SELECT 1 FROM worker_signals WHERE expires_at>? AND expires_at<=? LIMIT 1",
            (instant, instant + 45),
        ).fetchone() is not None

    # -- novels / bible ------------------------------------------------------

    def create_novel(self, title, bible, genre="", volume=""):
        nid, ts = str(uuid.uuid4()), now()
        conn = self.db
        with self.tx():
            conn.execute(
                "INSERT INTO novels VALUES (?,?,?,?,?,?,?,?,?,?)",
                (nid, title, volume, genre, 0, 0, 1, "novel-writer@1", ts, ts),
            )
            conn.execute(
                "INSERT INTO story_bibles VALUES (?,?,?,?)", (nid, 1, dumps(bible), ts)
            )
            self._sync_bible(conn, nid, bible)
        self.record_audit(nid, "novel_created", {"title": title})
        return self.get_novel(nid)

    def novels(self):
        """List every novel with its current bible in a single query.

        Replaces an N+1 (one ``get_novel`` — itself two queries — per novel).
        """
        rows = self.db.execute(
            "SELECT n.*, b.content AS bible_content FROM novels n "
            "LEFT JOIN story_bibles b ON b.novel_id = n.id "
            "AND b.version = n.story_bible_version ORDER BY n.updated_at DESC"
        ).fetchall()
        result = []
        for row in rows:
            novel = dict(row)
            content = novel.pop("bible_content", None)
            try:
                novel["story_bible"] = json.loads(content) if content else {}
            except (TypeError, ValueError):
                novel["story_bible"] = {}
            result.append(novel)
        return result

    def get_novel(self, nid):
        row = self.db.execute("SELECT * FROM novels WHERE id=?", (nid,)).fetchone()
        if not row:
            return None
        result = dict(row)
        bible = self.db.execute(
            "SELECT content FROM story_bibles WHERE novel_id=? AND version=?",
            (nid, row["story_bible_version"]),
        ).fetchone()
        result["story_bible"] = json.loads(bible[0]) if bible else {}
        return result

    def update_bible(self, nid, content, expected_version=None):
        conn = self.db
        with self.tx():
            row = conn.execute("SELECT story_bible_version FROM novels WHERE id=?", (nid,)).fetchone()
            if row is None:
                raise ValueError("novel_not_found")
            if expected_version is not None and expected_version != row[0]:
                raise ValueError("story_bible_changed_since_load")
            version = row[0] + 1
            conn.execute(
                "INSERT INTO story_bibles VALUES (?,?,?,?)",
                (nid, version, dumps(content), now()),
            )
            self._sync_bible(conn, nid, content, retain_omitted=expected_version is None)
            conn.execute(
                "UPDATE novels SET story_bible_version=?,updated_at=? WHERE id=?",
                (version, now(), nid),
            )
            self._prune_bible_versions(conn, nid)
        self.record_audit(nid, "bible_updated", {"version": version})
        return version

    # -- jobs ----------------------------------------------------------------

    def create_job(self, nid, number, kind="generate", *, config=None, resume=False):
        """Idempotent job creation, safe under concurrent double-submits.

        Runs inside a single ``BEGIN IMMEDIATE`` transaction so two racing
        ``generate`` requests serialize: the loser of the race observes the
        winner's row (or catches the UNIQUE conflict) and returns it instead of
        surfacing an IntegrityError as a 500.
        """
        if number < 1:
            raise ValueError("chapter_number_must_be_positive")
        if config is not None:
            config = checked_job_config(config)
        key = f"{nid}:{number}:{kind}"
        conn = self.db
        conn.execute("BEGIN IMMEDIATE")
        try:
            novel = self.get_novel(nid)
            if not novel:
                raise ValueError("novel_not_found")
            if novel["paused"] and not resume:
                raise ValueError("novel_is_paused")
            if number <= novel["current_chapter"]:
                raise ValueError("chapter_already_published")
            if resume:
                if number != novel["current_chapter"] + 1:
                    raise ValueError("chapter_changed_since_load")
                conn.execute("UPDATE novels SET paused=0,updated_at=? WHERE id=?", (now(), nid))
            existing = conn.execute(
                "SELECT * FROM jobs WHERE idempotency_key=?", (key,)
            ).fetchone()
            if existing and existing["status"] not in ("FAILED", "CANCELLED"):
                prior = checked_job_config(existing["config"])
                if config is not None and prior != config:
                    raise ValueError("job_configuration_conflict")
                conn.commit()
                return dict(existing), False
            if existing:
                if config is None:
                    checked_job_config(existing["config"])
                current = self.chapter(nid, number)
                if current and current["status"] not in ("FAILED", "CANCELLED", "PENDING"):
                    raise ValueError("chapter_changed_since_load")
                conn.execute(
                    "UPDATE jobs SET status='PENDING',error='',attempts=0,locked_until=NULL,"
                    "next_attempt_at=NULL,updated_at=?,config=? WHERE id=?",
                    (now(), existing["config"] if config is None else dumps(config), existing["id"]),
                )
                conn.execute("DELETE FROM generation_claims WHERE job_id=?", (existing["id"],))
                conn.execute(
                    "UPDATE chapters SET status='PENDING',updated_at=? WHERE novel_id=? AND number=? "
                    "AND status IN ('CANCELLED','FAILED')", (now(), nid, number)
                )
                updated = self.get_job(existing["id"])
                conn.commit()
                return updated, True
            jid = str(uuid.uuid4())
            ts = now()
            conn.execute(
                "INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (jid, nid, number, kind, "PENDING", key, 0, None, ts, "", ts, ts,
                 dumps(config) if config is not None else ""),
            )
            conn.execute(
                "INSERT OR IGNORE INTO chapters(id,novel_id,number,status,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?)",
                (str(uuid.uuid4()), nid, number, ChapterStatus.PENDING, ts, ts),
            )
            conn.commit()
            return dict(conn.execute("SELECT * FROM jobs WHERE id=?", (jid,)).fetchone()), True
        except sqlite3.IntegrityError:
            # A concurrent insert won the race; roll back and return its row.
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            winner = conn.execute(
                "SELECT * FROM jobs WHERE idempotency_key=?", (key,)
            ).fetchone()
            if winner:
                return dict(winner), False
            raise
        except Exception:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            raise

    def _new_claim(self, jid):
        generation = str(uuid.uuid4())
        self.db.execute(
            "INSERT OR REPLACE INTO generation_claims(job_id,generation) VALUES(?,?)", (jid, generation)
        )
        return {**self.get_job(jid), "_generation": generation}

    def start_execution(self, job, lease_seconds):
        """Inline callers compete for the same lease as background workers."""
        if job.get("_generation"):
            self.check_claim(job)
            return job
        if job["status"] != "PENDING":
            raise ValueError("job_lease_lost")
        with self.tx():
            until = (datetime.now(timezone.utc) + timedelta(seconds=lease_seconds)).isoformat()
            changed = self.db.execute(
                "UPDATE jobs SET status='RUNNING',attempts=attempts+1,locked_until=?,updated_at=? "
                "WHERE id=? AND status='PENDING' AND updated_at=? AND (next_attempt_at IS NULL OR next_attempt_at<=?)",
                (until, now(), job["id"], job["updated_at"], now()),
            )
            if not changed.rowcount:
                raise ValueError("job_lease_lost")
            return self._new_claim(job["id"])

    def check_claim(self, job, *, finished=False):
        current = self.db.execute(
            "SELECT j.status,j.locked_until,j.attempts,g.generation FROM jobs j "
            "JOIN generation_claims g ON g.job_id=j.id WHERE j.id=? AND j.novel_id=? AND j.chapter_number=?",
            (job["id"], job["novel_id"], job["chapter_number"]),
        ).fetchone()
        if (not current or current["generation"] != job.get("_generation")
                or current["attempts"] != job["attempts"] or current["status"] == "CANCELLED"):
            raise ValueError("job_lease_lost")
        if current["status"] == "RUNNING":
            if not current["locked_until"] or current["locked_until"] <= now():
                raise ValueError("job_lease_lost")
        elif not finished:
            raise ValueError("job_lease_lost")

    def renew_job(self, job, seconds):
        with self.tx():
            self.check_claim(job)
            until = (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()
            self.db.execute("UPDATE jobs SET locked_until=? WHERE id=?", (until, job["id"]))

    def set_generation_status(self, job, status):
        with self.tx():
            self.check_claim(job)
            changed = self.db.execute(
                "UPDATE chapters SET status=?,updated_at=? WHERE novel_id=? AND number=? "
                "AND status IN (?,?,?,?)",
                (status, now(), job["novel_id"], job["chapter_number"], *ACTIVE),
            )
            if not changed.rowcount:
                raise ValueError("chapter_busy")

    def _interrupt_run(self, jid, error, ts):
        # Preserve completed stages and their checkpoints for an explicit retry.
        self.db.execute(
            "UPDATE agent_runs SET status='FAILED',error=?,updated_at=? "
            "WHERE job_id=? AND status IN ('RUNNING','PENDING')", (error, ts, jid),
        )
        self.db.execute(
            "UPDATE agent_stages SET state='FAILED',error=?,finished_at=? "
            "WHERE run_id IN (SELECT id FROM agent_runs WHERE job_id=?) AND state='RUNNING'",
            (error, ts, jid),
        )

    def _recover_expired_jobs(self, max_attempts):
        """Revoke expired owners inside the same write transaction as the next claim."""
        ts = now()
        rows = self.db.execute(
            "SELECT id,novel_id,chapter_number,attempts FROM jobs "
            "WHERE status='RUNNING' AND (locked_until IS NULL OR locked_until<=?)", (ts,),
        ).fetchall()
        for row in rows:
            jid = row["id"]
            # Even post-completion callbacks must lose the expired generation.
            self.db.execute("DELETE FROM generation_claims WHERE job_id=?", (jid,))
            exhausted = row["attempts"] >= max_attempts
            self.db.execute(
                "UPDATE jobs SET status=?,error=?,locked_until=NULL,next_attempt_at=NULL,updated_at=? "
                "WHERE id=?", ("FAILED" if exhausted else "PENDING", "job_lease_expired", ts, jid),
            )
            if exhausted:
                self._interrupt_run(jid, "job_lease_expired", ts)
                self.db.execute(
                    "UPDATE chapters SET status='FAILED',updated_at=? WHERE novel_id=? AND number=? "
                    "AND status IN (?,?,?,?)", (ts, row["novel_id"], row["chapter_number"], *ACTIVE),
                )
                self._restore_rewrite(jid)

    def claim_job(self, lease_seconds=900, *, max_attempts=3):
        conn = self.db
        try:
            conn.execute("BEGIN IMMEDIATE")
            self._recover_expired_jobs(max_attempts)
            row = conn.execute(
                "SELECT * FROM jobs WHERE status='PENDING' AND "
                "(next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY created_at LIMIT 1",
                (now(),),
            ).fetchone()
            if not row:
                conn.commit()
                return None
            lease = (datetime.now(timezone.utc) + timedelta(seconds=lease_seconds)).isoformat()
            conn.execute(
                "UPDATE jobs SET status='RUNNING',attempts=attempts+1,locked_until=?,updated_at=? "
                "WHERE id=? AND status='PENDING'",
                (lease, now(), row["id"]),
            )
            claimed = self._new_claim(row["id"])
            conn.commit()
            return claimed
        except Exception:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            raise

    @staticmethod
    def _hydrate_job(row):
        job = dict(row)
        if job.get("error") == "[]":
            job["error"] = ""
        return job

    def get_job(self, jid):
        row = self.db.execute("SELECT * FROM jobs WHERE id=?", (jid,)).fetchone()
        return self._hydrate_job(row) if row else None

    def set_job_config(self, jid, config):
        """Attach an optional per-run generation config (stages/targetWords/...)."""
        config = checked_job_config(config)
        with self.tx():
            if not self.db.execute(
                "UPDATE jobs SET config=? WHERE id=? AND status='PENDING' AND attempts=0",
                (dumps(config), jid),
            ).rowcount:
                raise ValueError("job_configuration_conflict")
        return self.get_job(jid)

    def jobs(self, nid, status=None, limit=None):
        sql = "SELECT * FROM jobs WHERE novel_id=?"
        args = [nid]
        if status:
            sql += " AND status=?"
            args.append(status)
        sql += " ORDER BY created_at DESC"
        if limit is not None:
            sql += " LIMIT ?"
            args.append(int(limit))
        return [self._hydrate_job(x) for x in self.db.execute(sql, args).fetchall()]

    def cancel_job(self, jid, *, expected=None):
        conn = self.db
        with self.tx():
            if expected is not None:
                self.check_claim(expected)
            row = conn.execute(
                "SELECT id, novel_id, chapter_number FROM jobs "
                "WHERE id=? AND status IN ('PENDING','RUNNING')",
                (jid,),
            ).fetchone()
            if not row:
                return False
            conn.execute(
                "UPDATE jobs SET status='CANCELLED',locked_until=NULL,updated_at=? WHERE id=?",
                (now(), jid),
            )
            conn.execute(
                "UPDATE chapters SET status='CANCELLED',updated_at=? "
                "WHERE novel_id=? AND number=? AND status IN (?,?,?,?)",
                (
                    now(), row["novel_id"], row["chapter_number"],
                    # Only in-flight (ACTIVE) chapters may be cancelled; a
                    # finished draft keeps its reviewable state.
                    *sorted(s.value for s in ACTIVE),
                ),
            )
            self._restore_rewrite(jid)
            cancelled = (row["novel_id"], row["chapter_number"])
        self.record_audit(cancelled[0], "job_cancelled", {"job": jid, "chapter": cancelled[1]})
        return True

    def _require_generation_idle(self, nid, number):
        # REVIEWING also describes an author's saved edit. Only a live job owns it.
        if self.db.execute(
            "SELECT 1 FROM jobs WHERE novel_id=? AND chapter_number=? "
            "AND status IN ('PENDING','RUNNING') LIMIT 1", (nid, number),
        ).fetchone():
            raise ValueError("chapter_busy")

    def rewrite_chapter(self, cid, expected_updated_at=None, *, config=None):
        """Queue a replacement while retaining drafts, exports, audit and usage."""
        ch = self.chapter_by_id(cid)
        if not ch:
            raise ValueError("chapter_not_found")
        nid, number = ch["novel_id"], ch["number"]
        novel = self.get_novel(nid)
        if not novel:
            raise ValueError("novel_not_found")
        if novel["paused"]:
            raise ValueError("novel_is_paused")
        if number <= novel["current_chapter"]:
            raise ValueError("chapter_already_published")
        conn = self.db
        latest = int(
            conn.execute(
                "SELECT COALESCE(MAX(number),0) FROM chapters WHERE novel_id=?", (nid,)
            ).fetchone()[0]
        )
        if number != latest:
            raise ValueError("only_latest_draft_can_be_rewritten")
        conn.execute("BEGIN IMMEDIATE")
        try:
            # Re-validate under the writer lock so a racing worker cannot slip in.
            now_status = conn.execute(
                "SELECT status,updated_at FROM chapters WHERE id=?", (cid,)
            ).fetchone()
            if not now_status:
                raise ValueError("chapter_not_found")
            if expected_updated_at is not None and now_status["updated_at"] != expected_updated_at:
                raise ValueError("chapter_changed_since_load")
            if now_status["status"] == "EXPORTED":
                raise ValueError("chapter_already_exported")
            if now_status["status"] in ACTIVE and now_status["status"] != "REVIEWING":
                raise ValueError("chapter_busy")
            self._require_generation_idle(nid, number)
            latest_now = int(
                conn.execute(
                    "SELECT COALESCE(MAX(number),0) FROM chapters WHERE novel_id=?", (nid,)
                ).fetchone()[0]
            )
            if number != latest_now:
                raise ValueError("only_latest_draft_can_be_rewritten")
            fresh = self.get_novel(nid)
            if fresh["paused"]:
                raise ValueError("novel_is_paused")
            if number <= fresh["current_chapter"] or now_status["status"] == "PUBLISHED_MANUALLY":
                raise ValueError("chapter_already_published")
            # Keep historical rows queryable while freeing both unique constraints.
            previous = conn.execute(
                "SELECT config FROM jobs WHERE novel_id=? AND chapter_number=? AND kind='generate'",
                (nid, number),
            ).fetchone()
            settings = previous["config"] if previous else ""
            if config is None:
                checked_job_config(settings)
            else:
                settings = dumps(checked_job_config(config))
            conn.execute(
                "UPDATE jobs SET kind='history:'||id,idempotency_key='history:'||id "
                "WHERE novel_id=? AND chapter_number=? AND kind='generate'", (nid, number)
            )
            ts = now()
            conn.execute(
                "UPDATE chapters SET status=?,updated_at=? WHERE id=?", (ChapterStatus.PENDING, ts, cid)
            )
            key = f"{nid}:{number}:generate"
            jid = str(uuid.uuid4())
            conn.execute(
                "INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (jid, nid, number, "generate", "PENDING", key, 0, None, ts, "", ts, ts,
                 settings),
            )
            conn.execute(
                "INSERT INTO rewrite_sources VALUES (?,?,?,?)",
                (jid, cid, self._draft_id(cid), now_status["status"]),
            )
            conn.commit()
            job = dict(conn.execute("SELECT * FROM jobs WHERE id=?", (jid,)).fetchone())
            self.record_audit(nid, "chapter_rewritten", {"chapter": number})
            return job
        except Exception:
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            raise

    def fail_job(self, job, error, max_attempts=3):
        with self.tx():
            try:
                self.check_claim(job)
            except ValueError:
                return False
            chapter = self.db.execute(
                "SELECT status FROM chapters WHERE novel_id=? AND number=?",
                (job["novel_id"], job["chapter_number"]),
            ).fetchone()
            retry = bool(chapter and chapter[0] in ACTIVE and job["attempts"] < max_attempts)
            status = "PENDING" if retry else "FAILED"
            retry_at = (
                (datetime.now(timezone.utc) + timedelta(seconds=min(60, 2 ** job["attempts"]))).isoformat()
                if retry else None
            )
            self.db.execute(
                "UPDATE jobs SET status=?,error=?,locked_until=NULL,next_attempt_at=?,updated_at=? WHERE id=?",
                (status, error, retry_at, now(), job["id"]),
            )
            self.db.execute(
                "UPDATE chapters SET status=?,updated_at=? WHERE novel_id=? AND number=? "
                "AND status IN (?,?,?,?)",
                (status, now(), job["novel_id"], job["chapter_number"], *ACTIVE),
            )
            if not retry:
                self._interrupt_run(job["id"], error, now())
                self._restore_rewrite(job["id"])
        return retry

    def _restore_rewrite(self, jid):
        source = self.db.execute("SELECT * FROM rewrite_sources WHERE job_id=?", (jid,)).fetchone()
        if not source or source["draft_id"] != self._draft_id(source["chapter_id"]):
            return
        self.db.execute(
            "UPDATE chapters SET status=?,updated_at=? WHERE id=? AND status IN ('CANCELLED','FAILED')",
            (source["previous_status"], now(), source["chapter_id"]),
        )

    # -- chapters ------------------------------------------------------------

    # JSON-encoded columns on ``chapters`` and their decoded empty value.
    _CHAPTER_JSON_FIELDS = (
        ("beats", []), ("characters", []), ("events", []),
        ("foreshadowing_added", []), ("foreshadowing_resolved", []),
        ("state_changes", []), ("review", {}), ("proposed_state", {}),
        ("publish_record", {}),
    )

    @classmethod
    def _hydrate_chapter(cls, row):
        """Row -> chapter dict, decoding the JSON columns exactly once.

        Every chapter read path funnels through here so ``chapter()``,
        ``chapters()`` and ``published_chapters()`` can never drift in how they
        decode a column (or how they tolerate a malformed value).
        """
        result = dict(row)
        for key, empty in cls._CHAPTER_JSON_FIELDS:
            raw = result.get(key)
            if raw in (None, ""):
                result[key] = empty() if callable(empty) else empty
                continue
            try:
                result[key] = json.loads(raw)
            except (TypeError, ValueError):
                result[key] = empty() if callable(empty) else empty
        return result

    def chapter(self, nid, number):
        row = self.db.execute(
            "SELECT * FROM chapters WHERE novel_id=? AND number=?", (nid, number)
        ).fetchone()
        return self._hydrate_chapter(row) if row else None

    def chapters(self, nid):
        """All chapters of a novel in one query (was one query per chapter)."""
        rows = self.db.execute(
            "SELECT * FROM chapters WHERE novel_id=? ORDER BY number", (nid,)
        ).fetchall()
        return [self._hydrate_chapter(r) for r in rows]

    # Non-body columns of ``chapters`` used by the console's chapter list.
    _CHAPTER_SUMMARY_COLUMNS = (
        "id,novel_id,number,status,title,goal,beats,summary,characters,"
        "events,foreshadowing_added,foreshadowing_resolved,state_changes,hook,"
        "review,model,generated_at,exported_at,published_at,publish_record,"
        "created_at,updated_at"
    )

    def chapter_summaries(self, nid, query=None, limit=None, offset=0, *, directory=False):
        """Chapter list without the (potentially very large) prose bodies.

        The console polls this while a generation runs, so shipping every
        chapter's full text on each tick is wasteful once a novel grows to
        hundreds of chapters. The default response retains legacy metadata.
        ``directory=True`` reads only navigation fields and character counts
        without parsing unrelated review, event and story-state JSON.

        ``query`` runs a real server-side search (title / number / status / goal)
        instead of forcing the client to download the whole novel and filter it.
        When a ``limit`` is supplied without a query the *most recent* chapters
        are returned (oldest first), which is what a sidebar wants.
        """
        columns = ("id,novel_id,number,title,status,updated_at"
                   if directory else self._CHAPTER_SUMMARY_COLUMNS)
        sql = (
            "SELECT " + columns +
            ",length(content) AS content_length FROM chapters WHERE novel_id=?"
        )
        args = [nid]
        query = (query or "").strip()
        if query:
            needle = "%" + query + "%"
            sql += (" AND (title LIKE ? OR CAST(number AS TEXT) LIKE ? "
                    "OR status LIKE ? OR goal LIKE ?)")
            args.extend([needle, needle, needle, needle])
        recent_window = limit is not None and not query
        sql += " ORDER BY number " + ("DESC" if recent_window else "ASC")
        if limit is not None:
            sql += " LIMIT ? OFFSET ?"
            args.extend([max(1, int(limit)), max(0, int(offset))])
        rows = self.db.execute(sql, args).fetchall()
        if recent_window:
            rows = list(reversed(rows))
        if directory:
            return [dict(row) for row in rows]
        result = []
        for row in rows:
            item = self._hydrate_chapter(row)
            item["content"] = ""
            result.append(item)
        return result

    def published_chapters(self, nid):
        """Chapters that are safe to include in a whole-book export.

        Only chapters that already reached EXPORTED or PUBLISHED_MANUALLY carry
        the review-passed guarantee enforced by the single-chapter export gate.
        Filtered in SQL so a long novel never materialises discarded rows.
        """
        rows = self.db.execute(
            "SELECT * FROM chapters WHERE novel_id=? AND content<>'' "
            "AND status IN ('PUBLISHED_MANUALLY','EXPORTED') ORDER BY number",
            (nid,),
        ).fetchall()
        return [self._hydrate_chapter(r) for r in rows]

    def chapter_by_id(self, cid):
        row = self.db.execute(
            "SELECT novel_id,number FROM chapters WHERE id=?", (cid,)
        ).fetchone()
        return self.chapter(row[0], row[1]) if row else None

    # -- draft version history / rollback -------------------------------------

    @staticmethod
    def _draft_payload(raw):
        try:
            value = json.loads(raw or "{}")
            return value if isinstance(value, dict) else {}
        except (TypeError, ValueError):
            return {}

    def draft_history(self, cid):
        """All saved draft versions for a chapter, oldest first, with their review."""
        rows = self.db.execute(
            "SELECT d.id, d.version, d.payload, d.created_at, r.payload AS review_payload "
            "FROM chapter_drafts d "
            "LEFT JOIN review_results r ON r.rowid = (SELECT rr.rowid FROM review_results rr "
            "WHERE rr.draft_id=d.id ORDER BY rr.created_at DESC,rr.rowid DESC LIMIT 1) "
            "WHERE d.chapter_id=? ORDER BY d.version ASC",
            (cid,),
        ).fetchall()
        versions = []
        for row in rows:
            payload = self._draft_payload(row["payload"])
            review_payload = row["review_payload"]
            try:
                review = json.loads(review_payload) if review_payload else None
            except (TypeError, ValueError):
                review = None
            versions.append({
                "id": row["id"],
                "version": int(row["version"]),
                "createdAt": row["created_at"],
                "title": payload.get("title", ""),
                "content": payload.get("content", ""),
                "summary": payload.get("summary", ""),
                "goal": payload.get("goal") or payload.get("chapterGoal", ""),
                "hook": payload.get("hook") or payload.get("nextChapterHook", ""),
                "passed": bool(review.get("passed")) if isinstance(review, dict) and review.get("passed") is not None else None,
            })
        return versions

    def draft_version(self, cid, version):
        """Return the saved payload dict for a given draft version (or None)."""
        row = self.db.execute(
            "SELECT payload FROM chapter_drafts WHERE chapter_id=? AND version=?",
            (cid, int(version)),
        ).fetchone()
        return self._draft_payload(row["payload"]) if row else None

    def recent(self, nid, limit=3, before=None):
        """The last ``limit`` chapters, oldest first.

        ``before`` restricts the window to chapters strictly *below* that number.
        Reviewing or regenerating an existing chapter needs that: the chapter
        itself (and anything after it) must not count as "recent context", or the
        reviewer would flag the chapter's own prose as ``recent_chapter_overlap``.

        Bounded in SQL: the previous implementation loaded *every* chapter (with
        its full prose body) just to slice off the tail, so prompt assembly for a
        long novel read and parsed the whole book on each generation.
        """
        limit = max(0, int(limit))
        if limit == 0:
            return []
        sql = "SELECT * FROM chapters WHERE novel_id=?"
        args = [nid]
        if before is not None:
            sql += " AND number < ?"
            args.append(int(before))
        sql += " ORDER BY number DESC LIMIT ?"
        args.append(limit)
        rows = self.db.execute(sql, args).fetchall()
        return [self._hydrate_chapter(r) for r in reversed(rows)]

    @staticmethod
    def _passed(chapter):
        review = chapter.get("review") or {}
        return review.get("passed") is True and not review.get("blockingIssues")

    def _editable_snapshot(self, cid, expected_updated_at=None):
        current = self.chapter_by_id(cid)
        if not current:
            raise ValueError("chapter_not_found")
        if current["status"] in TERMINAL:
            raise ValueError("chapter_is_terminal")
        if expected_updated_at is not None and expected_updated_at != current["updated_at"]:
            raise ValueError("chapter_changed_since_load")
        return current

    def chapter_target(self, chapter, fallback=0):
        stored = self.db.execute(
            "SELECT target_words FROM draft_targets WHERE draft_id=?", (self._draft_id(chapter["id"]),)
        ).fetchone()
        if stored:
            return stored[0]
        target = (chapter.get("review") or {}).get("targetWords", fallback)
        return target if type(target) is int and target >= 0 else 0

    def _require_review(self, chapter):
        self._require_generation_idle(chapter["novel_id"], chapter["number"])
        if not self._passed(chapter):
            raise ValueError("chapter_cannot_be_approved")
        version = self.get_novel(chapter["novel_id"])["story_bible_version"]
        if chapter["review"].get("bibleVersion") != version:
            raise ValueError("chapter_review_outdated")
        return version

    def _approved(self, chapter):
        return bool(self.db.execute(
            "SELECT 1 FROM chapter_approvals WHERE chapter_id=? AND draft_id=? AND bible_version=?",
            (chapter["id"], self._draft_id(chapter["id"]), chapter["review"].get("bibleVersion")),
        ).fetchone())

    def _require_approval(self, chapter):
        self._require_review(chapter)
        if chapter["status"] not in ("DRAFT_READY", "EXPORTED") or not self._approved(chapter):
            raise ValueError("chapter_not_ready_for_export")

    def approve_chapter(self, cid, expected_updated_at=None):
        with self.tx():
            current = self._editable_snapshot(cid, expected_updated_at)
            if not self._passed(current) or current["status"] not in ("WAITING_APPROVAL", "DRAFT_READY", "EXPORTED"):
                raise ValueError("chapter_cannot_be_approved")
            version = self._require_review(current)
            if current["status"] == "WAITING_APPROVAL" or not self._approved(current):
                self.db.execute("INSERT OR REPLACE INTO chapter_approvals VALUES (?,?,?,?)",
                                (cid, self._draft_id(cid), version, now()))
                self.db.execute(
                    "UPDATE chapters SET status='DRAFT_READY',updated_at=? WHERE id=?", (now(), cid)
                )
                self.db.execute("INSERT INTO audit_log VALUES (?,?,?,?,?)", (
                    str(uuid.uuid4()), current["novel_id"], "chapter_approved",
                    dumps({"chapter": current["number"], "draft": self._draft_id(cid)}), now(),
                ))
            return self.chapter_by_id(cid)

    def record_review(self, cid, result, *, expected_updated_at=None, expected_bible_version=None):
        with self.tx():
            current = self._editable_snapshot(cid, expected_updated_at)
            self._require_generation_idle(current["novel_id"], current["number"])
            if expected_bible_version is not None:
                if self.get_novel(current["novel_id"])["story_bible_version"] != expected_bible_version:
                    raise ValueError("story_bible_changed_since_load")
            passed = result.get("passed") is True and not result.get("blockingIssues")
            status = "WAITING_APPROVAL" if passed else "FAILED"
            if (passed and current["status"] in ("EXPORTED", "DRAFT_READY")
                    and result.get("bibleVersion") == current["review"].get("bibleVersion")
                    and self._approved(current)):
                status = current["status"]
            else:
                self.db.execute("DELETE FROM chapter_approvals WHERE chapter_id=?", (cid,))
            draft_id = self._draft_id(cid)
            if draft_id != "legacy":
                self.db.execute("INSERT INTO review_results VALUES (?,?,?,?)",
                                (str(uuid.uuid4()), draft_id, dumps(result), now()))
            self.db.execute(
                "UPDATE chapters SET review=?,status=?,updated_at=? WHERE id=?",
                (dumps(result), status, now(), cid),
            )

    @contextmanager
    def repair_attempt(self, chapter, version, model, seconds):
        """Reserve one paid action before sending. Never keep a write lock across I/O."""
        cid, nid = chapter["id"], chapter["novel_id"]
        with self.tx():
            self._editable_snapshot(cid, chapter["updated_at"])
            if self.get_novel(nid)["story_bible_version"] != version:
                raise ValueError("story_bible_changed_since_load")
            self.db.execute(
                "UPDATE repair_usage SET application_status='unconfirmed' "
                "WHERE chapter_id=? AND application_status='pending' AND locked_until<=?", (cid, time.time())
            )
            if self.db.execute(
                "SELECT 1 FROM repair_usage WHERE chapter_id=? AND application_status='pending'", (cid,)
            ).fetchone():
                raise ValueError("chapter_busy")
            uid = self._append_usage({"id": None, "attempts": 1}, {
                "model": model, "stage": "foreshadowing", "prompt_version": "foreshadowing-v1",
                "request_status": "unknown", "repair": True, "usage_known": False,
            })
            self.db.execute("INSERT INTO repair_usage VALUES (?,?,?,'pending',?)",
                            (uid, nid, cid, time.time() + seconds))
        try:
            yield uid
        finally:
            with self.tx():
                self.db.execute(
                    "UPDATE repair_usage SET application_status='rejected' "
                    "WHERE usage_id=? AND application_status='pending'", (uid,)
                )

    def record_repair_response(self, uid, usage, error):
        """A reply is billable even when validation or the later state update fails."""
        self.update_reserved_usage(uid, usage, error)

    def reserve_response(self, job, context):
        """Commit before each send, checking ownership under the same writer lock."""
        with self.tx():
            self.check_claim(job)
            return self._append_usage(job, {
                **context, "request_status": "unknown", "usage_known": False,
            })

    def update_reserved_usage(self, uid, usage, error, *, pending=False):
        """Accept a late receipt by its own id without granting any draft write rights."""
        def count(name):
            value = usage.get(name)
            return value if type(value) is int and 0 <= value < 2**63 else None

        prompt, output = count("input_tokens"), count("output_tokens")
        known = bool(usage.get("usage_known", True)) and None not in (prompt, output)
        with self.tx():
            updated = self.db.execute(
                "UPDATE usage SET model=COALESCE(?,model),input_tokens=?,output_tokens=?,duration_ms=?,"
                "request_status=?,error=? WHERE id=? AND request_status='unknown'",
                (usage.get("model"), prompt or 0, output or 0, count("duration_ms") or 0,
                 "unknown" if pending else ("failed" if error else "succeeded"), error, uid),
            )
            if updated.rowcount:
                self.db.execute("UPDATE usage_context SET usage_known=? WHERE usage_id=?", (int(known), uid))

    def repair_foreshadowing_marker(
        self, cid, marker, review_result, expected_updated_at,
        expected_bible_version, new_bible=None, audit_detail=None, usage_id=None,
    ):
        """Clear one invalid resolved marker and optionally append a Bible version.

        The Story Bible version check, Bible insert, chapter metadata update and
        audit row share one transaction. This keeps the AI-assisted repair from
        leaving half of its changes behind if either record changes meanwhile.
        Chapter prose and draft history are deliberately untouched.
        """
        ts = now()
        with self.tx():
            chapter = self.chapter_by_id(cid)
            if chapter is None:
                raise ValueError("chapter_not_found")
            if chapter.get("updated_at") != expected_updated_at:
                raise ValueError("chapter_changed_since_load")
            if chapter.get("status") in TERMINAL:
                raise ValueError("chapter_is_terminal")
            if chapter.get("status") in ACTIVE:
                raise ValueError("chapter_busy")

            resolved = chapter.get("foreshadowing_resolved") or []
            remaining = [
                item for item in resolved
                if (item.get("key") if isinstance(item, dict) else item) != marker
            ]
            if len(remaining) == len(resolved):
                raise ValueError("foreshadowing_marker_not_found")

            novel_row = self.db.execute(
                "SELECT story_bible_version FROM novels WHERE id=?",
                (chapter["novel_id"],),
            ).fetchone()
            if novel_row is None:
                raise ValueError("novel_not_found")
            current_bible_version = int(novel_row["story_bible_version"])
            if current_bible_version != expected_bible_version:
                raise ValueError("story_bible_changed_since_load")

            if usage_id is not None:
                updated = self.db.execute(
                    "UPDATE repair_usage SET application_status='applied' WHERE usage_id=? AND chapter_id=? "
                    "AND application_status='pending' AND locked_until>?", (usage_id, cid, time.time())
                ).rowcount
                if not updated:
                    raise ValueError("chapter_changed_since_load")
            if new_bible is not None:
                next_version = current_bible_version + 1
                self.db.execute(
                    "INSERT INTO story_bibles VALUES (?,?,?,?)",
                    (chapter["novel_id"], next_version, dumps(new_bible), ts),
                )
                self._sync_bible(self.db, chapter["novel_id"], new_bible)
                self.db.execute(
                    "UPDATE novels SET story_bible_version=?,updated_at=? WHERE id=?",
                    (next_version, ts, chapter["novel_id"]),
                )
                self._prune_bible_versions(self.db, chapter["novel_id"])

            status = "WAITING_APPROVAL" if review_result.get("passed") else "FAILED"
            self.db.execute("DELETE FROM chapter_approvals WHERE chapter_id=?", (cid,))
            draft_id = self._draft_id(cid)
            if draft_id != "legacy":
                self.db.execute("INSERT INTO review_results VALUES (?,?,?,?)",
                                (str(uuid.uuid4()), draft_id, dumps(review_result), ts))
            self.db.execute(
                "UPDATE chapters SET foreshadowing_resolved=?,proposed_state=?,review=?,status=?,updated_at=? WHERE id=?",
                (dumps(remaining), dumps({**chapter["proposed_state"], "foreshadowingResolved": remaining}),
                 dumps(review_result), status, ts, cid),
            )
            detail = dict(audit_detail or {})
            detail.update({"chapter": chapter["number"], "issue": "foreshadowing_not_open"})
            self.db.execute(
                "INSERT INTO audit_log VALUES (?,?,?,?,?)",
                (str(uuid.uuid4()), chapter["novel_id"], "foreshadowing_repaired", dumps(detail), ts),
            )
        return self.chapter_by_id(cid)

    def set_status(self, nid, number, status):
        self.db.execute(
            "UPDATE chapters SET status=?,updated_at=? WHERE novel_id=? AND number=?",
            (status, now(), nid, number),
        )
        self.db.commit()

    def set_paused(self, nid, paused):
        self.db.execute(
            "UPDATE novels SET paused=?,updated_at=? WHERE id=?", (int(paused), now(), nid)
        )
        self.db.commit()

    def update_draft(self, cid, changes, expected_updated_at=None, *, rollback_version=None):
        with self.tx():
            ch = self.chapter_by_id(cid)
            if not ch:
                raise ValueError("chapter_not_found")
            if expected_updated_at is not None and ch["updated_at"] != expected_updated_at:
                raise ValueError("chapter_changed_since_load")
            # Terminal chapters are frozen. Publishing is the point of no return for
            # a chapter's body text (a cancelled chapter is likewise not resurrected
            # by an edit). Without this guard a plain PATCH silently rewrote already
            # published prose and demoted the chapter out of PUBLISHED_MANUALLY,
            # which also bypassed the manual-publish audit trail.
            if ch.get("status") in TERMINAL:
                raise ValueError("chapter_is_terminal")
            allowed = {k: changes[k] for k in ("title", "goal", "content", "summary", "hook") if k in changes}
            if not allowed:
                raise ValueError("no_editable_fields")
            # An acknowledged manual edit takes precedence over work in flight,
            # including retry timers. No later worker may adopt it as its own base.
            active_jobs = self.db.execute(
                "SELECT id FROM jobs WHERE novel_id=? AND chapter_number=? AND status IN ('PENDING','RUNNING')",
                (ch["novel_id"], ch["number"]),
            ).fetchall()
            for pending in active_jobs:
                self.db.execute(
                    "UPDATE jobs SET status='CANCELLED',error='manual_edit',locked_until=NULL,"
                    "next_attempt_at=NULL,updated_at=? WHERE id=?", (now(), pending["id"]),
                )
                self._interrupt_run(pending["id"], "manual_edit", now())
                self.db.execute("INSERT INTO audit_log VALUES (?,?,?,?,?)", (
                    str(uuid.uuid4()), ch["novel_id"], "generation_stopped_by_edit",
                    dumps({"chapter": ch["number"], "job": pending["id"]}), now(),
                ))
            sets = ", ".join(f"{k}=?" for k in allowed)
            values = list(allowed.values())
            version = int(
                self.db.execute(
                    "SELECT COALESCE(MAX(version),0) FROM chapter_drafts WHERE chapter_id=?",
                    (ch["id"],),
                ).fetchone()[0]
            ) + 1
            draft_id = str(uuid.uuid4())
            target = self.chapter_target(ch, None)
            has_target = "targetWords" in ch["review"] or self.db.execute(
                "SELECT 1 FROM draft_targets WHERE draft_id=?", (self._draft_id(cid),)
            ).fetchone()
            if rollback_version is not None:
                previous = self.db.execute(
                    "SELECT t.target_words FROM draft_targets t JOIN chapter_drafts d ON d.id=t.draft_id "
                    "WHERE d.chapter_id=? AND d.version=?", (cid, rollback_version),
                ).fetchone()
                if previous:
                    target, has_target = previous[0], True
                self.db.execute("INSERT INTO audit_log VALUES (?,?,?,?,?)", (
                    str(uuid.uuid4()), ch["novel_id"], "chapter_rollback",
                    dumps({"chapter": ch["number"], "version": rollback_version}), now(),
                ))
            if has_target:
                self.db.execute("INSERT INTO draft_targets VALUES (?,?)", (draft_id, target))
            self.db.execute("DELETE FROM chapter_approvals WHERE chapter_id=?", (cid,))
            self.db.execute(
                "INSERT INTO chapter_drafts VALUES (?,?,?,?,?,?,?)",
                (draft_id, ch["id"], version, dumps({**ch, **allowed}), "", dumps(ch["proposed_state"]), now()),
            )
            self.db.execute(
                f"UPDATE chapters SET {sets},status='REVIEWING',review='{{}}',updated_at=? WHERE id=?",
                (*values, now(), cid),
            )
        return self.chapter_by_id(cid)

    def manual_publish(self, nid, number, record, *, chapter_id=None, expected_updated_at=None):
        conn = self.db
        with self.tx():
            current = self.chapter(nid, number)
            if chapter_id is not None and (not current or current["id"] != chapter_id):
                raise ValueError("chapter_identity_mismatch")
            if current and current["status"] == "PUBLISHED_MANUALLY":
                prior = current.get("publish_record") or {}
                # Only a request bound to the same author intent may replay a lost reply.
                fields = ("platform", "operator", "externalUrl", "notes", "publishedAt",
                          "expectedUpdatedAt", "novelId", "chapterNumber", "exportId")
                if ((record.get("expectedUpdatedAt") or record.get("exportId"))
                        and all(prior.get(key) == record.get(key) for key in fields)):
                    return
                raise ValueError("chapter_already_published")
            if not current or current["status"] != "EXPORTED":
                raise ValueError("chapter_must_be_exported_before_manual_publish")
            if expected_updated_at is not None and current["updated_at"] != expected_updated_at:
                raise ValueError("chapter_changed_since_load")
            if number != self.get_novel(nid)["current_chapter"] + 1:
                raise ValueError("confirm_previous_chapter_first")
            self._require_approval(current)
            receipt = self.current_receipt(current, record.get("exportId"))
            if not receipt:
                raise ValueError("export_missing_or_changed")
            record = {**record, "draftId": receipt["draft_id"], "exportId": receipt["id"],
                      "fileSha256": receipt["sha256"], "bibleVersion": current["review"]["bibleVersion"]}
            changed = conn.execute(
                "UPDATE chapters SET status=?,publish_record=?,published_at=?,updated_at=? "
                "WHERE novel_id=? AND number=? AND status='EXPORTED'",
                (ChapterStatus.PUBLISHED_MANUALLY, dumps(record), record.get("publishedAt", now()), now(), nid, number),
            ).rowcount
            if not changed:
                raise ValueError("chapter_must_be_exported_before_manual_publish")
            ch = self.chapter(nid, number)
            conn.execute(
                "INSERT INTO publish_records VALUES (?,?,?,?,?,?,?,?)",
                (str(uuid.uuid4()), ch["id"], record["platform"], record.get("externalUrl", ""),
                 record.get("publishedAt", now()), record["operator"], record.get("notes", ""), now()),
            )
            conn.execute(
                "INSERT INTO publish_jobs VALUES (?,?,?,?,?,?,?,?,?)",
                (str(uuid.uuid4()), ch["id"], "SUCCEEDED", f"{ch['id']}:{record['platform']}",
                 record["platform"], record.get("externalUrl", ""), " ", now(), now()),
            )
            novel = self.get_novel(nid)
            bible = dict(novel["story_bible"])
            proposed = ch.get("proposed_state", {})
            bible["currentChapter"] = number
            bible["currentPosition"] = proposed.get("currentPosition", bible.get("currentPosition", ""))
            for key in ("events", "eventsIntroduced"):
                for event in proposed.get(key, []):
                    for field in ("events", "timeline"):
                        if event not in bible.get(field, []):
                            bible.setdefault(field, []).append(event)
            for item in proposed.get("foreshadowingAdded", []):
                if isinstance(item, str):
                    item = {"key": item}
                if not isinstance(item, dict) or not item.get("key"):
                    continue
                known = {m.get("key") for m in bible.get("foreshadowing", []) if isinstance(m, dict)}
                if item["key"] not in known:
                    bible.setdefault("foreshadowing", []).append({**item, "status": "OPEN", "addedChapter": number})
            resolved = {x.get("key") if isinstance(x, dict) else x for x in proposed.get("foreshadowingResolved", [])}
            for item in bible.get("foreshadowing", []):
                if isinstance(item, dict) and item.get("key") in resolved:
                    item["status"] = "RESOLVED"
                    item["resolvedChapter"] = number
            version = int(
                conn.execute("SELECT MAX(version) FROM story_bibles WHERE novel_id=?", (nid,)).fetchone()[0]
            ) + 1
            conn.execute("INSERT INTO story_bibles VALUES (?,?,?,?)", (nid, version, dumps(bible), now()))
            self._sync_bible(conn, nid, bible)
            conn.execute("UPDATE novels SET story_bible_version=? WHERE id=?", (version, nid))
            conn.execute("UPDATE novels SET current_chapter=MAX(current_chapter,?),updated_at=? WHERE id=?", (number, now(), nid))
            self._prune_bible_versions(conn, nid)
        self.record_audit(nid, "chapter_published", {
            "chapter": number,
            "platform": str(record.get("platform", "")),
            "operator": str(record.get("operator", "")),
        })

    # -- generation persistence ----------------------------------------------

    def save_generation(self, job, output, raw, review, usage, proposed):
        ts = now()
        status = ChapterStatus.WAITING_APPROVAL if review["passed"] else ChapterStatus.FAILED
        blocking_issues = review.get("blockingIssues", [])
        job_error = dumps(blocking_issues) if blocking_issues else ""
        conn = self.db
        with self.tx():
            self.check_claim(job)
            c = self.chapter(job["novel_id"], job["chapter_number"])
            if not c or c["status"] in TERMINAL:
                raise ValueError("chapter_is_terminal")
            if c["status"] not in ACTIVE:
                raise ValueError("chapter_busy")
            if job.get("_bible_version") is not None:
                if self.get_novel(job["novel_id"])["story_bible_version"] != job["_bible_version"]:
                    raise ValueError("story_bible_changed_since_load")
            if job.get("_draft") is not None and self._draft_id(c["id"]) != job["_draft"]:
                raise ValueError("chapter_changed_since_load")
            version = int(
                conn.execute(
                    "SELECT COALESCE(MAX(version),0) FROM chapter_drafts WHERE chapter_id=?",
                    (c["id"],),
                ).fetchone()[0]
            ) + 1
            draft_id = str(uuid.uuid4())
            conn.execute(
                "INSERT INTO chapter_drafts VALUES (?,?,?,?,?,?,?)",
                (draft_id, c["id"], version, dumps(output), raw, dumps(proposed), ts),
            )
            conn.execute("DELETE FROM chapter_approvals WHERE chapter_id=?", (c["id"],))
            conn.execute("INSERT INTO draft_targets VALUES (?,?)", (draft_id, review.get("targetWords", 0)))
            conn.execute(
                "INSERT INTO review_results VALUES (?,?,?,?)",
                (str(uuid.uuid4()), draft_id, dumps(review), ts),
            )
            conn.execute(
                "UPDATE chapters SET status=?,title=?,goal=?,beats=?,content=?,summary=?,"
                "characters=?,events=?,foreshadowing_added=?,foreshadowing_resolved=?,"
                "state_changes=?,hook=?,raw_response=?,review=?,proposed_state=?,model=?,"
                "generated_at=?,updated_at=? WHERE id=?",
                (status, output.get("title", ""), output.get("chapterGoal", ""),
                 dumps(output.get("beats", [])), output.get("content", ""),
                 output.get("summary", output.get("chapterGoal", "")),
                 dumps(output.get("charactersUsed", [])), dumps(output.get("eventsIntroduced", [])),
                 dumps(output.get("foreshadowingAdded", [])), dumps(output.get("foreshadowingResolved", [])),
                 dumps(output.get("stateChanges", [])), output.get("nextChapterHook", ""),
                 raw, dumps(review), dumps(proposed), usage.get("model", ""), ts, ts, c["id"]),
            )
            conn.execute(
                "UPDATE jobs SET status=?,error=?,locked_until=NULL,updated_at=? WHERE id=?",
                ("SUCCEEDED" if review["passed"] else "FAILED",
                 job_error, ts, job["id"]),
            )
            if not usage.get("_recorded"):
                self._append_usage(job, usage)

    def _append_usage(self, job, usage):
        usage_id = str(uuid.uuid4())
        self.db.execute(
            "INSERT INTO usage VALUES (?,?,?,?,?,?,?,?,?,?)",
            (usage_id, job["id"], usage.get("model"), usage.get("prompt_version"),
             usage.get("input_tokens", 0), usage.get("output_tokens", 0),
             usage.get("duration_ms", 0), usage.get("request_status"), usage.get("error", ""), now()),
        )

        self.db.execute(
            "INSERT INTO usage_context VALUES (?,?,?,?,?)",
            (usage_id, usage.get("stage", "chapter"), int(usage.get("repair", False)),
             int(usage.get("usage_known", False)), job["attempts"]),
        )

        return usage_id

    def record_response(self, job, usage):
        # A late response still consumed provider resources. It cannot commit a draft.
        with self.tx():
            self._append_usage(job, usage)

    def record_usage(self, job, model, prompt_version, status, error=""):
        with self.tx():
            self.db.execute(
                "INSERT INTO usage VALUES (?,?,?,?,?,?,?,?,?,?)",
                (str(uuid.uuid4()), job["id"], model, prompt_version, 0, 0, 0, status, error, now()),
            )

    # -- usage ---------------------------------------------------------------

    def usage(self, nid):
        return [
            dict(x)
            for x in self.db.execute(
                "SELECT u.*,c.stage,c.repair,c.usage_known,c.attempt,r.chapter_id,r.application_status "
                "FROM usage u LEFT JOIN jobs j ON j.id=u.job_id "
                "LEFT JOIN usage_context c ON u.id=c.usage_id "
                "LEFT JOIN repair_usage r ON u.id=r.usage_id "
                "WHERE j.novel_id=? OR r.novel_id=? ORDER BY u.created_at DESC, u.rowid DESC",
                (nid, nid),
            )
        ]

    # -- export --------------------------------------------------------------

    def _draft_id(self, cid):
        row = self.db.execute(
            "SELECT id FROM chapter_drafts WHERE chapter_id=? ORDER BY version DESC LIMIT 1", (cid,)
        ).fetchone()
        return row[0] if row else "legacy"

    def _export_key(self, chapter, fmt):
        novel = self.get_novel(chapter["novel_id"])
        material = [novel["title"], novel.get("volume", ""), chapter["number"],
                    chapter["title"], chapter["content"], chapter["summary"], chapter.get("goal"), chapter.get("hook")]
        digest = hashlib.sha256(dumps(material).encode("utf8")).hexdigest()
        return f"v2:{chapter['id']}:{self._draft_id(chapter['id'])}:{fmt}:{digest}"

    def export_job(self, chapter, fmt):
        key = self._export_key(chapter, fmt)
        row = self.db.execute("SELECT * FROM export_jobs WHERE idempotency_key=?", (key,)).fetchone()
        return dict(row) if row else None

    def export_receipt(self, jid):
        row = self.db.execute(
            "SELECT j.*,i.sha256,i.size,i.draft_id FROM export_jobs j JOIN export_integrity i "
            "ON i.job_id=j.id WHERE j.id=? AND j.status='SUCCEEDED'", (jid,)
        ).fetchone()
        return dict(row) if row else None

    def current_receipt(self, chapter, requested_id=None):
        rows = self.db.execute(
            "SELECT j.id FROM export_jobs j JOIN export_integrity i ON i.job_id=j.id "
            "WHERE j.chapter_id=? AND j.status='SUCCEEDED' AND i.draft_id=? ORDER BY j.updated_at DESC",
            (chapter["id"], self._draft_id(chapter["id"])),
        )
        for row in rows:
            if requested_id is not None and requested_id != row[0]:
                continue
            receipt = self.export_receipt(row[0])
            if receipt and receipt["idempotency_key"] == self._export_key(chapter, receipt["format"]):
                return receipt
        return None

    def record_book_file(self, jid, nid, fmt, path):
        with Path(path).open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        self.db.execute("INSERT INTO book_files VALUES (?,?,?,?,?,?,?)",
                        (jid, nid, fmt, str(path), digest, Path(path).stat().st_size, now()))

    def book_receipt(self, jid):
        row = self.db.execute("SELECT * FROM book_files WHERE id=?", (jid,)).fetchone()
        return dict(row) if row else None

    def create_export_job(self, chapter, fmt, *, replace=None, lease_seconds=900):
        with self.tx():
            current = self._editable_snapshot(chapter["id"], chapter["updated_at"])
            self._require_approval(current)
            existing = self.export_job(current, fmt)
            if replace is not None:
                if (not existing or (existing["id"], existing["updated_at"], existing["status"]) !=
                        (replace["id"], replace["updated_at"], replace["status"])):
                    raise ValueError("chapter_changed_since_load")
                if existing["status"] == "PENDING":
                    deadline = datetime.fromisoformat(existing["updated_at"]) + timedelta(seconds=lease_seconds)
                    if deadline > datetime.now(timezone.utc):
                        raise ValueError("chapter_busy")
                # Keep receipts and files for inspection, but never reuse their path
                # or let an old writer finish after a replacement was authorized.
                self.db.execute(
                    "UPDATE export_jobs SET status='SUPERSEDED',idempotency_key='retired:'||id,updated_at=? "
                    "WHERE id=?", (now(), existing["id"])
                )
            elif existing:
                return existing, False
            ts, jid = now(), str(uuid.uuid4())
            self.db.execute(
                "INSERT INTO export_jobs VALUES (?,?,?,?,?,?,?,?,?)",
                (jid, current["id"], fmt, "PENDING", self._export_key(current, fmt), "", "", ts, ts),
            )
            return dict(self.db.execute("SELECT * FROM export_jobs WHERE id=?", (jid,)).fetchone()), True

    def complete_export_job(self, job, path, *, expected_updated_at=None):
        with Path(path).open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
            size = Path(path).stat().st_size
        with self.tx():
            current = self._editable_snapshot(job["chapter_id"], expected_updated_at)
            self._require_approval(current)
            if job["idempotency_key"] != self._export_key(current, job["format"]):
                raise ValueError("chapter_changed_since_load")
            ts = now()
            changed = self.db.execute(
                "UPDATE export_jobs SET status='SUCCEEDED',path=?,error='',updated_at=? WHERE id=? "
                "AND status='PENDING' AND idempotency_key=?",
                (str(path), ts, job["id"], job["idempotency_key"]),
            ).rowcount
            if changed != 1:
                raise ValueError("chapter_changed_since_load")
            self.db.execute("INSERT INTO export_integrity VALUES (?,?,?,?)",
                            (job["id"], digest, size, self._draft_id(current["id"])))
            self.db.execute(
                "UPDATE chapters SET status='EXPORTED',exported_at=?,updated_at=? WHERE id=?",
                (ts, ts, current["id"]),
            )
            self.db.execute("INSERT INTO audit_log VALUES (?,?,?,?,?)", (
                str(uuid.uuid4()), current["novel_id"], "chapter_exported",
                dumps({"chapter": current["number"], "job": job["id"]}), ts,
            ))

    def fail_export_job(self, job, error):
        """Record a failed export so operators can see why no file was written.

        Without this the row stayed ``PENDING`` forever after an I/O error and the
        idempotency check would keep reporting a job that never produced a file.
        A retry reserves a separate identity so a late writer cannot win.
        """
        with self.tx():
            self.db.execute(
                "UPDATE export_jobs SET status='FAILED',error=?,updated_at=? WHERE id=? AND status='PENDING'",
                (str(error)[:500], now(), job["id"]),
            )

    # -- observability -------------------------------------------------------

    def record_audit(self, novel_id, action, detail=None):
        """Append one immutable, best-effort audit event.

        The trail exists for operator accountability (who/what/when changed a
        novel). A failed audit write must never fail the primary mutation, so
        sqlite errors here are swallowed.
        """
        try:
            with self.tx():
                self.db.execute(
                    "INSERT INTO audit_log VALUES (?,?,?,?,?)",
                    (str(uuid.uuid4()), novel_id, action, dumps(detail or {}), now()),
                )
        except sqlite3.Error:
            pass

    def audit_trail(self, limit=200, action=None, novel_id=None):
        limit = max(1, min(int(limit), 1000))
        sql = "SELECT * FROM audit_log WHERE 1=1"
        args = []
        if action:
            sql += " AND action=?"
            args.append(action)
        if novel_id:
            sql += " AND novel_id=?"
            args.append(novel_id)
        sql += " ORDER BY created_at DESC LIMIT ?"
        args.append(limit)
        rows = self.db.execute(sql, args).fetchall()
        return [dict(x) for x in rows]

    def usage_series(self, days=7):
        """Per-day usage counts for the last ``days`` days (zero-filled)."""
        days = max(1, min(int(days), 90))
        today = datetime.now(timezone.utc).date()
        start = (today - timedelta(days=days - 1)).isoformat()
        rows = self.db.execute(
            "SELECT substr(created_at,1,10) AS day, COUNT(*) AS requests, "
            "SUM(CASE WHEN request_status='succeeded' THEN 1 ELSE 0 END) AS succeeded, "
            "SUM(CASE WHEN request_status='unknown' THEN 1 ELSE 0 END) AS uncertain, "
            "COALESCE(SUM(input_tokens),0) AS input_tokens, "
            "COALESCE(SUM(output_tokens),0) AS output_tokens, "
            "COALESCE(SUM(duration_ms),0) AS duration_ms "
            ",SUM(CASE WHEN c.usage_known=1 THEN 0 ELSE 1 END) AS unknown_requests "
            "FROM usage u LEFT JOIN usage_context c ON c.usage_id=u.id "
            "WHERE created_at >= ? GROUP BY day ORDER BY day",
            (start,),
        ).fetchall()
        by_day = {r["day"]: r for r in rows}
        series = []
        for offset in range(days):
            day = (today - timedelta(days=days - 1 - offset)).isoformat()
            row = by_day.get(day)
            requests = int(row["requests"]) if row else 0
            succeeded = int(row["succeeded"] or 0) if row else 0
            series.append({
                "date": day,
                "unknown_requests": int(row["unknown_requests"] or 0) if row else 0,
                "requests": requests,
                "succeeded": succeeded,
                "failed": requests - succeeded - int(row["uncertain"] if row else 0),
                **({"unconfirmed": int(row["uncertain"])} if row and row["uncertain"] else {}),
                "input_tokens": int(row["input_tokens"] or 0) if row else 0,
                "output_tokens": int(row["output_tokens"] or 0) if row else 0,
                "duration_ms": int(row["duration_ms"] or 0) if row else 0,
            })
        return series

    def metrics(self):
        """Snapshot aggregate counters for ops dashboards (read-only)."""
        conn = self.db

        def scalar(sql, args=()):
            row = conn.execute(sql, args).fetchone()
            return int(row[0] or 0) if row else 0

        def grouped(sql, args=()):
            return {r[0]: int(r[1] or 0) for r in conn.execute(sql, args).fetchall()}

        by_model = {}
        for r in conn.execute(
            "SELECT model, COUNT(*) AS c, "
            "SUM(CASE WHEN request_status='succeeded' THEN 1 ELSE 0 END) AS s, "
            "SUM(CASE WHEN request_status='unknown' THEN 1 ELSE 0 END) AS uncertain, "
            "COALESCE(SUM(input_tokens),0) AS it, COALESCE(SUM(output_tokens),0) AS ot "
            "FROM usage GROUP BY model"
        ).fetchall():
            by_model[r["model"] or "unknown"] = {
                "requests": int(r["c"] or 0),
                "succeeded": int(r["s"] or 0),
                "failed": int(r["c"] or 0) - int(r["s"] or 0) - int(r["uncertain"] or 0),
                **({"unconfirmed": int(r["uncertain"])} if r["uncertain"] else {}),
                "input_tokens": int(r["it"] or 0),
                "output_tokens": int(r["ot"] or 0),
            }
        usage_unconfirmed = scalar("SELECT COUNT(*) FROM usage WHERE request_status='unknown'")
        usage_total = scalar("SELECT COUNT(*) FROM usage")
        usage_succeeded = scalar("SELECT COUNT(*) FROM usage WHERE request_status='succeeded'")
        return {
            "generatedAt": now(),
            "novels": {
                "total": scalar("SELECT COUNT(*) FROM novels"),
                "paused": scalar("SELECT COUNT(*) FROM novels WHERE paused=1"),
            },
            "chapters": {
                "total": scalar("SELECT COUNT(*) FROM chapters"),
                "byStatus": grouped("SELECT status, COUNT(*) FROM chapters GROUP BY status"),
            },
            "jobs": {
                "byStatus": grouped("SELECT status, COUNT(*) FROM jobs GROUP BY status"),
            },
            "usage": {
                "requests": {"total": usage_total, "succeeded": usage_succeeded,
                             "failed": usage_total - usage_succeeded - usage_unconfirmed,
                             **({"unconfirmed": usage_unconfirmed} if usage_unconfirmed else {})},
                "inputTokens": scalar("SELECT COALESCE(SUM(input_tokens),0) FROM usage"),
                "outputTokens": scalar("SELECT COALESCE(SUM(output_tokens),0) FROM usage"),
                "byModel": by_model,
            },
            "exports": {
                "total": scalar("SELECT COUNT(*) FROM export_jobs"),
                "succeeded": scalar("SELECT COUNT(*) FROM export_jobs WHERE status='SUCCEEDED'"),
                "byFormat": grouped("SELECT format, COUNT(*) FROM export_jobs GROUP BY format"),
            },
            "publishes": {
                "total": scalar("SELECT COUNT(*) FROM publish_records"),
                "byPlatform": grouped("SELECT platform, COUNT(*) FROM publish_records GROUP BY platform"),
            },
            "storyBibleVersions": scalar("SELECT COUNT(*) FROM story_bibles"),
            "auditEvents": scalar("SELECT COUNT(*) FROM audit_log"),
        }
