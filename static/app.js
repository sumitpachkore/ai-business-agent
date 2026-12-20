"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/* ---------- workspace: each browser gets its own copy of the business ---------- */
function workspace() {
  let id = localStorage.getItem("mo-workspace");
  if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
    const b = new Uint8Array(18);
    crypto.getRandomValues(b);
    id = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    localStorage.setItem("mo-workspace", id);
  }
  return id;
}
const WS = workspace();

async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: { "X-Workspace": WS, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch { /* empty */ }
  if (!r.ok) {
    let msg = data && data.detail;
    if (Array.isArray(msg)) msg = "Check the form: " + msg.map((d) => d.loc?.slice(-1)[0]).join(", ") + ".";
    const err = new Error(msg || "Something went wrong. Try again.");
    err.status = r.status;
    throw err;
  }
  return data;
}

/* ---------- state ---------- */
let S = null;
const ui = { view: "inbox", filter: "all", selected: null, busy: new Set(), running: false, fresh: new Set(), drafts: {}, errors: {}, editing: new Set() };
const WHO = { you: "You", agent: "Assistant", rules: "Rules" };
const CATS = { order: "Order", meeting: "Meeting", payment: "Payment", complaint: "Complaint", report: "Report", invoice: "Invoice", newsletter: "Newsletter", suspicious: "Suspicious", other: "Other" };

