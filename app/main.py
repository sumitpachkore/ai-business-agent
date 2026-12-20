"""Web API and the web app. Run: uvicorn app.main:app --port 8040"""

from __future__ import annotations

import os
import re
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app import agent, llm, store, tools
from app.seed import iso

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
AI_PER_MINUTE = int(os.getenv("AI_RUNS_PER_MINUTE", "20"))
SHOW_API_DOCS = os.getenv("SHOW_API_DOCS", "1") != "0"
MAX_EMAILS = 60
CSP = "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
EMAIL = re.compile(r"^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$")
_hits: dict[str, deque] = defaultdict(deque)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    store.cleanup()
    yield


app = FastAPI(title="AI Business Agent", lifespan=lifespan, redoc_url=None,
              docs_url="/api/docs" if SHOW_API_DOCS else None, openapi_url="/openapi.json" if SHOW_API_DOCS else None)


@app.middleware("http")
async def headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    if not request.url.path.startswith("/api/docs"):
        response.headers["Content-Security-Policy"] = CSP
    if request.url.scheme == "https":
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


def _limited(request: Request) -> None:
    ip = request.client.host if request.client else "?"
    now = time.monotonic()
    if len(_hits) > 5000:
        for k in [k for k, v in _hits.items() if not v or now - v[-1] > 60]:
            del _hits[k]
    q = _hits[ip]
    while q and now - q[0] > 60:
        q.popleft()
    if len(q) >= AI_PER_MINUTE:
        raise HTTPException(429, "That's a lot of emails in a minute. Wait a moment and try again.")
    q.append(now)


def _ws(x: str | None) -> str:
    try:
        return store.check(x)
    except store.BadWorkspace as e:
        raise HTTPException(400, str(e)) from None


def email_status(state: dict, e: dict) -> str:
    if not e.get("handled_by"):
        return "new"
    if e.get("flag"):
        return "flagged"
    if any(a["email"] == e["id"] and a["status"] == "pending" for a in state["actions"]):
        return "waiting"
    return "archived" if e.get("archived") else "done"


def view(state: dict) -> dict:
    """The workspace as the web app sees it."""
    v = dict(state)
    v["emails"] = sorted(({**e, "status": email_status(state, e)} for e in state["emails"]), key=lambda e: e["received"], reverse=True)
    v["counts"] = {"new": sum(1 for e in v["emails"] if e["status"] == "new"),
                   "pending": sum(1 for a in state["actions"] if a["status"] == "pending"),
                   "flagged": sum(1 for e in v["emails"] if e["status"] == "flagged"),
                   "open_tasks": sum(1 for t in state["tasks"] if t["status"] != "done")}
    v["contacts_by_id"] = {c["id"]: c for c in state["contacts"]}
    v["actions"] = [{**a, "preview": tools.report_text(state, a["args"]["attach_sales_report_days"])}
                    if a["type"] == "send_reply" and a["status"] == "pending" and a["args"].get("attach_sales_report_days") else a
                    for a in state["actions"]]
    v["now"] = iso(tools.today(state))
    v["ai"] = llm.provider() is not None
    return v


class EmailIn(BaseModel):
    from_name: str = Field(min_length=1, max_length=100)
    from_email: str = Field(max_length=200)
    subject: str = Field(min_length=1, max_length=200)
    body: str = Field(min_length=1, max_length=10_000)


class ApproveIn(BaseModel):
    body: str | None = Field(default=None, max_length=4000)
    subject: str | None = Field(default=None, max_length=200)
    start: str | None = Field(default=None, max_length=40)
    minutes: int | None = None
    title: str | None = Field(default=None, max_length=120)


class TaskIn(BaseModel):
    status: str


@app.get("/api/health")
def health() -> dict:
    return {"ok": True}


@app.get("/api/state")
def get_state(x_workspace: str | None = Header(None)) -> dict:
    return view(store.load(_ws(x_workspace)))


@app.post("/api/emails/{eid}/handle")
def handle(eid: str, request: Request, x_workspace: str | None = Header(None)) -> dict:
    ws = _ws(x_workspace)
    _limited(request)
    with store.editing(ws) as state:
        try:
            agent.handle(state, eid)
        except LookupError as e:
            raise HTTPException(404, str(e)) from None
        except ValueError as e:
            raise HTTPException(409, str(e)) from None
    return view(state)


