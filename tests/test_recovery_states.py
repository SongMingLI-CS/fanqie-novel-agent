"""Recovery regressions using the real pipeline and isolated SQLite stores."""
import json
import tempfile
import unittest
from pathlib import Path

from novel_agent.checkpoints import CheckpointRepository
from novel_agent.config import Config
from novel_agent.deepseek import DeepSeekError
from novel_agent.events import EventRepository
from novel_agent.replay import Recording, ReplayClient, default_recording
from novel_agent.service import NovelService
from novel_agent.store import Store
from novel_agent.worker import run_once, run_once_stream


class InterruptAfterOutline(ReplayClient):
    def __init__(self, error):
        super().__init__(default_recording())
        self.error = error

    def _next(self, system, user):
        if len(self.calls) == 1:
            raise self.error
        return super()._next(system, user)


class RecoveryStateTests(unittest.TestCase):
    def scenario(self, streaming, *, auto_resume=True, max_attempts=3):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        store = Store(Path(tmp.name) / 'recovery.sqlite3')
        self.addCleanup(store.close)
        rec = default_recording()
        novel = store.create_novel(rec.novel['title'], rec.novel['storyBible'])
        job, _ = store.create_job(novel['id'], 1)
        store.set_job_config(job['id'], {'stages': rec.stages, 'autoExportTxt': False})
        config = Config(data_dir=Path(tmp.name), auto_resume=auto_resume,
                        max_job_attempts=max_attempts)

        def run(client):
            svc = NovelService(store, client, config, async_client=client,
                               events=EventRepository(store))
            return (run_once_stream if streaming else run_once)(store, svc)

        return store, job, CheckpointRepository(store), run

    @staticmethod
    def allow_retry(store, job):
        store.db.execute("UPDATE jobs SET next_attempt_at=NULL WHERE id=?", (job['id'],))
        store.db.commit()

    def test_unexpected_crash_is_visible_on_run_and_stage(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                store, job, repo, run = self.scenario(streaming, max_attempts=1)
                run(InterruptAfterOutline(RuntimeError('controlled chapter crash')))
                self.assertEqual(store.get_job(job['id'])['status'], 'FAILED')
                current = repo.find_run(job['id'])
                self.assertEqual(current['status'], 'FAILED')
                self.assertEqual(repo.stage_states(current['id'])['chapter'], 'FAILED')
                self.assertIn('controlled chapter crash', current['error'])

    def test_retry_wait_is_pending_and_resumes_only_unfinished_stages(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                store, job, repo, run = self.scenario(streaming)
                run(InterruptAfterOutline(DeepSeekError('controlled network interruption', 'network')))
                current = repo.find_run(job['id'])
                self.assertEqual(store.get_job(job['id'])['status'], 'PENDING')
                self.assertEqual(current['status'], 'PENDING')
                self.assertEqual(repo.stage_states(current['id'])['outline'], 'DONE')
                self.allow_retry(store, job)
                rec = default_recording()
                resumed = ReplayClient(Recording(rec.meta, rec.calls[1:]))
                run(resumed)
                self.assertEqual(len(resumed.calls), 2)
                self.assertEqual(store.get_job(job['id'])['status'], 'SUCCEEDED')
                self.assertEqual(repo.find_run(job['id'])['status'], 'SUCCEEDED')
                self.assertEqual(repo.find_run(job['id'])['error'], '')

    def test_resume_disabled_restarts_same_job_without_unique_constraint_error(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                store, job, repo, run = self.scenario(streaming, auto_resume=False)
                run(InterruptAfterOutline(RuntimeError('controlled restart')))
                self.allow_retry(store, job)
                client = ReplayClient(default_recording())
                run(client)
                self.assertEqual(len(client.calls), 3)
                self.assertEqual(store.get_job(job['id'])['status'], 'SUCCEEDED')
                self.assertEqual(repo.find_run(job['id'])['status'], 'SUCCEEDED')

    def test_manual_retry_after_rejected_review_regenerates_and_finishes_job(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                store, job, repo, run = self.scenario(streaming)
                rec = default_recording()
                bad = json.loads(rec.calls[-1]['text'])
                bad['foreshadowingResolved'] = ['not-an-open-clue']
                rec.calls[-1]['text'] = json.dumps(bad)
                run(ReplayClient(rec))
                self.assertEqual(store.get_job(job['id'])['status'], 'FAILED')
                store.create_job(job['novel_id'], 1)
                client = ReplayClient(default_recording())
                run(client)
                self.assertEqual(store.get_job(job['id'])['status'], 'SUCCEEDED')
                self.assertEqual(len(client.calls), 3)

    def test_finalization_crash_updates_run_without_losing_completed_checkpoints(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                store, job, repo, run = self.scenario(streaming)
                client = ReplayClient(default_recording())
                config = Config(data_dir=Path(store._path).parent, max_job_attempts=1)
                service = NovelService(store, client, config, async_client=client,
                                       events=EventRepository(store))

                def fail_finalize(*args, **kwargs):
                    raise RuntimeError('controlled finalization crash')

                service.finalize = fail_finalize
                (run_once_stream if streaming else run_once)(store, service)
                current = repo.find_run(job['id'])
                self.assertEqual(store.get_job(job['id'])['status'], 'FAILED')
                self.assertEqual(current['status'], 'FAILED')
                self.assertIn('controlled finalization crash', current['error'])
                self.assertTrue(all(s == 'DONE' for s in repo.stage_states(current['id']).values()))


if __name__ == '__main__':
    unittest.main()
