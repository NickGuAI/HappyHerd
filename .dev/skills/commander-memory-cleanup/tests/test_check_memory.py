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
            "agentcontext/memory/0-observations.jsonl": b"",
            "agentcontext/memory/1-working-memory.md": b"# Current work\n",
            "agentcontext/memory/2-long-term-memory.md": b"# Durable lesson\n",
        }
        for name, content in self.contents.items():
            (self.commander / name).write_bytes(content)
        owner = self.root / "skills/systemops-preserve-ai-state/scripts/secret_patterns.py"
        owner.parent.mkdir(parents=True)
        owner.write_text('import re\nSECRET_PATTERNS = [re.compile("FAKE_SECRET")]\n')
        self.owner = owner
        self.script = self.root / "skills/commander-memory-cleanup/scripts/check_memory.py"
        self.baseline = self.root / "before.json"
        status, output = self.run_checker("--before")
        self.assertEqual(status, 0)
        self.assertEqual(set(json.loads(output)), set(self.contents) - {
            "agentcontext/memory/1-working-memory.md", "agentcontext/memory/2-long-term-memory.md"})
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

    def test_changed_immutable_files(self):
        for name in ("COMMANDER.md", "agentcontext/memory/0-observations.jsonl"):
            with self.subTest(name=name):
                path = self.commander / name
                path.write_bytes(b"changed\n")
                self.assertEqual(self.run_checker(self.baseline)[0], 1)
                path.write_bytes(self.contents[name])

    def test_missing_shared_patterns_fails(self):
        self.owner.unlink()
        self.assertEqual(self.run_checker(self.baseline)[0], 1)


if __name__ == "__main__":
    unittest.main()