/* ---------- icons ---------- */
const svg = (d, size = 18) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${d}</svg>`;
const ICON = {
  send_reply: svg('<path d="M4 6h16v12H4z"/><path d="m4 7 8 6 8-6"/>'),
  book_meeting: svg('<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>'),
  add_order: svg('<path d="M4 8h16l-1.5 11h-13z"/><path d="M8 8a4 4 0 0 1 8 0"/>'),
  update_order: svg('<path d="M7 5h10M7 9h10M7 5c5 0 5 8 0 8h-1l7 7"/>'),
  create_task: svg('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12 2.5 2.5 4.5-5"/>'),
  schedule_followup: svg('<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>'),
  archive_email: svg('<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9M10 13h4"/>'),
  flag_email: svg('<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>'),
  warn: svg('<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17v.5"/>', 20),
  check: svg('<path d="m5 12.5 4.5 4.5L19 7"/>', 26),
  clock: svg('<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>'),
  doc: svg('<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>', 16),
};

/* ---------- dates (all times are the business's local time) ---------- */
const D = (iso) => new Date(iso.length === 10 ? iso + "T00:00" : iso);
const dayKey = (iso) => iso.slice(0, 10);
const time = (iso) => D(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const fmt = (iso, opts) => D(iso).toLocaleDateString("en-GB", opts);
const daysFromNow = (iso) => Math.round((D(dayKey(iso)) - D(dayKey(S.now))) / 864e5);
function when(iso) {
  const d = daysFromNow(iso);
  if (d === 0) return time(iso);
  if (d === -1) return "Yesterday";
  return fmt(iso, { day: "numeric", month: "short" });
}
function relDay(iso) {
  const d = daysFromNow(iso);
  if (d === 0) return "Today";
  if (d === 1) return "Tomorrow";
  if (d === -1) return "Yesterday";
  return fmt(iso, d > 1 && d < 7 ? { weekday: "long" } : { weekday: "short", day: "numeric", month: "short" });
}
const plusMinutes = (iso, m) => new Date(D(iso).getTime() + m * 6e4).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const rupees = (n) => "₹" + Math.round(n).toLocaleString("en-IN");
const person = (id) => S.team.find((t) => t.id === id) || { name: id, id };
const avatar = (id) => `<span class="avatar av-${esc(id)}" title="${esc(person(id).name)}">${esc(person(id).name[0])}</span>`;
const pendingFor = (eid) => S.actions.filter((a) => a.email === eid && a.status === "pending");

/* ---------- toast ---------- */
let toastTimer;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("bad", bad);
  t.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("on"), bad ? 6000 : 3200);
}

/* ---------- routing ---------- */
const go = (view, id) => { location.hash = id ? `${view}/${id}` : view; };
function route() {
  const [view, id] = location.hash.replace(/^#/, "").split("/");
  ui.view = $(`.view[data-view="${view}"]`) ? view : "inbox";
  ui.selected = ui.view === "inbox" && id ? id : null;
  render();
  window.scrollTo(0, 0);
  $("#detail").scrollTop = 0;
  $(".tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/* ---------- render ---------- */
function render() {
  if (!S) return;
  $$(".tab").forEach((t) => t.classList.toggle("on", t.dataset.view === ui.view));
  $$(".view").forEach((v) => v.classList.toggle("on", v.dataset.view === ui.view));
  $$("[data-count]").forEach((c) => { const n = S.counts[c.dataset.count]; c.textContent = n || ""; });
  $("#mode").textContent = S.ai ? "" : "Working without AI";
  ({ inbox: renderInbox, approvals: renderApprovals, tasks: renderTasks, calendar: renderCalendar,
     orders: renderOrders, outbox: renderOutbox, activity: renderActivity })[ui.view]();
}

/* ----- inbox list ----- */
function renderInbox() {
  $$(".chip").forEach((c) => c.classList.toggle("on", c.dataset.filter === ui.filter));
  const n = S.counts.new;
  const runAll = $("#run-all");
  runAll.textContent = ui.running ? "Working through the inbox…" : n ? `Handle ${plural(n, "new email")}` : "Inbox handled";
  runAll.disabled = ui.running;
  runAll.hidden = !n && !ui.running;
  $(".list-actions").classList.toggle("solo", runAll.hidden);
  const att = $("#attention");
  att.hidden = !S.counts.pending;
  att.innerHTML = `<span>${plural(S.counts.pending, "action")} to approve</span><span>Review</span>`;

  const list = S.emails.filter((e) => ui.filter === "all" || e.status === ui.filter);
  $("#mail-list").innerHTML = list.length ? list.map((e) => {
    const busy = ui.busy.has(e.id);
    const waiting = pendingFor(e.id).length;
    const status = e.status === "waiting" ? `<span class="status waiting">${waiting} to approve</span>`
      : e.status === "flagged" ? `<span class="status flagged">Flagged</span>`
      : e.status === "archived" ? `<span class="status archived">Archived</span>`
      : e.status === "done" ? `<span class="status done">Done</span>` : "";
    return `<li class="mail s-${e.status}${e.id === ui.selected ? " on" : ""}${busy ? " busy" : ""}${e.status === "archived" ? " dim" : ""}" data-id="${esc(e.id)}" tabindex="0" aria-current="${e.id === ui.selected}">
      <span class="who">${esc(e.from_name)}</span><span class="when">${esc(when(e.received))}</span>
      <span class="subj">${esc(e.subject)}</span>
      <span class="sum">${busy ? '<span class="dots">Working on it</span>' : esc(e.summary || e.body.slice(0, 140))}</span>
      ${e.category || status ? `<span class="tags">${e.category ? `<span class="cat c-${esc(e.category)}">${CATS[e.category] || "Other"}</span>` : ""}${status}</span>` : ""}
    </li>`;
  }).join("") : `<li class="empty"><strong>${{ waiting: "Nothing to approve", flagged: "Nothing flagged", new: "No new emails" }[ui.filter] || "The inbox is empty"}</strong>${ui.filter !== "all" ? `<button class="link" data-filter="all">Show all emails</button>` : ""}</li>`;

  $(".inbox").classList.toggle("is-reading", !!ui.selected);
  ui.selected ? renderDetail() : renderBrief();
}

/* ----- briefing when no email is open ----- */
function renderBrief() {
  const h = D(S.now).getHours();
  const hello = h >= 5 && h < 12 ? "Good morning" : h >= 12 && h < 17 ? "Good afternoon" : "Good evening";
  const today = dayKey(S.now);
  const due = S.tasks.filter((t) => t.status !== "done" && t.due <= today);
  const next = S.events.filter((e) => e.start >= S.now).sort((a, b) => a.start.localeCompare(b.start))[0];
  const rows = [];
  if (S.counts.pending) rows.push(`<li><span class="n hot">${S.counts.pending}</span><span class="t">${S.counts.pending === 1 ? "action needs" : "actions need"} your approval</span><button class="btn primary small" data-go="approvals">Review</button></li>`);
  if (S.counts.new) rows.push(`<li><span class="n">${S.counts.new}</span><span class="t">new ${S.counts.new === 1 ? "email" : "emails"}</span><button class="btn ghost small" data-run-all ${ui.running ? "disabled" : ""}>${ui.running ? "Working…" : "Handle them"}</button></li>`);
  if (S.counts.flagged) rows.push(`<li><span class="n bad">${S.counts.flagged}</span><span class="t">${S.counts.flagged === 1 ? "email looks" : "emails look"} suspicious</span><button class="btn ghost small" data-filter="flagged">Show</button></li>`);
  if (due.length) rows.push(`<li><span class="n">${due.length}</span><span class="t">${due.length === 1 ? "task is" : "tasks are"} due today<small>${esc(due.slice(0, 2).map((t) => t.title).join(", "))}${due.length > 2 ? "…" : ""}</small></span><button class="btn ghost small" data-go="tasks">Tasks</button></li>`);
  if (next) rows.push(`<li><span class="n">${ICON.clock}</span><span class="t">${esc(next.title)}<small>${esc(relDay(next.start))}, ${time(next.start)}</small></span><button class="btn ghost small" data-go="calendar">Calendar</button></li>`);
  $("#detail").innerHTML = `<div class="brief"><p class="date">${esc(fmt(S.now, { weekday: "long", day: "numeric", month: "long" }))}</p><h1>${hello}</h1>
    ${rows.length ? `<ul class="brief-list">${rows.join("")}</ul>` : `<p class="clear">You're all caught up.</p>`}</div>`;
}

/* ----- reading an email ----- */
function renderDetail() {
  const pane = $("#detail");
  const e = S.emails.find((x) => x.id === ui.selected);
  if (!e) { pane.innerHTML = `<div class="empty"><strong>That email isn't here</strong><button class="link" data-back>Back to the inbox</button></div>`; return; }
  const contact = S.contacts.find((c) => c.email.toLowerCase() === e.from.toLowerCase());
  const internal = S.team.some((t) => t.email.toLowerCase() === e.from.toLowerCase());
  const tag = contact ? `<span class="tag">${esc(contact.company)}, ${esc(contact.kind)}</span>` : internal ? `<span class="tag">Your team</span>` : `<span class="tag unknown">New sender</span>`;
  pane.innerHTML = `
    <button class="btn ghost small back" data-back>Inbox</button>
    <header class="mail-head">
      <h1>${esc(e.subject)}</h1>
      <div class="from"><span><b>${esc(e.from_name)}</b> ${esc(e.from)}</span>${tag}<span>${esc(relDay(e.received))}, ${esc(time(e.received))}</span></div>
    </header>
    <div class="reading">
      <section class="letter-col" aria-label="Email">
        ${e.flag ? `<div class="alarm">${ICON.warn}<div><b>Be careful with this email</b>${esc(e.flag)}</div></div>` : ""}
        <div class="letter">${esc(e.body)}</div>
      </section>
      <section class="work-col" aria-label="Assistant">${workColumn(e)}</section>
    </div>`;
}

