"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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
const ui = { view: "inbox", filter: "all", selected: null, busy: new Set(), running: false, fresh: new Set(), drafts: {}, errors: {} };
const WHO = { you: "You", agent: "Assistant", rules: "Rules", seed: "" };
const STATUS_TEXT = { new: "New", waiting: "Waiting for you", flagged: "Flagged", done: "Done", archived: "Archived" };

/* ---------- dates (all times are the business's local time) ---------- */
const D = (iso) => new Date(iso.length === 10 ? iso + "T00:00" : iso);
const dayKey = (iso) => iso.slice(0, 10);
const time = (iso) => D(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const dayName = (iso, opts = { weekday: "short", day: "numeric", month: "short" }) => D(iso).toLocaleDateString("en-GB", opts);
function when(iso) {
  if (dayKey(iso) === dayKey(S.now)) return time(iso);
  const diff = (D(dayKey(S.now)) - D(dayKey(iso))) / 864e5;
  if (diff === 1) return "Yesterday";
  return dayName(iso, { day: "numeric", month: "short" });
}
function relDay(iso) {
  const diff = Math.round((D(dayKey(iso)) - D(dayKey(S.now))) / 864e5);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  return dayName(iso);
}
const rupees = (n) => "₹" + Math.round(n).toLocaleString("en-IN");
const person = (id) => S.team.find((t) => t.id === id) || { name: id, id };
const avatar = (id) => `<span class="avatar av-${esc(id)}" title="${esc(person(id).name)}">${esc(person(id).name[0])}</span>`;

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
function go(view, id) {
  location.hash = id ? `${view}/${id}` : view;
}
function route() {
  const [view, id] = location.hash.replace(/^#/, "").split("/");
  ui.view = $(`.view[data-view="${view}"]`) ? view : "inbox";
  ui.selected = ui.view === "inbox" && id ? id : ui.view === "inbox" ? ui.selected : null;
  if (ui.view === "inbox" && !id) ui.selected = null;
  render();
  if (ui.view !== "inbox" || id) window.scrollTo(0, 0);
}

/* ---------- render ---------- */
function render() {
  if (!S) return;
  $$(".tab").forEach((t) => t.classList.toggle("on", t.dataset.view === ui.view));
  $$(".view").forEach((v) => v.classList.toggle("on", v.dataset.view === ui.view));
  $$("[data-count]").forEach((c) => { const n = S.counts[c.dataset.count]; c.textContent = n ? n : ""; });
  const mode = $("#mode");
  mode.textContent = S.ai ? "" : "Working without AI";
  mode.classList.toggle("off", !S.ai);
  ({ inbox: renderInbox, approvals: renderApprovals, tasks: renderTasks, calendar: renderCalendar,
     orders: renderOrders, outbox: renderOutbox, activity: renderActivity })[ui.view]();
}

/* ----- inbox ----- */
function renderInbox() {
  $$(".chip").forEach((c) => c.classList.toggle("on", c.dataset.filter === ui.filter));
  const n = S.counts.new;
  const runAll = $("#run-all");
  runAll.textContent = ui.running ? "Working…" : n ? `Handle ${n} new email${n === 1 ? "" : "s"}` : "All emails handled";
  runAll.disabled = ui.running || !n;

  const list = S.emails.filter((e) => ui.filter === "all" || e.status === ui.filter);
  $("#mail-list").innerHTML = list.length ? list.map((e) => {
    const busy = ui.busy.has(e.id);
    const sum = busy ? "Reading and working on it…" : e.summary || e.body.slice(0, 140);
    return `<li class="mail s-${e.status}${e.id === ui.selected ? " on" : ""}${busy ? " busy" : ""}" data-id="${esc(e.id)}" tabindex="0">
      <span class="who">${esc(e.from_name)}</span>
      <span class="when">${esc(when(e.received))}</span>
      <span class="subj">${esc(e.subject)}</span>
      <span class="sum">${esc(sum)}</span>
      ${e.status !== "new" ? `<span><span class="status ${e.status}">${STATUS_TEXT[e.status]}</span></span>` : ""}
    </li>`;
  }).join("") : `<li class="empty"><strong>${ui.filter === "waiting" ? "Nothing waiting for you" : ui.filter === "flagged" ? "Nothing flagged" : ui.filter === "new" ? "No new emails" : "The inbox is empty"}</strong>${ui.filter !== "all" ? "Try another filter." : ""}</li>`;

  $(".inbox").classList.toggle("reading", !!ui.selected);
  renderDetail();
}

function renderDetail() {
  const pane = $("#detail");
  const e = S.emails.find((x) => x.id === ui.selected);
  if (!e) {
    const waiting = S.counts.pending;
    pane.innerHTML = `<div class="empty"><strong>${S.counts.new ? `${S.counts.new} new email${S.counts.new === 1 ? "" : "s"}` : "You're up to date"}</strong>
      ${waiting ? `${waiting} action${waiting === 1 ? " is" : "s are"} waiting for your approval. <button class="link" data-go="approvals">Review them</button>` : "Pick an email to read it."}</div>`;
    return;
  }
  const contact = S.contacts.find((c) => c.email.toLowerCase() === e.from.toLowerCase());
  const internal = S.team.some((t) => t.email.toLowerCase() === e.from.toLowerCase());
  const tag = contact ? `${contact.company} · ${contact.kind}` : internal ? "Team" : "Unknown sender";
  const acts = S.actions.filter((a) => a.email === e.id);
  const busy = ui.busy.has(e.id);
  let work = "";
  if (!e.handled_by) {
    work = `<div class="start"><p>${busy ? "Reading the email, checking orders and the calendar…" : "The assistant hasn't looked at this yet."}</p>
      <button class="btn primary" data-handle="${esc(e.id)}" ${busy || ui.running ? "disabled" : ""}>${busy ? "Working…" : "Handle this email"}</button></div>`;
  } else {
    work = `<div class="work-head"><h2>What the assistant did</h2>
        <span class="by ${e.handled_by === "rules" ? "rules" : ""}">${e.handled_by === "rules" ? "Simple rules, no AI" : "AI assistant"}</span></div>
      ${e.summary ? `<p class="summary">${esc(e.summary)}</p>` : ""}
      ${e.note ? `<p class="note">${esc(e.note)}</p>` : ""}
      <div class="slips">${acts.length ? acts.map((a) => slip(a)).join("") : `<p class="hint">No actions were needed.</p>`}</div>`;
  }
  pane.innerHTML = `
    <button class="btn ghost small back" data-back>Back to inbox</button>
    <header class="mail-head">
      <h1>${esc(e.subject)}</h1>
      <div class="from"><span><b>${esc(e.from_name)}</b> &lt;${esc(e.from)}&gt;</span><span class="tag">${esc(tag)}</span><span>${esc(relDay(e.received))}, ${esc(time(e.received))}</span>${e.source === "you" ? `<span class="tag">Added by you</span>` : ""}</div>
    </header>
    ${e.flag ? `<div class="alarm"><span class="icon" aria-hidden="true">⚠</span><div><b>Be careful with this email</b>${esc(e.flag)} Nothing can be sent, paid or changed because of it.</div></div>` : ""}
    <div class="letter">${esc(e.body)}</div>
    ${work}`;
}

/* ----- an action ("slip") ----- */
const MARK = { pass: "✓", warn: "!", fail: "✕" };
function slip(a, withContext = false) {
  const email = S.emails.find((x) => x.id === a.email);
  const pending = a.status === "pending";
  const stateText = { pending: "Needs your approval", applied: "Done automatically", blocked: "Stopped by a check", approved: a.edited ? "Approved with your edits" : "Approved", rejected: "Rejected", undone: "Undone" }[a.status];
  const checks = a.checks.filter((c) => pending || a.status === "blocked" || c.level !== "pass");
  const d = ui.drafts[a.id] || {};
  let body = "";
  if (a.type === "send_reply") {
    if (pending) {
      body = `<div class="edit">
        <label>Subject<input data-field="subject" value="${esc(d.subject ?? a.args.subject)}" maxlength="200"></label>
        <label>Message to ${esc(a.args.to)}<textarea data-field="body" maxlength="4000">${esc(d.body ?? a.args.body)}</textarea></label></div>
        ${a.preview ? `<details class="attach"><summary>Attached: sales report, last ${a.args.attach_sales_report_days} days</summary><pre>${esc(a.preview)}</pre></details>` : ""}`;
    } else if (a.status !== "rejected") {
      body = `<div class="preview">${esc(a.args.body)}</div>`;
    }
  } else if (a.type === "book_meeting" && pending) {
    body = `<div class="edit"><label>Title<input data-field="title" value="${esc(d.title ?? a.args.title)}" maxlength="120"></label>
      <div class="row2"><label>Starts<input type="datetime-local" data-field="start" value="${esc(d.start ?? a.args.start)}" step="900"></label>
      <label>Minutes<input type="number" data-field="minutes" value="${esc(d.minutes ?? a.args.minutes)}" min="15" max="180" step="15"></label></div></div>`;
  } else if (a.type === "add_order" && a.args.items.length) {
    body = `<ul class="checks">${a.args.items.map((i) => `<li><span class="mk">·</span>${i.qty} × ${esc(i.name)} at ${rupees(i.price)} = ${rupees(i.amount)}</li>`).join("")}</ul>`;
  } else if (a.type === "update_order") {
    body = `<p class="reason">Now ${esc(a.args.from_status)}, would become ${esc(a.args.status)}.</p>`;
  }
  const canUndo = a.status === "applied";
  return `<div class="slip ${a.status}" data-action="${esc(a.id)}">
    ${withContext && email ? `<p class="context">From <button class="link" data-open="${esc(email.id)}">${esc(email.from_name)}: ${esc(email.subject)}</button></p>` : ""}
    <div class="slip-top"><span class="slip-title">${esc(a.title)}</span><span class="slip-state">${stateText}</span></div>
    ${a.reason && pending ? `<p class="reason">${esc(a.reason)}</p>` : ""}
    ${checks.length ? `<ul class="checks">${checks.map((c) => `<li class="${c.level}"><span class="mk" aria-label="${c.level}">${MARK[c.level]}</span><span>${esc(c.text)}</span></li>`).join("")}</ul>` : ""}
    ${body}
    <p class="slip-error" role="alert">${esc(ui.errors[a.id] || "")}</p>
    ${pending ? `<div class="slip-actions"><button class="btn primary small" data-approve="${esc(a.id)}">${a.type === "send_reply" ? "Approve and send" : a.type === "book_meeting" ? "Approve and invite" : "Approve"}</button>
      <button class="btn ghost small" data-reject="${esc(a.id)}">Reject</button></div>` : ""}
    ${canUndo ? `<div class="slip-actions"><button class="btn ghost small" data-undo="${esc(a.id)}">Undo</button></div>` : ""}
    ${a.status === "approved" || a.status === "rejected" ? `<span class="stamp ${a.status}${ui.fresh.has(a.id) ? " fresh" : ""}">${a.status === "approved" ? "APPROVED" : "REJECTED"}</span>` : ""}
  </div>`;
}

/* ----- approvals ----- */
function renderApprovals() {
  const pending = S.actions.filter((a) => a.status === "pending");
  const recent = S.actions.filter((a) => (a.status === "approved" || a.status === "rejected") && ui.fresh.has(a.id));
  if (!pending.length && !recent.length) {
    $("#approvals").innerHTML = `<div class="all-clear"><div class="big" aria-hidden="true">✓</div><strong>Nothing needs your approval.</strong><br>
      ${S.counts.new ? `<button class="link" data-go="inbox">${S.counts.new} new email${S.counts.new === 1 ? "" : "s"} in the inbox</button>` : "Everything is up to date."}</div>`;
    return;
  }
  const byEmail = {};
  [...pending, ...recent].forEach((a) => (byEmail[a.email] ||= []).push(a));
  $("#approvals").innerHTML = Object.entries(byEmail).map(([eid, acts]) => {
    const e = S.emails.find((x) => x.id === eid);
    return `<section class="group"><h2><button class="link" data-open="${esc(eid)}">${esc(e.subject)}</button><span>from ${esc(e.from_name)}</span></h2>
      <div class="slips">${acts.map((a) => slip(a)).join("")}</div></section>`;
  }).join("");
}

/* ----- tasks ----- */
function renderTasks() {
  const cols = [["todo", "To do"], ["doing", "Doing"], ["done", "Done"]];
  const today = dayKey(S.now);
  $("#board").innerHTML = cols.map(([k, label]) => {
    const tasks = S.tasks.filter((t) => t.status === k).sort((a, b) => a.due.localeCompare(b.due));
    return `<section class="col"><h2>${label}<span>${tasks.length}</span></h2>
      ${tasks.map((t) => `<div class="card">
        <div class="t">${esc(t.title)}</div>
        ${t.notes ? `<p class="notes">${esc(t.notes)}</p>` : ""}
        <div class="meta">${avatar(t.owner)}<span class="${t.due < today && k !== "done" ? "late" : ""}">Due ${esc(relDay(t.due))}</span>
          ${t.email ? `<button class="link" data-open="${esc(t.email)}">Email</button>` : ""}
          <select data-task="${esc(t.id)}" aria-label="Move task">${cols.map(([v, l]) => `<option value="${v}" ${v === k ? "selected" : ""}>${l}</option>`).join("")}</select>
        </div></div>`).join("") || `<p class="free">Nothing here.</p>`}
    </section>`;
  }).join("");
}

/* ----- calendar ----- */
function renderCalendar() {
  const start = D(dayKey(S.now));
  const holds = S.actions.filter((a) => a.type === "book_meeting" && a.status === "pending")
    .map((a) => ({ title: a.args.title, start: a.args.start, minutes: a.args.minutes, with: [a.args.with], hold: true, email: a.email }));
  const all = [...S.events, ...holds];
  let html = "";
  for (let i = 0; i < 7; i++) {
    const d = new Date(start.getTime() + i * 864e5);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const open = S.company.hours.days.includes((d.getDay() + 6) % 7);
    const evs = all.filter((e) => dayKey(e.start) === key).sort((a, b) => a.start.localeCompare(b.start));
    html += `<div class="day${open ? "" : " closed"}"><div class="day-name">${esc(i < 2 ? relDay(key) : dayName(key, { weekday: "long" }))}<small>${esc(dayName(key, { day: "numeric", month: "long" }))}</small></div><div>
      ${evs.map((e) => {
        const end = new Date(D(e.start).getTime() + e.minutes * 6e4);
        return `<div class="event${e.source === "agent" ? " mine" : ""}${e.hold ? " hold" : ""}"><span class="time">${time(e.start)}–${end.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</span>
          <span class="what">${esc(e.title)}<small>${e.hold ? "Waiting for your approval" : esc((e.with || []).join(", "))}${e.email ? ` · <button class="link" data-open="${esc(e.email)}">Email</button>` : ""}</small></span></div>`;
      }).join("") || `<p class="free">${open ? "Nothing booked" : "Closed"}</p>`}</div></div>`;
  }
  $("#calendar").innerHTML = html;
}

/* ----- orders ----- */
function renderOrders() {
  const orders = [...S.orders].sort((a, b) => b.id.localeCompare(a.id));
  const open = orders.filter((o) => o.status !== "paid");
  const seeds = new Set(["ORD-1038", "ORD-1039", "ORD-1040", "ORD-1041", "ORD-1042", "ORD-1043", "ORD-1044"]);
  $("#orders").innerHTML = `<thead><tr><th>Order</th><th>Customer</th><th>Items</th><th class="num">Total</th><th>Status</th><th>Deliver by</th></tr></thead>
    <tbody>${orders.map((o) => `<tr class="${seeds.has(o.id) ? "" : "new-row"}">
      <td><b>${esc(o.id)}</b></td><td>${esc(S.contacts_by_id[o.customer]?.company || o.customer)}</td>
      <td>${o.items.map((i) => `${i.qty} × ${esc(i.name)}`).join("<br>")}</td>
      <td class="num">${rupees(o.total)}</td><td><span class="pill ${esc(o.status)}">${esc(o.status[0].toUpperCase() + o.status.slice(1))}</span>${o.paid_on ? `<br><small>${esc(relDay(o.paid_on))}</small>` : ""}</td>
      <td>${o.deliver_by ? esc(relDay(o.deliver_by)) : "–"}</td></tr>`).join("")}</tbody>`;
  let tot = $(".totals-out");
  if (!tot) { tot = document.createElement("div"); tot.className = "totals totals-out"; $(".table-wrap").before(tot); }
  tot.innerHTML = `<span>Waiting for payment<b>${rupees(open.reduce((s, o) => s + o.total, 0))}</b></span><span>Open orders<b>${open.length}</b></span>`;
}

/* ----- outbox ----- */
function renderOutbox() {
  const items = [...S.outbox].reverse();
  $("#outbox").innerHTML = items.length ? items.map((o) => `<article class="sent">
    <div class="sent-head"><span>To <b>${esc(o.to)}</b></span><span>${esc(relDay(o.at))}, ${esc(time(o.at))}</span></div>
    <h3>${esc(o.subject)}</h3><p class="body">${esc(o.body)}</p>
    ${o.attachments.map((x) => `<details class="attach"><summary>Attached: ${esc(x.name)}</summary><pre>${esc(x.text)}</pre></details>`).join("")}
    ${o.email ? `<p class="hint"><button class="link" data-open="${esc(o.email)}">Show the email it answers</button></p>` : ""}
  </article>`).join("") : `<div class="empty"><strong>Nothing has been sent yet</strong>Replies and invitations appear here once you approve them.</div>`;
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
  }).join("") : `<li class="empty"><strong>No activity yet</strong>Everything the assistant and you do shows up here.</li>`;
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
  if (!ids.length) return;
  ui.running = true;
  const bar = $("#progress");
  bar.hidden = false;
  let done = 0;
  for (const id of ids) {
    $("span", bar).style.width = `${(done / ids.length) * 100}%`;
    const ok = await handle(id);
    if (!ok) break;
    done++;
  }
  $("span", bar).style.width = "100%";
  ui.running = false;
  setTimeout(() => { bar.hidden = true; $("span", bar).style.width = "0"; }, 600);
  render();
  if (done === ids.length) {
    const n = S.counts.pending;
    toast(n ? `All ${done} emails handled. ${n} action${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} your approval.` : `All ${done} emails handled.`);
  }
}

function collectEdits(card, a) {
  const edits = {};
  $$("[data-field]", card).forEach((f) => {
    const k = f.dataset.field;
    let v = f.value;
    if (k === "minutes") v = parseInt(v, 10);
    if (String(v) !== String(a.args[k])) edits[k] = v;
  });
  return edits;
}

async function decide(id, verb) {
  const a = S.actions.find((x) => x.id === id);
  const card = $(`.slip[data-action="${CSS.escape(id)}"]`);
  const btns = $$("button", card);
  btns.forEach((b) => (b.disabled = true));
  try {
    const body = verb === "approve" ? collectEdits(card, a) : undefined;
    S = await api("POST", `/api/actions/${encodeURIComponent(id)}/${verb}`, verb === "approve" ? body : undefined);
    delete ui.drafts[id];
    delete ui.errors[id];
    if (verb !== "undo") ui.fresh.add(id);
    const done = S.actions.find((x) => x.id === id);
    toast(verb === "approve" ? (a.type === "send_reply" || a.type === "book_meeting" ? "Approved. It's in the outbox." : "Approved.") : verb === "reject" ? "Rejected. Nothing was done." : `Undone: ${done.title}`);
  } catch (e) {
    ui.errors[id] = e.message;
    if (e.status === 409) { await refresh(); return; }
    btns.forEach((b) => (b.disabled = false));
  }
  render();
}

/* ---------- events ---------- */
document.addEventListener("click", (ev) => {
  const t = ev.target.closest("button, .mail");
  if (!t) return;
  if (t.classList.contains("tab")) return go(t.dataset.view);
  if (t.classList.contains("mail")) return go("inbox", t.dataset.id);
  if (t.dataset.filter) { ui.filter = t.dataset.filter; return render(); }
  if (t.dataset.go) return go(t.dataset.go);
  if (t.dataset.open) return go("inbox", t.dataset.open);
  if (t.dataset.handle) return handle(t.dataset.handle);
  if (t.dataset.approve) return decide(t.dataset.approve, "approve");
  if (t.dataset.reject) return decide(t.dataset.reject, "reject");
  if (t.dataset.undo) return decide(t.dataset.undo, "undo");
  if ("back" in t.dataset) return go("inbox");
  if ("close" in t.dataset) return t.closest("dialog").close();
  if (t.id === "run-all") return handleAll();
  if (t.id === "open-compose") { $("#compose-error").textContent = ""; return $("#compose").showModal(); }
  if (t.id === "open-privacy") { t.closest("details").open = false; return $("#privacy").showModal(); }
  if (t.id === "open-reset") { t.closest("details").open = false; return $("#reset").showModal(); }
  if (t.id === "confirm-reset") return resetBusiness();
});
document.addEventListener("keydown", (ev) => {
  const m = ev.target.closest?.(".mail");
  if (m && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); go("inbox", m.dataset.id); }
});
document.addEventListener("input", (ev) => {
  const f = ev.target.closest("[data-field]");
  if (!f) return;
  const id = f.closest(".slip").dataset.action;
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
document.addEventListener("click", (ev) => {
  const menu = $(".menu");
  if (menu.open && !menu.contains(ev.target)) menu.open = false;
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
    const added = S.emails.find((e) => e.source === "you" && e.subject === body.subject.trim());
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
    ui.fresh.clear(); ui.drafts = {}; ui.errors = {};
    $("#reset").close();
    toast("The business is back to the start.");
    go("inbox");
    render();
  } catch (e) { toast(e.message, true); }
}

history.scrollRestoration = "manual";
window.addEventListener("hashchange", route);
refresh().then(route).catch((e) => {
  $("#main").innerHTML = `<div class="empty"><strong>Couldn't load the business</strong>${esc(e.message)}</div>`;
});