@app.post("/api/emails")
def add_email(body: EmailIn, x_workspace: str | None = Header(None)) -> dict:
    ws = _ws(x_workspace)
    address = body.from_email.strip()
    if not EMAIL.match(address):
        raise HTTPException(400, "Enter the sender's email address, like name@company.com.")
    with store.editing(ws) as state:
        if len(state["emails"]) >= MAX_EMAILS:
            raise HTTPException(400, f"The inbox holds {MAX_EMAILS} emails at most. Reset the business to start again.")
        state["emails"].append({"id": tools.next_id(state, "m"), "from": address, "from_name": body.from_name.strip(),
                                "to": state["company"]["email"], "subject": body.subject.strip(), "body": body.body.strip(),
                                "received": iso(tools.today(state)), "state": "new", "category": None, "summary": None,
                                "flag": None, "source": "you"})
        agent.add_log(state, "you", f"Added an email: “{body.subject.strip()}”")
    return view(state)


def _action(state: dict, aid: str) -> dict:
    a = next((x for x in state["actions"] if x["id"] == aid), None)
    if not a:
        raise HTTPException(404, "Action not found.")
    return a


@app.post("/api/actions/{aid}/approve")
def approve(aid: str, body: ApproveIn, x_workspace: str | None = Header(None)) -> dict:
    ws = _ws(x_workspace)
    with store.editing(ws) as state:
        a = _action(state, aid)
        if a["status"] != "pending":
            raise HTTPException(409, "This action isn't waiting for approval.")
        edits = {k: v for k, v in body.model_dump(exclude_none=True).items()
                 if k in {"send_reply": {"body", "subject"}, "book_meeting": {"start", "minutes", "title"}}.get(a["type"], set())}
        email = tools.email_of(state, a["email"])
        try:
            args, checks = tools.validate(state, email, a["type"], {**a["args"], **edits}, action_id=a["id"])
        except tools.ToolError as e:
            raise HTTPException(400, str(e)) from None
        a["args"], a["checks"] = args, checks  # checks run again: the calendar or the orders may have changed
        a["title"] = agent.describe(state, a)
        failed = [c["text"] for c in checks if c["level"] == "fail"]
        if failed:
            agent.add_log(state, "you", f"Couldn't approve: {a['title']}. {failed[0]}", email["id"])
            store.save(ws, state)
            raise HTTPException(409, failed[0])
        tools.apply(state, a)
        a["status"] = "approved"
        a["decided"] = iso(tools.today(state))
        a["edited"] = bool(edits)
        agent.add_log(state, "you", f"Approved{' with edits' if edits else ''}: {a['title']}", email["id"])
    return view(state)


@app.post("/api/actions/{aid}/reject")
def reject(aid: str, x_workspace: str | None = Header(None)) -> dict:
    ws = _ws(x_workspace)
    with store.editing(ws) as state:
        a = _action(state, aid)
        if a["status"] != "pending":
            raise HTTPException(409, "This action isn't waiting for approval.")
        a["status"] = "rejected"
        a["decided"] = iso(tools.today(state))
        agent.add_log(state, "you", f"Rejected: {a['title']}", a["email"])
    return view(state)


@app.post("/api/actions/{aid}/undo")
def undo(aid: str, x_workspace: str | None = Header(None)) -> dict:
    ws = _ws(x_workspace)
    with store.editing(ws) as state:
        a = _action(state, aid)
        try:
            tools.undo(state, a)
        except ValueError as e:
            raise HTTPException(409, str(e)) from None
        agent.add_log(state, "you", f"Undid: {a['title']}", a["email"])
    return view(state)


@app.patch("/api/tasks/{tid}")
def task(tid: str, body: TaskIn, x_workspace: str | None = Header(None)) -> dict:
    ws = _ws(x_workspace)
    if body.status not in ("todo", "doing", "done"):
        raise HTTPException(400, "Status must be todo, doing or done.")
    with store.editing(ws) as state:
        t = next((x for x in state["tasks"] if x["id"] == tid), None)
        if not t:
            raise HTTPException(404, "Task not found.")
        if t["status"] != body.status:
            t["status"] = body.status
            agent.add_log(state, "you", f"Moved “{t['title']}” to {'to do' if body.status == 'todo' else body.status}", t.get("email"))
    return view(state)


@app.post("/api/reset")
def reset(x_workspace: str | None = Header(None)) -> dict:
    return view(store.reset(_ws(x_workspace)))


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
