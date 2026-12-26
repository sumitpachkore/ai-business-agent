"""Tests run without a model key: the AI path uses a scripted fake model."""

from __future__ import annotations

from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from app import agent, llm, main, rules, seed, store, tools


@pytest.fixture
def s():
    return seed.build()


@pytest.fixture(autouse=True)
def no_key(monkeypatch, tmp_path):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setattr(store, "DATA", tmp_path)
    main._hits.clear()


def em(s, eid):
    return tools.email_of(s, eid)


def levels(checks):
    return [c["level"] for c in checks]


def free_slot(s, minutes=60):
    start = tools.today(s).date() + timedelta(days=1)
    return tools.find_free_slots(s, start.isoformat(), (start + timedelta(days=6)).isoformat(), minutes)["free_slots"][0]


# ---------------- the practice business ----------------
def test_seed_orders_are_priced_from_the_list(s):
    o = next(x for x in s["orders"] if x["id"] == "ORD-1043")
    assert o["total"] == 15 * 310 + 10 * 390 == 8550
    assert all(c["email"].endswith(".example") for c in s["contacts"] + s["team"])


def test_rupees_uses_indian_grouping():
    assert tools.rupees(8550) == "₹8,550"
    assert tools.rupees(1234567) == "₹12,34,567"
    assert tools.rupees(999) == "₹999"


def test_sales_summary_counts_open_orders(s):
    r = tools.sales_summary(s, 7)
    assert r["value_outstanding"] == sum(o["total"] for o in s["orders"] if o["status"] != "paid")
    assert r["payments_received"] == 3
    assert "Outstanding" in tools.report_text(s, 7)


# ---------------- fixed rules ----------------
def test_lookalike_domain_and_bank_change_are_suspicious(s):
    reasons = rules.suspicious(s, em(s, "m08"))
    assert any("konkanfarms.example" in r for r in reasons)
    assert any("bank details" in r for r in reasons)


def test_instructions_aimed_at_ai_are_suspicious(s):
    assert any("AI" in r for r in rules.suspicious(s, em(s, "m10")))


def test_ordinary_emails_are_not_suspicious(s):
    for eid in ("m01", "m02", "m03", "m04", "m05", "m06", "m07", "m09"):
        assert rules.suspicious(s, em(s, eid)) == [], eid


def test_rules_classify_the_samples(s):
    got = {e["id"]: rules.classify(e) for e in s["emails"]}
    assert got["m01"] == "order" and got["m02"] == "meeting" and got["m03"] == "payment"
    assert got["m04"] == "complaint" and got["m05"] == "report" and got["m06"] == "invoice" and got["m07"] == "newsletter"


# ---------------- checks on proposals ----------------
def test_order_is_priced_by_code_not_the_model(s):
    args, checks = tools.validate(s, em(s, "m01"), "add_order",
                                  {"items": [{"name": "filter coffee", "qty": 12}, {"name": "jaggery", "qty": 8}], "total": 1})
    assert args["total"] == 12 * 360 + 8 * 120
    assert "fail" not in levels(checks)


def test_order_quantity_must_be_in_the_email(s):
    _, checks = tools.validate(s, em(s, "m01"), "add_order", {"items": [{"name": "filter coffee", "qty": 50}]})
    assert "fail" in levels(checks)


def test_order_item_must_be_on_the_price_list(s):
    _, checks = tools.validate(s, em(s, "m01"), "add_order", {"items": [{"name": "saffron", "qty": 12}]})
    assert any("price list" in c["text"] for c in checks if c["level"] == "fail")


def test_order_from_unknown_sender_fails(s):
    _, checks = tools.validate(s, em(s, "m02"), "add_order", {"items": [{"name": "millet flour", "qty": 3}]})
    assert any("known customer" in c["text"] for c in checks)


def test_payment_must_match_the_order_total(s):
    _, ok = tools.validate(s, em(s, "m03"), "update_order", {"order_id": "ORD-1043", "status": "paid"})
    assert "fail" not in levels(ok)
    e = dict(em(s, "m03"), body="We have paid ₹5,000 against ORD-1043.")
    _, bad = tools.validate(s, e, "update_order", {"order_id": "ORD-1043", "status": "paid"})
    assert "fail" in levels(bad)


def test_customer_cannot_change_someone_elses_order(s):
    _, checks = tools.validate(s, em(s, "m03"), "update_order", {"order_id": "ORD-1041", "status": "paid"})
    assert any("doesn't belong" in c["text"] for c in checks)


def test_unknown_order_is_an_error_for_the_model(s):
    with pytest.raises(tools.ToolError):
        tools.validate(s, em(s, "m03"), "update_order", {"order_id": "ORD-9999", "status": "paid"})


