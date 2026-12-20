"""Locate package-owned runtime resources independently of the launch directory."""

from pathlib import Path

_PACKAGE = Path(__file__).resolve().parent
_BUNDLE = _PACKAGE / "_bundle"
REFERENCE_FILES = ("story-bible.md", "style-rules.md", "chapter-template.md", "review-rubric.md")


def resource_root():
    return _BUNDLE if _BUNDLE.is_dir() else _PACKAGE.parent


def reference_dir(root):
    if root == _BUNDLE:
        return root / "references"
    return root / ".agents" / "skills" / "novel-writer" / "references"


def default_data_dir():
    if _BUNDLE.is_dir():
        return Path.home() / ".novel-agent" / "data"
    return _PACKAGE.parent / "data"
