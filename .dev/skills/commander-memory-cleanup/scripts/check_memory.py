#!/usr/bin/env python3
"""Read-only checks after an agent edits one Commander's L2/L3 memory."""

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

MEMORY = Path("agentcontext/memory")
IMMUTABLE = (Path("COMMANDER.md"), MEMORY / "0-observations.jsonl")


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
    parser.add_argument("before_hashes", type=Path, nargs="?")
    parser.add_argument("--before", action="store_true")
    args = parser.parse_args(argv)
    if args.before == (args.before_hashes is not None):
        parser.error("provide either --before or a before-hashes file")
    try:
        hashes = {str(path): hashlib.sha256((args.commander / path).read_bytes()).hexdigest()
                  for path in IMMUTABLE}
        if args.before:
            print(json.dumps(hashes, sort_keys=True))
            return 0
        if hashes != json.loads(args.before_hashes.read_text(encoding="utf-8")):
            print("FAIL: L1 or COMMANDER.md changed.", file=sys.stderr)
            return 1
        patterns = _load_secret_patterns()
        for name in ("1-working-memory.md", "2-long-term-memory.md"):
            data = (args.commander / MEMORY / name).read_bytes()
            if not data.strip() or len(data) > 65536:
                print("FAIL: " + name + " must contain 1–65536 bytes of text.", file=sys.stderr)
                return 1
            if any(pattern.search(data.decode("utf-8")) for pattern in patterns):
                print("FAIL: " + name + " contains a secret pattern.", file=sys.stderr)
                return 1
    except Exception:
        print("FAIL: files or shared secret patterns are unavailable or invalid.", file=sys.stderr)
        return 1
    print("PASS: L2/L3 checked; L1 and COMMANDER.md unchanged.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
