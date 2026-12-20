import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from novel_agent.config import Config
from novel_agent.store import Store
from novel_agent.worker import _process_one_stream


class WorkerLifecycleTests(unittest.TestCase):
    def test_no_client_for_idle_queue_and_same_loop_cleanup_for_a_busy_queue(self):
        with tempfile.TemporaryDirectory() as folder:
            config = Config(data_dir=Path(folder))
            path = Path(folder) / "offline.sqlite3"
            calls = []

            class Client:
                def __init__(self, config):
                    calls.append(("init", None))

                async def aclose(self):
                    calls.append(("close", asyncio.get_running_loop()))

            async def observe(service, job):
                calls.append(("run", asyncio.get_running_loop()))
                service.store.cancel_job(job["id"])

            with patch("novel_agent.worker.AsyncLLMClient", Client), patch(
                "novel_agent.worker.NovelService.process_stream", observe
            ):
                self.assertFalse(_process_one_stream(config, path))
                self.assertEqual(calls, [])
                store = Store(path)
                try:
                    novel = store.create_novel("fixture", {})
                    store.create_job(novel["id"], 1)
                finally:
                    store.close()
                self.assertTrue(_process_one_stream(config, path))
                self.assertEqual([row[0] for row in calls], ["init", "run", "close"])
                self.assertIs(calls[1][1], calls[2][1])

    def test_worker_presence_expires_and_is_withdrawn(self):
        from novel_agent.worker import _advertise

        with tempfile.TemporaryDirectory() as folder:
            db_path = Path(folder) / "presence.db"
            store = Store(db_path)
            peer = Store(db_path)
            try:
                self.assertFalse(peer.worker_online())
                store.announce_worker("gone", at=100.0)
                self.assertTrue(peer.worker_online(at=144.9))
                self.assertFalse(peer.worker_online(at=145.0))
                with _advertise(store):
                    self.assertTrue(peer.worker_online())
                    with _advertise(store):
                        self.assertTrue(peer.worker_online())
                    self.assertTrue(peer.worker_online())
                self.assertFalse(peer.worker_online())
            finally:
                store.close()
                peer.close()