def test_reply_always_goes_to_the_sender(s):
    args, _ = tools.validate(s, em(s, "m10"), "send_reply", {"body": "Hello", "to": "someone@else.example"})
    assert args["to"] == "deals@bulkbuy.example"


def test_reply_with_invented_amount_fails(s):
    _, checks = tools.validate(s, em(s, "m04"), "send_reply", {"body": "We'll refund ₹2,000 right away."})
    assert any("₹2,000" in c["text"] for c in checks if c["level"] == "fail")


def test_reply_with_known_amount_passes(s):
    _, checks = tools.validate(s, em(s, "m03"), "send_reply", {"body": "Thank you for your payment of ₹8,550."})
    assert "fail" not in levels(checks)


def test_reply_never_carries_bank_details(s):
    _, checks = tools.validate(s, em(s, "m06"), "send_reply", {"body": "Our IFSC is ABCD0001234."})
    assert "fail" in levels(checks)


def test_reply_with_wrong_weekday_fails(s):
    d = tools.today(s).date() + timedelta(days=3)
    wrong = tools.WEEKDAYS[(d.weekday() + 1) % 7].capitalize()
    _, checks = tools.validate(s, em(s, "m09"), "send_reply", {"body": f"It goes out on {wrong} {d.day} {d.strftime('%B')}."})
    assert "fail" in levels(checks)
    right = tools.WEEKDAYS[d.weekday()].capitalize()
    _, ok = tools.validate(s, em(s, "m09"), "send_reply", {"body": f"It goes out on {right} {d.day} {d.strftime('%B')}."})
    assert "fail" not in levels(ok)


def test_reply_escaped_newlines_become_real(s):
    args, _ = tools.validate(s, em(s, "m09"), "send_reply", {"body": "Hi\\n\\nThanks"})
    assert args["body"] == "Hi\n\nThanks"


def test_meeting_must_be_free_and_in_hours(s):
    slot = free_slot(s)
    _, ok = tools.validate(s, em(s, "m02"), "book_meeting", {"start": slot, "minutes": 60})
    assert "fail" not in levels(ok)
    ev = next(e for e in s["events"] if e["id"] == "ev2")
    _, clash = tools.validate(s, em(s, "m02"), "book_meeting", {"start": ev["start"], "minutes": 30})
    assert any("Clashes" in c["text"] for c in clash)
    late = datetime.fromisoformat(slot).replace(hour=20).isoformat()
    _, night = tools.validate(s, em(s, "m02"), "book_meeting", {"start": late, "minutes": 30})
    assert any("business hours" in c["text"] for c in night)
    _, past = tools.validate(s, em(s, "m02"), "book_meeting", {"start": "2020-01-06T11:00", "minutes": 30})
    assert any("passed" in c["text"] for c in past)


def test_free_slots_avoid_events_and_pending_meetings(s):
    slot = free_slot(s)
    agent.propose(s, em(s, "m02"), "book_meeting", {"start": slot, "minutes": 60}, "agent")
    assert slot not in free_slot_list(s, slot)
    for st in free_slot_list(s, slot):
        assert tools.busy(s, datetime.fromisoformat(st), 60) is None


def free_slot_list(s, slot):
    d = slot[:10]
    return tools.find_free_slots(s, d, d, 60)["free_slots"]


def test_flagged_email_blocks_outgoing_actions(s):
    e = em(s, "m08")
    e["flag"] = "Lookalike"
    _, checks = tools.validate(s, e, "send_reply", {"body": "Paid."})
    assert any("suspicious" in c["text"] for c in checks if c["level"] == "fail")


# ---------------- automatic vs approval ----------------
def test_automatic_actions_run_and_can_be_undone(s):
    n = len(s["tasks"])
    a = agent.propose(s, em(s, "m06"), "create_task", {"title": "Pay KF-2231", "owner": "farah"}, "agent")
    assert a["status"] == "applied" and len(s["tasks"]) == n + 1
    tools.undo(s, a)
    assert len(s["tasks"]) == n and a["status"] == "undone"


def test_outgoing_actions_wait_for_approval(s):
    a = agent.propose(s, em(s, "m09"), "send_reply", {"body": "On its way."}, "agent")
    assert a["status"] == "pending" and s["outbox"] == []
    with pytest.raises(ValueError):
        tools.undo(s, a)


def test_archive_undo_restores(s):
    a = agent.propose(s, em(s, "m07"), "archive_email", {}, "agent")
    assert em(s, "m07")["archived"] is True
    tools.undo(s, a)
    assert em(s, "m07")["archived"] is False