function workColumn(e) {
  const busy = ui.busy.has(e.id);
  if (!e.handled_by) {
    return `<div class="start${busy ? " busy" : ""}">
      ${busy ? `<p class="dots">Reading it and checking orders and the calendar</p><div class="scan"></div>`
             : `<p>Not handled yet.</p><button class="btn primary" data-handle="${esc(e.id)}" ${ui.running ? "disabled" : ""}>Handle this email</button>`}
    </div>`;
  }
  const acts = S.actions.filter((a) => a.email === e.id);
  const pending = acts.filter((a) => a.status === "pending");
  const decided = acts.filter((a) => a.status === "approved" || a.status === "rejected");
  const auto = acts.filter((a) => ["applied", "undone", "blocked"].includes(a.status));
  return `
    <div class="col-head"><h2>Assistant</h2><span class="by ${e.handled_by === "rules" ? "rules" : ""}">${e.handled_by === "rules" ? "Simple rules, no AI" : "AI"}</span></div>
    ${e.summary ? `<p class="summary">${esc(e.summary)}</p>` : ""}
    ${e.note ? `<p class="note">${esc(e.note)}</p>` : ""}
    ${pending.length ? `<p class="section-label">Needs your approval</p><div class="acts">${pending.map(card).join("")}</div>` : ""}
    ${decided.length ? `<p class="section-label">Decided</p><div class="acts">${decided.map(card).join("")}</div>` : ""}
    ${auto.length ? `<p class="section-label">Done for you</p><ul class="done-list">${auto.map(doneRow).join("")}</ul>` : ""}
    ${!acts.length ? `<p class="hint">Nothing needed doing.</p>` : ""}`;
}

