"""Verify the package data contract without installing or invoking model APIs."""

import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

from novel_agent import resources
from novel_agent.prompts import PromptManager


class DistributionTests(unittest.TestCase):
    def test_wheel_manifest_matches_runtime_assets(self):
        root = Path(__file__).resolve().parents[1]
        conf = tomllib.loads((root / "pyproject.toml").read_text("utf-8"))["tool"]["setuptools"]
        for folder, wanted in (
            ("static", {"app.js", "app.css", "index.html"}),
            ("prompts", {p.name for p in (root / "prompts").glob("*.md")}),
            ("references", set(resources.REFERENCE_FILES)),
        ):
            package = f"novel_agent._bundle.{folder}"
            self.assertIn(package, conf["packages"])
            self.assertEqual(set(conf["package-data"][package]), wanted)
            for name in wanted:
                self.assertTrue((root / conf["package-dir"][package] / name).is_file(), name)

    def test_packaged_resources_use_private_bundle_and_data_is_user_owned(self):
        with tempfile.TemporaryDirectory() as directory:
            bundle = Path(directory) / "_bundle"
            (bundle / "prompts").mkdir(parents=True)
            (bundle / "prompts" / "system.md").write_text("fixture", encoding="utf-8")
            with patch.object(resources, "_BUNDLE", bundle):
                self.assertEqual(PromptManager().system(), "fixture")
                self.assertEqual(resources.reference_dir(bundle), bundle / "references")
                self.assertEqual(resources.default_data_dir(), Path.home() / ".novel-agent" / "data")
            self.assertEqual(resources.reference_dir(Path(directory)),
                             Path(directory) / ".agents/skills/novel-writer/references")
