import re
import unittest
from pathlib import Path


SKILL = Path(__file__).resolve().parents[1] / "SKILL.md"


class SkillContractTests(unittest.TestCase):
    def test_skill_stays_short_and_routes_to_existing_resources(self):
        text = SKILL.read_text(encoding="utf-8")
        self.assertLessEqual(len(text.split()), 450)
        self.assertRegex(text, r"(?m)^description: Use when .+\.$")
        for target in re.findall(r"\]\(([^)]+)\)", text):
            with self.subTest(target=target):
                self.assertTrue((SKILL.parent / target).is_file())

    def test_memory_tiers_and_configured_home_are_documented(self):
        text = SKILL.read_text(encoding="utf-8")
        for name in ("HAPPYHERD_HOME_DIR", "0-observations.jsonl",
                     "1-working-memory.md", "2-long-term-memory.md", "COMMANDER.md",
                     "RULE_CANDIDATES.md"):
            with self.subTest(name=name):
                self.assertIn(name, text)


if __name__ == "__main__":
    unittest.main()