/* ----- action cards ----- */
const APPROVE = { send_reply: "Send reply", book_meeting: "Book and invite", add_order: "Add order" };
const EDITABLE = new Set(["send_reply", "book_meeting"]);

function subline(a) {
  const x = a.args;
  if (a.type === "send_reply") return `To ${esc(x.to)}`;
  if (a.type === "book_meeting") return `Invitation to ${esc(x.invite_to)}`;
  if (a.type === "add_order") return `${esc(S.contacts_by_id[x.customer]?.company || "")}${x.deliver_by ? `, deliver by ${esc(relDay(x.deliver_by))}` : ""}`;
  if (a.type === "update_order") return "";
  return "";
}

function titleOf(a) {
  const x = a.args;
  if (a.type === "send_reply") return `Reply to ${esc(S.emails.find((e) => e.id === a.email)?.from_name || x.to)}`;
  if (a.type === "book_meeting") return esc(x.title);
  if (a.type === "add_order") return `New order, ${rupees(x.total)}`;
  if (a.type === "update_order") return `Mark ${esc(x.order_id)} as ${esc(x.status)}`;
  return esc(a.title);
}

function cardBody(a) {
  const x = { ...a.args, ...(ui.drafts[a.id] || {}) };
  const editing = a.status === "pending" && ui.editing.has(a.id);
  if (a.type === "send_reply") {
    if (editing) return `<div class="edit act-body"><label>Subject<input data-field="subject" value="${esc(x.subject)}" maxlength="200"></label>
      <label>Message<textarea data-field="body" maxlength="4000">${esc(x.body)}</textarea></label></div>`;
    if (a.status === "rejected") return "";
    const preview = a.preview ? `<details class="attach"><summary>${ICON.doc} Sales report, last ${a.args.attach_sales_report_days} days</summary><pre>${esc(a.preview)}</pre></details>` : "";
    return `<div class="mailprev act-body"><div class="mp-meta"><span>Subject <b>${esc(x.subject)}</b></span></div><div class="mp-body">${esc(x.body)}</div>${preview}</div>`;
  }
  if (a.type === "book_meeting") {
    if (editing) return `<div class="edit act-body"><label>Title<input data-field="title" value="${esc(x.title)}" maxlength="120"></label>
      <div class="row3"><label>Starts<input type="datetime-local" data-field="start" value="${esc(x.start)}" step="900"></label>
      <label>Minutes<input type="number" data-field="minutes" value="${esc(x.minutes)}" min="15" max="180" step="15"></label></div></div>`;
    if (a.status === "rejected") return "";
    return `<div class="when-tile act-body"><div class="cal-tile"><div class="m">${esc(fmt(x.start, { month: "short" }))}</div><div class="d">${esc(D(x.start).getDate())}</div></div>
      <div><div class="big">${esc(fmt(x.start, { weekday: "long" }))}, ${time(x.start)}–${plusMinutes(x.start, +x.minutes)}</div><div class="small">${esc(relDay(x.start))}, ${x.minutes} minutes with ${esc(x.with)}</div></div></div>`;
  }
  if (a.type === "add_order" && x.items.length && a.status !== "rejected") {
    return `<table class="lines act-body">${x.items.map((i) => `<tr><td>${i.qty} × ${esc(i.name)} <small>at ${rupees(i.price)}</small></td><td class="num">${rupees(i.amount)}</td></tr>`).join("")}
      <tr class="total"><td>Total from the price list</td><td class="num">${rupees(x.total)}</td></tr></table>`;
  }
  if (a.type === "update_order" && a.status === "pending") {
    const o = S.orders.find((y) => y.id === x.order_id);
    return `<div class="change act-body"><span class="pill ${esc(x.from_status)}">${esc(cap(x.from_status))}</span><span class="arrow">→</span><span class="pill ${esc(x.status)}">${esc(cap(x.status))}</span>${o ? `<span>${rupees(o.total)}, ${esc(S.contacts_by_id[o.customer]?.company || "")}</span>` : ""}</div>`;
  }
  return "";
}
const cap = (s) => s[0].toUpperCase() + s.slice(1);

