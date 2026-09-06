import os
from dotenv import load_dotenv

load_dotenv()

import uvicorn
from fastapi import FastAPI, Request
from src.router import router
from src.request_context import (
    REQUEST_ID_HEADER,
    install_request_id_logging,
    set_request_id,
    get_request_id,
)

install_request_id_logging()

app = FastAPI(title="inference", version="0.1.0")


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
_instrumentator.instrument(app).expose(app, endpoint="/metrics", include_in_schema=False)

app.include_router(router)


@app.get("/health")
async def health():
    return {"status": "ok"}


if __name__ == "__main__":
    port = int(os.environ.get("INFERENCE_PORT", 8000))
    workers = int(os.environ.get("INFERENCE_WORKERS", 4))

    uvicorn.run("main:app", host="0.0.0.0", port=port, workers=workers, reload=False)
