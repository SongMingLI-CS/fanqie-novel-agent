"""Regression tests for the manual review/approve/export flow and the light
chapter-list API.

These cover defects that the original suite did not exercise:

* ``POST /api/chapters/<id>/review`` used to feed the *persisted* chapter row
  (snake_case: ``goal``/``state_changes``/``foreshadowing_added``) straight into
  :func:`novel_agent.reviewer.review`, which reads the *model* contract
  (``chapterGoal``/``stateChanges``/...). Every manual re-review therefore
  returned a bogus ``missing_chapter_goal`` blocking issue and flipped the
  chapter to ``FAILED``, dead-ending the edit -> review -> approve -> export
  pipeline.
* A manual re-review of an ``EXPORTED`` chapter used to demote it away from
  ``EXPORTED``, breaking the manual-publish gate.
* The review window included the chapter under review, so its own prose was
  reported as ``recent_chapter_overlap``.
* ``approve`` was gated only by the UI: the server accepted an unreviewed draft.
* An invalid run ``config`` created the job before being rejected.
* The chapter list always shipped every chapter's full prose body.
"""
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from novel_agent import server as srv
from novel_agent.config import Config
from novel_agent.reviewer import chapter_as_output, review
from novel_agent.service import NovelService
from novel_agent.store import Store

ROOT = Path(__file__).parents[1]


def chapter_raw(content="第一版正文，足够长的一句话用于重叠检测。\n\n第二段内容。", title="开端"):
    return json.dumps({
        "chapterNumber": 1, "title": title, "chapterGoal": "目标",
        "summary": "摘要", "beats": [{"goal": "g"}], "content": content,
        "charactersUsed": [], "eventsIntroduced": [], "foreshadowingAdded": [],
        "foreshadowingResolved": [], "stateChanges": [],
        "nextChapterHook": "钩子", "warnings": [],
    }, ensure_ascii=False)


class FakeClient:
    def __init__(self, raw):
        self.raw = raw

    def complete(self, *args):
        return self.raw, {"model": "t", "prompt_version": "novel-writer@2",
                          "input_tokens": 1, "output_tokens": 1, "duration_ms": 1,
                          "request_status": "succeeded"}


class ChapterAsOutputTests(unittest.TestCase):
    def test_row_aliases_map_to_the_model_contract(self):
        row = {
            "number": 3, "title": "t", "goal": "g", "content": "c",
            "hook": "h", "characters": ["a"], "events": ["e"],
            "foreshadowing_added": ["f"], "foreshadowing_resolved": ["r"],
            "state_changes": [{"character": "a"}],
        }
        out = chapter_as_output(row)
        self.assertEqual(out["chapterGoal"], "g")
        self.assertEqual(out["nextChapterHook"], "h")
        self.assertEqual(out["charactersUsed"], ["a"])
        self.assertEqual(out["eventsIntroduced"], ["e"])
        self.assertEqual(out["foreshadowingAdded"], ["f"])
        self.assertEqual(out["foreshadowingResolved"], ["r"])
        self.assertEqual(out["stateChanges"], [{"character": "a"}])
        self.assertEqual(out["chapterNumber"], 3)
        for stale in ("goal", "hook", "characters", "events",
                      "foreshadowing_added", "foreshadowing_resolved", "state_changes"):
            self.assertNotIn(stale, out)

    def test_review_of_a_normalised_row_passes(self):
        row = {"number": 1, "title": "开端", "goal": "主角登场",
               "content": "第一段正文。\n\n第二段正文。", "hook": "钩子",
               "review": {}, "proposed_state": {}}
        result = review(chapter_as_output(row), {}, [], 0)
        self.assertTrue(result["passed"], result["blockingIssues"])
        self.assertNotIn("missing_chapter_goal", result["blockingIssues"])

    def test_review_of_a_raw_row_still_reports_the_defect(self):
        # Documents *why* the normaliser exists: the raw row is missing the
        # camelCase keys the reviewer reads.
        row = {"number": 1, "title": "开端", "goal": "主角登场",
               "content": "第一段正文。\n\n第二段正文。", "hook": "钩子"}
        result = review(row, {}, [], 0)
        self.assertFalse(result["passed"])
        self.assertIn("missing_chapter_goal", result["blockingIssues"])


class StoreQueryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "db.sqlite3")
        self.novel = self.store.create_novel(
            "查询测试", {"styleRules": {"chapterLength": 0}, "mainline": "主线"}
        )

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def _generate(self, number, content):
        job, _ = self.store.create_job(self.novel["id"], number)
        raw = json.loads(chapter_raw(content))
        raw["chapterNumber"] = number
        NovelService(self.store, FakeClient(json.dumps(raw, ensure_ascii=False)),
                     Config(data_dir=Path(self.tmp.name)), ROOT).process(job)
        return self.store.chapter(self.novel["id"], number)

    def test_editing_an_inflight_generation_revokes_its_write_and_retry_rights(self):
        for number, running in ((1, True), (2, False)):
            nid = self.novel["id"]
            queued, _ = self.store.create_job(nid, number)
            job = self.store.claim_job() if running else queued
            chapter = self.store.chapter(nid, number)
            current = self.store.update_draft(
                chapter["id"], {"content": "人工稿"}, expected_updated_at=chapter["updated_at"]
            )
            self.assertEqual(self.store.get_job(job["id"])["status"], "CANCELLED")
            self.assertFalse(self.store.fail_job(job, "late error"))
            self.assertIsNone(self.store.claim_job())
            self.assertEqual(self.store.chapter_by_id(chapter["id"]), current)
            with self.assertRaisesRegex(ValueError, "chapter_busy|chapter_changed_since_load"):
                self.store.create_job(nid, number)

    def test_manual_edit_during_a_rewrite_preserves_the_new_draft(self):
        initial = self._generate(1, "第一段。\n\n第二段。")
        self.store.rewrite_chapter(initial["id"])
        job = self.store.claim_job()
        self.store.update_draft(initial["id"], {"content": "更新稿"})
        with self.assertRaisesRegex(ValueError, "job_lease_lost"):
            self.store.set_generation_status(job, "REVIEWING")
        self.assertFalse(self.store.fail_job(job, "late retry"))
        self.assertEqual(self.store.chapter_by_id(initial["id"])["content"], "更新稿")
        self.assertEqual(len(self.store.draft_history(initial["id"])), 2)
        self.assertIsNone(self.store.claim_job())

    def test_partial_usage_is_explicitly_unknown_even_with_zero_placeholders(self):
        nid = self.novel["id"]
        job, _ = self.store.create_job(nid, 1)
        svc = NovelService(self.store, FakeClient(""), Config(data_dir=Path(self.tmp.name)), ROOT)
        svc._observe(job, {"input_tokens": 0, "output_tokens": 0, "usage_known": False}, "chapter", 0)
        svc._observe(job, {"input_tokens": 0, "output_tokens": 0}, "chapter", 0)
        self.assertEqual([row["usage_known"] for row in self.store.usage(nid)], [1, 0])
        self.assertEqual(self.store.usage_series(1)[0]["unknown_requests"], 1)

    def test_recent_is_bounded_and_excludes_self_on_request(self):
        for number in range(1, 6):
            self._generate(number, "第 %d 章正文。\n\n第二段。" % number)
        tail = self.store.recent(self.novel["id"])
        self.assertEqual([c["number"] for c in tail], [3, 4, 5])
        window = self.store.recent(self.novel["id"], before=4)
        self.assertEqual([c["number"] for c in window], [1, 2, 3])
        self.assertEqual(self.store.recent(self.novel["id"], limit=0), [])

    def test_chapters_returns_every_chapter_in_order_with_decoded_json(self):
        self._generate(1, "甲。\n\n乙。")
        self._generate(2, "丙。\n\n丁。")
        chapters = self.store.chapters(self.novel["id"])
        self.assertEqual([c["number"] for c in chapters], [1, 2])
        self.assertIsInstance(chapters[0]["beats"], list)
        self.assertIsInstance(chapters[0]["review"], dict)
        self.assertTrue(chapters[0]["content"])

    def test_novels_list_includes_the_current_bible(self):
        novels = self.store.novels()
        self.assertEqual(len(novels), 1)
        self.assertEqual(novels[0]["story_bible"]["mainline"], "主线")

    def test_chapter_summaries_omit_bodies_but_report_their_length(self):
        chapter = self._generate(1, "长正文。\n\n第二段。")
        summaries = self.store.chapter_summaries(self.novel["id"])
        self.assertEqual(len(summaries), 1)
        self.assertEqual(summaries[0]["content"], "")
        self.assertEqual(summaries[0]["content_length"], len(chapter["content"]))
        self.assertEqual(summaries[0]["title"], chapter["title"])

    def test_chapter_summaries_support_query_and_recent_limit(self):
        for number in range(1, 6):
            self._generate(number, "第 %d 章。\n\n第二段。" % number)
        recent = self.store.chapter_summaries(self.novel["id"], limit=2)
        self.assertEqual([c["number"] for c in recent], [4, 5])
        hit = self.store.chapter_summaries(self.novel["id"], query="3")
        self.assertEqual([c["number"] for c in hit], [3])
        self.assertEqual(
            self.store.chapter_summaries(self.novel["id"], query="没有这样的章节"), []
        )

    def test_update_draft_rejects_terminal_chapters(self):
        job, _ = self.store.create_job(self.novel["id"], 1)
        NovelService(self.store, FakeClient(chapter_raw("正文。\n\n第二段。")),
                     Config(data_dir=Path(self.tmp.name)), ROOT).process(job)
        chapter = self.store.chapter(self.novel["id"], 1)
        self.store.db.execute(
            "UPDATE chapters SET status='PUBLISHED_MANUALLY' WHERE id=?", (chapter["id"],)
        )
        self.store.db.commit()
        with self.assertRaises(ValueError) as ctx:
            self.store.update_draft(chapter["id"], {"content": "篡改。"})
        self.assertEqual(str(ctx.exception), "chapter_is_terminal")
        self.assertEqual(
            self.store.chapter_by_id(chapter["id"])["content"], chapter["content"]
        )


class ReviewFlowHttpTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / "db.sqlite3")
        self.novel = self.store.create_novel("审查流程", {"styleRules": {"chapterLength": 0}})
        self._prev = (srv.config, srv.store, srv.service, srv.STATIC_DIR)
        srv.config = Config(data_dir=Path(self.tmp.name))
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
        srv.config, srv.store, srv.service, srv.STATIC_DIR = self._prev
        self.store.close()
        self.tmp.cleanup()

    def _request(self, method, path, data=None):
        body = None if data is None else json.dumps(data).encode("utf-8")
        req = urllib.request.Request(
            self.base + path, data=body,
            headers={"Content-Type": "application/json"} if body else {},
            method=method,
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _get(self, path):
        return self._request("GET", path)

    def _post(self, path, data=None):
        return self._request("POST", path, data if data is not None else {})

    def _patch(self, path, data):
        return self._request("PATCH", path, data)

    def _status_code(self, method, path, data=None):
        try:
            self._request(method, path, data)
        except urllib.error.HTTPError as exc:
            return exc.code
        return 200

    def _generate(self, number=1, content="第一版正文。\n\n第二段内容。", title="开端"):
        job, _ = self.store.create_job(self.novel["id"], number)
        raw = json.loads(chapter_raw(content, title))
        raw["chapterNumber"] = number
        NovelService(self.store, FakeClient(json.dumps(raw, ensure_ascii=False)),
                     Config(data_dir=Path(self.tmp.name)), ROOT).process(job)
        return self.store.chapter(self.novel["id"], number)


    def test_formal_export_and_manual_confirmation_need_current_approval(self):
        chapter = self._generate()
        base = "/api/chapters/" + chapter["id"]
        data = {"novelId": self.novel["id"], "chapterNumber": 1, "format": "txt"}
        self.assertEqual(self._status_code("POST", base + "/export", data), 409)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM export_jobs").fetchone()[0], 0)
        self._post(base + "/approve")
        receipt = self._post(base + "/export", data)
        Path(receipt["path"]).unlink()
        publication = {**data, "operator": "fixture", "platform": "offline"}
        self.assertEqual(self._status_code("POST", base + "/publish", publication), 409)
        self.assertEqual(self.store.get_novel(self.novel["id"])["current_chapter"], 0)
        self._post(base + "/export", data)
        self.store.update_bible(self.novel["id"], {"mainline": "变更"})
        self.assertEqual(self._status_code("POST", base + "/publish", publication), 409)
        self.assertEqual(self._status_code("POST", base + "/approve"), 409)
        self.assertEqual(self._status_code("POST", base + "/export", data), 409)
        self.assertTrue(self._post(base + "/review")["passed"])
        self.assertEqual(self.store.chapter_by_id(chapter["id"])["status"], "WAITING_APPROVAL")
        self._post(base + "/approve")
        self._post(base + "/export", data)
        result = self._post(base + "/publish", publication)
        self.assertEqual(result["status"], "PUBLISHED_MANUALLY")
        self.assertTrue(result["publish_record"].get("exportId"))
        self.assertTrue(result["publish_record"].get("draftId"))

    def test_stale_rewrite_and_rollback_never_mutate_or_log_success(self):
        chapter = self._generate()
        base = "/api/chapters/" + chapter["id"]
        self._patch(base, {"content": "我的第二稿。\n\n新段落。"})
        self._post(base + "/review")
        for action in ("rollback", "rewrite", "approve"):
            status = self._status_code("POST", base + "/" + action,
                                       {"version": 1, "expectedUpdatedAt": chapter["updated_at"]})
            self.assertEqual(status, 409, action)
        self.assertIn("第二稿", self.store.chapter_by_id(chapter["id"])["content"])
        self.assertFalse(any(item["action"] == "chapter_rollback" for item in self.store.audit_trail()))

    def test_edits_keep_generation_target_for_rereview(self):
        job, _ = self.store.create_job(self.novel["id"], 1, config={"targetWords": 1200})
        NovelService(self.store, FakeClient(chapter_raw()), Config(data_dir=Path(self.tmp.name)), ROOT).process(job)
        ch = self.store.chapter(self.novel["id"], 1)
        base = "/api/chapters/" + ch["id"]
        self._patch(base, {"title": "人工改名"})
        review_result = self._post(base + "/review")
        self.assertEqual(review_result["targetWords"], 1200)
        self.assertFalse(review_result["passed"])

    def test_approved_export_cannot_be_rewritten_in_place(self):
        ch = self._generate()
        base = "/api/chapters/" + ch["id"]
        self._post(base + "/approve")
        self._post(base + "/export", {"novelId": self.novel["id"], "chapterNumber": 1})
        self.assertEqual(self._status_code("POST", base + "/rewrite"), 409)
        self.assertEqual(self.store.chapter_by_id(ch["id"])["status"], "EXPORTED")

    def test_cancelling_rewrite_preserves_a_reviewable_old_draft(self):
        ch = self._generate()
        base = "/api/chapters/" + ch["id"]
        self._post(base + "/approve")
        job = self._post(base + "/rewrite")["job"]
        self._post("/api/jobs/" + job["id"] + "/cancel")
        self.assertEqual(self.store.chapter_by_id(ch["id"])["status"], "DRAFT_READY")
        self.assertEqual(self.store.chapter_by_id(ch["id"])["content"], ch["content"])
        self._post(base + "/export", {"novelId": self.novel["id"], "chapterNumber": 1})

    def test_choose_an_older_export_of_the_same_draft_after_reload(self):
        ch = self._generate()
        base = "/api/chapters/" + ch["id"]
        ids = {"novelId": self.novel["id"], "chapterNumber": 1}
        self.assertEqual(self._get(base + "/exports")["receipts"], [])
        self._post(base + "/approve")
        txt = self._post(base + "/export", {**ids, "format": "txt"})
        old_version = self._get(base)["updated_at"]
        md = self._post(base + "/export", {**ids, "format": "md"})
        again = self._post(base + "/export", {**ids, "format": "txt"})
        self.assertTrue(again["idempotent"])
        self.assertEqual(again["exportId"], txt["exportId"])
        current = self._get(base)["updated_at"]
        self.assertEqual(self._get(base + "/exports"), {
            **ids, "chapterId": ch["id"], "updatedAt": current, "receipts": [
                {"format": "txt", "exportId": txt["exportId"]},
                {"format": "md", "exportId": md["exportId"]},
            ],
        })
        body = {**ids, "platform": "offline", "operator": "fixture", "exportId": txt["exportId"],
                "expectedUpdatedAt": current, "publishedAt": "2026-01-01T00:00:00Z"}
        for invalid in (None, "", " ", 1):
            self.assertEqual(self._status_code("POST", base + "/publish", {**body, "exportId": invalid}), 400)
        self.assertEqual(self._status_code("POST", base + "/publish", {**body, "expectedUpdatedAt": old_version}), 409)
        result = self._post(base + "/publish", body)
        self.assertEqual(result["publish_record"]["exportId"], txt["exportId"])
        self.assertEqual(result["publish_record"]["fileSha256"], self.store.export_receipt(txt["exportId"])["sha256"])
        self.assertEqual(self._post(base + "/manual-publish", body)["publish_record"], result["publish_record"])
        self.assertEqual(self._get(base + "/exports")["receipts"], [])

    def test_export_choices_exclude_damaged_superseded_and_old_draft_files(self):
        ch = self._generate()
        base = "/api/chapters/" + ch["id"]
        ids = {"novelId": self.novel["id"], "chapterNumber": 1}
        self._post(base + "/approve")
        txt = self._post(base + "/export", {**ids, "format": "txt"})
        md = self._post(base + "/export", {**ids, "format": "md"})
        Path(txt["path"]).write_bytes(b"modified")
        self.assertEqual(self._get(base + "/exports")["receipts"], [{"format": "md", "exportId": md["exportId"]}])
        body = {**ids, "operator": "fixture", "platform": "manual", "exportId": txt["exportId"]}
        self.assertEqual(self._status_code("POST", base + "/publish", body), 409)
        replacement = self._post(base + "/export", {**ids, "format": "txt"})
        self.assertNotEqual(txt["exportId"], replacement["exportId"])
        self.assertEqual(self._get(base + "/exports")["receipts"][0]["exportId"], replacement["exportId"])
        self._patch(base, {"content": "第二稿正文。\n\n第二段内容。"})
        self.assertEqual(self._get(base + "/exports")["receipts"], [])
        self.assertTrue(self._post(base + "/review")["passed"])
        self._post(base + "/approve")
        fresh = self._post(base + "/export", {**ids, "format": "txt"})
        self.assertEqual(self._get(base + "/exports")["receipts"], [{"format": "txt", "exportId": fresh["exportId"]}])
        self.assertEqual(self._status_code("POST", base + "/publish", {**body, "exportId": md["exportId"]}), 409)

    def test_identical_confirmation_retry_reuses_result_after_a_lost_reply(self):
        ch = self._generate()
        base = "/api/chapters/" + ch["id"]
        ids = {"novelId": self.novel["id"], "chapterNumber": 1}
        self._post(base + "/approve")
        receipt = self._post(base + "/export", ids)
        version = self.store.chapter_by_id(ch["id"])["updated_at"]
        request = {**ids, "operator": "fixture", "platform": "offline",
                   "publishedAt": "2026-01-01T00:00:00Z", "expectedUpdatedAt": version}
        first = self._post(base + "/publish", request)
        second = self._post(base + "/manual-publish", request)
        self.assertEqual(first["publish_record"], second["publish_record"])
        self.assertEqual(first["updated_at"], second["updated_at"])
        self.assertEqual(first["publish_record"]["exportId"], receipt["exportId"])
        self.assertEqual(self.store.get_novel(self.novel["id"])["story_bible_version"], 2)
        for field in ("operator", "platform", "notes", "externalUrl", "exportId", "expectedUpdatedAt", "publishedAt"):
            self.assertEqual(self._status_code("POST", base + "/publish",
                                              {**request, field: "different"}), 409, field)
        for table in ("publish_records", "publish_jobs"):
            self.assertEqual(self.store.db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 1)
        self.assertEqual(len(self.store.audit_trail(action="chapter_published")), 1)

    def test_retry_does_not_throw_away_an_externally_edited_copy(self):
        ch = self._generate()
        base = "/api/chapters/" + ch["id"]
        data = {"novelId": self.novel["id"], "chapterNumber": 1, "format": "txt"}
        self._post(base + "/approve")
        first = self._post(base + "/export", data)
        path = Path(first["path"])
        approved = path.read_bytes()
        path.write_bytes(b"local author annotations")
        fresh = self._post(base + "/export", data)
        self.assertEqual(path.read_bytes(), b"local author annotations")
        self.assertNotEqual(fresh["path"], first["path"])
        self.assertEqual(Path(fresh["path"]).read_bytes(), approved)
        self.assertFalse(fresh["idempotent"])
        self.assertTrue(self._post(base + "/export", data)["idempotent"])
        self.assertEqual(self._status_code("GET", first["downloadUrl"]), 404)
        self.assertEqual(self._status_code("POST", base + "/publish", {
            **data, "operator": "a", "platform": "manual", "exportId": first["exportId"]}), 409)
        with urllib.request.urlopen(self.base + fresh["downloadUrl"], timeout=5) as response:
            self.assertEqual(response.read(), approved)

    def test_live_export_has_one_owner_and_expired_writer_cannot_overwrite(self):
        ch = self._generate()
        base = "/api/chapters/" + ch["id"]
        body = {"novelId": self.novel["id"], "chapterNumber": 1, "format": "txt"}
        approved = self._post(base + "/approve")
        stale, _ = self.store.create_export_job(approved, "txt")
        self.assertEqual(self._status_code("POST", base + "/export", body), 409)
        self.store.db.execute("UPDATE export_jobs SET updated_at=? WHERE id=?",
                              ("2000-01-01T00:00:00+00:00", stale["id"]))
        fresh = self._post(base + "/export", body)
        self.assertNotEqual(fresh["exportId"], stale["id"])
        with self.assertRaisesRegex(ValueError, "chapter_changed_since_load"):
            self.store.complete_export_job(stale, Path(fresh["path"]))
        self.store.fail_export_job(stale, "late")
        self.assertEqual(self.store.db.execute(
            "SELECT status FROM export_jobs WHERE id=?", (stale["id"],)).fetchone()[0], "SUPERSEDED")
        self.assertEqual(self.store.current_receipt(approved)["id"], fresh["exportId"])

    def test_approval_does_not_reopen_publication_or_export(self):
        chapter = self._generate()
        path = "/api/chapters/" + chapter["id"]
        self._publish(chapter)
        self.assertEqual(self._status_code("POST", path + "/approve"), 409)
        self.assertEqual(self.store.chapter_by_id(chapter["id"])["status"], "PUBLISHED_MANUALLY")

    def test_route_identity_cannot_be_changed_by_body(self):
        first = self._generate()
        second = self._generate(2, "另一个章节。\n\n另一个段落。")
        base = "/api/chapters/" + first["id"]
        data = {"novelId": self.novel["id"], "chapterNumber": 2, "format": "txt"}
        self.assertEqual(self._status_code("POST", base + "/export", data), 409)
        self.assertEqual(self.store.chapter_by_id(second["id"])["status"], "WAITING_APPROVAL")
        self._post("/api/chapters/" + second["id"] + "/approve")
        self._post("/api/chapters/" + second["id"] + "/export", data)
        self.assertEqual(self._status_code("POST", base + "/publish",
                         {**data, "operator": "tester", "platform": "fixture"}), 409)
        self.assertEqual(self.store.chapter_by_id(second["id"])["status"], "EXPORTED")

    def test_export_follows_draft_and_rebuilds_missing_or_damaged_file(self):
        chapter = self._generate()
        base = "/api/chapters/" + chapter["id"]
        data = {"novelId": self.novel["id"], "chapterNumber": 1, "format": "txt"}
        self._post(base + "/approve")
        initial = self._post(base + "/export", data)
        first = Path(initial["path"])
        original = first.read_bytes()
        self.assertTrue(self._post(base + "/export", data)["idempotent"])
        first.unlink()
        repaired = self._post(base + "/export", data)
        self.assertFalse(repaired["idempotent"])
        self.assertFalse(first.exists())
        replacement = Path(repaired["path"])
        self.assertEqual(replacement.read_bytes(), original)
        replacement.write_text("synthetic damage", encoding="utf8")
        recovered = self._post(base + "/export", data)
        self.assertFalse(recovered["idempotent"])
        self.assertEqual(replacement.read_text("utf8"), "synthetic damage")
        first = Path(recovered["path"])
        self.assertEqual(first.read_bytes(), original)
        self._patch(base, {"content": "第二稿内容。\n\n不同的结尾。"})
        self.assertTrue(self._post(base + "/review")["passed"])
        self._post(base + "/approve")
        latest = self._post(base + "/export", data)
        self.assertFalse(latest["idempotent"])
        second = Path(latest["path"])
        self.assertNotEqual(second, first)
        self.assertIn("第二稿内容", second.read_text("utf8"))
        self.assertEqual(first.read_bytes(), original)
        self.assertEqual(self.store.chapter_by_id(chapter["id"])["status"], "EXPORTED")
        with urllib.request.urlopen(self.base + latest["downloadUrl"], timeout=5) as reply:
            self.assertIn("attachment", reply.headers["Content-Disposition"])
            self.assertEqual(reply.read(), second.read_bytes())
        self.assertEqual(self._status_code("GET", "/api/exports/absent/download"), 404)

    def test_late_review_and_story_bible_edits_are_rejected(self):
        chapter = self._generate()
        cid = chapter["id"]
        self.store.update_draft(cid, {"content": "新编辑内容。\n\n第二节。"})
        with self.assertRaisesRegex(ValueError, "chapter_changed_since_load"):
            self.store.record_review(cid, chapter["review"], expected_updated_at=chapter["updated_at"])
        self.assertEqual(self.store.chapter_by_id(cid)["review"], {})
        path = "/api/novels/" + self.novel["id"] + "/story-bible"
        base = self.novel["story_bible_version"]
        self._patch(path, {"storyBible": {"mainline": "新版"}, "expectedBibleVersion": base})
        self.assertEqual(self._status_code("PATCH", path, {
            "storyBible": {"mainline": "过期内容"}, "expectedBibleVersion": base
        }), 409)
        self.assertEqual(self.store.get_novel(self.novel["id"])["story_bible"]["mainline"], "新版")

    def test_concurrent_edit_during_export_does_not_promote_new_text(self):
        chapter = self._generate()
        cid = chapter["id"]
        original = srv.export_chapter

        def edit_during_io(*args):
            path = original(*args)
            self.store.update_draft(cid, {"content": "生成文件时再次编辑。\n\n第二段。"})
            return path

        self._post("/api/chapters/" + cid + "/approve")
        srv.export_chapter = edit_during_io
        try:
            status = self._status_code("POST", "/api/chapters/" + cid + "/export",
                                       {"novelId": self.novel["id"], "chapterNumber": 1})
        finally:
            srv.export_chapter = original
        self.assertEqual(status, 409)
        self.assertEqual(self.store.chapter_by_id(cid)["status"], "REVIEWING")
        jobs = self.store.db.execute(
            "SELECT status FROM export_jobs WHERE chapter_id=?", (cid,)
        ).fetchall()
        self.assertEqual([row[0] for row in jobs], ["FAILED"])

    def test_duplicate_request_never_overwrites_a_pending_run_configuration(self):
        path = "/api/novels/" + self.novel["id"] + "/chapters/generate"
        one = {"chapterNumber": 1, "config": {"targetWords": 2222, "autoExportTxt": False}}
        result = self._post(path, one)
        self.assertEqual(self._post(path, one)["id"], result["id"])
        self.assertEqual(self._status_code("POST", path, {
            "chapterNumber": 1, "config": {"targetWords": 3333}
        }), 409)
        self.assertEqual(json.loads(self.store.get_job(result["id"])["config"]), one["config"])

    def test_server_side_chapter_search_and_recent_limit(self):
        titles = ["开端", "试炼", "觉醒", "试炼再现", "终局"]
        for index, title in enumerate(titles, start=1):
            self._generate(index, "第 %d 章正文。\n\n第二段。" % index, title)

        base = "/api/novels/" + self.novel["id"] + "/chapters?light=1"
        hits = self._get(base + "&q=" + urllib.parse.quote("试炼"))
        self.assertEqual([c["number"] for c in hits], [2, 4])

        by_number = self._get(base + "&q=3")
        self.assertEqual([c["number"] for c in by_number], [3])

        missing = self._get(base + "&q=" + urllib.parse.quote("不存在的情节"))
        self.assertEqual(missing, [])

        # No query + limit -> the most recent window, oldest first.
        recent = self._get(base + "&limit=2")
        self.assertEqual([c["number"] for c in recent], [4, 5])


    def test_edit_then_rereview_then_approve_then_export(self):
        chapter = self._generate()
        self.assertEqual(chapter["status"], "WAITING_APPROVAL")
        cid = chapter["id"]

        edited = self._patch("/api/chapters/" + cid, {"content": "改写后的正文。\n\n另一个段落。"})
        self.assertEqual(edited["status"], "REVIEWING")
        self.assertEqual(edited["review"], {})

        result = self._post("/api/chapters/" + cid + "/review")
        self.assertTrue(result["passed"], result["blockingIssues"])
        self.assertNotIn("missing_chapter_goal", result["blockingIssues"])
        self.assertNotIn("recent_chapter_overlap", result["blockingIssues"])
        self.assertEqual(self.store.chapter_by_id(cid)["status"], "WAITING_APPROVAL")

        approved = self._post("/api/chapters/" + cid + "/approve")
        self.assertEqual(approved["status"], "DRAFT_READY")

        exported = self._post("/api/chapters/" + cid + "/export",
                              {"novelId": self.novel["id"], "chapterNumber": 1, "format": "txt"})
        self.assertEqual(exported["status"], "EXPORTED")
        self.assertTrue(Path(exported["path"]).is_file())

    def test_rereview_reports_the_goal_from_the_persisted_row(self):
        chapter = self._generate()
        self.assertEqual(chapter["goal"], "目标")
        result = self._post("/api/chapters/" + chapter["id"] + "/review")
        self.assertTrue(result["passed"], result["blockingIssues"])

    def test_rereview_does_not_treat_own_prose_as_recent_overlap(self):
        self._generate(1, "第一章独有句子内容。\n\n第二段。")
        chapter = self._generate(2, "第二章独有句子内容。\n\n第二段。")
        result = self._post("/api/chapters/" + chapter["id"] + "/review")
        self.assertTrue(result["passed"], result["blockingIssues"])

    def test_rereview_of_an_exported_chapter_keeps_it_exported(self):
        chapter = self._generate()
        cid = chapter["id"]
        self._post("/api/chapters/" + cid + "/approve")
        self._post("/api/chapters/" + cid + "/export",
                   {"novelId": self.novel["id"], "chapterNumber": 1, "format": "txt"})
        self._post("/api/chapters/" + cid + "/review")
        self.assertEqual(self.store.chapter_by_id(cid)["status"], "EXPORTED")

    def _publish(self, chapter):
        self._post("/api/chapters/" + chapter["id"] + "/approve")
        self._post("/api/chapters/" + chapter["id"] + "/export",
                   {"novelId": self.novel["id"], "chapterNumber": chapter["number"],
                    "format": "txt"})
        return self._post("/api/chapters/" + chapter["id"] + "/publish",
                          {"novelId": self.novel["id"],
                           "chapterNumber": chapter["number"],
                           "platform": "番茄小说", "operator": "tester"})

    def test_published_chapter_body_is_frozen(self):
        chapter = self._generate()
        published = self._publish(chapter)
        self.assertEqual(published["status"], "PUBLISHED_MANUALLY")

        code = self._status_code("PATCH", "/api/chapters/" + chapter["id"],
                                 {"content": "被篡改的正文。"})
        self.assertEqual(code, 409)

        after = self.store.chapter_by_id(chapter["id"])
        self.assertEqual(after["status"], "PUBLISHED_MANUALLY")
        self.assertEqual(after["content"], chapter["content"])

    def test_published_chapter_cannot_be_rolled_back(self):
        chapter = self._generate()
        self._publish(chapter)
        self.assertEqual(
            self._status_code("POST", "/api/chapters/" + chapter["id"] + "/rollback",
                              {"version": 1}),
            409,
        )

    def test_approve_is_rejected_without_a_passing_review(self):
        chapter = self._generate()
        cid = chapter["id"]
        self._patch("/api/chapters/" + cid, {"content": "改写正文。\n\n第二段。"})
        self.assertEqual(self._status_code("POST", "/api/chapters/" + cid + "/approve"), 409)
        self.assertEqual(self.store.chapter_by_id(cid)["status"], "REVIEWING")

    def test_invalid_run_config_does_not_create_a_job(self):
        code = self._status_code(
            "POST",
            "/api/novels/" + self.novel["id"] + "/chapters/generate",
            {"chapterNumber": 1, "config": {"targetWords": "abc"}},
        )
        self.assertEqual(code, 400)
        self.assertEqual(self.store.jobs(self.novel["id"]), [])

    def test_light_chapter_list_omits_bodies(self):
        chapter = self._generate(1, "很长的正文内容。\n\n第二段。")
        full = self._get("/api/novels/" + self.novel["id"] + "/chapters")
        light = self._get("/api/novels/" + self.novel["id"] + "/chapters?light=1")
        self.assertEqual(full[0]["content"], chapter["content"])
        self.assertEqual(light[0]["content"], "")
        self.assertEqual(light[0]["content_length"], len(chapter["content"]))
        self.assertEqual(light[0]["title"], full[0]["title"])
        self.assertEqual(light[0]["status"], full[0]["status"])

    def test_directory_view_has_only_reader_navigation_fields(self):
        first = self._generate(1, "单元测试正文" * 100, "山谷")
        self._generate(2, "下一章内容。", "古塔")
        base = "/api/novels/" + self.novel["id"] + "/chapters?light=1&view=directory"
        data = self._get(base + "&limit=1")
        self.assertEqual([item["number"] for item in data], [2])
        hit = self._get(base + "&q=" + urllib.parse.quote("山谷"))
        self.assertEqual(len(hit), 1)
        self.assertEqual(set(hit[0]), {
            "id", "novel_id", "number", "title", "status", "updated_at", "content_length",
        })
        self.assertEqual(hit[0]["id"], first["id"])
        self.assertEqual(hit[0]["content_length"], len(first["content"]))
        self.assertEqual(hit[0]["updated_at"], first["updated_at"])
        full = self._get("/api/chapters/" + first["id"])
        self.assertEqual(full["content"], first["content"])
        self.assertIn("review", full)

    def test_directory_defaults_to_the_recent_500_and_keeps_old_light_clients(self):
        nid = self.novel["id"]
        with self.store.tx():
            self.store.db.executemany(
                "INSERT INTO chapters(id,novel_id,number,title,status,content,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?,?,?)",
                [(str(n), nid, n, f"章节{n}", "DRAFT_READY", "合成📖", "t", "t") for n in range(1, 502)],
            )
        base = f"/api/novels/{nid}/chapters?light=1"
        directory = self._get(base + "&view=directory")
        self.assertEqual([c["number"] for c in directory], list(range(2, 502)))
        self.assertEqual(directory[0]["content_length"], 3)
        earlier = self._get(base + "&view=directory&q=" + urllib.parse.quote("章节1"))
        self.assertEqual(earlier[0]["number"], 1)
        old = self._get(base)
        self.assertEqual(len(old), 501)
        self.assertEqual(old[0]["content"], "")
        self.assertIn("review", old[0])

    def test_chapter_detail_endpoint_backs_the_light_list(self):
        chapter = self._generate()
        detail = self._get("/api/chapters/" + chapter["id"])
        self.assertEqual(detail["content"], chapter["content"])

    def test_export_io_failure_is_recorded_and_reported(self):
        chapter = self._generate()

        def boom(*args, **kwargs):
            raise OSError("simulated disk failure")

        original = srv.export_chapter
        self._post("/api/chapters/" + chapter["id"] + "/approve")
        srv.export_chapter = boom
        try:
            code = self._status_code(
                "POST", "/api/chapters/" + chapter["id"] + "/export",
                {"novelId": self.novel["id"], "chapterNumber": 1, "format": "txt"},
            )
        finally:
            srv.export_chapter = original

        self.assertEqual(code, 500)
        job = self.store.export_job(chapter, "txt")
        self.assertEqual(job["status"], "FAILED")
        self.assertIn("OSError", job["error"])
        # The chapter must not be marked exported when no file was written.
        self.assertNotEqual(self.store.chapter_by_id(chapter["id"])["status"], "EXPORTED")

    def test_invalid_config_does_not_corrupt_an_existing_job(self):
        self._post("/api/novels/" + self.novel["id"] + "/chapters/generate",
                   {"chapterNumber": 1})
        self.assertEqual(len(self.store.jobs(self.novel["id"])), 1)
        code = self._status_code(
            "POST", "/api/novels/" + self.novel["id"] + "/chapters/generate",
            {"chapterNumber": 2, "config": {"stages": "outline"}},
        )
        self.assertEqual(code, 400)
        self.assertEqual(len(self.store.jobs(self.novel["id"])), 1)

    def test_rewrite_blocks_old_review_until_an_author_edit_revokes_the_claim(self):
        original = self._generate()
        cid = original["id"]
        base = "/api/chapters/" + cid
        rewrite = self._post(base + "/rewrite")["job"]
        self.assertEqual(self._status_code("POST", base + "/review", {}), 409)
        job = self.store.claim_job()
        self.assertEqual(job["id"], rewrite["id"])
        self.store.set_generation_status(job, "REVIEWING")
        during = self.store.chapter_by_id(cid)
        version = {"expectedUpdatedAt": during["updated_at"]}
        self.assertEqual(self._status_code("POST", base + "/review", version), 409)
        self.assertEqual(self._status_code("POST", base + "/approve", version), 409)
        self.assertEqual(self._status_code("PATCH", base, {
            "content": "stale", "expectedUpdatedAt": original["updated_at"],
        }), 409)
        self.assertEqual(self.store.get_job(job["id"])["status"], "RUNNING")
        self.assertEqual(self.store.chapter_by_id(cid), during)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM review_results").fetchone()[0], 1)

        edited = self._patch(base, {**version, "content": "作者保留的修订稿。"})
        self.assertEqual(self.store.get_job(job["id"])["status"], "CANCELLED")
        self.assertFalse(self.store.fail_job(job, "late failure"))
        with self.assertRaisesRegex(ValueError, "job_lease_lost"):
            self.store.set_generation_status(job, "GENERATING")
        self.assertTrue(self._post(base + "/review", {"expectedUpdatedAt": edited["updated_at"]})["passed"])
        self._post(base + "/approve")
        ids = {"novelId": self.novel["id"], "chapterNumber": 1}
        receipt = self._post(base + "/export", ids)
        published = self._post(base + "/manual-publish", {
            **ids, "platform": "fixture", "operator": "author", "exportId": receipt["exportId"],
        })
        self.assertEqual(published["status"], "PUBLISHED_MANUALLY")
        self.assertEqual(published["content"], edited["content"])

    def test_rewrite_cannot_deliver_overlapping_legacy_states(self):
        # Recreate an old workspace where a review already raced with the worker.
        ch = self._generate()
        cid = ch["id"]
        base = "/api/chapters/" + cid
        ids = {"novelId": self.novel["id"], "chapterNumber": 1}
        self._post(base + "/approve")
        receipt = self._post(base + "/export", ids)
        db = self.store.db

        def legacy_state(status):
            db.execute("UPDATE chapters SET status=? WHERE id=?", (status, cid))

        legacy_state("DRAFT_READY")
        self._post(base + "/rewrite")
        owner = self.store.claim_job()
        legacy_state("WAITING_APPROVAL")
        self.assertEqual(self._status_code("POST", base + "/approve", {}), 409)
        legacy_state("DRAFT_READY")
        self.assertEqual(self._status_code("POST", base + "/export", {**ids, "format": "md"}), 409)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM export_jobs").fetchone()[0], 1)
        legacy_state("EXPORTED")
        publication = {**ids, "operator": "tester", "platform": "offline", "exportId": receipt["exportId"]}
        for route in ("/publish", "/manual-publish"):
            self.assertEqual(self._status_code("POST", base + route, publication), 409)
        self.assertEqual(self.store.get_novel(self.novel["id"])["current_chapter"], 0)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM publish_records").fetchone()[0], 0)
        with self.assertRaisesRegex(ValueError, "chapter_busy"):
            self.store.set_generation_status(owner, "GENERATING")
        with self.assertRaisesRegex(ValueError, "chapter_busy"):
            self.store.save_generation(owner, json.loads(chapter_raw("late")), "", {"passed": True}, {}, {})
        self.assertEqual(self.store.chapter_by_id(cid)["content"], ch["content"])
        self.assertTrue(self.store.cancel_job(owner["id"]))
        self.assertEqual(self._post(base + "/publish", publication)["status"], "PUBLISHED_MANUALLY")


if __name__ == "__main__":
    unittest.main()
