"""
inference/src/request_context.py

OpenSpec change `improve-inference-availability-reliability`, section 1
(correlation id) — Python side.

Binds the inbound `X-Request-Id` header to a contextvar for the duration of a
request and exposes a logging filter that stamps every log record with that
id. This lets a single user submission be traced across the Node backend and
the Python inference service (generation and knowledge-selection phases)
using one correlation id.

Design notes:
  - `request_id_var` is a `ContextVar`, so it is naturally isolated per
    asyncio task / request without threading state through every call.
  - The id is validated to a conservative shape (UUID or bounded URL-safe
    token) so a hostile/oversized header cannot inject control characters or
    unbounded strings into log lines. An invalid or absent header yields "-".
  - Stamping is done via `logging.setLogRecordFactory`, NOT a root-logger
    filter. A filter on the root logger only runs for records whose *origin*
    logger is the root, plus each handler's own filter chain — records emitted
    by descendant loggers (`logging.getLogger("src.knowledge")`, uvicorn's
    loggers, etc.) never traverse the root logger's `filters`, so a bound id
    would be dropped for exactly the request-path logs we care about (the
    reviewer's `knowledge.py` "Knowledge selection failed" case). A record
    factory runs for EVERY record created anywhere, so every log line — parent
    or child logger — gets a `request_id` attribute.
  - `install_request_id_logging()` also guarantees a handler+formatter that
    actually emits `%(request_id)s`; stamping the attribute is useless if no
    active formatter references it (uvicorn installs its own formatters that
    do not), so a formatted output would silently omit the correlation id.
"""

from __future__ import annotations

import contextvars
import logging
import re

# Shared header name for the correlation id across services.
REQUEST_ID_HEADER = "X-Request-Id"

# Sentinel used when no correlation id is bound (keeps log formatting stable).
_UNSET = "-"

request_id_var: contextvars.ContextVar[str] = contextvars.ContextVar(
    "request_id", default=_UNSET
)

# UUID (any version) OR a bounded URL-safe opaque token. Mirrors the Node
# `src/middleware/requestId.js` validation so both services agree on what a
# valid inbound id looks like.
_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
_OPAQUE_TOKEN_RE = re.compile(r"^[A-Za-z0-9._~-]{8,128}$")


def is_valid_request_id(value) -> bool:
    """Return True if value is a syntactically acceptable correlation id."""
    if not isinstance(value, str):
        return False
    candidate = value.strip()
    if not candidate:
        return False
    return bool(_UUID_RE.match(candidate) or _OPAQUE_TOKEN_RE.match(candidate))


def set_request_id(value) -> str:
    """Bind a validated correlation id to the current context.

    Returns the value actually bound ("-" when the input is missing/invalid).
    """
    resolved = value.strip() if is_valid_request_id(value) else _UNSET
    request_id_var.set(resolved)
    return resolved


def get_request_id() -> str:
    """Current correlation id, or "-" when none is bound."""
    return request_id_var.get()


class RequestIdLogFilter(logging.Filter):
    """Logging filter that stamps a record with the bound correlation id.

    Retained for direct/unit use and defence in depth. NOTE: a filter attached
    to the root logger does NOT run for records emitted by descendant loggers
    (Python only runs the *originating* logger's filters plus each handler's
    filters), which is why installation below uses a record factory instead.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if not hasattr(record, "request_id"):
            record.request_id = request_id_var.get()
        return True


# Default format used when we have to attach our own handler (e.g. running
# under uvicorn, whose formatters don't reference request_id). Kept close to
# uvicorn's default while adding the correlation id.
_DEFAULT_FORMAT = "%(asctime)s %(levelname)s [%(name)s] [request_id=%(request_id)s] %(message)s"

# Guards against re-wrapping the factory on repeated calls / multiple workers.
_FACTORY_INSTALLED = False


def install_request_id_logging(*, ensure_handler: bool = True) -> None:
    """Make every log record carry the bound correlation id (idempotent).

    Installs a `logging.setLogRecordFactory` wrapper so that EVERY record
    created anywhere — root, `src.knowledge`, `src.router`, uvicorn's own
    loggers — gets a `request_id` attribute set from the request-scoped
    contextvar. This reaches descendant loggers that a root-logger filter
    would miss.

    When `ensure_handler` is true and the root logger has no handler that
    already emits `%(request_id)s`, attaches a StreamHandler whose formatter
    includes it, so the stamped attribute is actually rendered. Existing
    handlers/formatters are left untouched.
    """
    global _FACTORY_INSTALLED
    if not _FACTORY_INSTALLED:
        previous_factory = logging.getLogRecordFactory()

        def _factory(*args, **kwargs):
            record = previous_factory(*args, **kwargs)
            record.request_id = request_id_var.get()
            return record

        logging.setLogRecordFactory(_factory)
        _FACTORY_INSTALLED = True

    if not ensure_handler:
        return

    root = logging.getLogger()

    def _emits_request_id(handler: logging.Handler) -> bool:
        fmt = getattr(handler.formatter, "_fmt", "") or ""
        return "request_id" in fmt

    if not any(_emits_request_id(h) for h in root.handlers):
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter(_DEFAULT_FORMAT))
        root.addHandler(handler)
        if root.level == logging.NOTSET:
            root.setLevel(logging.INFO)