function card(a) {
  const pending = a.status === "pending";
  const fails = a.checks.filter((c) => c.level === "fail");
  const shown = pending ? a.checks : [];
  const editing = ui.editing.has(a.id);
  const blocked = fails.length && !EDITABLE.has(a.type);
  const approveLabel = a.type === "update_order" ? `Mark as ${a.args.status}` : APPROVE[a.type] || "Approve";
  const sub = subline(a);
  return `<div class="act ${a.status}${pending && fails.length ? " has-fail" : ""}" data-action="${esc(a.id)}">
    <div class="act-head"><span class="ico">${ICON[a.type] || ""}</span>
      <div><div class="act-title">${titleOf(a)}</div>${sub ? `<div class="act-sub">${sub}</div>` : ""}</div></div>
    ${cardBody(a)}
    ${shown.length ? `<ul class="checks">${shown.map((c) => `<li class="${c.level}"><span class="mk" aria-label="${c.level === "pass" ? "Passed" : c.level === "warn" ? "Warning" : "Problem"}">${{ pass: "✓", warn: "!", fail: "✕" }[c.level]}</span><span>${esc(c.text)}</span></li>`).join("")}</ul>` : ""}
    <p class="act-error" role="alert">${esc(ui.errors[a.id] || "")}</p>
    ${pending ? `<div class="act-foot">
        <button class="btn primary small" data-approve="${esc(a.id)}" ${blocked ? "disabled" : ""}>${editing ? "Save and " + approveLabel.toLowerCase() : approveLabel}</button>
        ${EDITABLE.has(a.type) ? (editing ? `<button class="btn ghost small" data-cancel-edit="${esc(a.id)}">Cancel edit</button>` : `<button class="btn ghost small" data-edit="${esc(a.id)}">Edit</button>`) : ""}
        <span class="spacer"></span>
        <button class="btn quiet small" data-reject="${esc(a.id)}">Reject</button>
        ${blocked ? `<span class="cant">This can't be approved as it is.</span>` : ""}
      </div>` : ""}
    ${!pending ? `<span class="stamp ${a.status}${ui.fresh.has(a.id) ? " fresh" : ""}">${stampText(a)}</span>` : ""}
  </div>`;
}

function stampText(a) {
  if (a.status === "rejected") return "REJECTED";
  return { send_reply: "SENT", book_meeting: "BOOKED" }[a.type] || "APPROVED";
}

function doneRow(a) {
  const why = a.status === "blocked" ? (a.checks.find((c) => c.level === "fail")?.text || "Stopped by a check") : a.status === "undone" ? "Undone" : "";
  return `<li class="${a.status}"><span class="ico">${ICON[a.type] || ""}</span>
    <span class="txt">${esc(a.title)}${why ? `<small>${esc(why)}</small>` : ""}</span>
    ${a.status === "applied" ? `<button class="btn quiet small" data-undo="${esc(a.id)}">Undo</button>` : "<span></span>"}</li>`;
}

/* ----- to approve ----- */
function renderApprovals() {
  const pending = S.actions.filter((a) => a.status === "pending");
  const recent = S.actions.filter((a) => (a.status === "approved" || a.status === "rejected") && ui.fresh.has(a.id));
  $("#approvals-title").textContent = pending.length ? `${plural(pending.length, "action")} to approve` : "To approve";
  if (!pending.length && !recent.length) {
    $("#approvals").innerHTML = `<div class="all-clear"><div class="tick">${ICON.check}</div><strong>Nothing to approve</strong>
      ${S.counts.new ? `<button class="link" data-go="inbox">${plural(S.counts.new, "new email")} in the inbox</button>` : "You're all caught up."}</div>`;
    return;
  }
  const byEmail = {};
  [...pending, ...recent].forEach((a) => (byEmail[a.email] ||= []).push(a));
  $("#approvals").innerHTML = Object.entries(byEmail).map(([eid, acts]) => {
    const e = S.emails.find((x) => x.id === eid);
    return `<section class="group"><div class="group-head"><button class="link" data-open="${esc(eid)}">${esc(e.subject)}</button><span>${esc(e.from_name)}</span></div>
      <div class="acts">${acts.map(card).join("")}</div></section>`;
  }).join("");
}

