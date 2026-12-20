"""Offline recovery must preserve verified delivery files as well as author text."""

import contextlib
import io
import json
import sqlite3
import tempfile
import unittest
import uuid
import zipfile
from pathlib import Path

from novel_agent import ops
from novel_agent.store import Store


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.data = self.root / "source"
        self.db = self.data / "novel.sqlite3"
        self.archive = self.root / "archive.zip"
        # Keep a noncanonical spelling, as can also happen with Windows TEMP aliases.
        self.dest = self.data / ".." / "recovered"
        self.store = Store(self.db)
        self.addCleanup(self.store.close)
        sid = self.store.create_novel("离线演练", {"mainline": "合成内容"})["id"]
        self.sid = sid
        self.store.create_job(sid, 1)
        chapter = self.store.chapter(sid, 1)
        self.store.update_draft(chapter["id"], {"content": "测试正文"})
        self.store.record_review(chapter["id"], {"passed": True, "bibleVersion": 1})
        approved = self.store.approve_chapter(chapter["id"])
        job, _ = self.store.create_export_job(approved, "txt")
        self.jid = job["id"]
        self.cid = approved["id"]
        self.path = self.data / "exports" / "chapters" / self.jid / "正文.txt"
        self.path.parent.mkdir(parents=True)
        self.path.write_text(approved["content"], encoding="utf-8")
        self.store.complete_export_job(job, self.path)
        self.book_id = str(uuid.uuid4())
        self.book = self.data / "exports" / "books" / self.book_id / "合订本.md"
        self.book.parent.mkdir(parents=True)
        self.book.write_text("合订本", encoding="utf-8")
        self.store.record_book_file(self.book_id, sid, "md", self.book)
        self.store.db.execute("UPDATE jobs SET status='SUCCEEDED'")
        (self.path.parent / "private-note.txt").write_text("unrelated fixture", encoding="utf8")
        self.pack = ["pack", "--db", str(self.db), "--out", str(self.archive)]
        self.restore = ["restore", "--archive", str(self.archive), "--to", str(self.dest)]

    def invoke(self, argv):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            result = ops.main(argv)
        self.assertEqual(result, 0)
        return output.getvalue()

    def refused(self, argv):
        with self.assertRaises(SystemExit) as error:
            self.invoke(argv)
        self.assertIsInstance(error.exception.code, str)

    def test_repair_reservation_is_visible_and_cannot_be_transferred_while_live(self):
        chapter = self.store.chapter_by_id(self.cid)
        with self.store.repair_attempt(chapter, 1, "offline", 60) as uid:
            summary = self.store.metrics()["usage"]["requests"]
            self.assertEqual(summary, {"total": 1, "succeeded": 0, "failed": 0, "unconfirmed": 1})
            self.assertEqual(self.store.usage_series(1)[0]["failed"], 0)
            self.refused(self.pack)
            self.assertFalse(self.archive.exists())
            self.store.db.execute("UPDATE repair_usage SET locked_until=0 WHERE usage_id=?", (uid,))
            self.invoke(self.pack)
            self.invoke(self.restore)
            restored = Store(self.dest / "novel.sqlite3")
            try:
                entry, = restored.usage(self.sid)
                self.assertEqual(entry["application_status"], "unconfirmed")
                self.assertEqual(entry["usage_known"], 0)
            finally:
                restored.close()
            self.assertEqual(self.store.usage(self.sid)[0]["application_status"], "pending")
            self.store.record_repair_response(uid, {"input_tokens": 3, "output_tokens": 4}, "")
            self.store.record_repair_response(uid, {}, "late")
            row, = self.store.usage(self.sid)
            self.assertEqual((row["input_tokens"], row["output_tokens"], row["usage_known"]), (3, 4, 1))

    def test_restored_receipts_point_only_to_the_new_workspace(self):
        self.store.announce_worker("old-worker")
        self.invoke(self.pack)
        with zipfile.ZipFile(self.archive) as bundle:
            self.assertEqual(len(bundle.namelist()), 4)
            self.assertFalse(any("private-note" in p for p in bundle.namelist()))
        self.refused(self.pack)
        self.invoke(["verify-pack", "--archive", str(self.archive)])
        self.assertFalse(self.dest.exists())
        self.path.unlink()
        self.book.unlink()
        self.invoke(self.restore)
        restored = Store(self.dest / "novel.sqlite3")
        try:
            receipt = restored.current_receipt(restored.chapter_by_id(self.cid))
            self.assertEqual(receipt["id"], self.jid)
            root = self.dest.resolve(strict=True)
            self.assertEqual(root, (self.root / "recovered").resolve(strict=True))
            for row, kind, job_id, fmt, expected in (
                (receipt, "chapters", self.jid, "txt", "测试正文"),
                (restored.book_receipt(self.book_id), "books", self.book_id, "md", "合订本"),
            ):
                path = Path(row["path"])
                self.assertTrue(path.is_absolute())
                self.assertEqual(path.resolve(strict=True).relative_to(root),
                                 Path("exports") / kind / job_id / f"document.{fmt}")
                self.assertEqual(path.read_text("utf8"), expected)
                self.assertEqual(path.stat().st_size, row["size"])
            self.assertFalse(restored.worker_online())
            self.assertEqual(restored.chapter_by_id(self.cid)["status"], "EXPORTED")
        finally:
            restored.close()
        self.refused(self.restore)
        self.assertEqual(self.store.export_receipt(self.jid)["path"], str(self.path))

    def test_missing_or_changed_files_fail_closed(self):
        self.path.write_text("不同正文", encoding="utf8")
        self.refused(self.pack)
        self.assertFalse(self.archive.exists())
        self.path.unlink()
        self.refused(self.pack)
        self.assertFalse(self.archive.exists())

    def test_queue_must_be_drained_before_portable_backup(self):
        for state in ("PENDING", "RUNNING"):
            self.store.db.execute("UPDATE jobs SET status=?", (state,))
            self.refused(self.pack)
            self.assertFalse(self.archive.exists())
        self.assertEqual(self.store.db.execute("SELECT status FROM jobs").fetchone()[0], "RUNNING")

    def test_unverified_legacy_deliveries_are_not_silently_omitted(self):
        self.store.db.execute("DELETE FROM export_integrity")
        self.refused(self.pack)
        self.assertFalse(self.archive.exists())

    def test_corrupt_archive_does_not_publish_a_partial_restore(self):
        self.invoke(self.pack)
        with zipfile.ZipFile(self.archive) as bundle:
            original = {name: bundle.read(name) for name in bundle.namelist()}
        for issue in ("tampered", "missing", "additional", "invalid_db", "manifest"):
            entries = dict(original)
            key = next(n for n in entries if n.endswith(".txt"))
            if issue == "tampered":
                entries[key] = "其他稿件".encode("utf8")
            elif issue == "missing":
                del entries[key]
            elif issue == "additional":
                entries["other.txt"] = b"unexpected"
            elif issue == "invalid_db":
                entries["novel.sqlite3"] = b"bad data"
            elif issue == "manifest":
                entries["manifest.json"] = b"[]"
            with zipfile.ZipFile(self.archive, "w") as bundle:
                for name, data in entries.items():
                    bundle.writestr(name, data)
            self.refused(self.restore)
            self.assertFalse(self.dest.exists())

    def test_stats_does_not_migrate_or_backfill_an_existing_database(self):
        # This is a synthetic earlier schema with a missing optional presence table.
        self.store.db.execute("DROP TABLE worker_signals")
        self.store.close()
        before = self.db.read_bytes()
        result = json.loads(self.invoke(["stats", "--db", str(self.db)]))
        self.assertEqual(result["metrics"]["novels"]["total"], 1)
        self.assertEqual(before, self.db.read_bytes())
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            self.assertIsNone(db.execute(
                "SELECT 1 FROM sqlite_master WHERE name='worker_signals'"
            ).fetchone())
