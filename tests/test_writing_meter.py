"""Offline attempt accounting, including native retry loops with fake transports."""
import asyncio
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import httpx

from novel_agent.config import Config
from novel_agent.deepseek import DeepSeekClient, DeepSeekError
from novel_agent.llm import AsyncLLMClient
from novel_agent.service import NovelService
from novel_agent.stages import StageAbort
from novel_agent.store import Store


USAGE = {"input_tokens": 4, "output_tokens": 3}
SSE = (b'data: {"choices":[{"delta":{"content":"{}"}}]}\n\n'
       b'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":3}}\n\n')


class WritingMeterTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "offline.sqlite3"
        self.store = Store(self.path)
        self.addCleanup(self.store.close)
        self.nid = self.store.create_novel("offline", {})["id"]
        job, _ = self.store.create_job(self.nid, 1)
        self.job = self.store.start_execution(job, 120)
        with patch("novel_agent.config.os") as local:
            local.getenv.return_value = None
            self.cfg = Config(data_dir=self.path.parent, model="fixture", max_retries=1,
                              base_url="https://offline.invalid", auto_export_txt=False)
        self.client = Mock()
        self.service = NovelService(self.store, self.client, self.cfg, async_client=self.client)
        self.service.prompts.render = Mock(return_value="repair")

    def read_rows(self):
        # A second connection must see the reservation before the upstream call.
        other = sqlite3.connect(self.path, timeout=0)
        other.row_factory = sqlite3.Row
        try:
            other.execute("BEGIN IMMEDIATE")
            return [dict(row) for row in other.execute(
                "SELECT u.*,c.stage,c.repair,c.attempt,c.usage_known FROM usage u "
                "LEFT JOIN usage_context c ON c.usage_id=u.id ORDER BY u.rowid")]
        finally:
            other.close()

    def call(self, streaming=False, validate=None):
        args = self.job, "system", "input", validate or (lambda result, ctx: result), None, "outline"
        if streaming:
            return asyncio.run(self.service.complete_structured_async(*args))
        return self.service.complete_structured(*args)

    def test_preflight_is_durable_and_exit_stays_unknown(self):
        def stop(*args):
            row, = self.read_rows()
            self.assertEqual((row["stage"], row["attempt"], row["request_status"], row["usage_known"]),
                             ("outline", 1, "unknown", 0))
            raise SystemExit("simulated shutdown")

        self.client.complete.side_effect = stop
        with self.assertRaises(SystemExit):
            self.call()
        self.store.close()
        row, = self.store.usage(self.nid)
        self.assertEqual((row["request_status"], row["usage_known"]), ("unknown", 0))
        self.assertFalse(self.store.draft_history(self.store.chapter(self.nid, 1)["id"]))

    def test_acknowledged_usage_survives_validation_crash(self):
        self.client.complete.return_value = ("{}", USAGE)

        def stop(*args):
            row, = self.read_rows()
            self.assertEqual((row["usage_known"], row["input_tokens"]), (1, 4))
            raise RuntimeError("private-output-not-for-ledger")

        with self.assertRaises(RuntimeError):
            self.call(validate=stop)
        row, = self.read_rows()
        self.assertEqual((row["request_status"], row["usage_known"], row["output_tokens"]),
                         ("failed", 1, 3))
        self.assertNotIn("private-output", row["error"])

    def test_second_failure_does_not_store_first_draft_in_error_text(self):
        self.client.complete.side_effect = [("private-draft", USAGE), ("not-json", USAGE)]
        with self.assertRaises(StageAbort) as raised:
            self.call()
        rows = self.read_rows()
        self.assertEqual(len(rows), 2)
        self.assertIn("first_response_summary=text(chars=13)", rows[1]["error"])
        self.assertNotIn("private-draft", repr(rows))
        self.assertNotIn("private-draft", str(raised.exception))
        self.assertNotIn("private-draft", repr(self.store.get_job(self.job["id"])))

    def test_invalid_output_and_repair_each_use_one_row(self):
        self.client.complete.side_effect = [("not-json", USAGE), ("{}", USAGE)]
        _, _, result = self.call()
        self.assertTrue(result["_recorded"])
        self.assertEqual([(r["request_status"], r["repair"], r["usage_known"]) for r in self.read_rows()],
                         [("failed", 0, 1), ("succeeded", 1, 1)])
        self.assertEqual(sum(r["input_tokens"] for r in self.read_rows()), 8)

    def test_stream_receipt_before_disconnect_keeps_known_counts(self):
        async def partial(*args):
            yield {"type": "delta", "text": "{}"}
            yield {"type": "usage", "usage": USAGE}
            raise DeepSeekError("offline disconnect", "stream_interrupted")
        self.client.stream = partial
        with self.assertRaises(StageAbort):
            self.call(streaming=True)
        row, = self.read_rows()
        self.assertEqual((row["request_status"], row["usage_known"], row["output_tokens"]),
                         ("failed", 1, 3))

    def test_sync_and_async_transport_retries_have_independent_rows(self):
        def check_count(number):
            rows = self.read_rows()
            self.assertEqual(len(rows), number)
            self.assertEqual(rows[-1]["request_status"], "unknown")
            self.assertEqual(rows[-1]["usage_known"], 0)

        calls = []
        def open_fake(*args, **kwargs):
            calls.append(1)
            check_count(len(calls))
            if len(calls) == 1:
                raise ConnectionError("offline")
            response = Mock(status=200)
            response.readline.side_effect = [SSE.splitlines()[0], SSE.splitlines()[2], b"data: [DONE]", b""]
            response.__enter__ = Mock(return_value=response)
            response.__exit__ = Mock(return_value=False)
            return response

        self.service.client = DeepSeekClient(self.cfg, opener=open_fake)
        with patch("novel_agent.deepseek.os") as local, patch("novel_agent.deepseek.ssl.create_default_context"), \
             patch("novel_agent.deepseek.time.sleep"):
            local.getenv.return_value = "offline"
            self.call()
        self.assertEqual(len(calls), 2)

        def handle(request):
            calls.append(1)
            check_count(len(calls))
            if len(calls) == 3:
                return httpx.Response(429, headers={"Retry-After": "0"})
            return httpx.Response(200, content=SSE + b"data: [DONE]\n\n")

        async def run():
            inner = AsyncLLMClient(self.cfg, transport=httpx.MockTransport(handle))
            self.service.async_client = inner
            try:
                await self.service.complete_structured_async(
                    self.job, "system", "input", lambda x, ctx: x, None, "chapter")
            finally:
                await inner.aclose()
        with patch("novel_agent.llm.os") as local:
            local.getenv.return_value = "offline"
            asyncio.run(run())
        rows = self.read_rows()
        self.assertEqual(len({r["id"] for r in rows}), 4)
        self.assertEqual([(r["request_status"], r["usage_known"], r["input_tokens"]) for r in rows],
                         [("failed", 0, 0), ("succeeded", 1, 4)] * 2)
        self.assertEqual([r["stage"] for r in rows], ["outline"] * 2 + ["chapter"] * 2)
        self.assertTrue(all(r["attempt"] == 1 and not r["repair"] for r in rows))
        self.assertIn("http_429", rows[2]["error"])

    def test_retry_rechecks_authority_before_another_send(self):
        def cancel(*args, **kwargs):
            self.store.cancel_job(self.job["id"])
            raise ConnectionError("closed")
        opener = Mock(side_effect=cancel)
        self.service.client = DeepSeekClient(self.cfg, opener=opener)
        with patch("novel_agent.deepseek.os") as local, patch("novel_agent.deepseek.ssl.create_default_context"), \
             patch("novel_agent.deepseek.time.sleep"):
            local.getenv.return_value = "offline"
            with self.assertRaisesRegex(ValueError, "job_lease_lost"):
                self.call()
        self.assertEqual(opener.call_count, 1)
        row, = self.read_rows()
        self.assertEqual((row["request_status"], row["usage_known"]), ("failed", 0))
        self.assertEqual(self.store.get_job(self.job["id"])["status"], "CANCELLED")

    def test_late_receipt_settles_only_its_row_and_never_writes_a_draft(self):
        def late(*args):
            self.store.cancel_job(self.job["id"])
            return "{}", USAGE
        self.client.complete.side_effect = late
        with self.assertRaisesRegex(ValueError, "job_lease_lost"):
            self.call()
        row, = self.read_rows()
        self.assertEqual((row["request_status"], row["usage_known"], row["input_tokens"]),
                         ("succeeded", 1, 4))
        self.assertEqual(self.store.get_job(self.job["id"])["status"], "CANCELLED")
        self.assertEqual(self.store.chapter(self.nid, 1)["content"], "")

    def test_legacy_row_with_no_context_remains_unclassified(self):
        self.store.record_usage(self.job, "legacy", "v1", "succeeded")
        self.store.close()
        reopened = Store(self.path)
        self.addCleanup(reopened.close)
        self.service.store = reopened
        self.client.complete.return_value = ("{}", {"input_tokens": 0, "output_tokens": 0})
        self.call()
        current, legacy = reopened.usage(self.nid)
        self.assertEqual((legacy["model"], legacy["usage_known"]), ("legacy", None))
        self.assertEqual((current["usage_known"], current["input_tokens"]), (1, 0))

    def test_missing_reservation_prevents_send(self):
        self.store.db.execute("""
            CREATE TRIGGER reject_reservation BEFORE INSERT ON usage
            BEGIN SELECT RAISE(ABORT, 'blocked reservation'); END
        """)
        self.client.complete.return_value = ("{}", USAGE)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "blocked reservation"):
            self.call()
        self.client.complete.assert_not_called()
        self.assertEqual(self.read_rows(), [])

    def test_receipt_write_failure_stops_native_retry_loop(self):
        self.store.db.execute("""
            CREATE TRIGGER reject_receipt BEFORE UPDATE ON usage
            BEGIN SELECT RAISE(ABORT, 'simulated accounting failure'); END
        """)
        response = Mock(status=200)
        response.readline.side_effect = [*SSE.splitlines(keepends=True), b"data: [DONE]", b""]
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        opener = Mock(return_value=response)
        self.service.client = DeepSeekClient(self.cfg, opener=opener)
        with patch("novel_agent.deepseek.os") as local, patch("novel_agent.deepseek.ssl.create_default_context"), \
             patch("novel_agent.deepseek.time.sleep"):
            local.getenv.return_value = "offline"
            with self.assertRaisesRegex(StageAbort, "usage_receipt_unconfirmed"):
                self.call()
        self.assertEqual(opener.call_count, 1)
        row, = self.read_rows()
        self.assertEqual((row["request_status"], row["usage_known"]), ("unknown", 0))
        failed = self.store.get_job(self.job["id"])
        self.assertEqual((failed["status"], failed["next_attempt_at"]), ("FAILED", None))
        daily = self.store.usage_series(days=1)[0]
        self.assertEqual((daily["requests"], daily["unconfirmed"], daily["failed"], daily["unknown_requests"]),
                         (1, 1, 0, 1))

    def test_actual_clients_save_counts_before_missing_done(self):
        for streaming in (False, True):
            with self.subTest(streaming=streaming):
                if streaming:
                    async def run():
                        transport = httpx.MockTransport(lambda request: httpx.Response(200, content=SSE))
                        inner = AsyncLLMClient(self.cfg, transport=transport)
                        self.service.async_client = inner
                        try:
                            await self.service.complete_structured_async(
                                self.job, "system", "input", lambda x, ctx: x, None, "chapter")
                        finally:
                            await inner.aclose()
                    with patch("novel_agent.llm.os") as local:
                        local.getenv.return_value = "offline"
                        with self.assertRaises(StageAbort):
                            asyncio.run(run())
                else:
                    response = Mock(status=200)
                    response.readline.side_effect = [*SSE.splitlines(keepends=True), b""]
                    response.__enter__ = Mock(return_value=response)
                    response.__exit__ = Mock(return_value=False)
                    self.service.client = DeepSeekClient(self.cfg, opener=Mock(return_value=response))
                    with patch("novel_agent.deepseek.os") as local, \
                         patch("novel_agent.deepseek.ssl.create_default_context"):
                        local.getenv.return_value = "offline"
                        with self.assertRaises(StageAbort):
                            self.call()
                    self.store.db.execute("UPDATE jobs SET next_attempt_at=NULL WHERE id=?", (self.job["id"],))
                    self.job = self.store.claim_job()
        rows = self.read_rows()
        self.assertEqual([(r["request_status"], r["usage_known"], r["input_tokens"], r["attempt"])
                          for r in rows], [("failed", 1, 4, 1), ("failed", 1, 4, 2)])

    def test_concurrent_streams_do_not_share_a_reservation(self):
        job2, _ = self.store.create_job(self.nid, 2)
        job2 = self.store.start_execution(job2, 120)
        async def interleaved(system, user):
            await asyncio.sleep(0)
            yield {"type": "delta", "text": "{}"}
            yield {"type": "usage", "usage": {"input_tokens": int(user), "output_tokens": 1}}
            await asyncio.sleep(0)
            yield {"type": "usage", "usage": {}}

        self.client.stream = interleaved
        async def run():
            await asyncio.gather(*(
                self.service.complete_structured_async(
                    job, "system", str(n), lambda value, ctx: value, None, "outline")
                for job, n in ((self.job, 13), (job2, 29))
            ))
        asyncio.run(run())
        rows = self.read_rows()
        self.assertEqual({r["job_id"]: r["input_tokens"] for r in rows},
                         {self.job["id"]: 13, job2["id"]: 29})
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(r["request_status"] == "succeeded" and r["usage_known"] for r in rows))

    def test_settled_row_cannot_be_charged_twice(self):
        self.client.complete.return_value = ("{}", USAGE)
        self.call()
        saved, = self.read_rows()
        self.store.update_reserved_usage(saved["id"], {"input_tokens": 101, "output_tokens": 102}, "late")
        self.assertEqual(self.read_rows(), [saved])


if __name__ == "__main__":
    unittest.main()
