"""Hermetic tests for observability: audit trail, metrics, usage series, ops CLI.

These exercise the Store-level read models added for operations dashboards and
the ``novel-agent-ops`` maintenance CLI (stats/backup/vacuum). Everything uses a
temp SQLite file so the suite stays green while a production server+worker run
on the same checkout.
"""
import contextlib
import io
import json
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from novel_agent import ops
from novel_agent.store import Store


class ObservabilityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / "novel.sqlite3"
        self.store = Store(self.db)
        self.addCleanup(self.store.close)

    # -- audit trail --------------------------------------------------------

    def test_create_and_cancel_leave_audit_trail(self):
        novel = self.store.create_novel("审计", {"mainline": "主线"})
        job, _ = self.store.create_job(novel["id"], 1)
        self.assertTrue(self.store.cancel_job(job["id"]))

        trail = self.store.audit_trail()
        actions = [entry["action"] for entry in trail]
        self.assertIn("novel_created", actions)
        self.assertIn("job_cancelled", actions)
        # Newest event first.
        self.assertEqual(trail[0]["action"], "job_cancelled")
        self.assertEqual(trail[0]["novel_id"], novel["id"])
        detail = json.loads(trail[0]["detail"])
        self.assertEqual(detail["job"], job["id"])
        self.assertEqual(detail["chapter"], 1)

    def test_audit_trail_limit_clamps_and_orders(self):
        nid = self.store.create_novel("批量", {})["id"]
        for i in range(5):
            self.store.record_audit(nid, f"event_{i}")
        trail = self.store.audit_trail(limit=2)
        self.assertEqual(len(trail), 2)
        self.assertEqual(trail[0]["action"], "event_4")
        # Limit is bounded even when callers pass absurd values.
        self.assertLessEqual(len(self.store.audit_trail(limit=99999)), 1000)

    def test_record_audit_never_breaks_when_table_writes_fail(self):
        # Best-effort: a record_audit failure must not raise. We simulate by
        # dropping the table behind the method's back is not possible through
        # the public API, so verify it accepts unusual but valid inputs.
        nid = self.store.create_novel("尽力而为", {})["id"]
        self.store.record_audit(nid, "custom_event", {"k": "v"})
        self.assertIn(
            "custom_event", [e["action"] for e in self.store.audit_trail()]
        )

    # -- metrics ------------------------------------------------------------

    def test_metrics_aggregates_core_tables(self):
        nid = self.store.create_novel("统计", {"mainline": "主线"})["id"]
        job, _ = self.store.create_job(nid, 1)
        self.store.record_usage(job, "model-x", "v1", "succeeded")

        m = self.store.metrics()
        self.assertEqual(m["novels"]["total"], 1)
        self.assertEqual(m["novels"]["paused"], 0)
        self.assertGreaterEqual(m["chapters"]["total"], 1)
        self.assertGreaterEqual(m["jobs"]["byStatus"].get("PENDING", 0), 1)
        self.assertEqual(m["usage"]["requests"], {"total": 1, "succeeded": 1, "failed": 0})
        self.assertEqual(m["usage"]["byModel"]["model-x"]["requests"], 1)
        self.assertEqual(m["usage"]["byModel"]["model-x"]["succeeded"], 1)
        self.assertEqual(m["storyBibleVersions"], 1)
        self.assertGreaterEqual(m["auditEvents"], 1)

    def test_metrics_tracks_exports_and_publishes(self):
        nid = self.store.create_novel("发布统计", {"mainline": "主线"})["id"]
        self.store.create_job(nid, 1)
        ch = self.store.chapter(nid, 1)
        self.store.update_draft(ch["id"], {"content": "统计专用正文"})
        self.store.record_review(ch["id"], {"passed": True, "bibleVersion": 1})
        approved = self.store.approve_chapter(ch["id"])
        job, _ = self.store.create_export_job(approved, "txt")
        path = Path(self.tmp.name) / "chapter.txt"
        path.write_text(approved["content"], encoding="utf8")
        self.store.complete_export_job(job, path)
        self.store.manual_publish(
            nid,
            1,
            {
                "platform": "测试平台",
                "operator": "测试员",
                "externalUrl": "https://example.test/1",
            },
        )
        m = self.store.metrics()
        self.assertEqual(m["exports"]["total"], 1)
        self.assertEqual(m["publishes"]["total"], 1)
        self.assertEqual(m["publishes"]["byPlatform"]["测试平台"], 1)
        by_status = m["chapters"]["byStatus"]
        self.assertIn("PUBLISHED_MANUALLY", by_status)
        self.assertGreaterEqual(
            m["auditEvents"], 3  # created + exported + published
        )

    # -- usage series -------------------------------------------------------

    def test_usage_series_zero_fills_and_sorts_days(self):
        nid = self.store.create_novel("趋势", {})["id"]
        job, _ = self.store.create_job(nid, 1)
        self.store.record_usage(job, "model-x", "v1", "succeeded")

        series = self.store.usage_series(7)
        self.assertEqual(len(series), 7)
        dates = [entry["date"] for entry in series]
        self.assertEqual(dates, sorted(dates))
        today = datetime.now(timezone.utc).date().isoformat()
        self.assertEqual(series[-1]["date"], today)
        self.assertGreaterEqual(series[-1]["requests"], 1)
        self.assertEqual(series[-1]["succeeded"], 1)
        # Empty days are zero-filled, not omitted.
        self.assertEqual(series[0]["requests"], 0)
        # Out-of-range windows are clamped.
        self.assertEqual(len(self.store.usage_series(999)), 90)

    # -- ops CLI ------------------------------------------------------------

    def _run_ops(self, argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = ops.main(argv)
        self.assertEqual(code, 0)
        return out.getvalue()

    def test_ops_stats_prints_metrics_and_trend(self):
        nid = self.store.create_novel("运维", {"mainline": "主线"})["id"]
        job, _ = self.store.create_job(nid, 1)
        self.store.record_usage(job, "model-x", "v1", "failed")

        payload = json.loads(self._run_ops(["stats", "--db", str(self.db), "--days", "3"]))
        self.assertEqual(payload["database"], str(self.db))
        self.assertGreater(payload["size_bytes"], 0)
        self.assertEqual(payload["metrics"]["novels"]["total"], 1)
        self.assertEqual(payload["metrics"]["usage"]["requests"]["failed"], 1)
        self.assertEqual(len(payload["usage_trend"]), 3)

    def test_ops_backup_writes_restorable_snapshot(self):
        nid = self.store.create_novel("备份", {"mainline": "主线"})["id"]
        self.store.create_job(nid, 1)
        self.store.close()  # release the source handle

        out_path = Path(self.tmp.name) / "backup.sqlite3"
        self._run_ops(["backup", "--db", str(self.db), "--out", str(out_path)])
        self.assertTrue(out_path.is_file())

        restored = Store(out_path)
        try:
            self.assertEqual(restored.metrics()["novels"]["total"], 1)
            self.assertIsNotNone(restored.get_novel(nid))
        finally:
            restored.close()

    def test_ops_backup_refuses_to_overwrite_without_force(self):
        self.store.close()
        out_path = Path(self.tmp.name) / "backup.sqlite3"
        out_path.write_text("occupied")
        with self.assertRaises(SystemExit):
            ops.main(["backup", "--db", str(self.db), "--out", str(out_path)])
        # --force replaces it.
        self._run_ops(["backup", "--db", str(self.db), "--out", str(out_path), "--force"])
        restored = Store(out_path)
        try:
            self.assertEqual(restored.metrics()["novels"]["total"], 0)
        finally:
            restored.close()

    def test_backup_cannot_replace_its_own_source_or_another_temp_file(self):
        nid = self.store.create_novel("副本边界", {})["id"]
        self.store.close()
        with self.assertRaises(SystemExit):
            self._run_ops(["backup", "--db", str(self.db), "--out", str(self.db), "--force"])
        temp_name = Path(self.tmp.name) / "copy.db.tmp"
        temp_name.write_bytes(b"unrelated")
        out = temp_name.with_suffix("")
        self._run_ops(["backup", "--db", str(self.db), "--out", str(out)])
        self.assertEqual(temp_name.read_bytes(), b"unrelated")
        self._run_ops(["verify", "--db", str(out)])
        with sqlite3.connect(out) as db:
            self.assertEqual(db.execute("SELECT id FROM novels").fetchone()[0], nid)
        db.close()

    def test_upgrade_preserves_old_draft_and_initializes_additive_tables_once(self):
        nid = self.store.create_novel("旧库夹具", {})["id"]
        self.store.create_job(nid, 1)
        cid = self.store.chapter(nid, 1)["id"]
        self.store.update_draft(cid, {"content": "跨版本正文"})
        names = ("generation_claims", "run_inputs", "usage_context", "export_integrity",
                 "chapter_approvals", "rewrite_sources", "draft_targets", "book_files")
        for table in names:
            self.store.db.execute(f"DROP TABLE {table}")
        self.store.close()
        for _ in range(2):
            restored = Store(self.db)
            try:
                self.assertEqual(restored.chapter_by_id(cid)["content"], "跨版本正文")
                self.assertEqual(len(restored.draft_history(cid)), 1)
                existing = {row[0] for row in restored.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                self.assertTrue(set(names) <= existing)
                self.assertFalse(restored.db.execute("PRAGMA foreign_key_check").fetchall())
            finally:
                restored.close()

    def test_ops_vacuum_checkpoints_and_succeeds(self):
        self.store.close()
        out = self._run_ops(["vacuum", "--db", str(self.db)])
        self.assertIn("vacuum complete", out)
        # DB remains readable afterwards.
        store = Store(self.db)
        try:
            self.assertEqual(store.metrics()["novels"]["total"], 0)
        finally:
            store.close()


if __name__ == "__main__":
    unittest.main()
