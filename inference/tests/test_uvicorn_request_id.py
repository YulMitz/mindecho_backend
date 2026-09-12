"""Uvicorn late-handler correlation-id regression tests.

OpenSpec change `improve-inference-availability-reliability`, section 1 —
regression for the reviewer finding that uvicorn's own `uvicorn.error` /
`uvicorn.access` loggers install non-propagating handlers with their OWN
formatters that do not reference `%(request_id)s`, so request-path lines like
`WARNING: server request-path event` were emitted with no correlation id even
though the record factory stamped `request_id` on every record.

`install_uvicorn_request_id_logging()` rewrites those handler formatters, and
`build_uvicorn_log_config()` bakes request_id into uvicorn's default config.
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
    build_uvicorn_log_config,
    install_request_id_logging,
    install_uvicorn_request_id_logging,
    set_request_id,
)

_VALID_UUID = "11111111-2222-4333-8444-555555555555"


def _simulate_uvicorn_error_handler() -> logging.Handler:
    """Attach a non-propagating handler with a uvicorn-style format that does
    NOT reference request_id — the exact late-handler the reviewer hit."""
    logger = logging.getLogger("uvicorn.error")
    logger.handlers = []
    logger.propagate = False
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(levelname)s: %(message)s"))
    logger.addHandler(handler)
    logger.setLevel(logging.WARNING)
    return handler


def test_uvicorn_error_handler_renders_request_id_after_install():
    install_request_id_logging()
    handler = _simulate_uvicorn_error_handler()

    # Before the fix, the format has no request_id token.
    assert "request_id" not in handler.formatter._fmt

    install_uvicorn_request_id_logging()
    assert "request_id" in handler.formatter._fmt

    set_request_id(_VALID_UUID)
    record = logging.getLogger("uvicorn.error").makeRecord(
        "uvicorn.error", logging.WARNING, __file__, 1,
        "server request-path event", (), None,
    )
    rendered = handler.formatter.format(record)
    assert f"[request_id={_VALID_UUID}]" in rendered


def test_install_is_idempotent():
    install_request_id_logging()
    handler = _simulate_uvicorn_error_handler()
    install_uvicorn_request_id_logging()
    once = handler.formatter._fmt
    install_uvicorn_request_id_logging()
    # A second pass must not re-inject: the format string is unchanged, and the
    # message token appears exactly once (no nested re-wrapping).
    assert handler.formatter._fmt == once
    assert once.count("%(message)s") == 1
    assert once.count("[request_id=%(request_id)s]") == 1


def test_build_uvicorn_log_config_injects_request_id():
    try:
        config = build_uvicorn_log_config()
    except ModuleNotFoundError:
        import pytest

        pytest.skip("uvicorn not installed")
    default_fmt = config["formatters"]["default"]["fmt"]
    access_fmt = config["formatters"]["access"]["fmt"]
    assert "request_id" in default_fmt
    assert "request_id" in access_fmt


def _simulate_uvicorn_access_handler():
    """Attach a non-propagating handler using uvicorn's REAL AccessFormatter.

    This is the reviewer blocker: the default access fmt
    `'%(levelprefix)s %(client_addr)s - "%(request_line)s" %(status_code)s'`
    has NO `%(message)s` token, so the old `fmt.replace('%(message)s', ...)`
    was a silent no-op and external `uvicorn main:app` access lines never got
    the correlation id. We install the genuine formatter and verify the fix
    rewrites it.
    """
    import pytest

    try:
        from uvicorn.logging import AccessFormatter
    except ModuleNotFoundError:  # pragma: no cover
        pytest.skip("uvicorn not installed")

    logger = logging.getLogger("uvicorn.access")
    logger.handlers = []
    logger.propagate = False
    handler = logging.StreamHandler()
    handler.setFormatter(
        AccessFormatter(
            '%(levelprefix)s %(client_addr)s - "%(request_line)s" %(status_code)s',
            use_colors=False,
        )
    )
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    return handler


def test_uvicorn_access_handler_renders_request_id_after_install():
    install_request_id_logging()
    handler = _simulate_uvicorn_access_handler()

    # The real access format has no %(message)s token, so a naive
    # message-only replace would leave it without request_id.
    assert "%(message)s" not in handler.formatter._fmt
    assert "request_id" not in handler.formatter._fmt

    install_uvicorn_request_id_logging()
    assert "request_id" in handler.formatter._fmt

    set_request_id(_VALID_UUID)
    # Build a record shaped exactly like the one uvicorn's access logger emits:
    # its AccessFormatter reads client_addr / request_line / status_code from
    # record.args (scope, method, path, http_version, status).
    record = logging.getLogger("uvicorn.access").makeRecord(
        "uvicorn.access", logging.INFO, __file__, 1,
        '%s - "%s %s HTTP/%s" %d',
        (("127.0.0.1", 55570), "GET", "/health", "1.1", 200),
        None,
    )
    rendered = handler.formatter.format(record)
    assert f"[request_id={_VALID_UUID}]" in rendered
    # And the real access content is still present (we didn't clobber it).
    assert "GET /health" in rendered
    assert "200" in rendered


def test_access_install_is_idempotent():
    install_request_id_logging()
    handler = _simulate_uvicorn_access_handler()
    install_uvicorn_request_id_logging()
    once = handler.formatter._fmt
    install_uvicorn_request_id_logging()
    assert handler.formatter._fmt == once
    assert once.count("[request_id=%(request_id)s]") == 1


if __name__ == "__main__":
    import pytest

    raise SystemExit(pytest.main([__file__, "-v"]))
