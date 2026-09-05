from pydantic import BaseModel, field_validator
from typing import Any


# Closed set of supported providers. The router uses `provider` directly as a
# Prometheus label (llm_provider_calls_total, llm_provider_retries_total, ...),
# so an unbounded free-form string would let an external caller manufacture
# unbounded label series (cardinality blow-up) and contradicts the closed-set
# claim in docs/metrics.md. Normalise + reject anything outside the set at the
# request boundary.
SUPPORTED_PROVIDERS = frozenset({"GEMINI", "ANTHROPIC"})


class Message(BaseModel):
    role: str  # "user" or "model"
    content: str


class GenerateRequest(BaseModel):
    session_id: str
    chatbot_type: str  # "CBT" | "MBT" | "MBCT" | "INITIAL"
    message: str
    conversation_history: list[Message]
    provider: str = "GEMINI"  # "GEMINI" | "ANTHROPIC"
    prompt_options: dict[str, Any] = {}

    @field_validator("provider", mode="before")
    @classmethod
    def _normalise_provider(cls, v: Any) -> str:
        """Upper-case and validate against the closed provider set.

        Keeps the Prometheus `provider` label cardinality fixed at the set in
        SUPPORTED_PROVIDERS regardless of caller casing or junk input.
        """
        if not isinstance(v, str):
            raise ValueError("provider must be a string")
        normalised = v.strip().upper()
        if normalised not in SUPPORTED_PROVIDERS:
            allowed = ", ".join(sorted(SUPPORTED_PROVIDERS))
            raise ValueError(f"provider must be one of: {allowed}")
        return normalised


class GenerateResponse(BaseModel):
    text: str
    model: str | None = None
    usage: dict[str, Any] | None = None
    # Optional non-blocking observability signal: when knowledge selection
    # fails the chat reply still succeeds, but we surface the normalized
    # ProviderError so Node can emit a sanitized Discord warning alert.
    selector_warning: dict[str, Any] | None = None
