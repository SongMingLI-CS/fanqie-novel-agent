"""Frontend build selection for Python's static file handler."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from novel_agent import server


class StaticDirectoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_built_react_bundle_is_preferred_to_legacy_static(self):
        built = self.root / "frontend" / "dist"
        built.mkdir(parents=True)
        (built / "index.html").write_text("built", encoding="utf-8")
        (self.root / "static").mkdir()

        with patch.object(server, "ROOT", self.root):
            self.assertEqual(server.resolve_static_dir(""), built)

    def test_explicit_static_directory_overrides_build_and_legacy(self):
        explicit = self.root / "custom-ui"
        explicit.mkdir()
        (self.root / "frontend" / "dist").mkdir(parents=True)
        (self.root / "static").mkdir()

        with patch.object(server, "ROOT", self.root):
            self.assertEqual(server.resolve_static_dir(str(explicit)), explicit)

    def test_legacy_static_is_used_before_any_build_exists(self):
        legacy = self.root / "static"
        legacy.mkdir()

        with patch.object(server, "ROOT", self.root):
            self.assertEqual(server.resolve_static_dir(""), legacy)


if __name__ == "__main__":
    unittest.main()
