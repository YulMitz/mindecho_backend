import os
import anthropic

from ..retry_utils import call_with_retry

_api_key = os.environ.get("ANTHROPIC_API_KEY")
_model = os.environ.get("ANTHROPIC_MODEL_NAME", "claude-haiku-4-5-20251001")
_client = anthropic.AsyncAnthropic(api_key=_api_key)


def get_model_name() -> str:
    """Configured Anthropic model name. Used by router for structured errors."""
    return _model


async def generate(
    system_prompt,  # str | list[dict] — Anthropic accepts either; the router
                    # builds typed system blocks (with optional cache_control)
                    # when prompt caching is enabled and eligible.
    conversation_history: list[dict],
    message: str,
) -> dict:

    messages = [
        {
            "role": msg["role"] if msg["role"] != "model" else "assistant",
            "content": msg["content"],
        }
        for msg in conversation_history
    ]
    messages.append({"role": "user", "content": message})

    response = await call_with_retry(
        lambda: _client.messages.create(
            model=_model,
            max_tokens=1000,
            system=system_prompt,
            messages=messages,
        )
    )

    # Base usage; preserve historical input/output fields verbatim.
    usage_obj = getattr(response, "usage", None)
    usage: dict = {
        "input_tokens": getattr(usage_obj, "input_tokens", None),
        "output_tokens": getattr(usage_obj, "output_tokens", None),
    }
    # Optional prompt-cache observability fields. Anthropic returns these
    # only when the request shape opts in to cache_control and the prefix
    # is eligible; pass them through whenever numeric so Node can persist
    # `metadata.cache = { write, read }` without a Python schema change.
    cache_write = getattr(usage_obj, "cache_creation_input_tokens", None)
    cache_read = getattr(usage_obj, "cache_read_input_tokens", None)
    if isinstance(cache_write, int):
        usage["cache_creation_input_tokens"] = cache_write
    if isinstance(cache_read, int):
        usage["cache_read_input_tokens"] = cache_read

    return {
        "text": response.content[0].text,
        "model": _model,
        "usage": usage,
    }
