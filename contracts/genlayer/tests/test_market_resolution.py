import hashlib
import importlib.util
import json
import sys
import types
import typing
import unittest
from pathlib import Path
from unittest.mock import patch

MARKET_KEY = (
    "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472"
    ":CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4:1"
)
POLYMARKET_URL = "https://gamma-api.polymarket.com/markets/10423"
KALSHI_URL = "https://api.elections.kalshi.com/trade-api/v2/markets/KXLEAGUE-26DEC11-CAFE"
OFFICIAL_URL = "https://league.example.org/final-results/match-10423"


class UserError(Exception):
    pass


class Return:
    def __init__(self, calldata):
        self.calldata = calldata


class FixtureContract:
    def __new__(cls):
        instance = super().__new__(cls)
        for name, annotation in cls.__annotations__.items():
            if typing.get_origin(annotation) is dict:
                setattr(instance, name, {})
        return instance


class Runtime:
    """Exercise contract entry points with replaceable GenVM I/O."""

    contract = types.SimpleNamespace(Contract=FixtureContract)

    def __init__(self):
        self.message = types.SimpleNamespace(sender_address="operator")
        self.message_raw = {"datetime": "2026-12-11T14:42:00Z"}
        self.public = types.SimpleNamespace(write=lambda fn: fn, view=lambda fn: fn)
        self.vm = types.SimpleNamespace(UserError=UserError, Return=Return, run_nondet=self.consensus)
        self.nondet = types.SimpleNamespace(
            web=types.SimpleNamespace(get=self.get), exec_prompt=self.prompt,
        )
        self.responses = []
        self.answers = []
        self.urls = []

    def get(self, url):
        self.urls.append(url)
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        status, body = response
        return types.SimpleNamespace(status=status, body=body)

    def prompt(self, prompt, *, response_format):
        if response_format != "json":
            raise AssertionError("Expected a structured outcome")
        answer = self.answers.pop(0)
        return answer(prompt) if callable(answer) else answer

    def consensus(self, leader, validator):
        candidate = leader()
        if not validator(Return(candidate)):
            raise UserError("Validator disagreed")
        return candidate


