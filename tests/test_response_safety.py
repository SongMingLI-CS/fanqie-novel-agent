"""Exercise response boundaries offline, with no client, model or production data."""
import io
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from novel_agent import server
from novel_agent.deepseek import response_summary


class ResponseSafetyTests(unittest.TestCase):
    def setUp(self):
        # Other HTTP suites shut their own server down before our fake requests.
        self.enterContext(patch.object(server, "_STOP_EVENT", threading.Event()))

    def handler(self, path="/healthz"):
        handler = server.Handler.__new__(server.Handler)
        handler.requestline = "GET " + path + " HTTP/1.1"
        handler.request_version = "HTTP/1.1"
        handler.command = "GET"
        handler.path = path
        handler.close_connection = False
        handler.wfile = io.BytesIO()
        handler.send_response = Mock(wraps=handler.send_response)
        return handler

    def broken(self, path, at, failure=ConnectionAbortedError):
        handler = self.handler(path)
        handler.wfile = Mock()
        handler.wfile.write.side_effect = [None] * (at - 1) + [failure("offline disconnect")]
        return handler

    def test_json_disconnect_never_sends_another_response(self):
        for failure in (ConnectionAbortedError, BrokenPipeError, ConnectionResetError, TimeoutError):
            for at in (1, 2):
                with self.subTest(at=at, failure=failure), patch.object(server, "store") as store:
                    handler = self.broken("/healthz", at, failure)
                    with patch.object(server.logger, "error") as error:
                        handler.do_GET()
                    error.assert_not_called()
                    handler.send_response.assert_called_once_with(200)
                    self.assertTrue(handler.close_connection)
                    self.assertEqual(handler.wfile.write.call_count, at)
                    store.release_thread.assert_called_once_with()

    def test_static_and_download_disconnect_close_the_stream(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(server, "STATIC_DIR", Path(temp)):
            path = Path(temp) / "index.html"
            path.write_bytes(b"abc" * 50000)
            for at in (1, 2):
                static = self.broken("/", at)
                static._serve_static("/")
                self.assertTrue(static.close_connection)
                download = self.broken("/api/exports/id/download", at)
                with path.open("rb") as stream:
                    download._verified_file = Mock(return_value=stream)
                    download._download_export("id")
                    self.assertTrue(stream.closed)
                    self.assertTrue(download.close_connection)
                    self.assertEqual(download.wfile.write.call_count, at)

    @patch.object(server, "EventRepository")
    def test_event_header_body_and_flush_disconnect(self, repository):
        repo = repository.return_value
        repo.stream_cursor.return_value = (0, False)
        for at in (1, 2, 3):
            repo.read_since.side_effect = [[{"id": 1}], AssertionError("unexpected read")]
            handler = self.broken("/api/events", at)
            if at == 3:
                handler.wfile.flush.side_effect = ConnectionAbortedError()
            handler._stream_events("offline", "0")
            self.assertTrue(handler.close_connection)
            handler.send_response.assert_called_once_with(200)
            self.assertEqual(handler.wfile.write.call_count, min(2, at))

    def test_error_diagnostics_omit_query_and_exception_body(self):
        handler = self.handler("/api/search?q=private-query")
        handler._authorized = Mock(return_value=True)
        handler._route_get = Mock(side_effect=RuntimeError("private-draft"))
        with patch.object(server, "store"), self.assertLogs(server.logger, "INFO") as captured:
            handler.do_GET()
        handler.send_response.assert_called_once_with(500)
        logs = " ".join(captured.output)
        self.assertIn("RuntimeError", logs)
        self.assertIn("/api/search", logs)
        self.assertNotIn("private-query", logs)
        self.assertNotIn("private-draft", logs)
        self.assertNotIn(b"private-draft", handler.wfile.getvalue())

    @patch.object(server, "EventRepository")
    def test_backend_failure_after_event_headers_is_reported_once(self, repository):
        repo = repository.return_value
        repo.stream_cursor.return_value = (0, False)
        repo.read_since.side_effect = TimeoutError("private-backend-message")
        handler = self.handler("/api/events?novel_id=offline")
        handler._authorized = Mock(return_value=True)
        with patch.object(server, "store"), self.assertLogs(server.logger, "ERROR") as captured:
            handler.do_GET()
        self.assertTrue(handler.close_connection)
        self.assertIn("TimeoutError", " ".join(captured.output))
        handler.send_response.assert_called_once_with(200)
        self.assertNotIn(b"internal_error", handler.wfile.getvalue())

    def test_model_diagnostic_keeps_only_type_and_character_count(self):
        self.assertEqual(response_summary("未发表的章节"), "text(chars=6)")
        self.assertEqual(response_summary(""), "text(chars=0)")
        self.assertEqual(response_summary({"draft": "private"}), "non_text")
        self.assertLessEqual(len(response_summary("private", limit=4)), 4)
