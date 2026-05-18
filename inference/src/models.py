from pydantic import BaseModel
from typing import Any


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


class GenerateResponse(BaseModel):
    text: str
    model: str | None = None
    usage: dict[str, Any] | None = None
    # Optional non-blocking observability signal: when knowledge selection
    # fails the chat reply still succeeds, but we surface the normalized
    # ProviderError so Node can emit a sanitized Discord warning alert.
    selector_warning: dict[str, Any] | None = None
