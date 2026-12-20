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

    def _expire_generation(self, job):
        self.store.db.execute(
            "UPDATE jobs SET locked_until='2000-01-01T00:00:00+00:00' WHERE id=?", (job["id"],)
        )

    def test_expiry_limit_is_honoured_by_all_worker_entry_points(self):
        from unittest.mock import patch
        from novel_agent.worker import _process_one_stream, run_once_stream

        service = self._service(SeqClient([]), max_job_attempts=1)
        path = Path(self.tmp.name) / "db.sqlite3"
        runners = (
            lambda: run_once(self.store, service),
            lambda: run_once_stream(self.store, service),
            lambda: _process_one_stream(service.config, path),
        )
        for number, run in enumerate(runners, 1):
            with self.subTest(worker=number):
                job, _ = self.store.create_job(self.novel["id"], number)
                stale = self.store.claim_job()
                self._expire_generation(stale)
                with patch("novel_agent.worker.AsyncLLMClient") as client, \
                     patch.object(NovelService, "process") as sync, \
                     patch.object(NovelService, "process_stream") as streaming:
                    self.assertFalse(run())
                    client.assert_not_called()
                    sync.assert_not_called()
                    streaming.assert_not_called()
                failed = self.store.get_job(job["id"])
                self.assertEqual((failed["status"], failed["attempts"]), ("FAILED", 1))
                self.assertEqual(failed["error"], "job_lease_expired")
                self.assertIsNone(failed["locked_until"])
                self.assertIsNone(failed["next_attempt_at"])
                self.assertEqual(self.store.chapter(self.novel["id"], number)["status"], "FAILED")
                self.assertFalse(self.store.fail_job(stale, "late failure"))

    def test_expiry_exhaustion_revokes_old_generation_and_preserves_done_stages(self):
        nid = self.novel["id"]
        job, _ = self.store.create_job(nid, 1)
        for attempt in range(1, 4):
            stale = self.store.claim_job()
            self.assertEqual((stale["id"], stale["attempts"]), (job["id"], attempt))
            if attempt == 3:
                repo = CheckpointRepository(self.store, stale)
                run = repo.create_run(stale, ["outline", "chapter"], 0, False)
                repo.mark_stage_started(run["id"], "outline")
                repo.mark_stage_done(run["id"], "outline", {}, "{}")
                repo.mark_stage_started(run["id"], "chapter")
            self._expire_generation(stale)

        following, _ = self.store.create_job(nid, 2)
        peer = Store(Path(self.tmp.name) / "db.sqlite3")
        try:
            self.assertEqual(peer.claim_job()["id"], following["id"])
        finally:
            peer.close()
        self.assertEqual(self.store.get_job(job["id"])["status"], "FAILED")
        self.assertEqual(repo.find_run(job["id"])["status"], "FAILED")
        self.assertEqual(repo.stage_states(run["id"]), {"outline": "DONE", "chapter": "FAILED"})
        with self.assertRaisesRegex(ValueError, "job_lease_lost"):
            repo.mark_run_succeeded(run["id"])
        with self.assertRaisesRegex(ValueError, "job_lease_lost"):
            self.store.save_generation(stale, json.loads(chapter_json()), "", {"passed": True}, usage(), {})
        self.assertEqual(self.store.chapter(nid, 1)["content"], "")
        self.assertIsNone(self.store.claim_job())

    def test_expiry_restores_rewrite_source_without_losing_approval(self):
        nid = self.novel["id"]
        job, _ = self.store.create_job(nid, 1)
        self.assertTrue(self._service(SeqClient([chapter_json()])).process(job))
        cid = self.store.chapter(nid, 1)["id"]
        old = self.store.approve_chapter(cid)
        before = self.store.draft_history(cid)
        rewrite = self.store.rewrite_chapter(cid)
        self._expire_generation(self.store.claim_job())
        client = SeqClient([chapter_json(content="Unexpected replacement")])
        self.assertFalse(run_once(self.store, self._service(client, max_job_attempts=1)))
        self.assertEqual(client.calls, [])
        self.assertEqual(self.store.get_job(rewrite["id"])["status"], "FAILED")
        restored = self.store.chapter_by_id(cid)
        self.assertEqual((restored["status"], restored["content"]), ("DRAFT_READY", old["content"]))
        self.assertEqual(self.store.draft_history(cid), before)
        self.assertEqual(len(self.store.usage(nid)), 1)
        self.assertTrue(self.store.create_export_job(restored, "txt")[1])

    def test_rejected_rewrite_remains_a_separate_draft(self):
        nid = self.novel["id"]
        job, _ = self.store.create_job(nid, 1)
        self.assertTrue(self._service(SeqClient([chapter_json()])).process(job))
        old = self.store.chapter(nid, 1)
        rewrite = self.store.rewrite_chapter(old["id"])
        rejected = json.loads(chapter_json(content="Candidate"))
        rejected["foreshadowingResolved"] = ["unknown-clue"]
        self.assertFalse(self._service(SeqClient([json.dumps(rejected)])).process(rewrite))
        self.assertEqual(self.store.chapter(nid, 1)["status"], "FAILED")
        history = self.store.draft_history(old["id"])
        self.assertEqual([(v["content"], v["passed"]) for v in history],
                         [(old["content"], True), ("Candidate", False)])


if __name__ == "__main__":
    unittest.main()
