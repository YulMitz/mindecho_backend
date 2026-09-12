"""Correlation-id contextvar tests (OpenSpec section 1.5/1.6, Python side).

Covers generate/honour/propagate/echo semantics of `src/request_context`:
  - a valid inbound id is honoured and bound to the contextvar;
  - an absent/invalid id yields the "-" sentinel (never raises);
  - the logging filter stamps records with the bound id so log lines carry it.

No provider SDKs are imported here — the module under test is pure stdlib.
"""

from __future__ import annotations

import logging
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_INFERENCE_ROOT = os.path.dirname(_HERE)
if _INFERENCE_ROOT not in sys.path:
    sys.path.insert(0, _INFERENCE_ROOT)

from src.request_context import (  # noqa: E402
    RequestIdLogFilter,
    get_request_id,
    install_request_id_logging,
    is_valid_request_id,
    request_id_var,
    set_request_id,
)

_VALID_UUID = "11111111-2222-4333-8444-555555555555"


def test_valid_uuid_is_honoured():
    resolved = set_request_id(_VALID_UUID)
    assert resolved == _VALID_UUID
    assert get_request_id() == _VALID_UUID


def test_valid_opaque_token_is_honoured():
    resolved = set_request_id("trace_abc-123.XYZ")
    assert resolved == "trace_abc-123.XYZ"


def test_absent_or_invalid_id_falls_back_to_sentinel():
    assert set_request_id(None) == "-"
    assert get_request_id() == "-"
    assert set_request_id("has space") == "-"
    assert set_request_id("short") == "-"  # < 8 chars, not a UUID
    assert set_request_id("a" * 200) == "-"


def test_validation_predicate():
    assert is_valid_request_id(_VALID_UUID)
    assert is_valid_request_id("abcdefgh")  # 8-char token
    assert not is_valid_request_id("")
    assert not is_valid_request_id(None)
    assert not is_valid_request_id("bad token")


def test_log_filter_stamps_record_with_bound_id():
    set_request_id(_VALID_UUID)
    record = logging.LogRecord(
        name="t", level=logging.INFO, pathname=__file__, lineno=1,
        msg="hi", args=(), exc_info=None,
    )
    assert RequestIdLogFilter().filter(record) is True
    assert record.request_id == _VALID_UUID


def test_record_factory_stamps_descendant_logger_and_formatter_emits_id(caplog):
    """Regression for the reviewer's `knowledge.py` reproduction.

    A record emitted by a *descendant* logger (not root) must carry the bound
    request_id, and a formatter referencing %(request_id)s must render it.
    A root-logger filter alone fails this because descendant records never
    traverse the root logger's filter chain.
    """
    install_request_id_logging()
    set_request_id(_VALID_UUID)

    child = logging.getLogger("src.knowledge")
    with caplog.at_level(logging.WARNING, logger="src.knowledge"):
        child.warning("Knowledge selection failed: boom")

    rec = caplog.records[-1]
    assert getattr(rec, "request_id", None) == _VALID_UUID

    rendered = logging.Formatter(
        "[request_id=%(request_id)s] %(message)s"
    ).format(rec)
    assert f"[request_id={_VALID_UUID}]" in rendered

    # A record created with no bound id still formats without KeyError.
    request_id_var.set("-")
    plain = logging.getLogger("src.some.other").makeRecord(
        "src.some.other", logging.INFO, __file__, 1, "hi", (), None
    )
    assert plain.request_id == "-"  # type: ignore[attr-defined]


if __name__ == "__main__":
    import pytest

    raise SystemExit(pytest.main([__file__, "-v"]))
