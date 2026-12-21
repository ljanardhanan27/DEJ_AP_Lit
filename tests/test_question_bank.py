"""
Tests for generate_question_bank in backend/ai_providers.py.

Test-first for Task 2: question bank generator (20 MCQ + 10 open, one AI call per text).
"""
import asyncio
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import httpx  # noqa: E402
import ai_providers  # noqa: E402


def _make_mcq(qid, question, options=None, correct_index=0, feedback="feedback text"):
    return {
        "id": qid,
        "question": question,
        "options": options or ["option a", "option b", "option c", "option d"],
        "correct_index": correct_index,
        "feedback": feedback,
    }


def _make_open(qid, question, focus="focus text"):
    return {"id": qid, "question": question, "focus": focus}


def _ai_payload(n_mcqs=20, n_open=10):
    mcqs = [_make_mcq(i, f"MCQ question {i}?") for i in range(1, n_mcqs + 1)]
    opens = [_make_open(i, f"Open question {i}?") for i in range(1, n_open + 1)]
    return json.dumps({"mcqs": mcqs, "open_questions": opens})


class TestQuestionBank(unittest.TestCase):
    PROVIDER_NAMES = ("_call_openrouter", "_call_groq", "_call_gemini", "_call_huggingface")

    def _run(self, coro):
        return asyncio.run(coro)

    def _fake_provider(self, return_value, capture=None):
        async def _fake(_prompt, _system, **kwargs):
            if capture is not None:
                capture.update(kwargs)
            return return_value
        return _fake

    def _patch_all(self, return_value):
        fake = self._fake_provider(return_value)
        contexts = [patch.object(ai_providers, name, fake) for name in self.PROVIDER_NAMES]
        for c in contexts:
            c.start()
        self.addCleanup(lambda: [c.stop() for c in contexts])
        return fake

    def _patch_openrouter(self, return_value, capture=None):
        fake = self._fake_provider(return_value, capture)
        c = patch.object(ai_providers, "_call_openrouter", fake)
        c.start()
        self.addCleanup(c.stop)
        return fake

    def _assert_valid_bank(self, result):
        self.assertIn(result["source"], ("ai", "fallback"))
        self.assertEqual(len(result["mcqs"]), 20)
        self.assertEqual(len(result["open_questions"]), 10)
        for m in result["mcqs"]:
            self.assertEqual(set(m.keys()), {"id", "question", "options", "correct_index", "feedback"})
            self.assertEqual(len(m["options"]), 4)
            self.assertIsInstance(m["correct_index"], int)
            self.assertIn(m["correct_index"], (0, 1, 2, 3))
            self.assertTrue(isinstance(m["question"], str) and m["question"].strip())
            self.assertTrue(isinstance(m["feedback"], str) and m["feedback"].strip())
            for o in m["options"]:
                self.assertTrue(isinstance(o, str) and o.strip())
        for o in result["open_questions"]:
            self.assertEqual(set(o.keys()), {"id", "question", "focus"})
            self.assertTrue(isinstance(o["question"], str) and o["question"].strip())
            self.assertTrue(isinstance(o["focus"], str) and o["focus"].strip())

    # ---------- Fallback path ----------
    def test_fallback_when_all_providers_fail(self):
        self._patch_all(None)
        result = self._run(ai_providers.generate_question_bank("It was the best of times, it was the worst of times."))
        self.assertEqual(result["source"], "fallback")
        self._assert_valid_bank(result)

    def test_fallback_when_ai_returns_invalid_json(self):
        self._patch_openrouter("not json at all {{{")
        result = self._run(ai_providers.generate_question_bank("A passage about a journey."))
        self.assertEqual(result["source"], "fallback")
        self._assert_valid_bank(result)

    def test_fallback_when_ai_items_invalid(self):
        bad_mcqs = [_make_mcq(i, "q?", options=["a", "b"], correct_index=9, feedback="f") for i in range(1, 21)]
        bad_payload = json.dumps({
            "mcqs": bad_mcqs,
            "open_questions": [_make_open(i, "q?") for i in range(1, 11)],
        })
        self._patch_openrouter(bad_payload)
        result = self._run(ai_providers.generate_question_bank("A passage about a journey."))
        self.assertEqual(result["source"], "fallback")
        self._assert_valid_bank(result)

    def test_empty_content_returns_valid_fallback(self):
        self._patch_all(None)
        result = self._run(ai_providers.generate_question_bank(""))
        self.assertEqual(result["source"], "fallback")
        self._assert_valid_bank(result)

    # ---------- AI success path ----------
    def test_ai_success_returns_bank_with_source_ai(self):
        capture = {}
        self._patch_openrouter(_ai_payload(), capture=capture)
        result = self._run(ai_providers.generate_question_bank("A passage about a journey."))
        self.assertEqual(result["source"], "ai")
        self.assertEqual(len(result["mcqs"]), 20)
        self.assertEqual(len(result["open_questions"]), 10)
        self._assert_valid_bank(result)
        # Bank AI call provider override applied.
        self.assertEqual(capture.get("max_tokens"), 2600)
        timeout = capture.get("timeout")
        self.assertIsNotNone(timeout)
        self.assertEqual(timeout.connect, 5.0)
        self.assertEqual(timeout.read, 25.0)

    def test_ids_are_sequential(self):
        self._patch_all(_ai_payload())
        result = self._run(ai_providers.generate_question_bank("A passage about a journey."))
        self.assertEqual([m["id"] for m in result["mcqs"]], list(range(1, 21)))
        self.assertEqual([o["id"] for o in result["open_questions"]], list(range(1, 11)))

    # ---------- Content slicing & sanitization ----------
    def test_content_sliced_to_12000_chars(self):
        capture = {"prompt": None}

        async def _fake(_prompt, _system, **kwargs):
            capture["prompt"] = _prompt
            return _ai_payload()

        c = patch.object(ai_providers, "_call_openrouter", _fake)
        c.start()
        self.addCleanup(c.stop)

        long_text = "X" * 12000 + "UNIQUE_MARKER_DO_NOT_INCLUDE" + "Y" * 500
        self._run(ai_providers.generate_question_bank(long_text))
        prompt = capture["prompt"]
        self.assertIn("X" * 12000, prompt)
        self.assertNotIn("UNIQUE_MARKER_DO_NOT_INCLUDE", prompt)

    def test_control_characters_stripped_from_content(self):
        capture = {"prompt": None}

        async def _fake(_prompt, _system, **kwargs):
            capture["prompt"] = _prompt
            return _ai_payload()

        c = patch.object(ai_providers, "_call_openrouter", _fake)
        c.start()
        self.addCleanup(c.stop)

        dirty = "Hello\x00\x01World\nText\twith\x7fcontrols"
        self._run(ai_providers.generate_question_bank(dirty))
        prompt = capture["prompt"]
        self.assertNotIn("\x00", prompt)
        self.assertNotIn("\x01", prompt)
        self.assertNotIn("\x7f", prompt)

    def test_normalization_strips_control_chars_from_ai_items(self):
        mcq_dirty = _make_mcq(1, "q\x00uestion?", feedback="fb\x01")
        mcq_dirty["options"] = ["a\x02", "b", "c", "d"]
        payload = json.dumps({
            "mcqs": [mcq_dirty] + [_make_mcq(i, f"q{i}?") for i in range(2, 21)],
            "open_questions": [_make_open(i, f"oq{i}?") for i in range(1, 11)],
        })
        self._patch_openrouter(payload)
        result = self._run(ai_providers.generate_question_bank("A passage about a journey."))
        self.assertEqual(result["source"], "ai")
        self.assertNotIn("\x00", result["mcqs"][0]["question"])
        self.assertNotIn("\x01", result["mcqs"][0]["feedback"])
        self.assertNotIn("\x02", result["mcqs"][0]["options"][0])

    # ---------- Schema ----------
    def test_mcq_and_open_key_sets(self):
        self._patch_all(_ai_payload())
        result = self._run(ai_providers.generate_question_bank("A passage about a journey."))
        self._assert_valid_bank(result)


if __name__ == "__main__":
    unittest.main(verbosity=2)
