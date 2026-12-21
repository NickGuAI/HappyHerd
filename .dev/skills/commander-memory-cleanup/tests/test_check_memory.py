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
            "agentcontext/memory/1-working-memory.md": b"# Current work\r\n",
            "agentcontext/memory/2-long-term-memory.md": b"# Durable lesson",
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
        status, output = self.take_baseline("before")
        self.assertEqual(status, 0)
        self.assertEqual(set(json.loads(output)), set(self.contents))
        self.assertEqual(self.baseline.read_text(), output.strip())
        for name in checker.WRITABLE[:3]:
            self.assertEqual((self.backup / name).read_bytes(), self.contents[f"agentcontext/memory/{name}"])

    def take_baseline(self, label):
        self.baseline = self.root / (label + ".json")
        self.backup = self.root / (label + "-backup")
        return self.run_checker("--before")

    def run_checker(self, *args, baseline=None, backup=None):
        output = io.StringIO()
        with mock.patch.object(checker, "__file__", str(self.script)), \
                mock.patch.object(Path, "home", return_value=self.root), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            status = checker.main([str(self.commander), str(baseline or self.baseline),
                                   str(backup or self.backup), *map(str, args)])
        return status, output.getvalue()

    def test_pass_and_no_memory_writes(self):
        status, output = self.run_checker()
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
                    status, output = self.run_checker()
                    self.assertEqual(status, 1)
                    self.assertNotIn("FAKE_SECRET", output)
                    path.write_bytes(original)

    def test_size_limit_is_in_bytes_and_inclusive(self):
        path = self.memory / "1-working-memory.md"
        path.write_bytes(b"x" * 65536)
        self.assertEqual(self.run_checker()[0], 0)
        path.write_text("é" * 32769, encoding="utf-8")
        self.assertEqual(self.run_checker()[0], 1)

    def test_changed_protected_files_fail(self):
        for name in ("COMMANDER.md", "notes/1-working-memory.md"):
            with self.subTest(name=name):
                path = self.commander / name
                path.write_bytes(b"changed\n")
                self.assertEqual(self.run_checker()[0], 1)
                path.write_bytes(self.contents[name])

    def test_added_and_deleted_protected_files_fail(self):
        added = self.commander / "RULE_CANDIDATES.md"
        added.write_bytes(b"Outside the allowed memory directory\n")
        self.assertEqual(self.run_checker()[0], 1)
        added.unlink()
        (self.commander / "notes/1-working-memory.md").unlink()
        self.assertEqual(self.run_checker()[0], 1)

    def test_l1_whole_line_removals_are_allowed_and_counted(self):
        path = self.memory / "0-observations.jsonl"
        first, second, third = path.read_bytes().splitlines(keepends=True)
        for content, removed in ((b"", 3), (first + third, 1), (first + second + third, 0)):
            with self.subTest(content=content):
                path.write_bytes(content)
                status, output = self.run_checker()
                self.assertEqual(status, 0)
                self.assertIn(f"L1 lines removed: {removed}", output)

    def test_edited_l1_line_fails(self):
        path = self.memory / "0-observations.jsonl"
        path.write_bytes(path.read_bytes().replace(b"second", b"edited"))
        self.assertEqual(self.run_checker()[0], 1)

    def test_added_l1_line_fails(self):
        path = self.memory / "0-observations.jsonl"
        path.write_bytes(path.read_bytes() + b'{"text":"added"}\n')
        self.assertEqual(self.run_checker()[0], 1)

    def test_l1_reorder_duplicate_and_changed_line_ending_fail(self):
        path = self.memory / "0-observations.jsonl"
        first, second, third = path.read_bytes().splitlines(keepends=True)
        for content in (second + first, first + first, first.rstrip(b"\n"), first.replace(b"\n", b"\r\n")):
            with self.subTest(content=content):
                path.write_bytes(content)
                self.assertEqual(self.run_checker()[0], 1)

    def test_all_backups_must_exist_and_stay_unchanged(self):
        for name in checker.WRITABLE[:3]:
            with self.subTest(name=name):
                path = self.backup / name
                original = path.read_bytes()
                path.write_bytes(b"altered backup\n")
                self.assertEqual(self.run_checker()[0], 1)
                path.unlink()
                self.assertEqual(self.run_checker()[0], 1)
                path.write_bytes(original)

    def test_saved_copies_can_restore_all_three_memory_files(self):
        for name in checker.WRITABLE[:3]:
            (self.memory / name).write_bytes(b"changed\n")
        for name in checker.WRITABLE[:3]:
            (self.memory / name).write_bytes((self.backup / name).read_bytes())
        self.test_pass_and_no_memory_writes()

    def test_hashes_and_backup_directory_must_be_outside_commander(self):
        for baseline, backup in ((self.commander / "before.json", self.root / "fresh-backup"),
                                 (self.root / "fresh.json", self.commander / "backup")):
            with self.subTest(baseline=baseline, backup=backup):
                self.assertEqual(self.run_checker("--before", baseline=baseline, backup=backup)[0], 1)
                self.assertFalse(baseline.exists())
                self.assertFalse(backup.exists())

    def test_prior_hashes_and_backups_are_never_overwritten(self):
        original_hashes = self.baseline.read_bytes()
        originals = {path.name: path.read_bytes() for path in self.backup.iterdir()}
        fresh_hashes, fresh_backup = self.root / "fresh.json", self.root / "fresh-backup"
        self.assertEqual(self.run_checker("--before", backup=fresh_backup)[0], 1)
        self.assertFalse(fresh_backup.exists())
        self.assertEqual(self.run_checker("--before", baseline=fresh_hashes)[0], 1)
        self.assertFalse(fresh_hashes.exists())
        self.assertEqual(self.baseline.read_bytes(), original_hashes)
        self.assertEqual({path.name: path.read_bytes() for path in self.backup.iterdir()}, originals)

    def test_backup_path_file_and_hashes_copy_collisions_preserve_files(self):
        collision = self.root / "collision"
        collision.write_bytes(b"Keep this file\n")
        self.assertEqual(self.run_checker("--before", baseline=self.root / "fresh.json", backup=collision)[0], 1)
        self.assertEqual(collision.read_bytes(), b"Keep this file\n")
        backup = self.root / "fresh-backup"
        hashes = backup / "1-working-memory.md"
        self.assertEqual(self.run_checker("--before", baseline=hashes, backup=backup)[0], 1)
        self.assertEqual(hashes.read_bytes(), self.contents["agentcontext/memory/1-working-memory.md"])

    def test_rule_candidates_creation_and_edits(self):
        path = self.memory / "RULE_CANDIDATES.md"
        path.write_text("# Proposed rule\n", encoding="utf-8")
        self.assertEqual(self.run_checker()[0], 0)
        status, output = self.take_baseline("with-candidates")
        self.assertEqual(status, 0)
        for content in (b"# Revised proposal\n", b"", b"x" * 65537):
            path.write_bytes(content)
            self.assertEqual(self.run_checker()[0], 0)

    def test_old_l1_secrets_do_not_fail_check(self):
        path = self.memory / "0-observations.jsonl"
        path.write_bytes(b'{"text":"FAKE_SECRET"}\n' + path.read_bytes())
        self.assertEqual(self.take_baseline("with-old-secret")[0], 0)
        status, output = self.run_checker()
        self.assertEqual(status, 0)
        self.assertNotIn("FAKE_SECRET", output)

    def test_rule_candidates_secrets_fail_without_exposure(self):
        (self.memory / "RULE_CANDIDATES.md").write_bytes(b"FAKE_SECRET")
        status, output = self.run_checker()
        self.assertEqual(status, 1)
        self.assertNotIn("FAKE_SECRET", output)

    def test_missing_shared_patterns_fails(self):
        self.owner.unlink()
        self.assertEqual(self.run_checker()[0], 1)


if __name__ == "__main__":
    unittest.main()
