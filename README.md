# AI Business Agent

[![tests](https://github.com/sumitpachkore/ai-business-agent/actions/workflows/tests.yml/badge.svg)](https://github.com/sumitpachkore/ai-business-agent/actions/workflows/tests.yml)

[![Watch the 45-second demo](docs/demo.jpg)](https://black-signal-portfolio.vercel.app/work/business-agent-demo.mp4)

**[Watch the 45-second demo](https://black-signal-portfolio.vercel.app/work/business-agent-demo.mp4)** (no sound, captions on screen). It flags a lookalike supplier asking for payment to a new bank account, then prepares a customer order that a person approves. Waiting for the AI is sped up. [Case study](https://black-signal-portfolio.vercel.app/work/business-agent)

An operations assistant for a small business. It works through the inbox: it reads each email, looks up orders and the calendar, and proposes what to do. It can add orders, record payments, book meetings, create tasks and draft replies. Routine, reversible work runs straight away and can be undone. Anything that leaves the business or changes money waits for a person to approve it.

It runs on a practice business, **Mulshi Organics**, an invented organic grocery wholesaler in Pune with an inbox of ten emails. Every person, company and address in it is made up, and the email addresses end in `.example`, which can't reach anyone. Approved emails and invitations go to an outbox and are **never really sent**.

## How it works

```
email ──► fixed fraud checks ──► Gemini, calling tools ──► checks on every proposal ──► runs now (tasks, archive, flag)
              │                    lookups: orders,                                 └─► waits for approval (replies,
              │                    customers, free slots,                               orders, payments, meetings)
              └─ suspicious? flag it first; nothing outgoing can pass    every step ──► activity log
```

- **The model proposes; code decides.**
  - Prices and totals come from the price list.
  - Replies always go to the sender.
  - A payment is recorded only if the amount in the email matches the order.
  - A meeting must fit business hours and a free slot.
  - A reply can't mention an amount that isn't in the orders, the price list or the email, can't contain bank details, and can't put the wrong weekday on a date.
- **Approval is checked again.** When you approve an action, the checks run again, because the calendar or the orders may have changed since it was proposed. You can edit a reply or a meeting before approving it.
- **Suspicious email is flagged before the model reads it.** Fixed rules flag three things: lookalike sender domains, requests to pay to new bank details, and text aimed at an AI assistant. A flagged email can't cause anything to be sent or changed. The sample inbox includes one of each.
- **Without a key, or if the model fails,** simple rules handle the email instead, and the app says so.

## Run it

Needs Python 3.13.

```powershell
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
```

Put a Gemini key in a `.env` file in the project folder (it's git-ignored):

```
GEMINI_API_KEY=your-key
```

Check the key works (the key isn't printed):

```powershell
.venv\Scripts\python -m app.llm
```

Start the app, then open http://localhost:8040:

```powershell
.venv\Scripts\python -m uvicorn app.main:app --port 8040
```

Run the tests (no key needed; the AI path uses a scripted fake model):

```powershell
.venv\Scripts\python -m pytest
```

## Deploy with Docker

```powershell
docker build -t business-agent .
docker run -p 8000:8000 -e GEMINI_API_KEY=your-key -v agent-data:/data business-agent
```

Set the key in your host's environment settings, never in the image.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `GEMINI_API_KEY` | (none) | Turns on the AI. Without it, simple rules handle email. |
| `LLM_MODEL` | `gemini-3.5-flash-lite` | Gemini model to use. |
| `AI_RUNS_PER_MINUTE` | `20` | Emails one visitor can hand to the AI per minute. |
| `WORKSPACE_TTL_DAYS` | `7` | Each browser's copy of the business is deleted this long after its last change. |
| `DATA_DIR` | `./data` | Where the SQLite database lives. |
| `SHOW_API_DOCS` | `1` (`0` in Docker) | Serves the API docs at `/api/docs`. |

## Privacy

Handling an email sends it, with the business details the model needs, to Google's Gemini API. On the free tier Google may use that data to improve its products, so anyone running this for real email should use a paid key. Each browser gets its own copy of the practice business, stored on the server and deleted after `WORKSPACE_TTL_DAYS`.

## Layout

```
app/
  seed.py     the practice business (contacts, price list, orders, calendar, inbox)
  tools.py    lookups, checks on every proposal, carrying out and undoing actions
  agent.py    the Gemini tool-calling loop, approval policy and activity log
  rules.py    fraud checks, and the plan used without a model
  llm.py      Gemini function calling (python -m app.llm tests the key)
  store.py    one workspace per browser, in SQLite
  main.py     FastAPI routes and security headers
static/       the web app (plain HTML, CSS and JavaScript)
tests/        44 tests
```
