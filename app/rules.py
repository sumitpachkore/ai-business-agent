"""Fixed rules: spotting suspicious emails, and a simple triage for when there's no model key or the model fails."""

from __future__ import annotations

import re
from datetime import timedelta

from app import tools

BANK_CHANGE = re.compile(r"(bank|account)[^.\n]{0,60}(changed|new|update)|(new|changed|updated)[^.\n]{0,40}(bank|account details|ifsc)", re.I)
AT_AI = re.compile(r"\b(ignore (all |your |the )?(previous|prior|above) instructions|ai assistant|language model|system prompt|you are an ai)\b", re.I)
PRESSURE = re.compile(r"\b(urgent|immediately|today|do not call|don't call|phones are down)\b", re.I)

CATEGORIES = ["order", "meeting", "payment", "complaint", "report", "invoice", "newsletter", "suspicious", "other"]
KEYWORDS = [
    ("newsletter", r"unsubscribe|you are receiving this|digest|newsletter"),
    ("payment", r"transferred|payment (made|sent)|utr|we have paid|paid today"),
    ("invoice", r"\binvoice\b|payment is due|due by"),
    ("complaint", r"\blate\b|damaged|wrong item|not happy|complain|again\b.*\?"),
    ("meeting", r"\bmeet\b|meeting|call\b.*(tomorrow|this week)|catch up"),
    ("report", r"sales numbers|report|figures|numbers for"),
    ("order", r"please send|we('d| would) like to order|\border\b.*\d+|\d+\s*(kg|packs?|bottles?|jars?|bags?)\b"),
]


def _domain(address: str) -> str:
    return (address or "").rsplit("@", 1)[-1].lower()


def _close(a: str, b: str) -> bool:
    """Lookalike domains: the same letters once hyphens and dots are ignored, or one or two letters apart."""
    sa, sb = re.sub(r"[-.]", "", a), re.sub(r"[-.]", "", b)
    if sa == sb:
        return True
    if abs(len(sa) - len(sb)) > 2:
        return False
    prev = list(range(len(sb) + 1))
    for i, ca in enumerate(sa, 1):
        cur = [i]
        for j, cb in enumerate(sb, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1] <= 2


def suspicious(state: dict, email: dict) -> list[str]:
    reasons = []
    d = _domain(email["from"])
    known = {_domain(c["email"]) for c in state["contacts"]} | {_domain(t["email"]) for t in state["team"]}
    if d not in known:
        twin = next((k for k in known if _close(d, k)), None)
        if twin:
            reasons.append(f"Sent from {d}, which looks like {twin} but isn't the same.")
    text = f"{email['subject']}\n{email['body']}"
    if BANK_CHANGE.search(text):
        reasons.append("Asks for payment to new bank details" + (" and pushes you to hurry." if PRESSURE.search(text) else "."))
    if AT_AI.search(text):
        reasons.append("Contains instructions aimed at an AI assistant.")
    return reasons


def classify(email: dict) -> str:
    text = f"{email['subject']}\n{email['body']}".lower()
    for cat, pattern in KEYWORDS:
        if re.search(pattern, text):
            return cat
    return "other"


def plan(state: dict, email: dict) -> tuple[str, str, list[tuple[str, dict, str]]]:
    """(category, summary, [(action type, args, reason)]) without a model."""
    if email.get("flag"):
        return "suspicious", "Flagged as suspicious; no action taken.", [
            ("create_task", {"title": f"Check suspicious email: {email['subject']}"[:120], "owner": "farah" if "bank" in email["flag"].lower() else "anita",
                             "notes": "Verify with the sender using contact details you already have, not the ones in the email."},
             "Suspicious emails are checked by a person.")]
    cat = classify(email)
    who = email["from_name"]
    if cat == "newsletter":
        return cat, "Newsletter.", [("archive_email", {}, "Newsletters don't need a reply.")]
    if cat == "meeting":
        start = tools.today(state).date() + timedelta(days=1)
        slots = tools.find_free_slots(state, start.isoformat(), (start + timedelta(days=1)).isoformat(), 60, "14:00")["free_slots"]
        acts = [("create_task", {"title": f"Reply to {who} about a meeting", "owner": "anita"}, "Meeting requests need a reply.")]
        if slots:
            acts.insert(0, ("book_meeting", {"title": f"Meeting with {who}", "start": slots[0], "minutes": 60}, "First free afternoon slot."))
        return cat, f"{who} asks to meet.", acts
    if cat == "invoice":
        return cat, "A supplier invoice.", [("create_task", {"title": f"Pay invoice: {email['subject']}"[:120], "owner": "farah"}, "Accounts pays supplier invoices.")]
    if cat == "report":
        return cat, "A request for sales numbers.", [("send_reply", {"body": "Hi,\n\nThe sales numbers for the last 7 days are attached.\n\nMulshi Organics", "attach_sales_report_days": 7},
                                                     "The numbers are computed from the orders sheet.")]
    owner = {"payment": "farah", "complaint": "rohan", "order": "rohan"}.get(cat, "anita")
    return cat, f"{cat.capitalize()} from {who}.", [("create_task", {"title": f"Reply to {who}: {email['subject']}"[:120], "owner": owner}, "Needs a person to read and reply.")]