/* ----- tasks ----- */
function renderTasks() {
  const cols = [["todo", "To do"], ["doing", "Doing"], ["done", "Done"]];
  const today = dayKey(S.now);
  $("#board").innerHTML = cols.map(([k, label]) => {
    const tasks = S.tasks.filter((t) => t.status === k).sort((a, b) => a.due.localeCompare(b.due));
    return `<section class="col"><h2>${label}<span>${tasks.length}</span></h2>
      ${tasks.map((t) => `<div class="card ${k}">
        <div class="t">${esc(t.title)}</div>
        ${t.notes ? `<p class="notes">${esc(t.notes)}</p>` : ""}
        <div class="meta">${avatar(t.owner)}<span class="${t.due < today && k !== "done" ? "late" : ""}">${t.due < today && k !== "done" ? "Overdue, due " : "Due "}${esc(dueText(t.due))}</span>
          ${t.email ? `<button class="link" data-open="${esc(t.email)}">Email</button>` : ""}
          <select data-task="${esc(t.id)}" aria-label="Move “${esc(t.title)}”">${cols.map(([v, l]) => `<option value="${v}" ${v === k ? "selected" : ""}>${l}</option>`).join("")}</select>
        </div></div>`).join("") || `<p class="free">Nothing here.</p>`}
    </section>`;
  }).join("");
}

function dueText(iso) {
  const r = relDay(iso);
  return ["Today", "Tomorrow", "Yesterday"].includes(r) ? r.toLowerCase() : r;
}

/* ----- calendar ----- */
function renderCalendar() {
  const start = D(dayKey(S.now));
  const holds = S.actions.filter((a) => a.type === "book_meeting" && a.status === "pending")
    .map((a) => ({ title: a.args.title, start: a.args.start, minutes: a.args.minutes, hold: true, email: a.email }));
  const all = [...S.events, ...holds];
  let html = "";
  for (let i = 0; i < 7; i++) {
    const d = new Date(start.getTime() + i * 864e5);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const open = S.company.hours.days.includes((d.getDay() + 6) % 7);
    const evs = all.filter((e) => dayKey(e.start) === key).sort((a, b) => a.start.localeCompare(b.start));
    html += `<div class="day${open ? "" : " closed"}${i === 0 ? " today" : ""}"><div class="day-name">${esc(i < 2 ? relDay(key) : fmt(key, { weekday: "long" }))}<small>${esc(fmt(key, { day: "numeric", month: "long" }))}</small></div><div>
      ${evs.map((e) => `<div class="event${e.source === "agent" ? " mine" : ""}${e.hold ? " hold" : ""}"><span class="time">${time(e.start)}–${plusMinutes(e.start, e.minutes)}</span>
          <span class="what">${esc(e.title)}<small>${e.hold ? "Waiting for your approval" : esc((e.with || []).join(", "))}${e.email ? ` · <button class="link" data-open="${esc(e.email)}">Email</button>` : ""}</small></span></div>`).join("")
        || `<p class="free">${open ? "Free all day" : "Closed"}</p>`}</div></div>`;
  }
  $("#calendar").innerHTML = html;
}

/* ----- orders ----- */
function renderOrders() {
  const orders = [...S.orders].sort((a, b) => b.id.localeCompare(a.id));
  const open = orders.filter((o) => o.status !== "paid");
  $("#totals").innerHTML = `<span>Waiting for payment<b>${rupees(open.reduce((s, o) => s + o.total, 0))}</b></span><span>Open orders<b>${open.length}</b></span>`;
  $("#orders").innerHTML = `<thead><tr><th>Order</th><th>Customer</th><th>Items</th><th class="num">Total</th><th>Status</th><th>Deliver by</th></tr></thead>
    <tbody>${orders.map((o) => `<tr class="${o.note?.startsWith("From email") ? "new-row" : ""}">
      <td><b>${esc(o.id)}</b></td><td>${esc(S.contacts_by_id[o.customer]?.company || o.customer)}</td>
      <td>${o.items.map((i) => `${i.qty} × ${esc(i.name)}`).join("<br>")}</td>
      <td class="num">${rupees(o.total)}</td><td><span class="pill ${esc(o.status)}">${esc(cap(o.status))}</span>${o.paid_on ? `<br><small>${esc(relDay(o.paid_on))}</small>` : ""}</td>
      <td>${o.deliver_by ? esc(relDay(o.deliver_by)) : "–"}</td></tr>`).join("")}</tbody>`;
}

