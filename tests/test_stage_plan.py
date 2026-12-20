"""Offline regression tests for stage planning, retry and old workspaces."""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from novel_agent import demo, server
from novel_agent.checkpoints import CheckpointRepository
from novel_agent.config import Config, ConfigError
from novel_agent.deepseek import DeepSeekError
from novel_agent.replay import Recording, ReplayClient, default_recording
from novel_agent.service import NovelService
from novel_agent.store import Store


INVALID = (
    ["chapter", "chapter"],
    ["outline", "chapter", "outline"],
    ["chapter", "outline"],
    ["polish", "chapter"],
    ["polish", "outline"],
    ["outline", "outline"],
    ["unknown", "chapter"],
    ["chapter", {}],
)


class StagePlanTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.store = Store(self.folder / "fixture.sqlite3")
        self.addCleanup(self.store.close)
        self.nid = self.store.create_novel("fixture", {})["id"]
        env = patch("novel_agent.config.os")
        env.start().getenv.return_value = None
        self.addCleanup(env.stop)
        self.config = Config(data_dir=self.folder, auto_export_txt=False, agent_stages=[])
        self.handler = object.__new__(server.Handler)
        self.handler._reply = lambda code, data: (code, data)
        local_store = patch.object(server, "store", self.store)
        local_store.start()
        self.addCleanup(local_store.stop)

    def test_valid_order_and_existing_compose_and_chapter_defaults(self):
        for plan in ([], ["chapter"], ["chapter", "polish"], ["outline", "chapter"],
                     ["outline", "chapter", "polish"], ["outline"], ["outline", "polish"]):
            with self.subTest(plan=plan):
                expected = plan if not plan or "chapter" in plan else ["chapter"]
                request = server._sanitize_run_config({"stages": plan, "autoExportTxt": False})
                self.assertEqual(request, {"stages": expected, "autoExportTxt": False})
                svc = NovelService(self.store, None, self.config)
                self.assertEqual(svc._run_config({"config": json.dumps({"stages": plan})})["stages"],
                                 expected)
        self.assertIsNone(server._sanitize_run_config(None))
        defaults = Config(data_dir=self.folder, agent_stages=["outline", "chapter"])
        svc = NovelService(self.store, None, defaults)
        self.assertEqual(svc._run_config({"config": ""})["stages"], ["outline", "chapter"])
        self.assertEqual(svc._run_config({"config": '{"stages":[]}'})["stages"], [])

    def test_invalid_generate_and_continue_have_no_side_effects(self):
        for resume in (False, True):
            self.store.set_paused(self.nid, resume)
            action = ["continue"] if resume else ["chapters", "generate"]
            for plan in INVALID:
                with self.subTest(resume=resume, plan=plan):
                    with self.assertRaises(server.ApiError) as caught:
                        self.handler._route_post(["api", "novels", self.nid, *action],
                                                  {"config": {"stages": plan}})
                    self.assertEqual(caught.exception.status, 400)
                    self.assertEqual(caught.exception.code, "invalid_request")
                    self.assertEqual(bool(self.store.get_novel(self.nid)["paused"]), resume)
                    self.assertEqual(self.store.jobs(self.nid), [])
                    self.assertIsNone(self.store.chapter(self.nid, 1))

    def test_invalid_defaults_and_queue_writes_fail_before_mutation(self):
        for plan in INVALID:
            with self.subTest(plan=plan):
                with self.assertRaises(ConfigError):
                    Config(agent_stages=plan)
                with self.assertRaises(ValueError):
                    self.store.create_job(self.nid, 1, config={"stages": plan})
        self.assertEqual(self.store.jobs(self.nid), [])
        with patch("novel_agent.config.os.getenv", side_effect=lambda key, *a:
                   "chapter,outline" if key == "NOVEL_AGENT_STAGES" else None):
            with self.assertRaises(ConfigError):
                Config()
        good = {"stages": ["chapter"], "targetWords": 1200, "autoExportTxt": False}
        job, _ = self.store.create_job(self.nid, 1, config=good)
        for plan in INVALID:
            with self.assertRaises(ValueError):
                self.store.set_job_config(job["id"], {"stages": plan})
            self.assertEqual(json.loads(self.store.get_job(job["id"])["config"]), good)

    def test_record_command_validates_before_creating_a_job_or_client(self):
        args = Mock(stages="chapter,outline", db=str(self.folder / "fixture.sqlite3"),
                    novel_id=self.nid, chapter=1)
        with patch.object(demo, "load_env"), patch.object(demo, "AsyncLLMClient") as client, \
             patch.object(demo, "DeepSeekClient") as sync, patch.object(demo, "Store") as make_store, \
             patch.object(demo, "NovelService", side_effect=AssertionError("unexpected generation")):
            for plan in ("chapter,outline", "outline,outline", "polish,chapter", "bogus"):
                args.stages = plan
                with self.subTest(stages=plan), self.assertRaises((ConfigError, SystemExit)):
                    demo._cmd_record(args)
            make_store.assert_not_called()
            args.stages = "outline,polish"
            fake = make_store.return_value
            fake.get_novel.return_value = {"id": self.nid}
            fake.create_job.return_value = ({}, False)
            with self.assertRaisesRegex(SystemExit, "already has a writing job"):
                demo._cmd_record(args)
            fake.create_job.assert_called_once_with(
                self.nid, 1, config={"stages": ["chapter"], "targetWords": 0, "autoExportTxt": False})
            fake.close.assert_called_once_with()
            sync.assert_not_called()
            client.assert_not_called()
        self.assertEqual(self.store.jobs(self.nid), [])

    def test_bad_plan_cannot_replace_working_checkpoint(self):
        job, _ = self.store.create_job(self.nid, 1)
        repo = CheckpointRepository(self.store)
        run = repo.create_run(job, ["outline", "chapter"], 0, False, "valid")
        repo.mark_stage_started(run["id"], "outline")
        repo.mark_stage_done(run["id"], "outline", {}, '{"outline": {}}')
        for plan in INVALID:
            with self.subTest(plan=plan):
                with self.assertRaises(ValueError):
                    repo.create_run(job, plan, 0, False, "invalid")
                self.assertTrue(repo.compatible(run["id"], "valid"))
                self.assertEqual(repo.stage_states(run["id"]), {"outline": "DONE"})
                self.assertEqual(repo.latest_memory(run["id"]), '{"outline": {}}')

    def test_invalid_old_job_stops_before_call_and_can_resume_without_rebuying_outline(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                recording = default_recording()
                nid = self.store.create_novel("offline", recording.novel["storyBible"])["id"]
                good = {"stages": recording.stages, "autoExportTxt": False}
                job, _ = self.store.create_job(nid, 1, config=good)
                class InterruptAfterOutline(ReplayClient):
                    def _next(self, system, user):
                        if len(self.calls) == 1:
                            raise DeepSeekError("offline interruption", "network")
                        return super()._next(system, user)

                first = InterruptAfterOutline(recording)
                svc = NovelService(self.store, first, self.config, async_client=first)
                def process(service, current):
                    if streaming:
                        return asyncio.run(service.process_stream(current))
                    return service.process(current)

                self.assertFalse(process(svc, job))
                repo = CheckpointRepository(self.store)
                run = repo.find_run(job["id"])
                memory = repo.latest_memory(run["id"])
                self.assertEqual(repo.stage_states(run["id"])["outline"], "DONE")
                usage = self.store.usage(nid)

                bad = json.dumps({"stages": ["chapter", "chapter"], "autoExportTxt": False})
                self.store.db.execute(
                    "UPDATE jobs SET config=?,status='PENDING',next_attempt_at=NULL WHERE id=?",
                    (bad, job["id"]),
                )
                offline = Mock()
                svc = NovelService(self.store, offline, self.config, async_client=offline)
                self.assertFalse(process(svc, self.store.get_job(job["id"])))
                offline.complete.assert_not_called()
                offline.stream.assert_not_called()
                failed = self.store.get_job(job["id"])
                self.assertEqual((failed["status"], failed["error"]), ("FAILED", "invalid_stage_plan"))
                self.assertEqual(failed["config"], bad)
                self.assertIsNone(failed["next_attempt_at"])
                self.assertEqual(repo.find_run(job["id"])["status"], "FAILED")
                self.assertEqual(repo.latest_memory(run["id"]), memory)
                self.assertEqual(self.store.usage(nid), usage)
                self.assertEqual(self.store.draft_history(self.store.chapter(nid, 1)["id"]), [])
                self.store.set_paused(nid, True)
                with self.assertRaises(ValueError):
                    self.store.create_job(nid, 1, resume=True)
                self.assertTrue(self.store.get_novel(nid)["paused"])
                self.assertEqual(self.store.get_job(job["id"]), failed)

                corrected, created = self.store.create_job(nid, 1, resume=True, config=good)
                self.assertTrue(created)
                self.assertEqual(corrected["id"], job["id"])
                resumed = ReplayClient(Recording(recording.meta, recording.calls[1:]))
                svc = NovelService(self.store, resumed, self.config, async_client=resumed)
                self.assertTrue(process(svc, corrected))
                self.assertEqual(len(resumed.calls), len(recording.calls) - 1)
                self.assertEqual(repo.find_run(job["id"])["id"], run["id"])
                self.assertEqual(self.store.get_job(job["id"])["status"], "SUCCEEDED")

    def test_old_rewrite_needs_a_valid_replacement_before_archiving(self):
        recording = default_recording()
        nid = self.store.create_novel("offline", recording.novel["storyBible"])["id"]
        good = {"stages": recording.stages, "autoExportTxt": False}
        job, _ = self.store.create_job(nid, 1, config=good)
        client = ReplayClient(recording)
        self.assertTrue(NovelService(self.store, client, self.config).process(job))
        chapter = self.store.chapter(nid, 1)
        cid = chapter["id"]
        before = self.store.draft_history(cid)
        bad = json.dumps({"stages": ["polish", "chapter"]})
        self.store.db.execute("UPDATE jobs SET config=? WHERE id=?", (bad, job["id"]))
        saved = self.store.get_job(job["id"])
        route = ["api", "chapters", cid, "rewrite"]
        for body in ({}, {"config": {"stages": ["chapter", "chapter"]}}):
            with self.assertRaises((ValueError, server.ApiError)):
                self.handler._route_post(route, body)
            self.assertEqual(self.store.get_job(job["id"]), saved)
            self.assertEqual(self.store.chapter_by_id(cid), chapter)
        status, result = self.handler._route_post(route, {"config": good})
        self.assertEqual(status, 202)
        self.assertEqual(json.loads(result["job"]["config"]), good)
        self.assertEqual(self.store.get_job(job["id"])["config"], bad)
        self.assertEqual(self.store.draft_history(cid), before)
        self.assertTrue(self.store.cancel_job(result["job"]["id"]))
        self.assertEqual(self.store.chapter_by_id(cid)["status"], chapter["status"])


if __name__ == "__main__":
    unittest.main()
