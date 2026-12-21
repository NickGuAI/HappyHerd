#!/usr/bin/env python3
"""Snapshot memory before cleanup and check the result without changing it."""

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

MEMORY = Path("agentcontext/memory")
WRITABLE = ("0-observations.jsonl", "1-working-memory.md", "2-long-term-memory.md", "RULE_CANDIDATES.md")


def _load_secret_patterns():
    owner = Path("systemops-preserve-ai-state/scripts/secret_patterns.py")
    candidates = (
        Path(__file__).absolute().parents[2] / owner,
        Path(__file__).resolve().parents[2] / owner,
        Path.home() / ".claude/skills" / owner,
        Path.home() / ".codex/skills" / owner,
    )
    source = next(path for path in candidates if path.is_file())
    spec = importlib.util.spec_from_file_location("ai_state_secret_patterns", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    patterns = list(module.SECRET_PATTERNS)
    if not patterns:
        raise ValueError("Shared secret patterns are empty")
    return patterns


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commander", type=Path)
    parser.add_argument("before_hashes", type=Path)
    parser.add_argument("--before", action="store_true")
    args = parser.parse_args(argv)
    try:
        snapshot = Path(str(args.before_hashes) + ".l1")
        if any(path.resolve().is_relative_to(args.commander.resolve())
               for path in (args.before_hashes, snapshot)):
            raise ValueError("Snapshots must be outside the Commander directory")
        allowed = {MEMORY / name for name in WRITABLE}
        hashes = {str(path.relative_to(args.commander)): hashlib.sha256(path.read_bytes()).hexdigest()
                  for path in args.commander.rglob("*")
                  if path.is_file() and path.relative_to(args.commander) not in allowed}
        l1 = args.commander / MEMORY / WRITABLE[0]
        original = l1.read_bytes() if args.before else snapshot.read_bytes()
        hashes[str(MEMORY / WRITABLE[0])] = hashlib.sha256(original).hexdigest()
        if args.before:
            snapshot.write_bytes(original)
            encoded = json.dumps(hashes, sort_keys=True)
            args.before_hashes.write_text(encoded, encoding="utf-8")
            print(encoded)
            return 0
        before = json.loads(args.before_hashes.read_text(encoding="utf-8"))
        if hashes != before:
            print("FAIL: protected files or the L1 snapshot changed.", file=sys.stderr)
            return 1
        before_lines = original.splitlines(keepends=True)
        after_lines = l1.read_bytes().splitlines(keepends=True)
        remaining = iter(before_lines)
        if not all(any(line == old for old in remaining) for line in after_lines):
            print("FAIL: L1 may only lose whole lines in their original order.", file=sys.stderr)
            return 1
        removed = len(before_lines) - len(after_lines)
        patterns = _load_secret_patterns()
        for name in WRITABLE[1:]:
            path = args.commander / MEMORY / name
            if name == "RULE_CANDIDATES.md" and not path.exists():
                continue
            data = path.read_bytes()
            if name in WRITABLE[1:3] and (not data.strip() or len(data) > 65536):
                print("FAIL: " + name + " must contain 1–65536 bytes of text.", file=sys.stderr)
                return 1
            if any(pattern.search(data.decode("utf-8")) for pattern in patterns):
                print("FAIL: " + name + " contains a secret pattern.", file=sys.stderr)
                return 1
    except Exception:
        print("FAIL: files or shared secret patterns are unavailable or invalid.", file=sys.stderr)
        return 1
    print(f"PASS: memory checked; protected files unchanged; L1 lines removed: {removed}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
