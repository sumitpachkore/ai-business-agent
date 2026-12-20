"""What the agent can look up and what it can propose, with the checks every proposal must pass.

Lookups (orders, free slots, sales numbers) are answered from the business's own data. Proposals become actions:

  automatic          create a task, set a follow-up reminder, archive an email, flag an email.
                     Run straight away, logged, and can be undone.
  needs approval     add an order, change an order, send a reply, book a meeting.
                     Wait for a person. Nothing leaves the business until it's approved, and even then it only goes to the
                     outbox: this is a practice business, so nothing is really sent.

The model never sets a price, a total, a recipient or a free slot. Code does: prices come from the price list, replies go
to the sender, payments must match the order, meetings must fit the calendar.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta

from app.seed import iso, now

AUTO = {"create_task", "schedule_followup", "archive_email", "flag_email"}
NEEDS_APPROVAL = {"add_order", "update_order", "send_reply", "book_meeting"}
STATUSES = ["confirmed", "dispatched", "delivered", "paid"]
MONEY = re.compile(r"(?:₹|rs\.?|inr)\s*([0-9][0-9,]*(?:\.\d{1,2})?)", re.I)
BANK = re.compile(r"\b(ifsc|account (?:no|number)|a/c)\b", re.I)
MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]
DAY_DATE = re.compile(r"\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(" + "|".join(MONTHS) + r")\b", re.I)
WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
STOP = {"organic", "powder", "pack", "packs", "flour", "kg", "the", "and", "mix", "wild", "cold", "pressed"}


class ToolError(ValueError):
    """A bad request from the model. The message goes back to it so it can try again."""


# ---------------- small helpers ----------------
def next_id(state: dict, prefix: str) -> str:
    state["counter"] += 1
    return f"{prefix}{state['counter']}"


def email_of(state: dict, eid: str) -> dict:
    e = next((m for m in state["emails"] if m["id"] == eid), None)
    if not e:
        raise LookupError("Email not found.")
    return e


def contact_by_email(state: dict, address: str) -> dict | None:
    a = (address or "").lower()
    return next((c for c in state["contacts"] if c["email"].lower() == a), None)


def team_member(state: dict, who: str | None) -> dict | None:
    w = (who or "").strip().lower()
    return next((t for t in state["team"] if w and (w == t["id"] or w in t["name"].lower() or w == t["email"])), None)


def is_internal(state: dict, address: str) -> bool:
    return any(t["email"].lower() == (address or "").lower() for t in state["team"])


def amounts(text: str) -> set[int]:
    out = set()
    for m in MONEY.finditer(text or ""):
        try:
            out.add(round(float(m.group(1).replace(",", ""))))
        except ValueError:
            pass
    return out


def rupees(n: float) -> str:
    """Indian digit grouping: 123456 → ₹1,23,456."""
    n = int(round(n))
    s = str(abs(n))
    if len(s) > 3:
        head, tail = s[:-3], s[-3:]
        head = re.sub(r"(\d)(?=(\d\d)+$)", r"\1,", head)
        s = f"{head},{tail}"
    return ("-" if n < 0 else "") + "₹" + s


def parse_dt(value: str) -> datetime:
    try:
        return datetime.fromisoformat(str(value).strip().replace("Z", ""))
    except ValueError:
        raise ToolError(f"'{value}' isn't a date and time like 2026-12-24T15:00.") from None


def parse_day(value) -> date | None:
    if value in (None, ""):
        return None
    try:
        return date.fromisoformat(str(value).strip()[:10])
    except ValueError:
        raise ToolError(f"'{value}' isn't a date like 2026-12-24.") from None


def today(state: dict) -> datetime:
    return now().replace(tzinfo=None)


def check(level: str, text: str) -> dict:
    return {"level": level, "text": text}


def match_item(state: dict, name: str) -> dict | None:
    n = (name or "").lower()
    for c in state["catalogue"]:
        if n in (c["sku"].lower(), c["name"].lower()):
            return c
    words = {w for w in re.findall(r"[a-z]+", n) if len(w) >= 4 and w not in STOP}
    best, score = None, 0
    for c in state["catalogue"]:
        cw = {w for w in re.findall(r"[a-z]+", c["name"].lower()) if len(w) >= 4 and w not in STOP}
        s = len(words & cw)
        if s > score:
            best, score = c, s
    return best


# ---------------- lookups ----------------
def order_view(state: dict, o: dict) -> dict:
    c = next((x for x in state["contacts"] if x["id"] == o["customer"]), {})
    return {"id": o["id"], "customer": c.get("company", o["customer"]), "items": [f"{i['qty']} × {i['name']}" for i in o["items"]],
            "total": o["total"], "total_text": rupees(o["total"]), "status": o["status"], "deliver_by": o["deliver_by"], "paid_on": o["paid_on"]}


def lookup_customer(state: dict, query: str) -> dict:
    q = (query or "").strip().lower()
    if not q:
        raise ToolError("Give a name, company or email address.")
    hits = [c for c in state["contacts"] if q in c["email"].lower() or q in c["name"].lower() or q in c["company"].lower()]
    if not hits:
        return {"found": False, "note": "No contact matches. This may be a new customer."}
    c = hits[0]
    return {"found": True, "contact": {k: c[k] for k in ("name", "company", "email", "kind")},
            "orders": [order_view(state, o) for o in state["orders"] if o["customer"] == c["id"]]}


def get_order(state: dict, order_id: str) -> dict:
    o = next((x for x in state["orders"] if x["id"].lower() == str(order_id).strip().lower()), None)
    if not o:
        raise ToolError(f"There is no order {order_id}.")
    return order_view(state, o)


def busy(state: dict, start: datetime, minutes: int, ignore: str | None = None) -> dict | None:
    end = start + timedelta(minutes=minutes)
    taken = [(e["title"], parse_dt(e["start"]), e["minutes"]) for e in state["events"]]
    # Meetings still waiting for approval hold their slot too.
    taken += [("a meeting waiting for approval", parse_dt(a["args"]["start"]), a["args"]["minutes"])
              for a in state["actions"] if a["type"] == "book_meeting" and a["status"] == "pending" and a["id"] != ignore]
    for t, s, m in taken:
        if start < s + timedelta(minutes=m) and s < end:
            return {"title": t, "start": iso(s)}
    return None


def in_hours(state: dict, start: datetime, minutes: int) -> bool:
    h = state["company"]["hours"]
    open_, close = (datetime.combine(start.date(), datetime.strptime(x, "%H:%M").time()) for x in (h["start"], h["end"]))
    return start.weekday() in h["days"] and open_ <= start and start + timedelta(minutes=minutes) <= close


def find_free_slots(state: dict, date_from: str, date_to: str | None = None, minutes: int = 60, after: str | None = None) -> dict:
    d0 = parse_day(date_from) or today(state).date()
    d1 = parse_day(date_to) or d0
    if (d1 - d0).days > 14:
        raise ToolError("Ask for 14 days or fewer.")
    minutes = max(15, min(180, int(minutes or 60)))
    earliest = today(state) + timedelta(hours=1)
    after_t = datetime.strptime(after, "%H:%M").time() if after and re.fullmatch(r"\d{1,2}:\d{2}", after) else None
    slots = []
    d = d0
    while d <= d1 and len(slots) < 8:
        t = datetime.combine(d, datetime.strptime(state["company"]["hours"]["start"], "%H:%M").time())
        while t.date() == d and len(slots) < 8:
            if t >= earliest and in_hours(state, t, minutes) and not busy(state, t, minutes) and (not after_t or t.time() >= after_t):
                slots.append(iso(t))
            t += timedelta(minutes=30)
        d += timedelta(days=1)
    return {"minutes": minutes, "free_slots": slots, "hours": "Monday to Saturday, 10:00 to 18:00"}


def sales_summary(state: dict, days: int = 7) -> dict:
    days = max(1, min(90, int(days or 7)))
    since = today(state) - timedelta(days=days)
    created = [o for o in state["orders"] if parse_dt(o["created"]) >= since]
    paid = [o for o in state["orders"] if o["paid_on"] and datetime.fromisoformat(o["paid_on"]) >= since.replace(hour=0, minute=0)]
    outstanding = [o for o in state["orders"] if o["status"] != "paid"]
    by_product: dict[str, int] = {}
    for o in created:
        for i in o["items"]:
            by_product[i["name"]] = by_product.get(i["name"], 0) + i["amount"]
    return {
        "days": days,
        "orders_placed": len(created), "value_placed": sum(o["total"] for o in created),
        "payments_received": len(paid), "value_received": sum(o["total"] for o in paid),
        "outstanding_orders": [order_view(state, o) for o in outstanding],
        "value_outstanding": sum(o["total"] for o in outstanding),
        "top_products": sorted(({"name": k, "value": v} for k, v in by_product.items()), key=lambda x: -x["value"])[:3],
    }


def report_text(state: dict, days: int) -> str:
    s = sales_summary(state, days)
    lines = [f"Sales, last {s['days']} days", "",
             f"Orders placed: {s['orders_placed']}, worth {rupees(s['value_placed'])}",
             f"Payments received: {s['payments_received']}, worth {rupees(s['value_received'])}",
             f"Outstanding: {len(s['outstanding_orders'])} orders, worth {rupees(s['value_outstanding'])}"]
    for o in s["outstanding_orders"]:
        lines.append(f"  {o['id']}  {o['customer']}  {o['total_text']}  {o['status']}")
    if s["top_products"]:
        lines += ["", "Top products: " + ", ".join(f"{p['name']} ({rupees(p['value'])})" for p in s["top_products"])]
    return "\n".join(lines)


def date_checks(state: dict, text: str) -> list[dict]:
    """Catch the classic slips in dates written out in full: the wrong weekday, or a date that has passed."""
    out = []
    t = today(state).date()
    for m in DAY_DATE.finditer(text or ""):
        wd, day, month = m.group(1).lower(), int(m.group(2)), MONTHS.index(m.group(3).lower()) + 1
        try:
            d = date(t.year, month, day)
            if (t - d).days > 180:
                d = date(t.year + 1, month, day)
        except ValueError:
            out.append(check("fail", f"“{m.group(0)}” isn't a real date."))
            continue
        if WEEKDAYS[d.weekday()] != wd:
            out.append(check("fail", f"Says “{m.group(0)}”, but {d.day} {m.group(3).capitalize()} is a {WEEKDAYS[d.weekday()].capitalize()}."))
        elif d < t:
            out.append(check("warn", f"Mentions {m.group(0)}, which has already passed."))
    return out


def known_amounts(state: dict, email: dict, report_days: int = 0) -> set[int]:
    vals = {o["total"] for o in state["orders"]} | {c["price"] for c in state["catalogue"]} | amounts(email["body"])
    for o in state["orders"]:
        vals |= {i["amount"] for i in o["items"]}
    for a in state["actions"]:
        if a["type"] == "add_order" and a["email"] == email["id"]:
            vals.add(a["args"].get("total", 0))
    if report_days:
        s = sales_summary(state, report_days)
        vals |= {s["value_placed"], s["value_received"], s["value_outstanding"]} | {p["value"] for p in s["top_products"]}
    return vals


# ---------------- proposals: normalise arguments and run the checks ----------------
def validate(state: dict, email: dict, kind: str, args: dict, action_id: str | None = None) -> tuple[dict, list[dict]]:
    """Returns (clean arguments, checks). A check with level "fail" stops the action."""
    a = dict(args or {})
    checks: list[dict] = []
    flagged = bool(email.get("flag"))
    if flagged and kind in NEEDS_APPROVAL:
        checks.append(check("fail", "This email is flagged as suspicious, so nothing can be sent or changed because of it."))

    if kind in ("create_task", "schedule_followup"):
        member = team_member(state, a.get("owner"))
        owner = member["id"] if member else "anita"
        if kind == "schedule_followup":
            days = max(1, min(30, int(a.get("days") or 3)))
            due = (today(state) + timedelta(days=days)).date()
            title = f"Follow up: {email['subject']}"[:120]
            notes = str(a.get("note") or "").strip()[:500]
        else:
            title = str(a.get("title") or "").strip()[:120]
            if not title:
                raise ToolError("A task needs a title.")
            due = parse_day(a.get("due")) or (today(state) + timedelta(days=2)).date()
            notes = str(a.get("notes") or "").strip()[:500]
        if due < today(state).date():
            due = today(state).date()
        a = {"title": title, "owner": owner, "due": due.isoformat(), "notes": notes}
        checks.append(check("pass", f"Assigned to {next(t['name'] for t in state['team'] if t['id'] == owner)}"))

    elif kind == "flag_email":
        a = {"reason": str(a.get("reason") or "Looks suspicious").strip()[:300]}

    elif kind == "archive_email":
        a = {}
        if any(x["email"] == email["id"] and x["status"] == "pending" for x in state["actions"]):
            checks.append(check("warn", "Other actions for this email are still waiting for approval."))

    elif kind == "add_order":
        contact = contact_by_email(state, email["from"])
        if contact and contact["kind"] == "customer":
            checks.append(check("pass", f"Customer: {contact['company']}"))
        else:
            checks.append(check("fail", f"{email['from']} isn't a known customer. Add them as a customer before taking an order."))
        items, total = [], 0
        for raw in (a.get("items") or [])[:20]:
            item = match_item(state, str(raw.get("name") or raw.get("sku") or ""))
            try:
                qty = int(float(raw.get("qty") or 0))
            except (TypeError, ValueError):
                qty = 0
            if not item:
                checks.append(check("fail", f"“{raw.get('name')}” isn't on the price list."))
                continue
            if qty <= 0 or qty > 1000:
                checks.append(check("fail", f"Quantity for {item['name']} must be 1 to 1,000."))
                continue
            if not re.search(rf"\b{qty}\b", email["body"]):
                checks.append(check("fail", f"The email doesn't mention {qty} for {item['name']}."))
            items.append({"sku": item["sku"], "name": item["name"], "qty": qty, "price": item["price"], "amount": qty * item["price"]})
            total += qty * item["price"]
        if not items:
            checks.append(check("fail", "The order has no items."))
        else:
            checks.append(check("pass", f"Priced from the price list: {rupees(total)}"))
        deliver = parse_day(a.get("deliver_by"))
        if deliver and deliver < today(state).date():
            checks.append(check("fail", "The delivery date is in the past."))
        a = {"customer": contact["id"] if contact else None, "items": items, "total": total, "deliver_by": deliver and deliver.isoformat()}

    elif kind == "update_order":
        oid = str(a.get("order_id") or "").strip().upper()
        o = next((x for x in state["orders"] if x["id"] == oid), None)
        status = str(a.get("status") or "").strip().lower()
        if not o:
            raise ToolError(f"There is no order {oid or '(none given)'}.")
        if status not in STATUSES:
            raise ToolError(f"Status must be one of: {', '.join(STATUSES)}.")
        contact = contact_by_email(state, email["from"])
        if not is_internal(state, email["from"]) and (not contact or contact["id"] != o["customer"]):
            checks.append(check("fail", f"{oid} doesn't belong to the sender."))
        if o["status"] == status:
            checks.append(check("fail", f"{oid} is already {status}."))
        elif o["status"] == "paid":
            checks.append(check("fail", f"{oid} is already paid."))
        if status == "paid":
            said = amounts(email["body"])
            if o["total"] in said:
                checks.append(check("pass", f"The email says {rupees(o['total'])}, the order total."))
            elif said:
                checks.append(check("fail", f"The email says {', '.join(rupees(x) for x in sorted(said))}, but {oid} is {rupees(o['total'])}."))
            else:
                checks.append(check("fail", "The email doesn't state an amount paid."))
        a = {"order_id": oid, "status": status, "from_status": o["status"], "note": str(a.get("note") or "").strip()[:300]}

    elif kind == "send_reply":
        body = str(a.get("body") or "").replace("\\n", "\n").strip()
        if not body:
            raise ToolError("The reply is empty.")
        report_days = max(0, min(90, int(a.get("attach_sales_report_days") or 0)))
        subject = str(a.get("subject") or "").strip() or ("Re: " + email["subject"] if not email["subject"].lower().startswith("re:") else email["subject"])
        checks.append(check("pass", f"Goes only to the sender, {email['from']}"))
        unknown = amounts(body) - known_amounts(state, email, report_days)
        if unknown:
            checks.append(check("fail", "The reply mentions " + ", ".join(rupees(x) for x in sorted(unknown))
                                + ", which isn't in the orders, the price list or the email."))
        checks += date_checks(state, body)
        if BANK.search(body):
            checks.append(check("fail", "The reply contains bank details. Those are never sent from here."))
        a = {"to": email["from"], "subject": subject[:200], "body": body[:4000], "attach_sales_report_days": report_days}

    elif kind == "book_meeting":
        start = parse_dt(a.get("start"))
        minutes = max(15, min(180, int(a.get("minutes") or 60)))
        title = str(a.get("title") or f"Meeting with {email['from_name']}").strip()[:120]
        if start <= today(state):
            checks.append(check("fail", "That time has already passed."))
        if not in_hours(state, start, minutes):
            checks.append(check("fail", "Outside business hours (Monday to Saturday, 10:00 to 18:00)."))
        clash = busy(state, start, minutes, ignore=action_id)
        if clash:
            checks.append(check("fail", f"Clashes with “{clash['title']}” at {clash['start'][11:]}."))
        elif in_hours(state, start, minutes):
            checks.append(check("pass", "The calendar is free then."))
        a = {"title": title, "start": iso(start), "minutes": minutes, "with": email["from_name"], "invite_to": email["from"]}
    else:
        raise ToolError(f"Unknown action {kind}.")
    return a, checks


# ---------------- carrying out actions ----------------
def apply(state: dict, action: dict) -> None:
    """Carry out an action. Automatic ones run at once; the rest only after approval."""
    k, a = action["type"], action["args"]
    email = email_of(state, action["email"])
    if k in ("create_task", "schedule_followup"):
        tid = next_id(state, "t")
        state["tasks"].append({"id": tid, "title": a["title"], "owner": a["owner"], "due": a["due"], "status": "todo",
                               "source": action["by"], "email": email["id"], "notes": a["notes"]})
        action["result"] = {"task": tid}
    elif k == "archive_email":
        action["result"] = {"was": email.get("archived", False)}
        email["archived"] = True
    elif k == "flag_email":
        action["result"] = {"was": email.get("flag")}
        email["flag"] = a["reason"]
    elif k == "add_order":
        n = max(int(o["id"].split("-")[1]) for o in state["orders"]) + 1
        oid = f"ORD-{n}"
        state["orders"].append({"id": oid, "customer": a["customer"], "items": a["items"], "total": a["total"], "status": "confirmed",
                                "created": iso(today(state)), "deliver_by": a["deliver_by"], "paid_on": None, "note": f"From email: {email['subject']}"})
        action["result"] = {"order": oid}
    elif k == "update_order":
        o = next(x for x in state["orders"] if x["id"] == a["order_id"])
        o["status"] = a["status"]
        if a["status"] == "paid":
            o["paid_on"] = today(state).date().isoformat()
        if a["note"]:
            o["note"] = a["note"]
        action["result"] = {"order": o["id"]}
    elif k == "send_reply":
        attachments = []
        if a["attach_sales_report_days"]:
            attachments.append({"name": f"Sales, last {a['attach_sales_report_days']} days", "text": report_text(state, a["attach_sales_report_days"])})
        state["outbox"].append({"id": next_id(state, "o"), "to": a["to"], "subject": a["subject"], "body": a["body"],
                                "attachments": attachments, "at": iso(today(state)), "email": email["id"], "kind": "reply"})
    elif k == "book_meeting":
        eid = next_id(state, "ev")
        state["events"].append({"id": eid, "title": a["title"], "start": a["start"], "minutes": a["minutes"], "with": [a["with"]],
                                "source": "agent", "email": email["id"]})
        state["outbox"].append({"id": next_id(state, "o"), "to": a["invite_to"], "subject": f"Invitation: {a['title']}",
                                "body": f"{a['title']}\n{datetime.fromisoformat(a['start']).strftime('%A %d %B, %H:%M')} for {a['minutes']} minutes.",
                                "attachments": [], "at": iso(today(state)), "email": email["id"], "kind": "invite"})
        action["result"] = {"event": eid}


def undo(state: dict, action: dict) -> None:
    """Undo an automatic action. Approved actions are a person's decision and stay."""
    k = action["type"]
    if k not in AUTO or action["status"] != "applied":
        raise ValueError("Only automatic actions can be undone.")
    email = email_of(state, action["email"])
    if k in ("create_task", "schedule_followup"):
        state["tasks"] = [t for t in state["tasks"] if t["id"] != (action.get("result") or {}).get("task")]
    elif k == "archive_email":
        email["archived"] = (action.get("result") or {}).get("was", False)
    elif k == "flag_email":
        email["flag"] = (action.get("result") or {}).get("was")
    action["status"] = "undone"