/* ----- outbox ----- */
function renderOutbox() {
  const items = [...S.outbox].reverse();
  $("#outbox").innerHTML = items.length ? items.map((o) => `<article class="mailprev sent">
    <div class="mp-meta"><span>To <b>${esc(o.to)}</b>, ${esc(relDay(o.at))} at ${esc(time(o.at))}</span><span>Subject <b>${esc(o.subject)}</b></span></div>
    <div class="mp-body">${esc(o.body)}</div>
    ${o.attachments.map((x) => `<details class="attach"><summary>${ICON.doc} ${esc(x.name)}</summary><pre>${esc(x.text)}</pre></details>`).join("")}
    ${o.email ? `<div class="mp-foot"><button class="link" data-open="${esc(o.email)}">Original email</button></div>` : ""}
  </article>`).join("") : `<div class="empty"><strong>Nothing sent yet</strong>Replies and invitations show up here once you approve them.</div>`;
}

/* ----- activity ----- */
function renderActivity() {
  const items = [...S.log].reverse();
  let last = "";
  $("#log").innerHTML = items.length ? items.map((l) => {
    const k = dayKey(l.at);
    const sep = k !== last ? `<li class="day-sep">${esc(relDay(k))}</li>` : "";
    last = k;
    return `${sep}<li><span class="t">${esc(time(l.at))}</span><span class="who ${esc(l.who)}">${esc(WHO[l.who] ?? l.who)}</span>
      <span>${esc(l.text)}${l.email ? ` <button class="link" data-open="${esc(l.email)}">Open</button>` : ""}</span></li>`;
  }).join("") : `<li class="empty"><strong>No activity yet</strong>Handle an email to get started.</li>`;
}

/* ---------- actions ---------- */
async function refresh() {
  S = await api("GET", "/api/state");
  render();
}

async function handle(id) {
  ui.busy.add(id);
  render();
  try {
    S = await api("POST", `/api/emails/${encodeURIComponent(id)}/handle`);
    return true;
  } catch (e) {
    toast(e.message, true);
    if (e.status === 409) await refresh();
    return false;
  } finally {
    ui.busy.delete(id);
    render();
  }
}

async function handleAll() {
  const ids = S.emails.filter((e) => e.status === "new").map((e) => e.id).reverse();
  if (!ids.length || ui.running) return;
  ui.running = true;
  const bar = $("#progress");
  bar.hidden = false;
  let done = 0;
  for (const id of ids) {
    $("span", bar).style.width = `${Math.max(4, (done / ids.length) * 100)}%`;
    if (!(await handle(id))) break;
    done++;
  }
  $("span", bar).style.width = "100%";
  ui.running = false;
  setTimeout(() => { bar.hidden = true; $("span", bar).style.width = "0"; }, 600);
  render();
  if (done === ids.length) {
    const n = S.counts.pending;
    toast(n ? `Done. ${plural(n, "action")} ${n === 1 ? "needs" : "need"} your approval.` : `Done. ${plural(done, "email")} handled.`);
  }
}

function collectEdits(a) {
  const d = ui.drafts[a.id] || {};
  const edits = {};
  for (const [k, v0] of Object.entries(d)) {
    const v = k === "minutes" ? parseInt(v0, 10) : v0;
    if (String(v) !== String(a.args[k])) edits[k] = v;
  }
  return edits;
}

async function decide(id, verb) {
  const a = S.actions.find((x) => x.id === id);
  const el = $(`[data-action="${CSS.escape(id)}"]`) || $(`[data-undo="${CSS.escape(id)}"]`)?.closest("li");
  $$("button", el).forEach((b) => (b.disabled = true));
  try {
    S = await api("POST", `/api/actions/${encodeURIComponent(id)}/${verb}`, verb === "approve" ? collectEdits(a) : undefined);
    delete ui.drafts[id];
    delete ui.errors[id];
    ui.editing.delete(id);
    if (verb !== "undo") ui.fresh.add(id);
    const msg = {
      approve: a.type === "send_reply" ? "Reply sent to the outbox." : a.type === "book_meeting" ? "Meeting booked. The invitation is in the outbox." : a.type === "add_order" ? "Order added." : "Order updated.",
      reject: "Rejected. Nothing was done.",
      undo: "Undone.",
    }[verb];
    toast(msg);
  } catch (e) {
    ui.errors[id] = e.message;
    if (e.status === 409) { await refresh(); return; }
  }
  render();
}

