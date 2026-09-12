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


# uvicorn's default logger names. These loggers install their OWN handlers with
# `propagate = False`, so records emitted through them never reach the root
# handler our formatter lives on. The record factory still stamps `request_id`
# on every record, but uvicorn's default formatters don't reference it, so the
# id is silently dropped from `uvicorn.error` / `uvicorn.access` lines (the
# reviewer's `WARNING: server request-path event` with no id). We fix this by
# (a) shipping a log_config that bakes `request_id` into uvicorn's formats, and
# (b) a runtime reformatter for cases where uvicorn's handlers already exist.
_UVICORN_LOGGERS = ("uvicorn", "uvicorn.error", "uvicorn.access")


def build_uvicorn_log_config() -> dict:
    """Return a uvicorn `log_config` dict that renders `request_id`.

    Derived from `uvicorn.config.LOGGING_CONFIG` so every uvicorn default
    (level, access-log formatter class, handler wiring) is preserved; we only
    inject `[request_id=%(request_id)s]` into the default + access formats and
    attach the record factory via a filter-free default. Pass the result to
    `uvicorn.run(..., log_config=build_uvicorn_log_config())`.
    """
    import copy

    from uvicorn.config import LOGGING_CONFIG

    config = copy.deepcopy(LOGGING_CONFIG)
    formatters = config.get("formatters", {})

    # Default (uvicorn.error / uvicorn): "%(levelprefix)s %(message)s"
    default_fmt = formatters.get("default", {})
    if "request_id" not in (default_fmt.get("fmt") or ""):
        default_fmt["fmt"] = (
            "%(levelprefix)s [request_id=%(request_id)s] %(message)s"
        )

    # Access: "%(levelprefix)s %(client_addr)s - \"%(request_line)s\" %(status_code)s"
    access_fmt = formatters.get("access", {})
    if "request_id" not in (access_fmt.get("fmt") or ""):
        access_fmt["fmt"] = (
            "%(levelprefix)s [request_id=%(request_id)s] %(client_addr)s - "
            '"%(request_line)s" %(status_code)s'
        )

    return config


def _inject_request_id_into_fmt(fmt: str) -> str:
    """Return `fmt` rewritten so a rendered line carries the request id.

    Handles both formatter shapes uvicorn ships:
      - `uvicorn.error` / default: `"%(levelprefix)s %(message)s"` — contains
        `%(message)s`, so we insert the id right before it.
      - `uvicorn.access`: `'%(levelprefix)s %(client_addr)s - "%(request_line)s"
        %(status_code)s'` — has NO `%(message)s`, so the old
        `fmt.replace('%(message)s', ...)` was a no-op and access lines lost the
        id entirely. Here we prepend the id token after the level prefix (or at
        the very front when there is no level prefix) so every access line gets
        it.
    """
    token = "[request_id=%(request_id)s]"
    if "%(message)s" in fmt:
        return fmt.replace("%(message)s", f"{token} %(message)s", 1)
    if "%(levelprefix)s" in fmt:
        return fmt.replace("%(levelprefix)s", f"%(levelprefix)s {token}", 1)
    if "%(levelname)s" in fmt:
        return fmt.replace("%(levelname)s", f"%(levelname)s {token}", 1)
    # No known anchor: prepend so the id is at least present.
    return f"{token} {fmt}"


def install_uvicorn_request_id_logging() -> None:
    """Rewrite already-installed uvicorn handler formatters to emit request_id.

    Use this when uvicorn's loggers are configured out of our control (e.g. a
    programmatic `uvicorn.run` in-process, or a reload/worker path, or an
    external `uvicorn main:app` CLI that never received our log_config) so the
    late, non-propagating `uvicorn.error` / `uvicorn.access` handlers still
    render the correlation id. Idempotent: a format already containing
    `request_id` is left untouched. Never raises.

    Uses `_inject_request_id_into_fmt` so BOTH the error (`%(message)s`-bearing)
    and access (no `%(message)s`) formats are rewritten — the previous
    `fmt.replace('%(message)s', ...)` silently left the access format untouched
    because uvicorn's default `AccessFormatter` fmt has no `%(message)s` token.
    """
    for name in _UVICORN_LOGGERS:
        logger = logging.getLogger(name)
        for handler in logger.handlers:
            formatter = handler.formatter
            fmt = getattr(formatter, "_fmt", None)
            if formatter is None or not fmt or "request_id" in fmt:
                continue
            # Preserve the formatter subclass (uvicorn's AccessFormatter /
            # DefaultFormatter apply colour codes); only rewrite the fmt string.
            try:
                new_fmt = _inject_request_id_into_fmt(fmt)
                formatter._fmt = new_fmt
                # Rebuild the compiled style so the new fmt takes effect.
                formatter._style._fmt = new_fmt
            except Exception:  # pragma: no cover — defensive only
                continue
