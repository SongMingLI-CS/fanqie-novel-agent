"""Regression tests for clearing and repairing invalid foreshadowing markers."""
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from novel_agent import server as srv
from novel_agent.config import Config
from novel_agent.service import NovelService
from novel_agent.store import Store, dumps

ROOT = Path(__file__).parents[1]
MARKER = "孙二狗误食对抗噪声样本暴毙一事，被赵乾在明面上定案为杂役贪快自误"
CONTENT = "林舟检查了桌上的药瓶，发现封口有一道新鲜划痕。\n\n他把药瓶收进袖中，决定等夜深后再查清来历。"


class FakeClient:
    def __init__(self, raw, after_complete=None):
        self.raw = raw
        self.calls = []
        self.after_complete = after_complete

    def complete(self, system, user):
        self.calls.append((system, user))
        result = self.raw, {
            "model": "test-model", "prompt_version": "test",
            "input_tokens": 9, "output_tokens": 7, "duration_ms": 2,
            "request_status": "succeeded",
        }
        if self.after_complete:
            self.after_complete()
        return result


class ForeshadowingRepairApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "novel.sqlite3")
        self.novel = self.store.create_novel("伏笔修复", {"foreshadowing": [
            {"key": "existing-open", "description": "仍然有效的旧伏笔", "status": "OPEN"},
        ]})
        self.store.create_job(self.novel["id"], 1)
        self.chapter = self.store.chapter(self.novel["id"], 1)
        retained = {"key": "existing-open", "note": "不要删除"}
        self.store.db.execute(
            "UPDATE chapters SET status='FAILED',title=?,goal=?,content=?,"
            "foreshadowing_resolved=?,review=? WHERE id=?",
            (
                "合规报表与越界样本", "查清样本来源", CONTENT,
                dumps([MARKER, retained]),
                dumps({"passed": False, "blockingIssues": ["foreshadowing_not_open:" + MARKER]}),
                self.chapter["id"],
            ),
        )
        self.store.db.commit()
        self.chapter = self.store.chapter_by_id(self.chapter["id"])

        self._previous = (srv.config, srv.store, srv.service, srv.STATIC_DIR)
        self.config = Config(data_dir=Path(self.tmp.name))
        srv.config = self.config
        srv.store = self.store
        srv.service = None
        srv.STATIC_DIR = srv.ROOT / "static"
        srv._STOP_EVENT.clear()
        self.httpd = srv.NovelHTTPServer(("127.0.0.1", 0), srv.Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.base = "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def tearDown(self):
        srv._STOP_EVENT.set()
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)
        srv.config, srv.store, srv.service, srv.STATIC_DIR = self._previous
        self.store.close()
        self.tmp.cleanup()

    def _post(self, path, data, token=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        request = urllib.request.Request(
            self.base + path,
            data=json.dumps(data).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            # Drain the response before tearDown closes the threaded loopback server.
            error.read()
            raise

    def _payload(self, **extra):
        return {
            "blockingIssue": "foreshadowing_not_open:" + MARKER,
            "expectedUpdatedAt": self.chapter["updated_at"],
            "expectedBibleVersion": self.novel["story_bible_version"],
            **extra,
        }

    def test_clear_removes_only_matching_marker_and_rechecks_without_changing_body(self):
        response = self._post(
            f"/api/chapters/{self.chapter['id']}/foreshadowing/clear",
            self._payload(),
        )

        chapter = response["chapter"]
        self.assertEqual(chapter["content"], CONTENT)
        self.assertEqual(chapter["foreshadowing_resolved"], [{"key": "existing-open", "note": "不要删除"}])
        self.assertTrue(chapter["review"]["passed"], chapter["review"])
        self.assertEqual(chapter["status"], "WAITING_APPROVAL")
        self.assertEqual(response["novel"]["story_bible_version"], 1)
        self.assertEqual(self.store.draft_history(self.chapter["id"]), [])

    def test_ai_registers_open_foreshadowing_clears_marker_and_rechecks(self):
        fake = FakeClient(json.dumps({
            "key": "noise-sample-origin",
            "description": "以噪声样本来源为线索，后续揭示有人故意篡改了检验记录。",
        }, ensure_ascii=False))
        srv.service = NovelService(self.store, fake, self.config, ROOT)

        response = self._post(
            f"/api/chapters/{self.chapter['id']}/foreshadowing/register",
            self._payload(),
        )

        chapter = response["chapter"]
        novel = response["novel"]
        self.assertEqual(chapter["content"], CONTENT)
        self.assertEqual(chapter["foreshadowing_resolved"], [{"key": "existing-open", "note": "不要删除"}])
        self.assertTrue(chapter["review"]["passed"], chapter["review"])
        self.assertEqual(novel["story_bible_version"], 2)
        self.assertEqual(novel["story_bible"]["foreshadowing"], [
            {"key": "existing-open", "description": "仍然有效的旧伏笔", "status": "OPEN"},
            {
                "key": "noise-sample-origin",
                "description": "以噪声样本来源为线索，后续揭示有人故意篡改了检验记录。",
                "status": "OPEN",
                "introducedChapter": 1,
            },
        ])
        self.assertEqual(self.store.draft_history(self.chapter["id"]), [])
        self.assertEqual(len(fake.calls), 1)
        row, = self.store.usage(self.novel["id"])
        self.assertEqual((row["stage"], row["request_status"], row["usage_known"]),
                         ("foreshadowing", "succeeded", 1))
        self.assertEqual((row["input_tokens"], row["output_tokens"]), (9, 7))
        self.assertEqual(row["chapter_id"], self.chapter["id"])
        self.assertEqual(self.store.usage_series(1)[0]["requests"], 1)
        self.assertEqual(self.store.usage(self.store.create_novel("另一本", {})["id"]), [])
        self.assertIn(MARKER, fake.calls[0][1])
        self.assertIn(CONTENT.replace("\n", "\\n"), fake.calls[0][1])

    def test_invalid_ai_output_leaves_bible_and_chapter_unchanged(self):
        fake = FakeClient("[]")
        srv.service = NovelService(self.store, fake, self.config, ROOT)
        before = self.store.chapter_by_id(self.chapter["id"])

        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._post(
                f"/api/chapters/{self.chapter['id']}/foreshadowing/register",
                self._payload(),
            )

        self.assertEqual(caught.exception.code, 502)
        row, = self.store.usage(self.novel["id"])
        self.assertEqual((row["request_status"], row["usage_known"], row["input_tokens"]), ("failed", 1, 9))
        self.assertNotIn(MARKER, row["error"])
        after = self.store.chapter_by_id(self.chapter["id"])
        self.assertEqual(after["foreshadowing_resolved"], before["foreshadowing_resolved"])
        self.assertEqual(after["review"], before["review"])
        self.assertEqual(self.store.get_novel(self.novel["id"])["story_bible_version"], 1)

    def test_stale_story_bible_version_is_rejected_without_calling_ai(self):
        fake = FakeClient(json.dumps({"key": "new", "description": "新线索"}, ensure_ascii=False))
        srv.service = NovelService(self.store, fake, self.config, ROOT)
        stale_payload = self._payload(expectedBibleVersion=0)

        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._post(
                f"/api/chapters/{self.chapter['id']}/foreshadowing/register",
                stale_payload,
            )

        self.assertEqual(caught.exception.code, 409)
        self.assertEqual(fake.calls, [])
        self.assertEqual(self.store.usage(self.novel["id"]), [])
        self.assertEqual(self.store.get_novel(self.novel["id"])["story_bible_version"], 1)

    def test_story_bible_changed_during_ai_request_is_not_overwritten(self):
        def concurrent_update():
            self.store.update_bible(self.novel["id"], {
                "foreshadowing": [
                    {"key": "existing-open", "description": "仍然有效的旧伏笔", "status": "OPEN"},
                    {"key": "concurrent", "description": "并发写入", "status": "OPEN"},
                ],
            })

        fake = FakeClient(json.dumps({"key": "noise-sample-origin", "description": "篡改线索"}, ensure_ascii=False), concurrent_update)
        srv.service = NovelService(self.store, fake, self.config, ROOT)

        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._post(
                f"/api/chapters/{self.chapter['id']}/foreshadowing/register",
                self._payload(),
            )

        self.assertEqual(caught.exception.code, 409)
        chapter = self.store.chapter_by_id(self.chapter["id"])
        novel = self.store.get_novel(self.novel["id"])
        self.assertIn(MARKER, chapter["foreshadowing_resolved"])
        row, = self.store.usage(self.novel["id"])
        self.assertEqual((row["usage_known"], row["input_tokens"], row["output_tokens"]), (1, 9, 7))
        self.assertEqual(row["application_status"], "rejected")
        self.assertEqual(novel["story_bible_version"], 2)
        self.assertNotIn("noise-sample-origin", [item["key"] for item in novel["story_bible"]["foreshadowing"]])

    def test_register_timeout_is_unknown_and_retry_needs_a_new_action(self):
        from novel_agent.deepseek import DeepSeekError

        def interrupted():
            raise DeepSeekError("untrusted diagnostic", "first_byte_timeout")

        fake = FakeClient("", interrupted)
        srv.service = NovelService(self.store, fake, self.config, ROOT)
        path = f"/api/chapters/{self.chapter['id']}/foreshadowing/register"
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._post(path, self._payload())
        self.assertEqual(caught.exception.code, 502)
        row, = self.store.usage(self.novel["id"])
        self.assertEqual((row["usage_known"], row["request_status"]), (0, "failed"))
        self.assertNotIn("untrusted diagnostic", row["error"])
        self.assertEqual(self.store.usage_series(1)[0]["unknown_requests"], 1)
        self.assertEqual(len(fake.calls), 1)
        srv.service = NovelService(self.store, FakeClient('{"key":"ok","description":"after"}'), self.config, ROOT)
        self._post(path, self._payload())
        self.assertEqual(len(self.store.usage(self.novel["id"])), 2)

    def test_simultaneous_repair_call_only_pays_for_first_request(self):
        path = f"/api/chapters/{self.chapter['id']}/foreshadowing/register"
        failures = []

        def duplicate():
            fake.after_complete = None
            try:
                self._post(path, self._payload())
            except urllib.error.HTTPError as error:
                failures.append(error.code)

        fake = FakeClient('{"key":"one","description":"detail"}', duplicate)
        srv.service = NovelService(self.store, fake, self.config, ROOT)
        self._post(path, self._payload())
        self.assertEqual(failures, [409])
        self.assertEqual(len(fake.calls), 1)
        row, = self.store.usage(self.novel["id"])
        self.assertEqual(row["application_status"], "applied")

    def test_repair_routes_still_require_server_authentication(self):
        srv.config.auth_token = "test-token"
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._post(
                f"/api/chapters/{self.chapter['id']}/foreshadowing/clear",
                self._payload(),
            )
        self.assertEqual(caught.exception.code, 401)


if __name__ == "__main__":
    unittest.main()
