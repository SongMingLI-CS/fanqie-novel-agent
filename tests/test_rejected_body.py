"""Rejected writes must deliver their HTTP error even when a body was sent."""
import json
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import Mock, patch

from novel_agent import server as srv
from novel_agent.config import Config
from novel_agent.demo import DemoServer
from novel_agent.store import Store


class RejectedBodyTests(unittest.TestCase):
    def test_slow_rejected_body_drain_has_a_total_deadline(self):
        handler = srv.Handler.__new__(srv.Handler)
        handler.headers = {'Content-Length': '10'}
        handler.connection = Mock()
        handler.connection.gettimeout.return_value = None
        handler.rfile = Mock()
        handler._error = Mock()
        elapsed = [0.0]

        def slow_chunk(size):
            elapsed[0] += 1.0
            return b'x'

        handler.rfile.read1.side_effect = slow_chunk
        with patch.object(srv, 'authorize', return_value=False), patch.object(
            srv.time, 'monotonic', side_effect=lambda: elapsed[0],
        ):
            self.assertFalse(handler._authorized())
        self.assertEqual(elapsed[0], 2.0)
        handler._error.assert_called_once_with(401, 'unauthorized', 'Authentication required')
        handler.connection.settimeout.assert_called_with(None)

    def test_unauthenticated_write_body_returns_401_without_creating_data(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / 'test.sqlite3')
            server = None
            try:
                server = DemoServer(store, Config(data_dir=Path(directory), host='127.0.0.1', port=0))
                srv.config.auth_token = 'test-only-token'
                for method in ('POST', 'PATCH'):
                    with self.subTest(method=method):
                        request = urllib.request.Request(
                            server.base + '/api/novels', method=method,
                            data=json.dumps({'title': 'rejected', 'body': 'x' * 65536}).encode(),
                            headers={'Content-Type': 'application/json'},
                        )
                        with self.assertRaises(urllib.error.HTTPError) as caught:
                            urllib.request.urlopen(request, timeout=5)
                        self.assertEqual(caught.exception.code, 401)
                        self.assertEqual(json.load(caught.exception)['code'], 'unauthorized')
                self.assertEqual(store.novels(), [])
            finally:
                if server is not None:
                    server.close()
                store.close()


if __name__ == '__main__':
    unittest.main()
