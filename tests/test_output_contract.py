"""Model output must survive review, draft storage and manual registration."""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from novel_agent.config import Config
from novel_agent.deepseek import DeepSeekError, validate_chapter_output
from novel_agent.exporters import export_chapter
from novel_agent.service import NovelService
from novel_agent.store import Store


def chapter(number=1, **overrides):
    return {
        "chapterNumber": number, "title": "船票", "chapterGoal": "核对船班",
        "beats": [{"goal": "去码头找船主"}],
        "content": "林舟拿出一张旧船票。\n\n背面有半圈红印。" if number == 1 else "渡船离开了码头。\n\n他在船舷看见了那枚印章。",
        "summary": "林舟在船票上发现红印。",
        "charactersUsed": ["林舟", {"name": "船主"}],
        "eventsIntroduced": [{"key": "ticket", "detail": "找到船票"}, "日落时封港"],
        "stateChanges": [{"character": "林舟", "state": "持有船票"}, {"rule": "tides"}],
        "foreshadowingAdded": [{"key": "stamp", "description": "半圈红印"}, "letter"],
        "foreshadowingResolved": ["harbor", {"key": "route"}],
        "nextChapterHook": "红印来自哪一条船？", "warnings": [], **overrides,
    }


class Replies:
    def __init__(self, *items):
        self.items = iter(items)
        self.calls = 0

    def complete(self, *_):
        self.calls += 1
        return json.dumps(next(self.items), ensure_ascii=False), {
            "model": "fixture", "prompt_version": "fixture", "input_tokens": 4,
            "output_tokens": 9, "duration_ms": 1, "request_status": "succeeded",
        }

    async def stream(self, *args):
        text, usage = self.complete(*args)
        yield {"type": "delta", "text": text}
        yield {"type": "usage", "usage": usage}


class OutputContractTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = Store(self.root / "fixture.db")
        self.addCleanup(self.store.close)
        self.novel = self.store.create_novel("渡口", {
            "protagonist": {"name": "林舟"}, "worldRules": [{"key": "tides"}],
            "foreshadowing": [{"key": "harbor"}, {"key": "route"}],
            "styleRules": {"chapterLength": 0},
        })
        self.nid = self.novel["id"]

    def write(self, *items, number=1, streaming=False, stages=()):
        self.client = Replies(*items)
        self.job, _ = self.store.create_job(self.nid, number, config={"stages": list(stages)})
        service = NovelService(
            self.store, self.client, Config(data_dir=self.root, auto_export_txt=False),
            Path(__file__).parents[1], async_client=self.client,
        )
        return asyncio.run(service.process_stream(self.job)) if streaming else service.process(self.job)

    def register_first(self):
        draft = self.store.chapter(self.nid, 1)
        approved = self.store.approve_chapter(draft["id"])
        export, _ = self.store.create_export_job(approved, "txt")
        path = export_chapter(approved, self.novel, "txt", self.root / export["id"])
        self.store.complete_export_job(export, path)
        self.store.manual_publish(self.nid, 1, {"platform": "manual", "operator": "fixture"})
        return self.store.get_novel(self.nid)["story_bible"]

    def test_supported_string_and_object_forms_survive_registration(self):
        value = chapter()
        del value["summary"]
        self.assertTrue(self.write(value))
        self.assertEqual(self.client.calls, 1)
        draft = self.store.chapter(self.nid, 1)
        self.assertEqual(draft["summary"], value["chapterGoal"])
        self.assertEqual(draft["characters"], value["charactersUsed"])
        bible = self.register_first()
        self.assertEqual(bible["timeline"], value["eventsIntroduced"])
        self.assertEqual({item["key"]: item["status"] for item in bible["foreshadowing"]}, {
            "harbor": "RESOLVED", "route": "RESOLVED", "stamp": "OPEN", "letter": "OPEN",
        })
        self.assertTrue(self.write(chapter(2, eventsIntroduced=[{"key": "crossing"}],
                                           foreshadowingAdded=[], foreshadowingResolved=["stamp"]), number=2))

    def test_two_distinct_events_without_keys_do_not_collide_in_next_chapter(self):
        self.assertTrue(self.write(chapter(eventsIntroduced=[{"description": "封港"}])))
        self.register_first()
        self.assertTrue(self.write(chapter(2, eventsIntroduced=[{"description": "复航"}],
                                           foreshadowingAdded=[], foreshadowingResolved=[]), number=2))

    def test_numeric_event_key_redefinition_is_a_review_conflict(self):
        self.assertTrue(self.write(chapter(eventsIntroduced=[{"key": 31, "description": "封港"}])))
        self.register_first()
        self.assertFalse(self.write(chapter(2, eventsIntroduced=[{"key": 31, "description": "复航"}],
                                            foreshadowingAdded=[], foreshadowingResolved=[]), number=2))
        self.assertEqual(self.store.chapter(self.nid, 2)["review"]["blockingIssues"],
                         ["timeline_event_redefinition:31"])
        self.assertEqual(self.client.calls, 1)

    def test_top_level_collections_already_require_arrays(self):
        for name in ("beats", "charactersUsed", "eventsIntroduced", "foreshadowingAdded",
                     "foreshadowingResolved", "stateChanges", "warnings"):
            with self.subTest(name=name), self.assertRaises(DeepSeekError):
                validate_chapter_output(chapter(**{name: {}}), 1)

    def test_unusable_values_are_rejected_without_echoing_model_text(self):
        private = "synthetic-private-detail"
        for name, bad in [
            ("summary", {"text": private}), ("summary", [private]),
            ("stateChanges", [{"character": [private]}]), ("stateChanges", [{"rule": 9}]),
            ("eventsIntroduced", [{"key": [private]}]), ("eventsIntroduced", [{"key": {}}]),
            ("foreshadowingAdded", [{"key": [private]}]), ("foreshadowingAdded", [None]),
            ("foreshadowingAdded", [{"description": private}]),
            ("foreshadowingResolved", [[private]]), ("foreshadowingResolved", [{"key": {}}]),
        ]:
            with self.subTest(name=name, kind=type(bad).__name__):
                with self.assertRaises(DeepSeekError) as caught:
                    validate_chapter_output(chapter(**{name: bad}), 1)
                self.assertIn(name, str(caught.exception))
                self.assertNotIn(private, str(caught.exception))

    def test_summary_object_repairs_before_sqlite_binding(self):
        self.assertTrue(self.write(chapter(summary={"text": "不能直接绑定"}), chapter()))
        self.assertEqual(self.client.calls, 2)
        self.assertEqual(self.store.chapter(self.nid, 1)["summary"], chapter()["summary"])

    def test_character_array_repairs_before_review(self):
        self.assertTrue(self.write(chapter(stateChanges=[{"character": ["林舟"]}]), chapter()))
        self.assertEqual(self.client.calls, 2)
        self.assertEqual(self.store.chapter(self.nid, 1)["state_changes"], chapter()["stateChanges"])

    def test_bad_clue_key_cannot_survive_approval_and_break_manual_registration(self):
        self.assertTrue(self.write(chapter(foreshadowingAdded=[{"key": ["stamp"]}]), chapter()))
        bible = self.register_first()
        self.assertIn("stamp", [item["key"] for item in bible["foreshadowing"]])
        self.assertEqual(self.client.calls, 2)

    def test_keyless_clue_is_repaired_instead_of_silently_lost(self):
        self.assertTrue(self.write(chapter(foreshadowingAdded=[{"description": "半圈红印"}]), chapter()))
        bible = self.register_first()
        self.assertIn("stamp", [item["key"] for item in bible["foreshadowing"]])
        self.assertEqual(self.client.calls, 2)

    def test_two_bad_resolutions_fail_cleanly_without_a_draft_or_canon_change(self):
        bad = chapter(foreshadowingResolved=[{"key": {"nested": "synthetic-private-detail"}}])
        self.assertFalse(self.write(bad, bad))
        self.assertEqual(self.client.calls, 2)
        job = self.store.get_job(self.job["id"])
        self.assertEqual(job["status"], "FAILED")
        self.assertNotIn("synthetic-private-detail", job["error"])
        self.assertEqual(self.store.chapter(self.nid, 1)["status"], "FAILED")
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM chapter_drafts").fetchone()[0], 0)
        self.assertEqual(self.store.get_novel(self.nid)["story_bible"], self.novel["story_bible"])
        self.assertEqual([r["request_status"] for r in self.store.usage(self.nid)], ["failed", "failed"])

    def test_streaming_polish_repairs_before_checkpoint_and_review(self):
        bad = chapter(eventsIntroduced=[{"key": ["ticket"]}])
        self.assertTrue(self.write(chapter(), bad, chapter(), streaming=True, stages=("chapter", "polish")))
        self.assertEqual(self.client.calls, 3)
        rows = reversed(self.store.usage(self.nid))
        self.assertEqual([(r["stage"], r["request_status"]) for r in rows],
                         [("chapter", "succeeded"), ("polish", "failed"), ("polish", "succeeded")])
        self.assertEqual(self.store.chapter(self.nid, 1)["events"], chapter()["eventsIntroduced"])

    def test_unknown_but_well_formed_clue_still_reaches_normal_review(self):
        self.assertFalse(self.write(chapter(foreshadowingResolved=["unknown"])))
        self.assertEqual(self.client.calls, 1)
        self.assertEqual(self.store.chapter(self.nid, 1)["review"]["blockingIssues"],
                         ["foreshadowing_not_open:unknown"])
