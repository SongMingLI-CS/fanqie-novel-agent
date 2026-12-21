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

    def test_preview_change_preserves_outline_and_updates_run(self):
        for streaming in (False, True):
            for before in (False, True):
                with self.subTest(streaming=streaming, before=before):
                    store, job, repo, run = self.scenario(streaming, max_attempts=1)
                    rec = default_recording()
                    store.set_job_config(job['id'], {'stages': rec.stages, 'autoExportTxt': before})
                    run(InterruptAfterOutline(RuntimeError('controlled chapter crash')))
                    self.assertEqual(store.get_job(job['id'])['status'], 'FAILED')
                    first = repo.find_run(job['id'])
                    self.assertEqual(repo.stage_states(first['id'])['outline'], 'DONE')
                    store.create_job(job['novel_id'], 1, config={
                        'stages': rec.stages, 'autoExportTxt': not before,
                    })
                    client = ReplayClient(Recording(rec.meta, rec.calls[1:]))
                    run(client)
                    self.assertEqual(len(client.calls), 2)
                    self.assertEqual(store.get_job(job['id'])['status'], 'SUCCEEDED')
                    current = repo.find_run(job['id'])
                    self.assertEqual(current['created_at'], first['created_at'])
                    self.assertEqual(current['auto_export_txt'], not before)
                    previews = Path(store._path).parent / 'previews' / job['id']
                    self.assertEqual(len(list(previews.glob('*.txt'))), int(not before))

    def test_preview_change_after_last_checkpoint_needs_no_more_calls(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                store, job, repo, run = self.scenario(streaming, max_attempts=1)
                client = ReplayClient(default_recording())
                config = Config(data_dir=Path(store._path).parent, max_job_attempts=1)
                svc = NovelService(store, client, config, async_client=client, events=EventRepository(store))

                def interrupted(*args, **kwargs):
                    raise RuntimeError('interrupted before review')

                svc.finalize = interrupted
                (run_once_stream if streaming else run_once)(store, svc)
                self.assertEqual(store.get_job(job['id'])['status'], 'FAILED')
                first = repo.find_run(job['id'])
                self.assertEqual(list(repo.stage_states(first['id']).values()), ['DONE'] * 3)
                paid = store.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0]
                self.assertEqual(paid, 3)
                store.create_job(job['novel_id'], 1, config={
                    'stages': default_recording().stages, 'autoExportTxt': True,
                })
                resumed = ReplayClient(default_recording())
                run(resumed)
                self.assertEqual(len(resumed.calls), 0)
                self.assertEqual(store.get_job(job['id'])['status'], 'SUCCEEDED')
                self.assertEqual(store.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0], paid)
                self.assertTrue(repo.find_run(job['id'])['auto_export_txt'])
                self.assertTrue(store.chapter(job['novel_id'], 1)['content'])

    def test_generation_change_still_recomputes_outline(self):
        for streaming in (False, True):
            for change in ('target', 'bible', 'missing_fingerprint'):
                with self.subTest(streaming=streaming, change=change):
                    store, job, repo, run = self.scenario(streaming, max_attempts=1)
                    run(InterruptAfterOutline(RuntimeError('controlled chapter crash')))
                    rec = default_recording()
                    config = {'stages': rec.stages, 'autoExportTxt': True}
                    if change == 'target':
                        config['targetWords'] = 1000
                    if change == 'bible':
                        store.update_bible(job['novel_id'], {**rec.novel['storyBible'], 'mainline': 'revised'})
                    if change == 'missing_fingerprint':
                        with store.tx():
                            store.db.execute('DELETE FROM run_inputs')
                    store.create_job(job['novel_id'], 1, config=config)
                    client = ReplayClient(rec)
                    run(client)
                    self.assertEqual(len(client.calls), 3)
                    self.assertEqual(repo.find_run(job['id'])['status'], 'SUCCEEDED')

    def test_stage_memory_prefers_last_commit_when_times_tie(self):
        store, job, repo, run = self.scenario(False)
        rid = repo.create_run(job, ['outline', 'chapter', 'polish'], 0, False)['id']
        for step in ('outline', 'chapter', 'polish'):
            repo.mark_stage_started(rid, step)
            repo.mark_stage_done(rid, step, {}, json.dumps({'last': step}))
        with store.tx():
            store.db.execute("UPDATE checkpoints SET created_at='2026-01-01T00:00:00Z' WHERE run_id=?", (rid,))
        self.assertEqual(json.loads(repo.latest_memory(rid)), {'last': 'polish'})

    def test_repeated_preview_switch_and_failed_compare_preserve_metadata(self):
        store, job, repo, run = self.scenario(False)
        rid = repo.create_run(job, ['outline', 'chapter'], 0, False, 'first')['id']
        repo.mark_stage_started(rid, 'outline')
        repo.mark_stage_done(rid, 'outline', {}, '{"outline": {}}')
        repo.change_preview(rid, 'first', 'second', True)
        with self.assertRaisesRegex(ValueError, 'generation_inputs_changed'):
            repo.change_preview(rid, 'first', 'third', False)
        self.assertTrue(repo.compatible(rid, 'second'))
        self.assertTrue(repo.get_run(rid)['auto_export_txt'])
        repo.change_preview(rid, 'second', 'first', False)
        self.assertTrue(repo.compatible(rid, 'first'))
        self.assertFalse(repo.get_run(rid)['auto_export_txt'])
        self.assertEqual(repo.latest_memory(rid), '{"outline": {}}')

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
