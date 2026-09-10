import os
from dotenv import load_dotenv

load_dotenv()

import uvicorn
from fastapi import FastAPI, Request
from src.router import router
from src.request_context import (
    REQUEST_ID_HEADER,
    install_request_id_logging,
    install_uvicorn_request_id_logging,
    build_uvicorn_log_config,
    set_request_id,
    get_request_id,
)

install_request_id_logging()

app = FastAPI(title="inference", version="0.1.0")


@app.on_event("startup")
async def _correlate_uvicorn_loggers() -> None:
    """Uvicorn installs its own non-propagating error/access handlers AFTER our
    module import, so rewrite their formatters at startup to render request_id
    (the reviewer's `uvicorn.error` no-id line). Belt-and-braces alongside the
    log_config passed in __main__."""
    install_uvicorn_request_id_logging()


@app.on_event("startup")
async def _sweep_stale_metrics_on_startup() -> None:
    """Sweep gauge db files left behind by a prior crashed generation of workers.

    A SIGKILL/OOM/segfault worker never runs the graceful shutdown hook, so its
    `gauge_livesum_<pid>.db` can survive in a shared PROMETHEUS_MULTIPROC_DIR and
    pollute the aggregated scrape. Clearing dead PIDs at startup removes any such
    orphan before this worker begins serving. No-op unless multiproc is on."""
    from src import metrics

    metrics.sweep_dead_workers()


@app.middleware("http")
async def bind_request_id(request: Request, call_next):
    """Bind the inbound X-Request-Id header to the request-scoped contextvar
    so every log line emitted while handling this request carries the same
    correlation id as the Node backend. Echo it back on the response."""
    resolved = set_request_id(request.headers.get(REQUEST_ID_HEADER))
    response = await call_next(request)
    response.headers[REQUEST_ID_HEADER] = get_request_id() or resolved
    return response


# Internal-only Prometheus metrics endpoint (spec section 2.5). Never
# client-facing; scraped internally. Uses prometheus-fastapi-instrumentator
# for standard HTTP request metrics and to expose the custom counters defined
# in src/metrics.py. Under multiple uvicorn workers, set
# PROMETHEUS_MULTIPROC_DIR to a shared writable dir so worker registries are
# merged by prometheus_client's multiprocess collector (the instrumentator's
# `.expose()` honours that env var automatically). See docs/metrics.md.
from prometheus_fastapi_instrumentator import Instrumentator

_instrumentator = Instrumentator(
    should_group_status_codes=True,
    should_ignore_untemplated=True,
    excluded_handlers=["/metrics", "/health"],
)
_instrumentator.instrument(app)


@app.get("/metrics", include_in_schema=False)
async def metrics_endpoint():
    """Prometheus scrape endpoint with crash-safe dead-worker sweep.

    Before rendering, sweep any multiproc gauge db files whose owning PID is no
    longer alive (SIGKILL/OOM/segfault workers that skipped the graceful
    shutdown hook). This guarantees a dead worker's stale
    `inference_semaphore_waiting` livesum contribution disappears on the very
    next scrape instead of lingering forever (reviewer finding). No-op in
    single-process mode.

    Renders via prometheus_client: when PROMETHEUS_MULTIPROC_DIR is set we build
    a fresh CollectorRegistry and run the MultiProcessCollector (the documented
    multiprocess exposition), otherwise we expose the default in-process
    registry. This mirrors what Instrumentator.expose() does internally while
    letting us run the sweep first.
    """
    from fastapi import Response
    from prometheus_client import (
        CONTENT_TYPE_LATEST,
        REGISTRY,
        CollectorRegistry,
        generate_latest,
        multiprocess,
    )
    from src import metrics as _metrics

    _metrics.sweep_dead_workers()

    if os.environ.get("PROMETHEUS_MULTIPROC_DIR"):
        registry = CollectorRegistry()
        multiprocess.MultiProcessCollector(registry)
    else:
        registry = REGISTRY

    return Response(generate_latest(registry), media_type=CONTENT_TYPE_LATEST)

app.include_router(router)


@app.on_event("shutdown")
async def _cleanup_multiproc_metrics() -> None:
    """On worker shutdown, drop this PID's live gauge files so a stale
    `inference_semaphore_waiting` value cannot linger in the aggregated scrape
    (reviewer finding). No-op unless PROMETHEUS_MULTIPROC_DIR is set."""
    from src import metrics

    metrics.mark_worker_dead()


@app.get("/health")
async def health():
    return {"status": "ok"}


if __name__ == "__main__":
    port = int(os.environ.get("INFERENCE_PORT", 8000))
    workers = int(os.environ.get("INFERENCE_WORKERS", 4))

    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=port,
        workers=workers,
        reload=False,
        log_config=build_uvicorn_log_config(),
    )