def load_contract(runtime):
    module = types.ModuleType("genlayer")
    module.contract = runtime.contract
    module.message = runtime.message
    module.message_raw = runtime.message_raw
    module.nondet = runtime.nondet
    module.public = runtime.public
    module.vm = runtime.vm
    types_module = types.ModuleType("genlayer.types")
    types_module.Address = str
    storage_module = types.ModuleType("genlayer.storage")
    storage_module.TreeMap = dict
    module.types = types_module
    module.storage = storage_module
    path = Path(__file__).parents[1] / "market_resolution.py"
    spec = importlib.util.spec_from_file_location("market_resolution", path)
    contract = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {
        "genlayer": module,
        "genlayer.types": types_module,
        "genlayer.storage": storage_module,
    }):
        spec.loader.exec_module(contract)
    return contract.MarketResolution()


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def sha256(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def terms():
    return {
        "version": 1,
        "question": "Did Café United win match 10423?",
        "source_kind": "polymarket",
        "source_url": POLYMARKET_URL,
        "source_event_id": "10423",
        "resolution_rule": "Use the source market's final binary settlement.",
        "void_rule": "Refund if the source market explicitly settles invalid.",
        "closes_at": 1797000000,
        "resolves_at": 1797000060,
        "resolve_by": 1797003600,
    }


def polymarket_body(*, status="resolved", prices=("0", "1"), market_id="10423", **fields):
    return canonical({
        "id": market_id,
        "closed": True,
        "umaResolutionStatus": status,
        "outcomes": '["No","Yes"]',
        "outcomePrices": canonical(prices),
        **fields,
    }).encode("utf-8")


def kalshi_body(*, status="finalized", result="no", ticker="KXLEAGUE-26DEC11-CAFE", market_type="binary"):
    return canonical({"market": {
        "ticker": ticker,
        "market_type": market_type,
        "status": status,
        "result": result,
    }}).encode("utf-8")


class MarketResolutionTests(unittest.TestCase):
    def setUp(self):
        self.runtime = Runtime()
        self.contract = load_contract(self.runtime)
        self.terms = terms()

    def provide(self, body, *, status=200):
        self.runtime.responses = [(status, body), (status, body)]

    def resolve(self, attempt_id="run-1"):
        encoded = canonical(self.terms)
        self.contract.resolve_market(MARKET_KEY, encoded, sha256(encoded), attempt_id)
        return json.loads(self.contract.get_resolution(MARKET_KEY))

    def attempt(self, attempt_id):
        encoded = self.contract.get_attempt(MARKET_KEY, attempt_id)
        return json.loads(encoded) if encoded else None

    def use_official_source(self):
        self.terms.update(
            source_kind="official", source_url=OFFICIAL_URL, source_event_id="MATCH-10423",
            resolution_rule="YES if Café United is the official winner, otherwise NO if a different winner is official.",
            void_rule="VOID when the league officially cancels the match.",
        )

    def use_kalshi_source(self):
        self.terms.update(source_kind="kalshi", source_url=KALSHI_URL, source_event_id="KXLEAGUE-26DEC11-CAFE")

    def test_resolves_reordered_polymarket_outcomes_and_binds_independent_evidence(self):
        raw = b'{"id":"10423","closed":true,"umaResolutionStatus":"resolved","outcomes":"[\\"No\\",\\"Yes\\"]","outcomePrices":"[\\"0\\",\\"1\\"]"}'
        self.provide(raw)
        result = self.resolve()
        self.assertEqual(self.runtime.urls, [POLYMARKET_URL, POLYMARKET_URL])
        self.assertEqual(set(result), {"market_key", "terms_hash", "attempt_id", "outcome", "evidence_hash", "evidence"})
        self.assertEqual(result["market_key"], MARKET_KEY)
        self.assertEqual(result["terms_hash"], sha256(canonical(self.terms)))
        self.assertEqual(result["attempt_id"], "run-1")
        self.assertEqual(result["outcome"], "YES")
        self.assertEqual(result["evidence"]["payouts"], {"YES": "1", "NO": "0"})
        self.assertEqual(result["evidence_hash"], sha256(canonical(result["evidence"])))

    def test_resolves_polymarket_with_a_safe_numeric_id_and_native_arrays(self):
        self.provide(polymarket_body(
            market_id=10423.0, outcomes=["No", "Yes"], outcomePrices=["0", "1"],
        ))
        self.assertEqual(self.resolve()["outcome"], "YES")

    def test_large_polymarket_ids_require_the_provider_to_preserve_them_as_strings(self):
        native_id = "9007199254740992"
        self.terms.update(source_event_id=native_id, source_url=POLYMARKET_URL.replace("10423", native_id))
        self.provide(polymarket_body(market_id=int(native_id)))
        self.assertEqual(self.resolve()["outcome"], "PENDING")
        self.provide(polymarket_body(market_id=native_id))
        self.assertEqual(self.resolve("run-2")["outcome"], "YES")

    def test_official_result_requires_an_exact_quote_grounded_in_the_named_event(self):
        self.use_official_source()
        quote = "MATCH-10423 — Final: Café United defeated Lotus City 2–1."
        self.provide(("League results\n" + quote).encode("utf-8"))
        self.runtime.answers = [{"outcome": "YES", "quote": quote}] * 2
        result = self.resolve()
        self.assertEqual(result["outcome"], "YES")
        self.assertEqual(result["evidence"]["quote"], quote)
        self.assertEqual(self.runtime.urls, [OFFICIAL_URL, OFFICIAL_URL])

    def test_waits_for_polymarket_finality_instead_of_using_market_prices(self):
        for attempt, body in enumerate((
            polymarket_body(status="proposed"),
            polymarket_body(status="disputed", resolutionStatus="resolved"),
            polymarket_body(market_id="999"),
            polymarket_body(prices=("0.00000000000000000001", "0.99999999999999999999")),
            polymarket_body(prices=("0.7", "0.3")),
            polymarket_body(version="v2", closed=False, resolutionStatus="resolved"),
            polymarket_body(version="v2", prices=("0.7", "0.3"), resolutionStatus="resolved"),
        )):
            with self.subTest(attempt=attempt):
                self.provide(body)
                self.assertEqual(self.resolve(f"run-{attempt}")["outcome"], "PENDING")

    def test_treats_polymarket_final_fifty_fifty_resolution_as_void(self):
        self.provide(polymarket_body(prices=("0.5", "0.50")))
        self.assertEqual(self.resolve()["outcome"], "VOID")

    def test_settles_the_matching_kalshi_binary_market_only_after_finalization(self):
        self.use_kalshi_source()
        for attempt, body in enumerate((
            kalshi_body(status="closed"),
            kalshi_body(status="determined"),
            kalshi_body(status="disputed"),
            kalshi_body(ticker="ANOTHER-MARKET"),
            kalshi_body(result="scalar"),
            kalshi_body(market_type="scalar"),
        )):
            with self.subTest(attempt=attempt):
                self.provide(body)
                self.assertEqual(self.resolve(f"run-{attempt}")["outcome"], "PENDING")
        self.provide(kalshi_body())
        self.assertEqual(self.resolve("run-final")["outcome"], "NO")
        self.assertEqual(set(self.runtime.urls), {KALSHI_URL})

    def test_accepts_catalog_tickers_with_dots_and_eight_kilobyte_resolution_rules(self):
        ticker = "KX.LEAGUE-26DEC11-CAFE"
        self.use_kalshi_source()
        self.terms.update(
            source_event_id=ticker,
            source_url=KALSHI_URL.replace("KXLEAGUE", "KX.LEAGUE"),
            resolution_rule="x" * 8000,
        )
        self.provide(kalshi_body(ticker=ticker, result="yes"))
        self.assertEqual(self.resolve()["outcome"], "YES")

    def test_unavailable_source_remains_pending_even_if_response_contains_a_winning_price(self):
        self.provide(polymarket_body(), status=503)
        result = self.resolve()
        self.assertEqual(result["outcome"], "PENDING")
        self.assertNotIn("body_sha256", result["evidence"])
        self.runtime.responses = [TimeoutError(), TimeoutError()]
        self.assertEqual(self.resolve("run-2")["outcome"], "PENDING")
        self.provide(b"x" * 65537)
        self.assertEqual(self.resolve("run-3")["outcome"], "PENDING")
        self.provide(b"{")
        self.assertEqual(self.resolve("run-4")["outcome"], "PENDING")

    def test_official_source_returns_pending_for_ambiguous_or_unsupported_quotes(self):
        self.use_official_source()
        text = "MATCH-10423: Officials are reviewing the result.\nMATCH-104234: Café United won."
        rejected = [
            {"outcome": "PENDING", "quote": ""},
            {"outcome": "YES", "quote": "MATCH-10423: Café United won."},
            {"outcome": "YES", "quote": "MATCH-104234: Café United won."},
            {"outcome": "YES", "quote": "MATCH-10423: Officials are reviewing the result.", "extra": True},
        ]
        for attempt, answer in enumerate(rejected):
            with self.subTest(attempt=attempt):
                self.provide(text.encode("utf-8"))
                self.runtime.answers = [answer, answer]
                self.assertEqual(self.resolve(f"run-{attempt}")["outcome"], "PENDING")

    def test_official_source_can_confirm_market_specific_void_rule(self):
        self.use_official_source()
        quote = "MATCH-10423: The league ruling is final. This match is canceled."
        self.provide(quote.encode("utf-8"))
        self.runtime.answers = [{"outcome": "VOID", "quote": quote}] * 2
        self.assertEqual(self.resolve()["outcome"], "VOID")

    def test_conflicting_outcomes_cannot_replace_the_pending_record(self):
        self.provide(polymarket_body(status="proposed"))
        pending = self.resolve()
        self.runtime.responses = [(200, polymarket_body()), (200, polymarket_body(prices=("1", "0")))]
        with self.assertRaisesRegex(UserError, "Validator disagreed"):
            self.resolve("run-2")
        self.assertEqual(json.loads(self.contract.get_resolution(MARKET_KEY)), pending)
        self.assertIsNone(self.attempt("run-2"))

    def test_consensus_ignores_unrelated_changes_in_provider_response(self):
        raw = polymarket_body()
        changed = json.loads(raw)
        changed["updatedAt"] = "2026-12-11T12:03:33Z"
        self.runtime.responses = [(200, raw), (200, json.dumps(changed).encode("utf-8"))]
        self.assertEqual(self.resolve()["outcome"], "YES")

    def test_polymarket_accepts_an_explicit_automatic_final_binary_result(self):
        automatic = json.loads(polymarket_body())
        del automatic["umaResolutionStatus"]
        automatic.update(automaticallyResolved=True, resolutionStatus="resolved")
        self.provide(json.dumps(automatic).encode("utf-8"))
        self.assertEqual(self.resolve()["outcome"], "YES")

    def test_polymarket_v2_uses_resolution_status_even_when_uma_disagrees(self):
        self.provide(polymarket_body(version="v2", status="resolved", resolutionStatus="active"))
        self.assertEqual(self.resolve()["outcome"], "PENDING")
        self.provide(polymarket_body(version="v2", status="proposed", resolutionStatus="resolved"))
        self.assertEqual(self.resolve("run-2")["outcome"], "YES")

    def test_polymarket_v1_requires_uma_resolution(self):
        self.provide(polymarket_body(version="v1", status=None, resolutionStatus="resolved"))
        self.assertEqual(self.resolve()["outcome"], "PENDING")
        self.provide(polymarket_body(version="v1", status="resolved", resolutionStatus="proposed"))
        self.assertEqual(self.resolve("run-2")["outcome"], "YES")

    def test_polymarket_does_not_infer_finality_for_unsupported_versions(self):
        for attempt, version in enumerate(("v3", None, 2)):
            with self.subTest(version=version):
                self.provide(polymarket_body(version=version, resolutionStatus="resolved"))
                self.assertEqual(self.resolve(f"run-{attempt}")["outcome"], "PENDING")

    def test_official_validators_can_choose_different_quotes_for_the_same_verdict(self):
        self.use_official_source()
        leader_quote = "MATCH-10423: Café United won 2–1."
        validator_quote = "Final result for MATCH-10423: victory for Café United."
        self.provide((leader_quote + "\n" + validator_quote).encode("utf-8"))
        self.runtime.answers = [{"outcome": "YES", "quote": leader_quote}, {"outcome": "YES", "quote": validator_quote}]
        self.assertEqual(self.resolve()["evidence"]["quote"], leader_quote)

    def test_official_validators_check_that_the_published_quote_supports_the_outcome(self):
        self.use_official_source()
        announcement = "MATCH-10423: Tickets are now on sale."
        final_result = "MATCH-10423: Café United won 2–1."
        self.provide((announcement + "\n" + final_result).encode("utf-8"))

        def validate(prompt):
            if "CANDIDATE QUOTE JSON\n" + canonical(announcement) in prompt:
                return {"outcome": "PENDING", "quote": ""}
            return {"outcome": "YES", "quote": final_result}

        self.runtime.answers = [{"outcome": "YES", "quote": announcement}, validate]
        with self.assertRaisesRegex(UserError, "Validator disagreed"):
            self.resolve()
        self.assertEqual(self.contract.get_resolution(MARKET_KEY), "")

    def test_pending_only_retries_under_fresh_attempts_and_terminal_is_immutable(self):
        self.assertEqual(self.contract.get_resolution(MARKET_KEY), "")
        self.provide(polymarket_body(status="proposed"))
        pending = self.resolve()
        self.assertEqual(pending["outcome"], "PENDING")
        self.assertEqual(self.resolve(), pending)
        self.assertEqual(len(self.runtime.urls), 2)
        self.provide(polymarket_body())
        terminal = self.resolve("run-2")
        self.assertEqual(terminal["outcome"], "YES")
        self.assertEqual(terminal["attempt_id"], "run-2")
        self.assertEqual(self.resolve(), terminal)
        self.assertEqual(self.resolve("run-3"), terminal)
        self.assertEqual(len(self.runtime.urls), 4)
        self.assertEqual(self.attempt("run-1"), pending)
        self.assertEqual(self.attempt("run-2"), terminal)
        self.assertEqual(self.attempt("run-3"), {**terminal, "attempt_id": "run-3"})
        self.assertIsNone(self.attempt("unknown"))

    def test_fresh_terminal_proof_requires_bound_terms_and_the_original_review_window(self):
        self.provide(polymarket_body())
        terminal = self.resolve("first")

        question = self.terms["question"]
        self.terms["question"] = "A different event"
        with self.assertRaisesRegex(UserError, "Market terms are already bound"):
            self.resolve("changed-terms")
        self.terms["question"] = question

        self.runtime.message_raw["datetime"] = "2026-12-11T15:40:00Z"
        with self.assertRaisesRegex(UserError, "Outside the market resolution window"):
            self.resolve("late")
        self.assertEqual(self.resolve("first"), terminal)
        self.assertIsNone(self.attempt("changed-terms"))
        self.assertIsNone(self.attempt("late"))
        self.assertEqual(len(self.runtime.urls), 2)

    def test_a_legacy_terminal_record_remains_readable_and_can_reissue_a_proof(self):
        self.provide(polymarket_body())
        terminal = self.resolve("legacy")
        attempt_key = MARKET_KEY + ":legacy"
        del self.contract.attempt_resolutions[attempt_key]
        self.contract.attempts[attempt_key] = True

        self.assertEqual(self.attempt("legacy"), terminal)
        self.assertEqual(self.resolve("recovered"), terminal)
        self.assertEqual(self.attempt("recovered"), {**terminal, "attempt_id": "recovered"})
        self.assertEqual(len(self.runtime.urls), 2)

    def test_only_new_attempts_start_during_the_market_resolution_window(self):
        self.provide(polymarket_body(status="proposed"))
        self.runtime.message_raw["datetime"] = "2026-12-11T14:40:59.999999Z"
        with self.assertRaisesRegex(UserError, "Outside the market resolution window"):
            self.resolve("first")
        self.assertEqual(self.runtime.urls, [])

        self.runtime.message_raw["datetime"] = "2026-12-11T15:41:00+01:00"
        pending = self.resolve("first")
        self.assertEqual(pending["outcome"], "PENDING")

        self.runtime.message_raw["datetime"] = "2026-12-11T15:40:00Z"
        self.assertEqual(self.resolve("first"), pending)
        with self.assertRaisesRegex(UserError, "Outside the market resolution window"):
            self.resolve("second")
        self.assertEqual(len(self.runtime.urls), 2)

    def test_pending_record_still_commits_the_terms(self):
        self.provide(polymarket_body(status="proposed"))
        self.resolve()
        self.terms["question"] = "A different question"
        with self.assertRaisesRegex(UserError, "Market terms are already bound"):
            self.resolve("run-2")
        self.assertEqual(len(self.runtime.urls), 2)

    def test_only_operator_can_submit_and_market_key_must_have_valid_strkey_and_u64_id(self):
        self.runtime.message.sender_address = "other"
        with self.assertRaisesRegex(UserError, "Only the market resolution operator"):
            self.resolve()
        self.runtime.message.sender_address = "operator"
        encoded = canonical(self.terms)
        for market_key in (
            MARKET_KEY[:-1] + "0", MARKET_KEY[:-1] + str(1 << 64),
            MARKET_KEY.replace("BSC4:", "BSC5:"), MARKET_KEY.upper(),
        ):
            with self.subTest(market_key=market_key), self.assertRaisesRegex(UserError, "Invalid Stellar market key"):
                self.contract.resolve_market(market_key, encoded, sha256(encoded), "run-1")
        self.assertEqual(self.runtime.urls, [])

    def test_requires_exact_canonical_terms_and_correct_digest(self):
        encoded = canonical(self.terms)
        with self.assertRaisesRegex(UserError, "Market terms hash does not match"):
            self.contract.resolve_market(MARKET_KEY, encoded, "a" * 64, "run-1")
        with self.assertRaisesRegex(UserError, "Market terms require canonical JSON"):
            self.contract.resolve_market(MARKET_KEY, encoded + "\n", sha256(encoded + "\n"), "run-1")
        self.terms["resolves_at"] = True
        with self.assertRaisesRegex(UserError, "Market times require positive Unix seconds through year 9999"):
            self.resolve()
        self.terms = {**terms(), "unexpected_field": "ignored by other parsers"}
        with self.assertRaisesRegex(UserError, "Invalid market terms fields"):
            self.resolve()
        self.assertEqual(self.runtime.urls, [])

    def test_market_deadline_must_fit_a_utc_date_through_year_9999(self):
        self.terms["resolve_by"] = 253_402_300_800
        self.provide(polymarket_body())
        with self.assertRaisesRegex(UserError, "Market times require positive Unix seconds through year 9999"):
            self.resolve()
        self.assertEqual(self.runtime.urls, [])

        self.terms["resolve_by"] -= 1
        self.assertEqual(self.resolve()["outcome"], "YES")

    def test_text_validation_uses_the_unicode_white_space_property(self):
        self.terms["question"] = "\u0085\u1680\u2007\u3000"
        with self.assertRaisesRegex(UserError, "Invalid UTF-8 market terms field: question"):
            self.resolve()
        self.assertEqual(self.runtime.urls, [])

        self.terms["question"] = "\u001c"
        self.provide(polymarket_body())
        self.assertEqual(self.resolve()["outcome"], "YES")

    def test_only_uses_the_declared_provider_market_endpoint_and_public_https_sources(self):
        self.terms["source_url"] = POLYMARKET_URL.replace("10423", "10424")
        with self.assertRaisesRegex(UserError, "Invalid market source URL or native ID"):
            self.resolve()
        self.use_official_source()
        for url in (
            "http://league.example.org/results",
            "https://127.0.0.1/results",
            "https://league.example.org@elsewhere.test/",
            "https://1.1.1.1/results",
            "https://10.0.0.1/results",
            "https://169.254.169.254/latest/meta-data",
            "https://127.1/results",
            "https://2130706433/results",
            "https://169.254.169.254.sslip.io/latest/meta-data",
            "https://metadata.google.internal/results",
            "https://league.local/results",
            "https://league.home.arpa/results",
            "https://[::1]/results",
        ):
            with self.subTest(url=url):
                self.terms["source_url"] = url
                with self.assertRaisesRegex(UserError, "Invalid market source URL or native ID"):
                    self.resolve()
        self.assertEqual(self.runtime.urls, [])


if __name__ == "__main__":
    unittest.main()