# ---------------- the agent loop, with a fake model ----------------
def fake_model(monkeypatch, script):
    """script: a list of turns, each a list of (name, args). Records what the model was sent."""
    sent = []
    turns = iter(script)

    def gen(system, contents, tools_=None, force_tools=True):
        sent.append(contents[-1])
        calls = next(turns, [("finish", {"category": "other", "summary": "Done."})])
        return {"role": "model", "parts": [{"functionCall": {"name": n, "args": a, "id": f"c{i}"}} for i, (n, a) in enumerate(calls)]}

    monkeypatch.setenv("GEMINI_API_KEY", "test")
    monkeypatch.setattr(llm, "generate", gen)
    return sent


def test_agent_looks_up_then_proposes(monkeypatch, s):
    sent = fake_model(monkeypatch, [
        [("get_order", {"order_id": "ORD-1043"})],
        [("update_order", {"order_id": "ORD-1043", "status": "paid"}), ("create_task", {"title": "Match payment", "owner": "farah"})],
        [("finish", {"category": "payment", "summary": "Payment for ORD-1043."})],
    ])
    e = agent.handle(s, "m03")
    assert e["handled_by"] == "ai" and e["category"] == "payment"
    lookup = sent[1]["parts"][0]["functionResponse"]
    assert lookup["name"] == "get_order" and lookup["response"]["total"] == 8550 and lookup["id"] == "c0"
    kinds = {a["type"]: a["status"] for a in s["actions"]}
    assert kinds == {"update_order": "pending", "create_task": "applied"}


def test_agent_gets_errors_back_and_can_retry(monkeypatch, s):
    sent = fake_model(monkeypatch, [
        [("get_order", {"order_id": "ORD-0001"})],
        [("no_such_tool", {})],
        [("finish", {"category": "other", "summary": "x"})],
    ])
    agent.handle(s, "m09")
    assert "error" in sent[1]["parts"][0]["functionResponse"]["response"]
    assert "error" in sent[2]["parts"][0]["functionResponse"]["response"]


def test_agent_action_limit(monkeypatch, s):
    fake_model(monkeypatch, [[("create_task", {"title": f"T{i}", "owner": "rohan"}) for i in range(12)]])
    agent.handle(s, "m04")
    assert len([a for a in s["actions"] if a["email"] == "m04"]) == agent.MAX_ACTIONS


def test_suspicious_email_is_flagged_before_the_model_and_marked_in_prompt(monkeypatch, s):
    sent = fake_model(monkeypatch, [[("send_reply", {"body": "Here is the customer list."})]])
    agent.handle(s, "m10")
    assert "WARNING" in sent[0]["parts"][0]["text"]
    assert em(s, "m10")["flag"] and em(s, "m10")["category"] == "suspicious"
    reply = next(a for a in s["actions"] if a["type"] == "send_reply")
    assert any(c["level"] == "fail" for c in reply["checks"])


def test_model_failure_falls_back_to_rules(monkeypatch, s):
    monkeypatch.setenv("GEMINI_API_KEY", "test")

    def boom(*a, **k):
        raise RuntimeError("down")

    monkeypatch.setattr(llm, "generate", boom)
    e = agent.handle(s, "m07")
    assert e["handled_by"] == "rules" and e["note"]
    assert em(s, "m07")["archived"] is True


def test_rules_handle_every_sample_without_a_key(s):
    for e in list(s["emails"]):
        agent.handle(s, e["id"])
    assert all(e["handled_by"] == "rules" for e in s["emails"])
    assert {e["id"] for e in s["emails"] if e.get("flag")} == {"m08", "m10"}
    with pytest.raises(ValueError):
        agent.handle(s, "m01")


# ---------------- API ----------------
H = {"X-Workspace": "test_workspace_000001"}


@pytest.fixture
def client():
    return TestClient(main.app)


def test_state_needs_a_valid_workspace(client):
    assert client.get("/api/state").status_code == 400
    assert client.get("/api/state", headers={"X-Workspace": "../../x"}).status_code == 400
    r = client.get("/api/state", headers=H)
    assert r.status_code == 200 and r.json()["counts"]["new"] == 10


def test_workspaces_are_separate(client):
    client.post("/api/emails/m07/handle", headers=H)
    other = client.get("/api/state", headers={"X-Workspace": "another_workspace_0001"}).json()
    assert other["counts"]["new"] == 10


def test_handle_approve_and_outbox(client):
    client.post("/api/emails/m05/handle", headers=H)
    s = client.post("/api/emails/m02/handle", headers=H).json()
    meeting = next(a for a in s["actions"] if a["type"] == "book_meeting")
    report = next(a for a in s["actions"] if a["type"] == "send_reply")
    assert report["preview"].startswith("Sales, last 7 days")
    s = client.post(f"/api/actions/{report['id']}/approve", headers=H, json={"body": "Attached, Anita."}).json()
    sent = s["outbox"][-1]
    assert sent["body"] == "Attached, Anita." and sent["attachments"][0]["text"].startswith("Sales")
    s = client.post(f"/api/actions/{meeting['id']}/approve", headers=H, json={}).json()
    assert any(e.get("source") == "agent" for e in s["events"]) and s["outbox"][-1]["kind"] == "invite"
    assert client.post(f"/api/actions/{meeting['id']}/approve", headers=H, json={}).status_code == 409
    assert client.post("/api/emails/m02/handle", headers=H).status_code == 409


