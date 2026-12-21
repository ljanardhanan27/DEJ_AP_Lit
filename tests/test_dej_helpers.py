"""
Tests for DEJ helper functions: verify_quote_in_passage + check_substantive_response.

These are formulatic (no AI calls). See backend/ai_providers.py.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import ai_providers  # noqa: E402


PASSAGE = (
    "It was on a dreary night of November that I beheld the accomplishment of my toils.\n"
    "By the glimmer of the half-extinguished light I saw the dull yellow eye of the creature open;\n"
    "it breathed hard, and a convulsive motion agitated its limbs."
)

LONG_PASSAGE = PASSAGE * 6  # long enough to allow a 450-char quote within the 60% cap


class TestVerifyQuoteInPassage:
    def test_verified_found_in_passage(self):
        result = ai_providers.verify_quote_in_passage(
            "the accomplishment of my toils", PASSAGE
        )
        assert result == {"status": "verified", "line": 1}

    def test_verified_case_insensitive_and_whitespace_normalized(self):
        result = ai_providers.verify_quote_in_passage(
            "THE  Accomplishment   OF   MY  TOILS", PASSAGE
        )
        assert result["status"] == "verified"
        assert isinstance(result["line"], int)

    def test_verified_second_line(self):
        result = ai_providers.verify_quote_in_passage(
            "dull yellow eye of the creature open", PASSAGE
        )
        assert result == {"status": "verified", "line": 2}

    def test_verified_boundary_8_chars(self):
        # 8 chars is the minimum valid quote length ("November" is exactly 8).
        result = ai_providers.verify_quote_in_passage("November", PASSAGE)
        assert result == {"status": "verified", "line": 1}

    def test_unverified_seven_chars_too_short(self):
        # "dreary n" is 9; "dreary " is 7 chars and found but below the 8-char floor.
        result = ai_providers.verify_quote_in_passage("dreary ", PASSAGE)
        assert result["status"] == "unverified"

    def test_verified_boundary_450_chars_found(self):
        # Exactly 450 chars is allowed (<= 450) and well under 60% of LONG_PASSAGE.
        quote450 = LONG_PASSAGE[:450]
        assert len(quote450) == 450
        assert len(quote450) <= 0.6 * len(LONG_PASSAGE)
        result = ai_providers.verify_quote_in_passage(quote450, LONG_PASSAGE)
        assert result["status"] == "verified"

    def test_unverified_quote_too_long_over_450_chars(self):
        result = ai_providers.verify_quote_in_passage("x" * 451, LONG_PASSAGE)
        assert result["status"] == "unverified"

    def test_unverified_passage_dump_over_60_percent_even_if_found(self):
        # A quote longer than 60% of the passage is a dump -> unverified even though found.
        dump = PASSAGE[: int(0.7 * len(PASSAGE))]
        result = ai_providers.verify_quote_in_passage(dump, PASSAGE)
        assert result["status"] == "unverified"

    def test_book_ref_page_provided_but_not_in_text(self):
        result = ai_providers.verify_quote_in_passage(
            "it was the best of times", PASSAGE, page="42"
        )
        assert result == {"status": "book_ref", "line": None}

    def test_unverified_not_in_text_no_page(self):
        result = ai_providers.verify_quote_in_passage(
            "it was the best of times", PASSAGE
        )
        assert result == {"status": "unverified", "line": None}

    def test_book_ref_takes_precedence_over_unverified_when_page_given(self):
        # valid length, not found, page provided -> book_ref (not unverified)
        result = ai_providers.verify_quote_in_passage(
            "totally absent phrase here", PASSAGE, page="7"
        )
        assert result["status"] == "book_ref"

    def test_unverified_empty_passage(self):
        result = ai_providers.verify_quote_in_passage("some quote", "")
        assert result["status"] == "unverified"

    def test_line_none_when_not_verified(self):
        for status, page in (("book_ref", "1"), ("unverified", "")):
            result = ai_providers.verify_quote_in_passage(
                "absent phrase", PASSAGE, page=page
            )
            assert result["status"] == status
            assert result["line"] is None


class TestCheckSubstantiveResponse:
    def test_substantive_pass(self):
        text = (
            "The creature's yellow eye opens and Victor is horrified by what he has made, "
            "which shows his ambition led to regret."
        )
        is_sub, reason = ai_providers.check_substantive_response(text)
        assert is_sub is True
        assert isinstance(reason, str) and reason

    def test_substantive_default_question(self):
        is_sub, reason = ai_providers.check_substantive_response(
            "Victor abandons the creature because he cannot bear to look at it."
        )
        assert is_sub is True

    def test_boundary_12_words_passes_count(self):
        text = "one two three four five six seven eight nine ten eleven twelve"
        is_sub, _ = ai_providers.check_substantive_response(text)
        assert is_sub is True

    def test_boundary_6_unique_words_passes(self):
        text = "a b c d e f a b c d e f"
        is_sub, _ = ai_providers.check_substantive_response(text)
        assert is_sub is True

    def test_blocked_too_few_words_under_12(self):
        is_sub, reason = ai_providers.check_substantive_response("It was good.")
        assert is_sub is False
        assert "word" in reason.lower() or "short" in reason.lower()

    def test_blocked_few_unique_words_under_6(self):
        # 12+ words but only 4 unique words
        is_sub, reason = ai_providers.check_substantive_response(
            "the cat and the dog and the cat and the dog and the cat"
        )
        assert is_sub is False
        assert "unique" in reason.lower()

    def test_blocked_repeat_spam(self):
        # 13 words, 7 unique (passes vocab), but "blah" is 7/13 > 50% (repeat spam)
        is_sub, reason = ai_providers.check_substantive_response(
            "blah blah apple banana cherry date egg foo blah blah blah blah blah"
        )
        assert is_sub is False
        assert "spam" in reason.lower() or "repeat" in reason.lower()

    def test_blocked_verbatim_question_copy(self):
        question = "Why does Victor recoil from the creature?"
        # Repeated question: long enough to pass the word gate, but still a verbatim copy.
        is_sub, reason = ai_providers.check_substantive_response(
            " ".join([question] * 3), question=question
        )
        assert is_sub is False
        assert "verbatim" in reason.lower() or "question" in reason.lower()

    def test_blocked_verbatim_question_repeated(self):
        question = "What is the theme?"
        is_sub, reason = ai_providers.check_substantive_response(
            "What is the theme? What is the theme? What is the theme?", question=question
        )
        assert is_sub is False

    def test_blocked_empty_response(self):
        assert ai_providers.check_substantive_response("")[0] is False
        assert ai_providers.check_substantive_response("   ")[0] is False

    def test_verify_quote_normalizes_curly_quotes_and_dashes(self):
        long_passage = (
            "In the quiet cabin near the willow trees, Victor waited all winter. "
            'He whispered, "It was the best of times - truly unforgettable." '
            "The snow kept falling until morning light touched the mountain ridge."
        )
        res = ai_providers.verify_quote_in_passage("“It was the best of times — truly unforgettable.”", long_passage)
        assert res["status"] == "verified", res
