"""Tests for the multi-agent pipeline, checkpointing and crash recovery."""
import json
import tempfile
import unittest
from pathlib import Path

from novel_agent.checkpoints import CheckpointRepository
from novel_agent.config import Config
from novel_agent.service import NovelService
from novel_agent.store import Store
from novel_agent.worker import run_once

ROOT = Path(__file__).parents[1]


def usage():
    return {
        "model": "test-r1", "prompt_version": "novel-writer@2",
        "input_tokens": 1, "output_tokens": 2, "duration_ms": 1,
        "request_status": "succeeded",
    }


def outline_json(n=1, title="开端"):
    return json.dumps({
        "chapterNumber": n, "title": title, "chapterGoal": "找到线索",
        "beats": [{"goal": "调查"}], "charactersUsed": [],
        "eventsIntroduced": [], "foreshadowingAdded": [],
        "foreshadowingResolved": [], "stateChanges": [],
        "nextChapterHook": "门开了", "warnings": [],
    }, ensure_ascii=False)


def chapter_json(n=1, content="第一段。\n\n他说：“继续。”"):
    return json.dumps({
        "chapterNumber": n, "title": "开端", "chapterGoal": "找到线索",
        "summary": "发现线索", "beats": [{"goal": "调查"}], "content": content,
        "charactersUsed": [], "eventsIntroduced": [], "foreshadowingAdded": [],
        "foreshadowingResolved": [], "stateChanges": [],
        "nextChapterHook": "门开了", "warnings": [],
    }, ensure_ascii=False)


class SeqClient:
    def __init__(self, texts):
        self.texts = list(texts)
        self.calls = []

    def complete(self, system, user):
        self.calls.append(user)
        return self.texts.pop(0), usage()


class PipelineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "db.sqlite3")
        self.novel = self.store.create_novel(
            "测试小说", {"characters": [{"name": "林默"}], "styleRules": {"chapterLength": 0}}
        )

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def _service(self, client, **cfg):
        return NovelService(self.store, client, Config(data_dir=Path(self.tmp.name), **cfg), ROOT)


    def test_cancel_during_model_call_never_publishes_or_requeues(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        class Late(SeqClient):
            def complete(inner, system, user):
                self.store.cancel_job(job["id"])
                return chapter_json(), usage()

        run_once(self.store, self._service(Late([])))
        self.assertEqual(self.store.get_job(job["id"])["status"], "CANCELLED")
        chapter = self.store.chapter(self.novel["id"], 1)
        self.assertEqual(chapter["status"], "CANCELLED")
        self.assertEqual(chapter["content"], "")
        self.assertFalse(self.store.draft_history(chapter["id"]))

    def test_expired_attempt_cannot_fail_or_overwrite_a_replacement(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        stale = self.store.claim_job()
        self.store.db.execute("UPDATE jobs SET locked_until='2000-01-01' WHERE id=?", (job["id"],))
        replacement = self.store.claim_job()
        self.assertFalse(self.store.fail_job(stale, "late"))
        self.assertEqual(self.store.get_job(job["id"])["status"], "RUNNING")
        self.assertTrue(self._service(SeqClient([chapter_json()])).process(replacement))
        with self.assertRaisesRegex(ValueError, "job_lease_lost"):
            self.store.save_generation(stale, json.loads(chapter_json(content="late")), "",
                                       {"passed": True}, usage(), {})
        self.assertNotEqual(self.store.chapter(self.novel["id"], 1)["content"], "late")

    def test_rewrite_preserves_versions_usage_and_previous_content(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        self.assertTrue(self._service(SeqClient([chapter_json()])).process(job))
        chapter = self.store.chapter(self.novel["id"], 1)
        new = self.store.rewrite_chapter(chapter["id"])
        self.assertNotEqual(new["id"], job["id"])
        self.assertEqual(self.store.get_job(job["id"])["status"], "SUCCEEDED")
        self.assertEqual(self.store.chapter_by_id(chapter["id"])["content"], chapter["content"])
        self.assertTrue(self._service(SeqClient([chapter_json(content="新稿。\n\n正文。")])).process(new))
        history = self.store.draft_history(chapter["id"])
        self.assertEqual([item["version"] for item in history], [1, 2])
        self.assertEqual(history[0]["content"], chapter["content"])
        self.assertEqual(len(self.store.usage(self.novel["id"])), 2)

    def test_repaired_two_stage_run_records_all_three_responses(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        job = self.store.set_job_config(job["id"], {"stages": ["outline", "chapter"], "autoExportTxt": False})
        client = SeqClient(["invalid", outline_json(), chapter_json()])
        self.assertTrue(self._service(client).process(job))
        usage_rows = self.store.usage(self.novel["id"])
        self.assertEqual(len(usage_rows), 3)
        self.assertEqual(sum(row["output_tokens"] for row in usage_rows), 6)
        self.assertEqual(sum(row["request_status"] == "failed" for row in usage_rows), 1)
        self.assertFalse((Path(self.tmp.name) / "previews").exists())

    def test_compose_respects_explicit_preview_and_target(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        job = self.store.set_job_config(job["id"], {"stages": [], "autoExportTxt": False, "targetWords": 5})
        client = SeqClient([chapter_json()])
        self._service(client, auto_export_txt=True).process(job)
        self.assertEqual(json.loads(client.calls[0]).get("targetWords"), 5)
        self.assertFalse((Path(self.tmp.name) / "previews").exists())

    def test_changed_bible_invalidates_done_outline(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        self.store.set_job_config(job["id"], {"stages": ["outline", "chapter"]})
        run_once(self.store, self._service(SeqClient([outline_json()])))
        self.store.update_bible(self.novel["id"], {"mainline": "新主线"})
        self.store.db.execute("UPDATE jobs SET next_attempt_at=NULL WHERE id=?", (job["id"],))
        second = SeqClient([outline_json(title="新设定重算大纲"), chapter_json()])
        run_once(self.store, self._service(second))
        self.assertEqual(self.store.get_job(job["id"])["status"], "SUCCEEDED")
        self.assertEqual(len(second.calls), 2)
        self.assertIn("新主线", second.calls[0])
        self.assertIn("新设定重算大纲", second.calls[1])

    def test_outline_then_chapter_persists_run(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        self.store.set_job_config(job["id"], {"stages": ["outline", "chapter"]})
        job = self.store.get_job(job["id"])  # fresh row carries the config
        client = SeqClient([outline_json(), chapter_json()])
        self.assertTrue(self._service(client).process(job))
        self.assertEqual(len(client.calls), 2)
        self.assertIn("开端", client.calls[1])  # chapter prompt received the outline
        self.assertTrue(self.store.chapter(self.novel["id"], 1)["content"])
        self.assertEqual(self.store.get_job(job["id"])["error"], "")
        repo = CheckpointRepository(self.store)
        run = repo.find_run(job["id"])
        self.assertEqual(run["status"], "SUCCEEDED")
        self.assertIsNone(repo.resume_from(run, ["outline", "chapter"]))

    def test_polish_is_final_output_when_enabled(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        self.store.set_job_config(job["id"], {"stages": ["outline", "chapter", "polish"]})
        job = self.store.get_job(job["id"])
        polished = json.loads(chapter_json())
        polished["content"] = "润色后的正文。\n\n更好了。"
        client = SeqClient([outline_json(), chapter_json(), json.dumps(polished, ensure_ascii=False)])
        self.assertTrue(self._service(client).process(job))
        self.assertEqual(len(client.calls), 3)
        self.assertEqual(
            self.store.chapter(self.novel["id"], 1)["content"], "润色后的正文。\n\n更好了。"
        )

    def test_compose_path_used_without_stages(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        client = SeqClient([chapter_json()])
        self.assertTrue(self._service(client).process(job))
        self.assertEqual(len(client.calls), 1)
        sent = json.loads(client.calls[0])
        self.assertIn("storyBible", sent)

    def test_recovery_resumes_at_chapter_stage(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        self.store.set_job_config(job["id"], {"stages": ["outline", "chapter"]})

        class CrashClient(SeqClient):
            def complete(self, system, user):
                self.calls.append(user)
                if len(self.calls) == 1:
                    return outline_json(), usage()
                raise RuntimeError("boom at chapter")

        self.assertTrue(run_once(self.store, self._service(CrashClient([]), max_job_attempts=3)))
        repo = CheckpointRepository(self.store)
        run = repo.find_run(job["id"])
        self.assertEqual(repo.stage_states(run["id"]).get("outline"), "DONE")
        self.assertEqual(self.store.get_job(job["id"])["status"], "PENDING")

        # Make the retry immediately claimable, then resume with a working client.
        self.store.db.execute(
            "UPDATE jobs SET next_attempt_at='2000-01-01T00:00:00+00:00' WHERE id=?", (job["id"],)
        )
        self.store.db.commit()
        resume_client = SeqClient([chapter_json()])
        self.assertTrue(run_once(self.store, self._service(resume_client)))
        # Only the chapter stage re-ran; the completed outline was not re-called.
        self.assertEqual(len(resume_client.calls), 1)
        self.assertEqual(self.store.chapter(self.novel["id"], 1)["status"], "WAITING_APPROVAL")
        self.assertEqual(repo.find_run(job["id"])["status"], "SUCCEEDED")


if __name__ == "__main__":
    unittest.main()