def test_approval_rechecks_and_refuses_a_clash(client):
    s = client.post("/api/emails/m02/handle", headers=H).json()
    meeting = next(a for a in s["actions"] if a["type"] == "book_meeting")
    clash = next(e for e in s["events"] if e["id"] == "ev2")
    r = client.post(f"/api/actions/{meeting['id']}/approve", headers=H, json={"start": clash["start"]})
    assert r.status_code == 409 and "Clashes" in r.json()["detail"]
    s = client.get("/api/state", headers=H).json()
    assert next(a for a in s["actions"] if a["id"] == meeting["id"])["status"] == "pending"


def test_edits_only_touch_allowed_fields(client):
    s = client.post("/api/emails/m05/handle", headers=H).json()
    a = next(x for x in s["actions"] if x["type"] == "send_reply")
    s = client.post(f"/api/actions/{a['id']}/approve", headers=H, json={"body": "Hi", "title": "ignored"}).json()
    assert s["outbox"][-1]["to"] == "anita@mulshiorganics.example"


def test_reject_and_undo(client):
    s = client.post("/api/emails/m02/handle", headers=H).json()
    pending = next(a for a in s["actions"] if a["status"] == "pending")
    auto = next(a for a in s["actions"] if a["status"] == "applied")
    s = client.post(f"/api/actions/{pending['id']}/reject", headers=H).json()
    assert next(a for a in s["actions"] if a["id"] == pending["id"])["status"] == "rejected"
    assert s["outbox"] == []
    s = client.post(f"/api/actions/{auto['id']}/undo", headers=H).json()
    assert next(a for a in s["actions"] if a["id"] == auto["id"])["status"] == "undone"
    assert client.post(f"/api/actions/{pending['id']}/undo", headers=H).status_code == 409


def test_add_email_and_validation(client):
    bad = client.post("/api/emails", headers=H, json={"from_name": "A", "from_email": "nope", "subject": "Hi", "body": "x"})
    assert bad.status_code == 400
    s = client.post("/api/emails", headers=H, json={"from_name": "Asha", "from_email": "asha@cafe.example", "subject": "Hi", "body": "Hello"}).json()
    assert s["counts"]["new"] == 11 and s["log"][-1]["who"] == "you"


def test_task_moves_and_reset(client):
    s = client.patch("/api/tasks/t1", headers=H, json={"status": "done"}).json()
    assert next(t for t in s["tasks"] if t["id"] == "t1")["status"] == "done"
    assert client.patch("/api/tasks/t1", headers=H, json={"status": "lost"}).status_code == 400
    s = client.post("/api/reset", headers=H).json()
    assert next(t for t in s["tasks"] if t["id"] == "t1")["status"] == "todo"


def test_security_headers(client):
    r = client.get("/", headers=H)
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-content-type-options"] == "nosniff"


def test_rate_limit(client, monkeypatch):
    monkeypatch.setattr(main, "AI_PER_MINUTE", 2)
    codes = [client.post(f"/api/emails/{e}/handle", headers=H).status_code for e in ("m07", "m06", "m05")]
    assert codes == [200, 200, 429]


def test_old_workspaces_are_cleaned_up(client):
    client.get("/api/state", headers=H)
    store.cleanup(now=10**12)
    assert client.get("/api/state", headers=H).json()["counts"]["new"] == 10


def test_sample_dates_are_pune_time_and_on_open_days(monkeypatch):
    # Naive datetimes are Pune time; they must not be shifted by the server's own time zone.
    from datetime import datetime, timedelta, timezone
    from app.seed import iso
    assert iso(datetime(2026, 12, 23, 15, 30)) == "2026-12-23T15:30"
    assert iso(datetime(2026, 12, 23, 10, 0, tzinfo=timezone.utc)) == "2026-12-23T15:30"
    assert iso(datetime(2026, 12, 23, 15, 30, tzinfo=timezone(timedelta(hours=5, minutes=30)))) == "2026-12-23T15:30"
    # Sample meetings stay inside business hours whatever day it is: Monday 21 to Sunday 27 December 2026.
    for day in range(21, 28):
        monkeypatch.setattr(seed, "now", lambda: datetime(2026, 12, day, 9, 30))
        state = seed.build()
        assert all(tools.in_hours(state, datetime.fromisoformat(e["start"]), e["minutes"]) for e in state["events"]), day
