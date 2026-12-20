"""Gemini calls with function calling. The key comes only from the environment / .env.

The agent loop sends the conversation and the tool declarations, Gemini answers with one or more function calls, the app runs
them (or records them as proposals) and sends the results back. Gemini's own reply parts are sent back unchanged, so any
signatures it attaches to its turns stay intact.
"""

from __future__ import annotations

import json
import os

import httpx

TIMEOUT = 60.0


def provider() -> str | None:
    return "gemini" if os.getenv("GEMINI_API_KEY") else None


def model() -> str:
    return os.getenv("LLM_MODEL") or "gemini-3.5-flash-lite"


def generate(system: str, contents: list[dict], tools: list[dict] | None = None, force_tools: bool = True) -> dict:
    """One generateContent request. Returns the first candidate's content: {"role": "model", "parts": [...]}."""
    body: dict = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": contents,
        "generationConfig": {"temperature": 0},
    }
    if tools:
        body["tools"] = [{"functionDeclarations": tools}]
        body["toolConfig"] = {"functionCallingConfig": {"mode": "ANY" if force_tools else "AUTO"}}
    r = httpx.post(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model()}:generateContent",
        headers={"x-goog-api-key": os.environ["GEMINI_API_KEY"]},
        json=body,
        timeout=TIMEOUT,
    )
    r.raise_for_status()
    content = r.json()["candidates"][0].get("content") or {}
    content.setdefault("role", "model")
    content.setdefault("parts", [])
    return content


def text(system: str, prompt: str) -> str:
    content = generate(system, [{"role": "user", "parts": [{"text": prompt}]}])
    return "".join(p.get("text", "") for p in content["parts"]).strip()


def describe_error(e: Exception) -> str:
    """A short, key-free reason for a failed model call."""
    if isinstance(e, httpx.HTTPStatusError):
        code = e.response.status_code
        try:
            msg = e.response.json().get("error", {}).get("message", "")
        except Exception:
            msg = ""
        hints = {400: "the request was rejected", 401: "the key is not valid", 403: "the key is not allowed to use this API",
                 404: "the model name was not found; check LLM_MODEL", 429: "rate limit or free quota reached; wait a minute"}
        return f"HTTP {code}: {hints.get(code, 'the model service returned an error')}" + (f" ({msg[:160]})" if msg else "")
    if isinstance(e, httpx.TimeoutException):
        return "the model took too long to answer"
    if isinstance(e, httpx.TransportError):
        return "could not reach the model service; check the internet connection"
    if isinstance(e, (json.JSONDecodeError, KeyError, IndexError)):
        return "the model's reply was not in the expected format"
    return str(e) or type(e).__name__


if __name__ == "__main__":
    import sys

    if provider() is None:
        print("No key found. Put GEMINI_API_KEY=... in the .env file in the project folder, then run this again.")
        sys.exit(1)
    print(f"Model: {model()}. Testing a function call…")
    try:
        tool = [{"name": "say", "description": "Say a word.", "parameters": {"type": "OBJECT", "properties": {"word": {"type": "STRING"}}, "required": ["word"]}}]
        c = generate("Call the tool.", [{"role": "user", "parts": [{"text": "Say ready."}]}], tool)
        calls = [p["functionCall"] for p in c["parts"] if "functionCall" in p]
        print("OK. The model called:", calls[:1])
    except Exception as e:
        print("FAILED:", describe_error(e))
        sys.exit(1)
