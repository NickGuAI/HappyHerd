import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/check_memory.py"
SPEC = importlib.util.spec_from_file_location("check_memory", SCRIPT)
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)


class CheckMemoryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.commander = self.root / "commander"
        self.memory = self.commander / "agentcontext/memory"
        self.memory.mkdir(parents=True)
        self.contents = {
            "COMMANDER.md": b"# Fixture commander\n",
            "agentcontext/memory/0-observations.jsonl": b'{"text":"first"}\n{"text":"second"}\n{"text":"third"}\n',
            "agentcontext/memory/1-working-memory.md": b"# Current work\n",
            "agentcontext/memory/2-long-term-memory.md": b"# Durable lesson\n",
            "notes/1-working-memory.md": b"Protected source\n",
        }
        for name, content in self.contents.items():
            (self.commander / name).parent.mkdir(parents=True, exist_ok=True)
            (self.commander / name).write_bytes(content)
        owner = self.root / "skills/systemops-preserve-ai-state/scripts/secret_patterns.py"
        owner.parent.mkdir(parents=True)
        owner.write_text('import re\nSECRET_PATTERNS = [re.compile("FAKE_SECRET")]\n')
        self.owner = owner
        self.script = self.root / "skills/commander-memory-cleanup/scripts/check_memory.py"
        self.baseline = self.root / "before.json"
        status, output = self.run_checker("--before")
        self.assertEqual(status, 0)
        self.assertEqual(set(json.loads(output)), {"COMMANDER.md", "notes/1-working-memory.md"})
        self.baseline.write_text(output, encoding="utf-8")

    def run_checker(self, *args):
        output = io.StringIO()
        with mock.patch.object(checker, "__file__", str(self.script)), \
                mock.patch.object(Path, "home", return_value=self.root), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            status = checker.main([str(self.commander), *map(str, args)])
        return status, output.getvalue()

    def test_pass_and_no_memory_writes(self):
        status, output = self.run_checker(self.baseline)
        self.assertEqual(status, 0)
        self.assertIn("PASS", output)
        self.assertEqual({str(path.relative_to(self.commander)): path.read_bytes()
                          for path in self.commander.rglob("*") if path.is_file()}, self.contents)

    def test_empty_oversize_and_secret_in_each_memory_file(self):
        for name in ("1-working-memory.md", "2-long-term-memory.md"):
            for content in (b"", b" \n", b"x" * 65537, b"FAKE_SECRET"):
                with self.subTest(name=name, content_size=len(content)):
                    path = self.memory / name
                    original = path.read_bytes()
                    path.write_bytes(content)
                    status, output = self.run_checker(self.baseline)
                    self.assertEqual(status, 1)
                    self.assertNotIn("FAKE_SECRET", output)
                    path.write_bytes(original)

    def test_size_limit_is_in_bytes_and_inclusive(self):
        path = self.memory / "1-working-memory.md"
        path.write_bytes(b"x" * 65536)
        self.assertEqual(self.run_checker(self.baseline)[0], 0)
        path.write_text("é" * 32769, encoding="utf-8")
        self.assertEqual(self.run_checker(self.baseline)[0], 1)

    def test_changed_protected_files_fail(self):
        for name in ("COMMANDER.md", "notes/1-working-memory.md"):
            with self.subTest(name=name):
                path = self.commander / name
                path.write_bytes(b"changed\n")
                self.assertEqual(self.run_checker(self.baseline)[0], 1)
                path.write_bytes(self.contents[name])

    def test_added_and_deleted_protected_files_fail(self):
        added = self.commander / "RULE_CANDIDATES.md"
        added.write_bytes(b"Outside the allowed memory directory\n")
        self.assertEqual(self.run_checker(self.baseline)[0], 1)
        added.unlink()
        (self.commander / "notes/1-working-memory.md").unlink()
        self.assertEqual(self.run_checker(self.baseline)[0], 1)

    def test_l1_cleanup_and_preserved_story_writes_are_allowed(self):
        path = self.memory / "0-observations.jsonl"
        first, second, third = path.read_bytes().splitlines(keepends=True)
        for content in (b"", first + third, first + b'{"text":"preserved story"}\n'):
            with self.subTest(content=content):
                path.write_bytes(content)
                self.assertEqual(self.run_checker(self.baseline)[0], 0)

    def test_rule_candidates_creation_and_edits(self):
        path = self.memory / "RULE_CANDIDATES.md"
        path.write_text("# Proposed rule\n", encoding="utf-8")
        self.assertEqual(self.run_checker(self.baseline)[0], 0)
        status, output = self.run_checker("--before")
        self.assertEqual(status, 0)
        self.baseline.write_text(output, encoding="utf-8")
        for content in (b"# Revised proposal\n", b"", b"x" * 65537):
            path.write_bytes(content)
            self.assertEqual(self.run_checker(self.baseline)[0], 0)

    def test_l1_and_rule_candidates_secrets_fail_without_exposure(self):
        for name in ("0-observations.jsonl", "RULE_CANDIDATES.md"):
            with self.subTest(name=name):
                path = self.memory / name
                path.write_bytes(b"FAKE_SECRET")
                status, output = self.run_checker(self.baseline)
                self.assertEqual(status, 1)
                self.assertNotIn("FAKE_SECRET", output)
                path.write_bytes(b"")

    def test_missing_shared_patterns_fails(self):
        self.owner.unlink()
        self.assertEqual(self.run_checker(self.baseline)[0], 1)


if __name__ == "__main__":
    unittest.main()
