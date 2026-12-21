"""The indexed view of a book must describe the current accepted revision."""
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from novel_agent.store import Store


class BibleProjectionTests(unittest.TestCase):
    tables = ("characters", "world_rules", "timeline_events", "foreshadowing")

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = Store(Path(temp.name) / "synthetic.sqlite3")
        self.addCleanup(self.store.close)
        self.original = {
            "characters": [{"name": "rain"}, {"name": "pine"}],
            "worldRules": ["day", "night"],
            "timeline": [{"id": "dawn"}, {"id": "noon"}],
            "foreshadowing": [{"key": "river"}, {"key": "branch"}],
        }
        self.book = self.store.create_novel("First", self.original)["id"]
        self.other = self.store.create_novel("Second", self.original)["id"]

    def view(self, book):
        return {
            table: {
                row["key"]: json.loads(row["data"]) for row in self.store.db.execute(
                    f"SELECT key,data FROM {table} WHERE novel_id=?", (book,)
                )
            }
            for table in self.tables
        }

    def test_removed_entries_are_absent_only_in_the_new_projection(self):
        before = self.view(self.other)
        replacement = {
            "characters": [{"name": "pine", "role": "guide"}],
            "worldRules": ["night"],
            "timeline": [{"id": "dawn"}],
            "foreshadowing": [],
        }
        self.assertEqual(self.store.update_bible(self.book, replacement, 1), 2)
        self.assertEqual(self.view(self.book), {
            "characters": {"pine": {"name": "pine", "role": "guide"}},
            "world_rules": {"0": {"value": "night"}},
            "timeline_events": {"dawn": {"id": "dawn"}},
            "foreshadowing": {},
        })
        self.assertEqual(self.view(self.other), before)
        old = self.store.db.execute(
            "SELECT content FROM story_bibles WHERE novel_id=? AND version=1", (self.book,)
        ).fetchone()[0]
        self.assertEqual(json.loads(old), self.original)
        self.assertEqual(self.store.get_novel(self.book)["story_bible"], replacement)

    def test_omitted_collections_do_not_leave_a_previous_version_visible(self):
        self.store.update_bible(self.book, {"mainline": "new"}, 1)
        self.assertTrue(all(not contents for contents in self.view(self.book).values()))
        with self.assertRaisesRegex(ValueError, "changed_since_load"):
            self.store.update_bible(self.book, self.original, 1)
        self.assertTrue(all(not contents for contents in self.view(self.book).values()))

    def test_legacy_sparse_writes_keep_omissions_but_honor_explicit_removals(self):
        initial = self.view(self.book)
        self.store.update_bible(self.book, {"mainline": "changed"})
        self.assertEqual(self.view(self.book), initial)
        self.assertEqual(self.store.get_novel(self.book)["story_bible"], {"mainline": "changed"})
        self.store.update_bible(self.book, {"characters": [], "timeline": [{"id": "noon"}]})
        expected = {**initial, "characters": {}, "timeline_events": {"noon": {"id": "noon"}}}
        self.assertEqual(self.view(self.book), expected)
        self.assertEqual(self.view(self.other), initial)
        self.store.update_bible(self.book, {"mainline": "full"}, 3)
        self.assertTrue(all(not contents for contents in self.view(self.book).values()))

    def test_projection_and_current_version_roll_back_together(self):
        before = self.view(self.book)
        self.store.db.execute(
            "CREATE TEMP TRIGGER stop_projection BEFORE INSERT ON timeline_events "
            "BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END"
        )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "fixture interruption"):
            self.store.update_bible(self.book, {"timeline": [{"id": "late"}]}, 1)
        self.assertEqual(self.store.get_novel(self.book)["story_bible_version"], 1)
        self.assertEqual(self.store.get_novel(self.book)["story_bible"], self.original)
        self.assertEqual(self.view(self.book), before)
        self.assertEqual(self.view(self.other), before)
        self.assertEqual(self.store.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