/* ---------- events ---------- */
document.addEventListener("click", (ev) => {
  const menu = $(".menu");
  if (menu.open && !menu.contains(ev.target)) menu.open = false;
  const t = ev.target.closest("button, .mail");
  if (!t) return;
  const d = t.dataset;
  if (t.classList.contains("tab")) return go(d.view);
  if (t.classList.contains("mail")) return go("inbox", d.id);
  if (d.filter) { ui.filter = d.filter; if (ui.view !== "inbox" || ui.selected) go("inbox"); return render(); }
  if (d.go) return go(d.go);
  if (d.open) return go("inbox", d.open);
  if (d.handle) return handle(d.handle);
  if (d.approve) return decide(d.approve, "approve");
  if (d.reject) return decide(d.reject, "reject");
  if (d.undo) return decide(d.undo, "undo");
  if (d.edit) { ui.editing.add(d.edit); render(); return $(`[data-action="${CSS.escape(d.edit)}"] [data-field]`)?.focus(); }
  if (d.cancelEdit) { ui.editing.delete(d.cancelEdit); delete ui.drafts[d.cancelEdit]; return render(); }
  if ("runAll" in d || t.id === "run-all") return handleAll();
  if ("back" in d) return go("inbox");
  if ("close" in d) return t.closest("dialog").close();
  if (t.id === "open-compose" || t.id === "open-compose-menu") { menu.open = false; $("#compose-error").textContent = ""; return $("#compose").showModal(); }
  if (t.id === "open-privacy") { menu.open = false; return $("#privacy").showModal(); }
  if (t.id === "open-reset") { menu.open = false; return $("#reset").showModal(); }
  if (t.id === "confirm-reset") return resetBusiness();
});
document.addEventListener("keydown", (ev) => {
  const m = ev.target.closest?.(".mail");
  if (m && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); go("inbox", m.dataset.id); }
  if (ev.key === "Escape" && ui.view === "inbox" && ui.selected && !document.querySelector("dialog[open]") && !ev.target.closest?.("[data-field]")) go("inbox");
});
document.addEventListener("input", (ev) => {
  const f = ev.target.closest("[data-field]");
  if (!f) return;
  const id = f.closest("[data-action]").dataset.action;
  (ui.drafts[id] ||= {})[f.dataset.field] = f.value;
});
document.addEventListener("change", async (ev) => {
  const s = ev.target.closest("select[data-task]");
  if (!s) return;
  try {
    S = await api("PATCH", `/api/tasks/${encodeURIComponent(s.dataset.task)}`, { status: s.value });
    render();
  } catch (e) { toast(e.message, true); }
});
window.addEventListener("beforeunload", (ev) => {
  if (ui.running || Object.keys(ui.drafts).length) ev.preventDefault();
});

$("#compose-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const body = Object.fromEntries(new FormData(f));
  const btn = $("button[type=submit]", f);
  btn.disabled = true;
  try {
    S = await api("POST", "/api/emails", body);
    $("#compose").close();
    f.reset();
    ui.filter = "all";
    const added = [...S.emails].filter((e) => e.source === "you").sort((a, b) => b.received.localeCompare(a.received))[0];
    toast("Added to the inbox.");
    go("inbox", added?.id);
  } catch (e) {
    $("#compose-error").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

async function resetBusiness() {
  try {
    S = await api("POST", "/api/reset");
    ui.fresh.clear(); ui.drafts = {}; ui.errors = {}; ui.editing.clear(); ui.filter = "all";
    $("#reset").close();
    toast("Started over.");
    go("inbox");
    render();
  } catch (e) { toast(e.message, true); }
}

history.scrollRestoration = "manual";
window.addEventListener("hashchange", route);
refresh().then(route).catch((e) => {
  $("#main").innerHTML = `<div class="empty"><strong>Couldn't load</strong>${esc(e.message)}</div>`;
});
