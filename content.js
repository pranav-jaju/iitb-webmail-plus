// IITB Webmail+: runs inside webmail.iitb.ac.in (Roundcube, Elastic skin).
// - Instant search as you type (works even where the server's own search doesn't), with filters
//   like from:, subject:, course:, is:unread, has:attachment, in:, after:, before:, newer:7d
// - Smart sidebar: My courses (you pick them), Notices, People, Unread, Attachments, Calendar
// - Calendar of quiz / assignment deadlines read from course and notice mails; you choose what shows
// - Attachments finder, mute mailing lists, mark a whole view as read, keyboard shortcuts (press ?)
// - A cleaner look for the whole webmail (theme.css), switchable off in the sidebar
// - Optional on-device AI (Chrome's built-in model): TL;DR on long mails, plain-English search, reply drafts,
//   dates for course mails the calendar couldn't read
// Everything uses your logged-in session and stays in your browser; nothing leaves webmail.iitb.ac.in.
(() => {
  if (!window.rcmail || rcmail.env.task !== "mail" || window.__bsLoaded) return;
  window.__bsLoaded = true;
  // a reply drafted with on-device AI ("Use in reply") lands at the top of the reply you just opened
  if (rcmail.env.action === "compose") {
    let d = null;
    try { d = JSON.parse(localStorage.getItem("bs-ai-draft") || "null"); localStorage.removeItem("bs-ai-draft"); } catch {}
    if (d && Date.now() - d.at < 3 * 60 * 1000 && (!rcmail.env.compose_mode || rcmail.env.compose_mode === "reply")) {
      const put = (tries) => {
        const ed = window.tinymce && window.tinymce.get && window.tinymce.get("composebody");
        const ta = document.querySelector("#composebody");
        if (ed && !ed.isHidden() && ed.getBody()) {
          const html = d.text.split(/\n{2,}/).map((p) => "<p>" + p.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]).replace(/\n/g, "<br>") + "</p>").join("");
          ed.selection.setCursorLocation(ed.getBody(), 0); ed.insertContent(html);
        } else if (ta && (!ed || ed.isHidden())) {
          ta.value = d.text + "\n\n" + ta.value; ta.focus(); ta.setSelectionRange(0, 0); ta.scrollTop = 0;
        } else if (tries < 40) setTimeout(() => put(tries + 1), 250);
      };
      setTimeout(() => put(0), 300);
    }
  }
  if (rcmail.env.framed || window.top !== window) return; // not inside the preview frame

  const PARALLEL = 6;
  const FULL_EVERY_MS = 7 * 24 * 3600 * 1000;
  const MAX_SHOWN = 300;
  const DAY = 24 * 3600 * 1000;
  const USER = rcmail.env.username || "";

  // ---------- helpers ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const scratch = document.createElement("div");
  const text = (html) => { scratch.innerHTML = html || ""; return scratch.textContent.trim(); };
  const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const atobSafe = (s) => { try { return atob(s.replace(/[-_]/g, (c) => (c === "-" ? "+" : "/"))); } catch { return s; } };
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k + ":" + USER); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k + ":" + USER, JSON.stringify(v)); } catch (e) { console.warn("[webmail+] storage full?", e); } },
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function variants(q) {
    const joined = q.replace(/\b([A-Za-z]{2,4})[\s-]?(\d{3}[A-Za-z]?)\b/g, "$1$2");
    return [...new Set([q, joined, joined.replace(/\b([A-Za-z]{2,4})(\d{3}[A-Za-z]?)\b/g, "$1 $2"),
      joined.replace(/\b([A-Za-z]{2,4})(\d{3}[A-Za-z]?)\b/g, "$1-$2")])];
  }

  // Pull the add_message_row(...) calls out of Roundcube's response script.
  function parseRows(exec) {
    const rows = [], key = "add_message_row(";
    let i = 0;
    while ((i = exec.indexOf(key, i)) !== -1) {
      let j = i + key.length, depth = 1, inStr = false;
      for (; j < exec.length && depth; j++) {
        const c = exec[j];
        if (inStr) { if (c === "\\") j++; else if (c === '"') inStr = false; }
        else if (c === '"') inStr = true;
        else if ("([{".includes(c)) depth++;
        else if (")]}".includes(c)) depth--;
      }
      try {
        const [uid, cols, flags] = JSON.parse("[" + exec.slice(i + key.length, j - 1) + "]");
        rows.push({ uid: String(uid), cols: cols || {}, flags: flags || {} });
      } catch (e) { console.warn("[webmail+] could not read a row", e); }
      i = j;
    }
    return rows;
  }

  const rcHeaders = () => ({ "X-Roundcube-Request": rcmail.env.request_token, "X-Requested-With": "XMLHttpRequest" });
  async function rcGet(params) {
    const res = await fetch("./?" + new URLSearchParams({ _task: "mail", _remote: "1", _unlock: "0", _: Date.now(), ...params }),
      { credentials: "same-origin", headers: rcHeaders() });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return (await res.json()).exec || "";
  }
  async function rcPost(action, params) {
    const body = new URLSearchParams({ _remote: "1", _unlock: "0", _token: rcmail.env.request_token, ...params });
    const res = await fetch("./?_task=mail&_action=" + action, { method: "POST", credentials: "same-origin", headers: rcHeaders(), body });
    if (!res.ok) throw new Error("HTTP " + res.status);
  }
  async function listPage(mbox, page) {
    const exec = await rcGet({ _action: "list", _mbox: mbox, _page: String(page) });
    const m = exec.match(/["']pagecount["']\s*[:,]\s*(\d+)/);
    const c = exec.match(/["']messagecount["']\s*[:,]\s*(\d+)/) || exec.match(/\bof\s+([\d,]+)/);
    const fromCount = c ? Math.ceil(+c[1].replace(/,/g, "") / (+rcmail.env.pagesize || 50)) : 0;
    return { rows: parseRows(exec), pagecount: Math.max(m ? +m[1] : 0, fromCount, 1) };
  }

  // ---------- dates ----------
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  // Roundcube shows "Today 20:16", "Yesterday 09:00", "Wed 15:18" or a full date
  function toTs(label) {
    const hm = label.match(/(\d{1,2}):(\d{2})/);
    const at = (d) => { if (hm) d.setHours(+hm[1], +hm[2], 0, 0); else d.setHours(12, 0, 0, 0); return d.getTime(); };
    const l = label.toLowerCase();
    if (l.startsWith("today")) return at(new Date());
    if (l.startsWith("yesterday")) { const d = new Date(); d.setDate(d.getDate() - 1); return at(d); }
    const wd = WEEKDAYS.indexOf(l.slice(0, 3));
    if (wd >= 0 && !/\d{4}/.test(l)) { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() - wd + 7) % 7 || 7)); return at(d); }
    let m = label.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return at(new Date(+m[1], m[2] - 1, +m[3]));
    m = label.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
    if (m) return at(new Date(+m[3], m[2] - 1, +m[1]));
    const t = Date.parse(label);
    return isNaN(t) ? 0 : t;
  }
  function showDate(ts) {
    if (!ts) return "";
    const d = new Date(ts), now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString([], { day: "numeric", month: "short", ...(d.getFullYear() !== now.getFullYear() && { year: "numeric" }) });
  }
  function showWhen(ts, hasTime) {
    const d = new Date(ts), now = new Date();
    const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY);
    const dayLabel = days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday"
      : d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
    return dayLabel + (hasTime ? ", " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "");
  }

  // ---------- classification ----------
  const NOT_COURSE = new Set(["AM", "PM", "NO", "LH", "LT", "LC", "SAC", "SIC", "CC", "ID", "UG", "PG", "IST", "UTC", "GMT", "AY", "SEM", "RM", "TA", "NCC", "NSS", "NSO", "COVID", "ISO", "SDG", "LA", "LCH", "NEW", "OCT", "SEP", "NOV", "DEC", "JAN"]);
  const COURSE_RE = /\b([A-Z]{2,3})\s?-?\s?([1-9]\d{2}[A-Z]?)(?![\d])/g;
  function courseOf(subj, from) {
    const moodle = subj.match(/\b([A-Z]{2,3})\s?(\d{3}[A-Z]?)-\d{4}-\d/); // "EE 229-2026-1-ALL"
    if (moodle) return moodle[1] + " " + moodle[2];
    for (const m of subj.matchAll(COURSE_RE)) if (!NOT_COURSE.has(m[1])) return m[1] + " " + m[2];
    if (/moodle/i.test(from)) { const m = subj.match(/\b([A-Z]{2,3})\s?(\d{3})/); if (m) return m[1] + " " + m[2]; }
    return "";
  }
  const listTag = (subj) => { const m = subj.match(/^\s*(?:(?:re|fwd?|fw)\s*:\s*)*\[([^\]]{2,40})\]/i); return m ? m[1].trim() : ""; };
  const NOTICE_FROM = /notice|office|dean|secretar|gen\.?\s?sec|council|committee|club|team|no-?reply|do not reply|donotreply|placement|admin|hostel|gymkhana|iitb sso|system|registrar|library|cell|board|society|announce/i;
  // competitions, hackathons and challenges, but not seminars, defences or course mail
  const COMP_RE = /\b(competitions?|compet[ie]|hackathons?|\w*-?a-?thons?|ideathons?|datathons?|challenges?|contests?|olympiads?|case[- ]?comps?|case study competition|championships?|tournaments?|prize pool|prizes?|bounty|grand finale|qualifier|round 1|cash prize|pitch(?:ing)? fest|startup fest)\b/i;
  const NOT_COMP_RE = /\b(ph\.?\s?d|defen[cs]e|thesis|viva|seminar|colloquium|lecture|course|assignment|quiz|exam|tutorial|webinar|placement talk|alumni talk|hostel|mess)\b/i;
  const isCompetition = (m) => !m.course && COMP_RE.test(m.subj) && !NOT_COMP_RE.test(m.subj) && !/\bmarathons?\b/i.test(m.subj);
  function categoryOf(m) {
    if (m.course) return "course";
    if (m.tag || NOTICE_FROM.test(m.from) || NOTICE_FROM.test(m.email)) return "notice";
    return "people";
  }


  // ---------- settings (kept in this browser) ----------
  const DEFAULT_SETTINGS = { theme: true, hideMuted: true, myCourses: null,
    cal: { quiz: true, deadline: true, event: false, other: false, myOnly: true } };
  let settings = { ...DEFAULT_SETTINGS, ...ls.get("bs-settings", {}) };
  settings.cal = { ...DEFAULT_SETTINGS.cal, ...(settings.cal || {}) };
  function saveSettings() {
    ls.set("bs-settings", settings);
    try { localStorage.setItem("bs-theme", settings.theme ? "1" : "0"); } catch {}
    document.documentElement.classList.toggle("bs-theme", !!settings.theme);
    applyMutes();
  }
  let mutedTags = new Set(ls.get("bs-muted", []));
  const muted = () => mutedTags;
  function setMuted(tag, on) { if (on) mutedTags.add(tag); else mutedTags.delete(tag); ls.set("bs-muted", [...mutedTags]); applyMutes(); update(); }
  const myCourseSet = () => (settings.myCourses ? new Set(settings.myCourses) : null);
  const courseCode = (s) => { const m = String(s).toUpperCase().match(/([A-Z]{2,3})\s*-?\s*(\d{3}[A-Z]?)/); return m ? m[1] + " " + m[2] : ""; };

  // muted tones so courses are told apart without the page getting loud
  const COURSE_COLORS = ["#7c8db5", "#b58a7c", "#7ca8a0", "#a89a6e", "#9a84b0", "#8aa37a", "#b07c94", "#6f98b8", "#a0846a", "#88949e"];
  const colorOf = (key) => { let h = 0; for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return COURSE_COLORS[h % COURSE_COLORS.length]; };

  // ---------- local index ----------
  // rows: uid -> [subject, senderName, timestamp, seen, hasAttachment, senderEmail, flagged]
  const IDX_KEY = "bs-index-v4";
  try { ["bs-index-v1:", "bs-index-v2:", "bs-index-v3:"].forEach((k) => localStorage.removeItem(k + USER)); } catch {} // older versions
  let index = ls.get(IDX_KEY, null) || { folders: {} };
  const saveIndex = () => ls.set(IDX_KEY, index);
  // older indexes have no flagged state: re-read every folder once in the background (rows stay usable meanwhile)
  if (!index.flags) { for (const f of Object.values(index.folders)) f.full = 0; index.flags = 1; }
  // Trash, Junk and Drafts are left out. Sent is indexed so search finds what you sent (from the webmail, a phone app,
  // any client saving to "Sent" or "Sent Messages"), but sent mail stays out of the smart views and the calendar.
  const EXCLUDED = () => new Set([rcmail.env.trash_mailbox, rcmail.env.junk_mailbox,
    rcmail.env.drafts_mailbox, "Drafts", "Trash", "Junk", "Deleted Messages", "Deleted Items"].filter(Boolean));
  const isSentBox = (f) => !!f && (f === rcmail.env.sent_mailbox || /^(?:inbox[./])?sent(?: messages| items| mail)?$/i.test(f));
  const folders = () => { const skip = EXCLUDED(); return Object.keys(rcmail.env.mailboxes || { INBOX: 1 }).filter((f) => !skip.has(f)); };

  function rowFrom(r) {
    const fromHtml = r.cols.fromto || r.cols.from || "";
    const email = (fromHtml.match(/title="([^"@\s]+@[^"\s]+)"/) || fromHtml.match(/([\w.+-]+@[\w.-]+)/) || [])[1] || "";
    const att = /multipart\/(mixed|report|signed)/i.test(r.flags.ctype || "") || /attachment/i.test(r.cols.attachment || "") ? 1 : 0;
    return [text(r.cols.subject), text(fromHtml), toTs(text(r.cols.date || "")), r.flags.seen ? 1 : 0, att, email.toLowerCase(), r.flags.flagged ? 1 : 0];
  }
  function store(f, rows) { for (const r of rows) f.rows[r.uid.split("-")[0]] = rowFrom(r); }

  let eventsDirty = true;
  let flat = [];
  let byKey = new Map();
  let detectedCourses = new Map(); // course -> {n, u, last} before your own course list is applied
  function makeMail(mbox, uid, [subj, from, ts, seen, att, email, flagged], mine) {
    let course = courseOf(subj, from);
    const sent = isSentBox(mbox);
    if (sent) course = "";
    const m = { mbox, uid, subj, from, ts, seen, att, flagged: flagged ? 1 : 0, email: email || "", detected: course, tag: sent ? "" : listTag(subj), sent };
    m.course = mine && course && !mine.has(course) ? "" : course;
    m.cat = sent ? "sent" : categoryOf(m);
    m.comp = !sent && isCompetition(m);
    m.hay = norm(subj + " " + from + " " + (email || ""));
    return m;
  }
  function rebuildFlat() {
    flat = [];
    detectedCourses = new Map();
    const mine = myCourseSet();
    for (const [mbox, f] of Object.entries(index.folders)) {
      for (const [uid, row] of Object.entries(f.rows)) {
        const m = makeMail(mbox, uid, row, mine);
        if (m.detected) {
          const c = detectedCourses.get(m.detected) || { n: 0, u: 0, last: 0 };
          c.n++; if (!m.seen) c.u++; c.last = Math.max(c.last, m.ts);
          detectedCourses.set(m.detected, c);
        }
        flat.push(m);
      }
    }
    flat.sort((a, b) => b.ts - a.ts || +b.uid - +a.uid);
    byKey = new Map(flat.map((m) => [m.mbox + ":" + m.uid, m]));
    eventsDirty = true;
  }
  rebuildFlat();

  const status = { building: false, done: 0, total: 0, updated: index.updated || 0 };
  async function refreshFolder(mbox, onProgress) {
    const now = Date.now();
    let f = index.folders[mbox];
    const desc = String(rcmail.env.sort_order || "DESC").toUpperCase() !== "ASC";
    const first = await listPage(mbox, 1);
    const pages = first.pagecount;
    if (!f || !f.full || now - f.full > FULL_EVERY_MS) {
      f = { rows: index.folders[mbox] ? index.folders[mbox].rows : {}, full: 0 };
      const fresh = { rows: {} };
      store(fresh, first.rows);
      index.folders[mbox] = f;
      status.building = true; status.total += pages; status.done += 1;
      const todo = [];
      for (let pg = 2; pg <= pages; pg++) todo.push(pg);
      for (let i = 0; i < todo.length; i += PARALLEL) {
        const batch = await Promise.all(todo.slice(i, i + PARALLEL).map((pg) => listPage(mbox, pg)));
        batch.forEach((b) => store(fresh, b.rows));
        status.done += batch.length;
        Object.assign(f.rows, fresh.rows);
        rebuildFlat();
        onProgress();
      }
      for (let pg = pages + 1; pg < 1000; pg++) {
        const before = Object.keys(fresh.rows).length, b = await listPage(mbox, pg);
        store(fresh, b.rows);
        if (!b.rows.length || Object.keys(fresh.rows).length === before) break;
      }
      f.rows = fresh.rows;
      f.full = now;
    } else {
      let page = desc ? 1 : pages, rows = desc ? first.rows : (await listPage(mbox, pages)).rows;
      for (let n = 0; n < 20; n++) {
        const known = rows.filter((r) => r.uid.split("-")[0] in f.rows).length;
        store(f, rows); // also refreshes read/unread of the newest page
        if (known || !rows.length) break;
        page += desc ? 1 : -1;
        if (page < 1 || page > pages) break;
        rows = (await listPage(mbox, page)).rows;
      }
    }
    index.folders[mbox] = f;
  }
  let refreshing = null;
  function refreshIndex() {
    if (!refreshing) {
      refreshing = (async () => {
        try {
          for (const mbox of folders()) await refreshFolder(mbox, update);
          index.updated = status.updated = Date.now();
          saveIndex();
        } catch (e) {
          console.warn("[webmail+] index refresh failed", e);
        } finally {
          status.building = false; status.done = status.total = 0;
          rebuildFlat();
          // our list requests moved the server's idea of the "current" folder; put it back
          try { await rcGet({ _action: "list", _mbox: rcmail.env.mailbox || "INBOX", _page: String(rcmail.env.current_page || 1) }); } catch {}
          refreshing = null;
          update();
          scanDeadlines();
        }
      })();
    }
    return refreshing;
  }

  // ---------- raw message reading (viewsource does not mark mail as read) ----------
  async function rawSource(m, maxBytes) {
    const res = await fetch("./?" + new URLSearchParams({ _task: "mail", _action: "viewsource", _uid: m.uid, _mbox: m.mbox }), { credentials: "same-origin" });
    if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
    const reader = res.body.getReader(), chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); size += value.length;
      if (size >= maxBytes) { reader.cancel().catch(() => {}); break; }
    }
    const all = new Uint8Array(size); let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.length; }
    return new TextDecoder("latin1").decode(all); // one char per byte; parts are re-decoded below
  }
  const bytesOf = (bin) => Uint8Array.from(bin, (c) => c.charCodeAt(0) & 255);
  const decodeCharset = (bin, cs) => { try { return new TextDecoder(cs || "utf-8").decode(bytesOf(bin)); } catch { return new TextDecoder("utf-8").decode(bytesOf(bin)); } };
  function decodeWords(s) {
    return s.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=\s*/g, (_, cs, enc, data) => {
      try {
        const bin = enc.toUpperCase() === "B" ? atob(data) : data.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16)));
        return decodeCharset(bin, cs);
      } catch { return data; }
    });
  }
  function headerParam(h, name) {
    const ext = h.match(new RegExp(name + "\\*=([^']*)'[^']*'([^;\\s]+)", "i"));
    if (ext) { try { return decodeURIComponent(ext[2]); } catch { return ext[2]; } }
    const cont = [...h.matchAll(new RegExp(name + "\\*(\\d+)\\*?=\"?([^\";]+)\"?", "gi"))];
    if (cont.length) return decodeWords(cont.sort((a, b) => a[1] - b[1]).map((c) => c[2]).join(""));
    const m = h.match(new RegExp("\\b" + name + "=\"([^\"]*)\"|\\b" + name + "=([^;\\s]+)", "i"));
    return m ? decodeWords(m[1] ?? m[2]) : "";
  }
  // Walk the MIME tree; leaves get Roundcube-style part ids ("1", "2", "1.2", ...)
  function mimeParts(raw, id = "", out = []) {
    const split = raw.search(/\r?\n\r?\n/);
    const head = (split < 0 ? raw : raw.slice(0, split)).replace(/\r?\n[ \t]+/g, " ");
    const body = split < 0 ? "" : raw.slice(split).replace(/^\r?\n\r?\n/, "");
    const hdr = (n) => (head.match(new RegExp("^" + n + ":\\s*(.*)$", "im")) || [])[1] || "";
    const ctype = hdr("content-type") || "text/plain";
    if (/^multipart\//i.test(ctype)) {
      const b = headerParam(ctype, "boundary");
      if (b) {
        const pieces = body.split("--" + b);
        pieces.slice(1).forEach((p, i) => { if (!p.startsWith("--")) mimeParts(p.replace(/^\r?\n/, ""), id ? id + "." + (i + 1) : String(i + 1), out); });
        return out;
      }
    }
    if (/^message\/rfc822/i.test(ctype)) { mimeParts(body, (id || "1") + ".1", out); }
    const disp = hdr("content-disposition");
    out.push({ id: id || "1", ctype: ctype.split(";")[0].trim().toLowerCase(), charset: headerParam(ctype, "charset"),
      enc: hdr("content-transfer-encoding").trim().toLowerCase(), name: headerParam(disp, "filename") || headerParam(ctype, "name"),
      attachment: /attachment/i.test(disp), body });
    return out;
  }
  function partText(p) {
    let bin = p.body;
    if (p.enc === "base64") { try { bin = atob(bin.replace(/[^A-Za-z0-9+/=]/g, "")); } catch { bin = ""; } }
    else if (p.enc === "quoted-printable") bin = bin.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    let s = decodeCharset(bin, p.charset);
    if (p.ctype === "text/html") s = new DOMParser().parseFromString(s.replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\b[^>]*>/gi, "$&\n"), "text/html").body?.textContent || "";
    // keep line breaks: they end sentences, which decides what a date belongs to
    return s.replace(/\r/g, "").replace(/[^\S\n]+/g, " ").replace(/ *\n[\s]*/g, "\n").trim();
  }
  function bodyText(raw) {
    const parts = mimeParts(raw).filter((p) => !p.attachment && /^text\/(plain|html)$/.test(p.ctype));
    const plain = parts.filter((p) => p.ctype === "text/plain");
    return (plain.length ? plain : parts).map(partText).join("\n").slice(0, 20000);
  }


  // ---------- dates in mail text -> calendar events ----------
  const MON = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
  const ORD = "(?:st|nd|rd|th)?";
  // "Quiz 2 - 23 Oct" or "Lab 6 and 15 Oct": the 2 and the 6 are numbers of things, not days
  const NOT_NUM = "(?<!(?:quiz|lab|hw|assignment|homework|tutorial|test|sheet|set|week|lecture|ct|pa|no\\.?|#)\\s?-?\\s?)";
  // every way a date gets written in course mail; relative ones ("tomorrow", "next Friday") are handled below
  const DATE_RES = [
    // "23rd and 24th October", "23-24 Oct": both days
    { re: new RegExp(NOT_NUM + "\\b(\\d{1,2})" + ORD + "\\s*(?:-|–|to|and|&)\\s*(\\d{1,2})" + ORD + "\\s+(?:of\\s+)?" + MON + ",?\\s*(\\d{4})?", "gi"), d: [1, 2], m: 3, y: 4 },
    { re: new RegExp(NOT_NUM + "\\b(\\d{1,2})" + ORD + "\\s*(?:of\\s+|-\\s*)?" + MON + "(?:,?\\s*(\\d{4})|['’-](\\d{2})(?!\\d))?", "gi"), d: 1, m: 2, y: 3, y2: 4 },
    { re: new RegExp("\\b" + MON + "\\s+(\\d{1,2})(?!\\d)" + ORD + "(?:,?\\s*(\\d{4}))?", "gi"), d: 2, m: 1, y: 3 },
    { re: /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, d: 3, m: 2, y: 1, num: true },
    { re: /\b(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})\b/g, d: 1, m: 2, y: 3, num: true },
    // "Quiz-2 on Friday (23/10)": day/month without a year, only after words like "on", "by", "(" or a weekday
    { re: /(?:\bon|\bby|\(|day,?|\b(?:mon|tue|wed|thu|fri|sat|sun)\.?,?|date:?|till|until|before|due)\s*(\d{1,2})[/.](\d{1,2})(?![/.]?\d)/gi, d: 1, m: 2, y: 3, num: true },
    // "on Friday, the 16th", "by the 20th": a day with no month; the month comes from the mail date (and the weekday, if given)
    { re: new RegExp("(?:\\b(?:on|by|till|until|before|due|from)|\\b((?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?)\\.?,?|\\()\\s*(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)\\b(?!\\s*(?:of\\s+)?" + MON.replace("(", "(?:") + ")(?![/.-]\\d)", "gi"), d: 2, wd: 1, dayOnly: true },
  ];
  const REL_RE = new RegExp("\\b(?:(?<word>day after tomorrow|tomorrow|today|tonight|this evening)|(?:(?<which>this|coming|next|upcoming)\\s+)?(?<wd>mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?(?:'s|’s)?(?![a-z])(?!,?\\s*(?:the\\s+)?\\(?\\d{1,2}(?:st|nd|rd|th)?\\b|,?\\s*" + MON.replace("(", "(?:") + ")|in\\s+(?<n>\\d+|a|one|two|three|four|five)\\s+(?<unit>days?|weeks?)|within\\s+(?<wn>\\d+)\\s+(?<wunit>hours?|days?)|end of (?:this|the) week)", "gi");
  const NUMW = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5 };
  const TIME_AFTER_RE = /^[^.\n]{0,25}?(?:\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|hrs|hours|noon)\b|\b([01]\d|2[0-3])([0-5]\d)\s*(?:hrs|hours)\b|\b(midnight|noon|eod|end of (?:the )?day)\b)/i;
  const TIME_BEFORE_RE = /(?:\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|hrs|hours)|\b([01]\d|2[0-3])([0-5]\d)\s*(?:hrs|hours)|\b(midnight|noon|eod))\b[^.\n]{0,20}$/i;
  function parseTime(t) {
    if (!t) return null;
    if (t[6]) return /noon/i.test(t[6]) ? [12, 0] : [23, 59];
    if (t[4]) return [+t[4], +t[5]];
    if (!(t[2] || t[3])) return null;
    let hh = +t[1], mm = t[2] ? +t[2] : 0;
    const ap = (t[3] || "").toLowerCase();
    if (ap.startsWith("p") && hh < 12) hh += 12;
    if (ap.startsWith("a") && hh === 12) hh = 0;
    if (ap === "noon") { hh = 12; mm = 0; }
    return hh > 23 || mm > 59 ? null : [hh, mm];
  }
  const START_RE = /\b(from|starts?|starting|begins?|beginning|opens?|opening|released?|commenc\w*|available|posted|uploaded|published|sent|held on \w+ and)\b[^.]{0,30}$/i;
  const DUE_RE = /\b(due|deadline|submit\w*|submission|last date|closes?|closing|before|till|until|by|latest|no later than|on or before|eod|extended)\b/i;
  const QUIZ_RE = /\b(quiz\w*|exams?|examination|(?<!unit |test |a\/b )tests?(?![- ]?(?:cases?|bench\w*|sets?|data|inputs?|run|suite|files?)\b)|class tests?|ct\s?-?\d|mid[- ]?sems?|end[- ]?sems?|mid[- ]?terms?|viva|vivas|finals|lab exams?|practical exams?)\b/i;
  const WORK_RE = /\b(assignments?|homeworks?|home work|hw\s*-?\d|lab\s*(?:report|submission|assignment|write-?up|journal)s?|projects?|reports?|tutorial sheets?|problem (?:sets?|sheets?)|psets?|programming assignments?|pa\s?-?\d|mini-?projects?|presentations?|term papers?|essays?|deliverables?|checkpoints?|milestones?|write-?ups?|code submissions?)\b/i;
  // the date belongs to something around the exam, not the exam itself (a crib session, the paper review...)
  const NOT_ASSESS_RE = /\b(cribs?|cribbing|review|doubts?|doubt-clearing|discussion|revision|help session|solutions?|answer (?:sheets?|scripts?|key)|feedback|(?<!\d\s?)marks|grades?|graded|results?|re-?evaluation|seating|invigilat\w*|cancel+ed|no (?:quiz\w*|exams?|class(?:es)?|lectures?|labs?|tutorials?)|discuss\w*|practice|mock|sample paper)\b/i;
  const ACTIVITY_RE = /\b(labs?|class(?:es)?|lectures?|tutorials?|sessions?|meetings?|office hours?|talk|seminar)\b/i;
  const EVENT_WORDS = /\b(workshop|session|crib|lab|talk|seminar|event|orientation|webinar|competition|hackathon|meet|meeting|lecture|class|defen[cs]e|interview|registration|fest|screening|tryouts?)s?\b/i;
  const DEADLINE_WORDS = /\b(due|deadline|last date|submit|submission|quiz|exam|test|mid-?sem|end-?sem|viva|assignment|homework|home work|lab|tutorial|presentation|interview|register|registration|apply|application|closes|before|by)\b/i;
  const TYPES = { quiz: "Quizzes & exams", deadline: "Assignment deadlines", event: "Events & talks", other: "Other dates" };
  const TYPE_COLORS = { quiz: "#b07c7c", deadline: "#7c8db5", event: "#8aa37a", other: "#a1a1aa" };

  // "in the lecture slot", "during class hours": where a quiz happens, not a lecture date
  const VENUE_RE = /\b(?:in|during|at)\s+(?:the\s+|your\s+|our\s+|their\s+)?(?:regular\s+|usual\s+|respective\s+|allotted\s+|allocated\s+)?(?:lecture|class|tutorial|lab)\s*(?:slots?|hours?|time(?:ings)?)?\b|\b(?:lecture|class|tutorial)\s+slots?\b/gi;
  // a mail about cribs, results, solutions or "no classes" never announces a quiz by its subject alone
  const subjectNotAssess = (subj) => NOT_ASSESS_RE.test(subj) || /\b(update[sd]?|reminder about (?:marks|grades))\b.*\b(class|lecture)/i.test(subj);

  // What kind of date is this? The clause that leads up to it decides; the subject only helps when the clause says nothing.
  const lastAt = (re, str) => { let i = -1; for (const m of str.matchAll(new RegExp(re.source, "gi"))) i = m.index; return i; };
  function typeOf(before, after, subj, clause = before, rest = after) {
    const near = before.slice(-60);
    if (START_RE.test(near) && !DUE_RE.test(near.slice(-25))) return "start";
    const c = clause.replace(VENUE_RE, " "), r = rest.replace(VENUE_RE, " "), sentence = c + " " + r;
    if (/^[^.]{0,30}\b(cancel+ed|postponed|preponed|rescheduled|shifted|moved|called off|will not be held)\b/i.test(r)) return "other"; // "quiz on 29 Sept is cancelled"
    const ni = lastAt(NOT_ASSESS_RE, c), qi = lastAt(QUIZ_RE, c), ai = lastAt(ACTIVITY_RE, c);
    // "crib session for Quiz 1 will be held on 30 Sep" is the crib. Only "cribs are over, and Quiz 2 will be held on 23 Oct"
    // (a separate part of the sentence, after the crib word) is the quiz again
    const quizAgain = ni >= 0 && qi > ni && /[,;:]|\b(?:and|then|also|but|while|whereas|however)\b/i.test(c.slice(ni, qi))
      && !NOT_ASSESS_RE.test(c.slice(qi)) && /\b(held|conducted|scheduled|will be|is on|on)\b/i.test(c.slice(qi));
    if (ni >= 0 && !quizAgain) return EVENT_WORDS.test(sentence) ? "event" : "other";
    if (qi < 0 && NOT_ASSESS_RE.test(r.slice(0, 40))) return EVENT_WORDS.test(sentence) ? "event" : "other"; // "30 Sep: Quiz 1 crib"
    if (DUE_RE.test(near) && (WORK_RE.test(c + " " + subj) || /\bdue\b|deadline|submi/i.test(near))) return QUIZ_RE.test(near.slice(-30)) && !WORK_RE.test(near) ? "quiz" : "deadline";
    // a quiz word in the clause, with no lecture/lab/class talk between it and the date
    // "Quiz 2 for the Digital Circuits lab will be conducted ... on" is still the quiz; "Quiz 2 syllabus will be covered in the lecture on" is not
    if (qi >= 0 && (!(ai > qi) || /\b(conducted|held|scheduled|will take place|takes place)\b/i.test(c.slice(qi)))) return "quiz";
    // "23 Oct: Quiz 2", "23 Oct (Quiz 2)"
    if (qi < 0 && ai < 0 && QUIZ_RE.test(r.slice(0, 25))) return "quiz";
    // the subject is a quiz announcement and this sentence only gives the when: "EE 214 Quiz 2" / "It will be held on Friday"
    if (qi < 0 && ai < 0 && !subjectNotAssess(subj) && QUIZ_RE.test(subj) && !WORK_RE.test(subj) && !EVENT_WORDS.test(sentence) && !ACTIVITY_RE.test(sentence)) return "quiz";
    if (WORK_RE.test(near) || DUE_RE.test(near)) return "deadline";
    if (EVENT_WORDS.test(near + " " + after) || EVENT_WORDS.test(subj)) return "event";
    return "other";
  }
  const LABEL_RE = /\b(quiz|assignment|homework|home work|hw|lab|tutorial|mid[- ]?sem|end[- ]?sem|mid[- ]?term|exam|project|viva|test|class test|problem set|presentation|report)\s*(?:no\.?\s*)?[#-]?\s*(\d{1,2})?\b/i;
  function labelOf(before, subj, type) {
    const QUIZW = /^(quiz|mid[- ]?sem|end[- ]?sem|mid[- ]?term|exam|viva|test|class test)$/i;
    const fits = (x) => (type === "quiz") === QUIZW.test(x[1]);
    const all = [...before.slice(-80).matchAll(new RegExp(LABEL_RE.source, "gi"))].filter(fits);
    const sm = subj.match(LABEL_RE);
    const m = all.length ? all[all.length - 1] : sm && fits(sm) ? sm : null;
    if (!m) return "";
    const word = m[1].toLowerCase().replace("home work", "homework").replace(/^hw$/, "homework").replace(/^(mid|end)[- ]?(sem|term)$/, "$1$2");
    const nice = { midsem: "Midsem", endsem: "Endsem", midterm: "Midterm", "problem set": "Problem set", "class test": "Class test" }[word] || word[0].toUpperCase() + word.slice(1);
    return nice + (m[2] ? " " + m[2] : "") + (type === "deadline" && !/due/i.test(nice) ? " due" : "");
  }

  // every date mentioned in a text: [{index, len, y, mo, d, rel}]
  function dateHits(s, refTs) {
    const ref = new Date(refTs), hits = [], taken = [];
    const free = (i, j) => !taken.some(([a, b]) => i < b && j > a);
    for (const { re, d, m, y, y2, num, wd, dayOnly } of DATE_RES) {
      for (const hit of s.matchAll(re)) {
        const i = hit.index, j = i + hit[0].length;
        if (!free(i, j)) continue;
        if (dayOnly) {
          // "the 16th": this month or the next, whichever is not in the past (and falls on the weekday, if one was given)
          const day = +hit[d], w = hit[wd] ? WEEKDAYS.indexOf(hit[wd].slice(0, 3).toLowerCase()) : -1;
          if (day < 1 || day > 31) continue;
          const opts = [0, 1, 2].map((k) => new Date(ref.getFullYear(), ref.getMonth() + k, day))
            .filter((x) => x.getDate() === day && x >= new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1));
          const pick = opts.find((x) => w < 0 || x.getDay() === w);
          if (!pick || (w < 0 && pick.getTime() - refTs > 35 * DAY)) continue;
          hits.push({ index: i, len: j - i, text: hit[0], y: pick.getFullYear(), mo: pick.getMonth(), d: day });
          taken.push([i, j]);
          continue;
        }
        const mon = num ? +hit[m] - 1 : MONTHS.indexOf(hit[m].slice(0, 3).toLowerCase());
        let year = hit[y] ? +hit[y] : y2 && hit[y2] ? +hit[y2] : 0;
        if (year && year < 100) year += 2000;
        for (const di of [].concat(d)) {
          const day = +hit[di];
          if (mon < 0 || mon > 11 || day < 1 || day > 31) continue;
          let yr = year;
          if (!yr) { yr = ref.getFullYear(); if (new Date(yr, mon, day) < new Date(refTs - 60 * DAY)) yr++; }
          if (yr < ref.getFullYear() - 1 || yr > ref.getFullYear() + 1) continue;
          hits.push({ index: i, len: j - i, text: hit[0], y: yr, mo: mon, d: day });
        }
        taken.push([i, j]);
      }
    }
    // "tomorrow", "next Friday", "in 2 days", "within 48 hours"
    for (const hit of s.matchAll(REL_RE)) {
      const i = hit.index, j = i + hit[0].length;
      if (!free(i, j)) continue;
      const before = s.slice(Math.max(0, i - 12), i);
      const wider = s.slice(Math.max(0, i - 40), i);
      if (/\b(every|all|on all|each|last|previous|past)\s+$/i.test(before) || /\b(was|were|had been|went)\b[^.!?\n]{0,25}$/i.test(wider)) continue;
      const day = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate());
      let add = 0;
      const g = hit.groups;
      if (g.word) add = /after/i.test(g.word) ? 2 : /tomorrow/i.test(g.word) ? 1 : 0;
      else if (g.wd) {
        const wd = WEEKDAYS.indexOf(g.wd.slice(0, 3).toLowerCase());
        add = (wd - ref.getDay() + 7) % 7;
        if (add === 0 && !/this/i.test(g.which || "")) add = 7;
      } else if (g.n) add = (NUMW[g.n.toLowerCase()] || +g.n) * (/week/i.test(g.unit) ? 7 : 1);
      else if (g.wn) add = /hour/i.test(g.wunit) ? Math.ceil(+g.wn / 24) : +g.wn;
      else add = (7 - ref.getDay()) % 7; // end of this week: Sunday
      if (add > 21) continue;
      day.setDate(day.getDate() + add);
      hits.push({ index: i, len: j - i, text: hit[0], y: day.getFullYear(), mo: day.getMonth(), d: day.getDate(), rel: true });
      taken.push([i, j]);
    }
    return hits.sort((a, b) => a.index - b.index);
  }

  function findDates(s, refTs, subj = "") {
    const out = [];
    // Moodle forum mails start with "by <name> - Tuesday, 13 October 2026, 4:08 PM": that's when it was posted
    s = s.replace(/\bby [^\n]{2,80}? - (?:mon|tues|wednes|thurs|fri|satur|sun)day, \d{1,2} \w+ \d{4}, \d{1,2}:\d{2} ?[ap]m/gi, " ");
    for (const hit of dateHits(s, refTs)) {
      const end = hit.index + hit.len;
      const before = s.slice(Math.max(0, hit.index - 300), hit.index), after = s.slice(end, end + 60);
      const sStart = Math.max(before.search(/[^.!?;\n]*$/), 0), sEnd = after.search(/[.!?;\n]/);
      const clause = before.slice(sStart), rest = /\.\s*$/.test(hit.text) && /^\s*[A-Z]/.test(after) ? "" : sEnd < 0 ? after : after.slice(0, sEnd);
      const sentence = clause + " " + hit.text + " " + rest;
      // time: right after the date ("23 Oct, 5 PM", "by 2359 hrs", "midnight"), else just before it ("at 5 PM on 23 Oct")
      const tm = parseTime(rest.match(TIME_AFTER_RE)) || parseTime(clause.match(TIME_BEFORE_RE));
      const [hh, mm] = tm || (/tonight|this evening/i.test(hit.text) ? [20, 0] : [23, 59]);
      const hasTime = !!tm;
      const ts = new Date(hit.y, hit.mo, hit.d, hh, mm).getTime();
      if (hasTime && !hit.rel && Math.abs(ts - refTs) < 3 * 3600 * 1000) continue; // a timestamp of the mail itself
      if (ts < refTs - (hit.rel ? 3600 * 1000 : DAY)) continue;
      const type = typeOf(before, after, subj, clause, rest);
      if (hit.rel && type !== "quiz" && type !== "deadline") continue; // "tomorrow" only matters for quizzes and deadlines
      const na = type !== "quiz" && type !== "deadline" && sentence.match(NOT_ASSESS_RE);
      const label = na ? na[1][0].toUpperCase() + na[1].slice(1).toLowerCase() + (/session/i.test(sentence) && !/session/i.test(na[1]) ? " session" : "")
        + ((sentence.match(QUIZ_RE) || [])[1] ? " (" + sentence.match(QUIZ_RE)[1].toLowerCase() + ")" : "") : labelOf(clause, subj, type);
      out.push({ ts, hasTime, type, label, src: (clause + hit.text + rest).replace(/\s+/g, " ").trim().slice(0, 200) });
    }
    return out;
  }

  // a course mail that talks about a quiz or a deadline but gave no date we could read: worth a look
  const SCHEDULE_RE = /\b(will be (?:held|conducted|on|in|during|scheduled|taken)|shall be|is scheduled|scheduled (?:for|on)|to be (?:held|conducted|submitted)|will take place|is on|due|deadline|last date|upcoming|tomorrow|next week|this week)\b/i;
  // Moodle receipts and grading notices talk about assignments but never announce a date
  const NO_CHECK_SUBJ = /submission (?:confirmation|receipt)|submitted|has been graded|grad(?:e|es|ing)\b|feedback|attendance|posted a new|forum digest/i;
  function mentionWithoutDate(body, subj, refTs) {
    if (subjectNotAssess(subj) || NO_CHECK_SUBJ.test(subj) || dateHits(subj, refTs).length) return "";
    const sentences = (subj + "\n" + body).split(/(?<=[.!?])\s+|\n+/);
    return sentences.find((t) => t.length > 8 && t.length < 300 && !NOT_ASSESS_RE.test(t) && SCHEDULE_RE.test(t) && !/\b(was|were|had been)\b/i.test(t)
      && (QUIZ_RE.test(t) || (WORK_RE.test(t) && DUE_RE.test(t))) && !dateHits(t, refTs).length) || "";
  }

  // bump DATES_VERSION whenever the date rules change, so every mail is read again with the new rules
  const DATES_VERSION = "bs-dates-v8";
  let deadlineCache = ls.get(DATES_VERSION, {}); // "mbox:uid" -> dates found in the body
  try { ["bs-deadlines-v1:", "bs-dates-v2:", "bs-dates-v3:", "bs-dates-v4:", "bs-dates-v5:", "bs-dates-v6:", "bs-dates-v7:"].forEach((k) => localStorage.removeItem(k + USER)); } catch {}
  let hiddenEvents = new Set(ls.get("bs-hidden-events", []));
  let manualEvents = ls.get("bs-manual-events", []); // [{id, ts, hasTime, type, title, course}]
  const cleanSubject = (s) => s.replace(/^\s*(?:(?:re|fwd?|fw)\s*:\s*)*/i, "").replace(/^\[[^\]]+\]\s*/, "")
    .replace(/\b([A-Z]{2,3})\s?(\d{3}[A-Z]?)-\d{4}-\d-[A-Z0-9]+\s*:?\s*/, "").trim();

  // every date found in the last ~4 months of mail, one per mail+day, newest info wins
  let allEventsCache = [], checkCache = [];
  function allEvents() {
    if (!eventsDirty) return allEventsCache;
    const since = Date.now() - 120 * DAY, out = [];
    checkCache = [];
    for (const m of flat) {
      if (m.ts < since) break;
      if (m.sent) continue;
      const chk = (deadlineCache[m.mbox + ":" + m.uid] || []).find((d) => d.type === "check");
      if (chk && m.ts > Date.now() - 45 * DAY && (m.course || (/moodle/i.test(m.email + " " + m.from) && !m.detected)))
        checkCache.push({ id: "chk:" + m.mbox + ":" + m.uid, m, course: m.course, title: cleanSubject(m.subj) || m.subj, detail: chk.label });
      if (/^\s*(re|fwd?|fw)\s*:/i.test(m.subj) && m.cat === "people") continue;
      const key = m.mbox + ":" + m.uid;
      const found = findDates(m.subj, m.ts, m.subj).concat(deadlineCache[key] || []);
      const perDay = new Map();
      const moodle = /moodle/i.test(m.email + " " + m.from), isRe = /^\s*(re|fwd?|fw)\s*:/i.test(m.subj);
      for (let d of found) {
        if (d.type === "start" || d.ts < m.ts - DAY) continue; // only dates after the mail was sent, no start dates
        // quizzes and deadlines must belong to one of your courses (or be a Moodle reminder with no code);
        // a Ph.D. defence, seminar or contest that mentions a "test" or "deadline" is not your quiz
        if ((d.type === "quiz" || d.type === "deadline") && (isRe || !(m.course || (moodle && !m.detected))))
          d = { ...d, type: m.detected && !m.course ? "skip" : COMP_RE.test(m.subj) || EVENT_WORDS.test(m.subj) ? "event" : "other", label: "" };
        if (d.type === "skip") continue;
        const day = new Date(d.ts).toDateString();
        const prev = perDay.get(day);
        const rank = { quiz: 0, deadline: 1, event: 2, other: 3 };
        if (!prev || rank[d.type] < rank[prev.type] || (d.hasTime && !prev.hasTime)) perDay.set(day, d);
      }
      for (const d of perDay.values()) {
        const title = d.label || cleanSubject(m.subj) || m.subj;
        out.push({ id: key + ":" + new Date(d.ts).toDateString(), ts: d.ts, hasTime: d.hasTime, type: d.type, title,
          detail: cleanSubject(m.subj), src: d.src, label: d.label, course: m.course, m });
      }
    }
    // one date per numbered quiz or assignment of a course: "EE 214 Quiz 2" announced, reminded and moved
    // across several mails ends up on the date the newest mail gives (a crib or results mail no longer counts)
    const newest = new Map();
    for (const e of out) if (e.course && (e.type === "quiz" || e.type === "deadline") && /\d|sem|term/i.test(e.label || "")) {
      const k = e.course + "|" + e.label.toLowerCase(), prev = newest.get(k);
      if (!prev || e.m.ts > prev) newest.set(k, e.m.ts);
    }
    for (let i = out.length - 1; i >= 0; i--) {
      const e = out[i], t = e.course && e.label && newest.get(e.course + "|" + e.label.toLowerCase());
      if (t && (e.type === "quiz" || e.type === "deadline") && e.m.ts < t) out.splice(i, 1);
    }
    for (const e of manualEvents) out.push({ ...e, manual: true, detail: e.title });
    // the same thing announced in several mails: keep the newest announcement
    const uniq = new Map();
    for (const e of out) {
      const k = (e.course || "") + "|" + norm(e.title).slice(0, 30) + "|" + new Date(e.ts).toDateString();
      const prev = uniq.get(k);
      if (!prev || (e.m && prev.m && e.m.ts > prev.m.ts)) uniq.set(k, e);
    }
    allEventsCache = [...uniq.values()].sort((a, b) => a.ts - b.ts);
    eventsDirty = false;
    return allEventsCache;
  }
  // the ones you chose to see
  function events() {
    const mine = myCourseSet(), c = settings.cal;
    return allEvents().filter((e) => !hiddenEvents.has(e.id) && (e.manual || (c[e.type]
      && !(e.m && mutedTags.has(e.m.tag))
      && !(c.myOnly && mine && e.m && e.m.detected && !mine.has(e.m.detected)))));
  }
  // course mails about a quiz or deadline where no date could be read, newest first, minus the ones you dismissed
  const checks = () => { allEvents(); return checkCache.filter((c) => !hiddenEvents.has(c.id)); };
  const upcoming = (days = 45) => { const now = Date.now(); return events().filter((e) => e.ts > now - 6 * 3600 * 1000 && e.ts < now + days * DAY); };
  function hideEvent(id) { hiddenEvents.add(id); ls.set("bs-hidden-events", [...hiddenEvents]); eventsDirty = true; update(); }
  function addManual(ev) { manualEvents.push(ev); ls.set("bs-manual-events", manualEvents); eventsDirty = true; update(); }
  function removeManual(id) { manualEvents = manualEvents.filter((e) => e.id !== id); ls.set("bs-manual-events", manualEvents); eventsDirty = true; update(); }

  let scanning = false;
  async function scanDeadlines() {
    if (scanning) return;
    scanning = true;
    try {
      const now = Date.now();
      // your course mails first (they hold the quiz and deadline dates), going back 60 days; then other recent mail
      const fresh = (m) => !m.sent && !(m.mbox + ":" + m.uid in deadlineCache) && !mutedTags.has(m.tag);
      const courseMail = (m) => m.course || (/moodle/i.test(m.email + " " + m.from) && !m.detected);
      const todo = flat.filter((m) => m.ts > now - 60 * DAY && courseMail(m) && fresh(m)).slice(0, 200)
        .concat(flat.filter((m) => m.ts > now - 30 * DAY && !courseMail(m) && fresh(m)
          && (m.cat !== "people" || DEADLINE_WORDS.test(m.subj) || EVENT_WORDS.test(m.subj))).slice(0, 80));
      for (let i = 0; i < todo.length; i += 3) {
        await Promise.all(todo.slice(i, i + 3).map(async (m) => {
          try {
            const body = bodyText(await rawSource(m, 300_000));
            const found = findDates(body, m.ts, m.subj).filter((d) => d.ts > m.ts - DAY && d.type !== "start");
            if (courseMail(m) && !found.some((d) => d.type === "quiz" || d.type === "deadline")) {
              const t = mentionWithoutDate(body, m.subj, m.ts);
              if (t) found.push({ ts: 0, type: "check", label: t.trim().slice(0, 220) });
            }
            deadlineCache[m.mbox + ":" + m.uid] = found;
          } catch (e) { deadlineCache[m.mbox + ":" + m.uid] = []; }
        }));
        if (i % 15 === 0) { eventsDirty = true; update(); }
        await sleep(150);
      }
      const cut = now - 120 * DAY;
      for (const k of Object.keys(deadlineCache)) { const m = byKey.get(k); if (!m || m.ts < cut) delete deadlineCache[k]; }
      ls.set(DATES_VERSION, deadlineCache);
      eventsDirty = true;
      update();
    } finally { scanning = false; }
  }
  // a Google Calendar "add event" page with the details filled in; you press Save there
  function gcalUrl(e) {
    const f = (ts) => new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const day = (ts) => { const d = new Date(ts); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0"); };
    const dates = e.hasTime ? f(e.ts - 3600 * 1000) + "/" + f(e.ts) : day(e.ts) + "/" + day(e.ts + DAY);
    return "https://calendar.google.com/calendar/render?" + new URLSearchParams({ action: "TEMPLATE", text: (e.course ? e.course + ": " : "") + e.title, dates,
      details: (e.detail && e.detail !== e.title ? e.detail + "\n" : "") + (e.m ? "From " + e.m.from + " (IITB webmail)" : "") });
  }
  function icsFor(list) {
    const f = (ts) => new Date(ts).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//webmail-plus//EN"];
    for (const e of [].concat(list)) {
      const start = e.hasTime ? e.ts - 3600 * 1000 : e.ts;
      lines.push("BEGIN:VEVENT", "UID:" + e.id.replace(/[^\w.-]/g, "_") + "@webmail-plus", "DTSTAMP:" + f(Date.now()),
        "DTSTART:" + f(start), "DTEND:" + f(e.hasTime ? e.ts : e.ts + 60000),
        "SUMMARY:" + ((e.course ? e.course + ": " : "") + e.title).replace(/[,;\n]/g, " "),
        "DESCRIPTION:" + (e.detail || "").replace(/[,;\n]/g, " ") + (e.m ? " (from " + e.m.from.replace(/[,;]/g, " ") + ")" : ""),
        "BEGIN:VALARM", "TRIGGER:-PT12H", "ACTION:DISPLAY", "DESCRIPTION:Reminder", "END:VALARM", "END:VEVENT");
    }
    lines.push("END:VCALENDAR");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\r\n")], { type: "text/calendar" }));
    a.download = ([].concat(list).length > 1 ? "iitb-deadlines" : ([].concat(list)[0].title.slice(0, 40).replace(/[^\w ]+/g, "") || "event")) + ".ics";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  // ---------- query: words + filters ----------
  function parseQuery(q) {
    const f = { terms: [], from: [], subject: [], course: [], folder: "", unread: false, flagged: false, att: false, after: 0, before: 0 };
    for (const tok of q.match(/\S+:"[^"]*"|"[^"]*"|\S+/g) || []) {
      const m = tok.match(/^(\w+):(.+)$/);
      const v = m ? m[2].replace(/^"|"$/g, "") : tok.replace(/^"|"$/g, "");
      const k = m ? m[1].toLowerCase() : "";
      if (k === "from") f.from.push(norm(v));
      else if (k === "subject") f.subject.push(norm(v));
      else if (k === "course") f.course.push(norm(v));
      else if (k === "in" || k === "folder") f.folder = v.toLowerCase();
      else if (k === "is" && /^unread|new$/i.test(v)) f.unread = true;
      else if (k === "is" && /^(flagged|starred|star)$/i.test(v)) f.flagged = true;
      else if (k === "has" && /^att/i.test(v)) f.att = true;
      else if ((k === "after" || k === "since") && !isNaN(Date.parse(v))) f.after = Date.parse(v);
      else if (k === "before" && !isNaN(Date.parse(v))) f.before = Date.parse(v);
      else if (k === "newer" || k === "older") {
        const d = v.match(/^(\d+)([dwmy])$/i);
        if (d) { const ms = +d[1] * { d: 1, w: 7, m: 30, y: 365 }[d[2].toLowerCase()] * DAY; if (k === "newer") f.after = Date.now() - ms; else f.before = Date.now() - ms; }
      } else if (norm(v)) f.terms.push(norm(v));
    }
    return f;
  }
  function matches(m, f) {
    if (f.unread && m.seen) return false;
    if (f.flagged && !m.flagged) return false;
    if (f.att && !m.att) return false;
    if (f.after && m.ts < f.after) return false;
    if (f.before && m.ts >= f.before) return false;
    if (f.folder && !m.mbox.toLowerCase().includes(f.folder)) return false;
    if (f.from.length && !f.from.every((t) => norm(m.from + m.email).includes(t))) return false;
    if (f.subject.length && !f.subject.every((t) => norm(m.subj).includes(t))) return false;
    if (f.course.length && !f.course.every((t) => norm(m.course).includes(t))) return false;
    return f.terms.every((t) => m.hay.includes(t));
  }

  async function searchBodies(q) {
    const words = q.replace(/\b\w+:("[^"]*"|\S+)/g, "").trim();
    if (!words) return [];
    const out = [], skip = EXCLUDED();
    const lists = await Promise.all(variants(words).slice(0, 3).map((v) => rcGet({
      _action: "search", _q: v, _headers: "subject,from,body", _filter: "ALL", _scope: "all", _mbox: rcmail.env.mailbox || "INBOX",
    }).then(parseRows).catch(() => [])));
    for (const r of lists.flat()) {
      const i = r.uid.indexOf("-");
      const mbox = r.flags.mbox || (i > 0 ? atobSafe(r.uid.slice(i + 1)) : rcmail.env.mailbox);
      const uid = i > 0 ? r.uid.slice(0, i) : r.uid;
      if (skip.has(mbox)) continue;
      const known = byKey.get(mbox + ":" + uid);
      if (known) { out.push({ ...known, body: true }); continue; }
      const [subj, from, ts, seen, att, email] = rowFrom(r);
      const sent = isSentBox(mbox);
      const m = { mbox, uid, subj, from, ts, seen, att, email, course: sent ? "" : courseOf(subj, from), tag: sent ? "" : listTag(subj), body: true, sent };
      m.cat = sent ? "sent" : categoryOf(m);
      out.push(m);
    }
    return out;
  }


  // ---------- plain-English search ("the mail about changing the DS 203 project groups") ----------
  // A sentence rarely matches word for word, so it is scored loosely: each meaningful word (or a close
  // relative: group/team, changed/revised) that appears in the subject or sender adds to a mail's score.
  // With on-device AI, pressing Enter then lets the model pick the best match from the top few.
  const STOP = new Set(("a an the of to for in on at by from with about regarding re mail mails email emails message messages msg that which who whom "
    + "where when what whats is was were be been being it its this those these there my me i we our us you your sent send got get find show search "
    + "look looking any some one did do does said says told asked had has have will would should can could please pls thing stuff all").split(" "));
  const stem = (w) => (w.length > 4 ? w.replace(/(?:ings?|ied|ies|ed|es|s)$/, "") : w);
  const RELATED = { group: ["team"], team: ["group"], chang: ["revis", "updat", "modif", "shift", "swap", "reschedul", "moved"], revis: ["chang", "updat"],
    updat: ["chang", "revis"], deadline: ["due", "extend", "extension", "lastdate"], due: ["deadline"], extension: ["extend", "deadline"], extend: ["extension", "deadline"],
    exam: ["quiz", "midsem", "endsem", "test"], quiz: ["exam", "test"], test: ["quiz", "exam"], midsem: ["exam"], endsem: ["exam"],
    cancel: ["postpon", "reschedul", "noclass"], postpon: ["cancel", "reschedul"], mark: ["grade", "result", "score"], grade: ["mark", "result"],
    result: ["mark", "grade"], score: ["mark"], assignment: ["homework", "hw"], homework: ["assignment", "hw"], lab: ["practical"],
    talk: ["seminar", "lecture", "webinar"], seminar: ["talk", "webinar"], hackathon: ["competition", "challenge"], competition: ["hackathon", "contest", "challenge"],
    fee: ["payment", "pay"], form: ["regist", "googleform"], regist: ["form", "signup"], slide: ["lecture", "notes"], note: ["slide"], venue: ["room", "hall"],
    room: ["venue", "hall"], class: ["lecture"], lecture: ["class"] };
  // "cancelled" -> cancel, "grades" -> grade: find the entry a word starts with
  function related(t) {
    for (const k in RELATED) if (t.startsWith(k) || (t.length >= 4 && k.startsWith(t))) return [k, ...RELATED[k]];
    return [];
  }
  const naturalQuery = (q) => !!q && !/\b\w+:\S/.test(q) && (q.match(/\S+/g) || []).length >= 4;
  function looseTerms(q) {
    const words = q.replace(/\b([A-Za-z]{2,3})[\s-]?(\d{3}[A-Za-z]?)\b/g, "$1$2").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    return [...new Set(words.filter((w) => !STOP.has(w) && (w.length > 2 || /\d/.test(w))).map(stem))];
  }
  // how well each word of the query is matched in a piece of text (normalised with norm())
  function termHits(hay, terms) {
    return terms.map((t) => {
      const w = /\d/.test(t) ? 2 : 1; // course codes and numbers ("quiz 2") say the most
      if (hay.includes(t)) return w;
      const r = related(t);
      return r.length && hay.includes(r[0]) ? w : r.slice(1).some((x) => hay.includes(x)) ? 0.7 * w : 0;
    });
  }
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const looseScore = (m, terms) => sum(termHits(m.hay, terms));

  // ---------- on-device AI (Chrome's built-in Gemini Nano) ----------
  // Runs on the laptop through Chrome's Prompt API: no API key, no server, the mail never leaves the browser.
  // Every AI part is an extra. Where Chrome has no model (other browsers, older Chrome, laptops it can't run on)
  // nothing changes, and turning "On-device AI" off in the sidebar hides it all.
  const LM_OPTS = { expectedInputs: [{ type: "text", languages: ["en"] }], expectedOutputs: [{ type: "text", languages: ["en"] }] };
  const ai = { state: "", lmP: null, progress: 0 };
  const aiWanted = () => settings.ai !== false;
  const aiReady = () => aiWanted() && ai.state === "available";
  async function aiCheck() {
    try { ai.state = typeof LanguageModel === "undefined" ? "none" : await LanguageModel.availability(LM_OPTS); } catch { ai.state = "none"; }
    if (ai.state === "unavailable") ai.state = "none";
    return ai.state;
  }
  // the first use downloads the model (once, a few GB); Chrome only starts that from a click
  async function aiDownload() {
    ai.state = "downloading"; ai.progress = 0; renderSide();
    try {
      const lm = await LanguageModel.create({ ...LM_OPTS, monitor(mon) { mon.addEventListener("downloadprogress", (e) => { ai.progress = e.loaded; renderSide(); }); } });
      ai.lmP = Promise.resolve(lm);
      ai.state = "available";
    } catch (e) { console.warn("[webmail+] AI model download failed", e); await aiCheck(); }
    update();
  }
  // one request at a time: the model is slow on most laptops, and a second request would only wait anyway
  const aiQueue = [];
  let aiBusy = false;
  function aiRun(fn, signal) {
    return new Promise((resolve, reject) => { aiQueue.push({ fn, resolve, reject, signal }); aiPump(); });
  }
  async function aiPump() {
    if (aiBusy || !aiQueue.length) return;
    const job = aiQueue.shift();
    aiBusy = true;
    try {
      if (job.signal && job.signal.aborted) throw new DOMException("Stopped", "AbortError");
      job.resolve(await job.fn());
    } catch (e) { job.reject(e); }
    finally { aiBusy = false; aiPump(); }
  }
  const baseLM = () => (ai.lmP ||= LanguageModel.create(LM_OPTS).catch((e) => { ai.lmP = null; throw e; }));
  // each question gets a fresh copy of the session, so earlier mails never leak into the answer
  function aiAsk(prompt, { schema, signal, onText } = {}) {
    return aiRun(async () => {
      let s;
      try { s = await (await baseLM()).clone({ signal }); } catch (e) { if (e.name === "AbortError") throw e; ai.lmP = null; s = await LanguageModel.create({ ...LM_OPTS, signal }); }
      try {
        const opts = { signal, ...(schema && { responseConstraint: schema }) };
        let out = "";
        if (onText) for await (const chunk of s.promptStreaming(prompt, opts)) { out += chunk; onText(out); }
        else out = await s.prompt(prompt, opts);
        return schema ? JSON.parse(out) : out.trim();
      } finally { try { s.destroy(); } catch {} }
    }, signal);
  }
  const todayLine = () => "Today is " + new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" }) + ".";
  // the readable part of a mail: no quoted earlier mails, no long signatures
  function mailText(s) {
    s = String(s || "").replace(/\r/g, "");
    // Moodle forum copies: keep the post, drop the "Course -> Forums -> ..." header and the footer
    const mo = s.match(/->[^\n]*\n[\s\S]{0,400}?\n-{12,}\n([\s\S]*?)\n-{12,}\n[^\n]*This is a copy of a message/);
    if (mo) s = mo[1];
    return s.split("\n").filter((l) => !/^\s*(?:This is a copy of a message posted|Change your (?:forum|notification)|See this post in context|https?:\/\/\S+\s*$)/i.test(l)).join("\n")
      .replace(/\n(?:On .{5,200}wrote:|-{2,} ?Original Message ?-{2,}|From: .+\nSent: )[\s\S]*$/i, "")
      .split("\n").filter((l) => !/^\s*>/.test(l)).join("\n")
      .replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  }

  // TL;DR: one line on top of long mails, cached per mail
  const tldrCache = ls.get("bs-ai-tldr", {});
  function saveTldr(key, t) {
    tldrCache[key] = t;
    const keys = Object.keys(tldrCache);
    if (keys.length > 400) keys.slice(0, keys.length - 400).forEach((k) => delete tldrCache[k]);
    ls.set("bs-ai-tldr", tldrCache);
  }
  const cleanLine = (s) => String(s).replace(/^\s*(?:tl;?dr|summary)\s*[:\-–]\s*/i, "").replace(/^["“]|["”]$/g, "").replace(/\s+/g, " ").trim();
  function tldr(body, subj, from, opts) {
    return aiAsk(`Write a TL;DR of this email for a busy IIT Bombay student. One plain sentence, at most 20 words. `
      + `If the student has to do something, lead with what and by when; otherwise give the main news. Use only facts from the email. No preamble.\n\n`
      + `From: ${from}\nSubject: ${subj}\n\n${body.slice(0, 2500)}`, opts).then(cleanLine);
  }

  // reply drafts in the student's voice; you always see and edit them before anything is sent
  const REPLY_INTENTS = { thanks: "Thank them and confirm you got it", extension: "Politely ask for a short extension of the deadline in this email",
    attend: "Confirm that you will be there / will do it", doubt: "Ask one short clarifying question about what is unclear in this email", decline: "Politely say you can't make it" };
  function draftReply(body, subj, from, intent, opts) {
    return aiAsk(`Write a short email reply from an IIT Bombay student.\nWhat the reply should say: ${intent}\n\n`
      + `Rules: 2 to 5 sentences, plain text, polite and natural, not stiff. Start with a greeting that fits the sender (for a professor "Dear Prof. <surname>,", `
      + `for a TA or friend "Hi <first name>,"). No subject line. Do not invent facts, dates or names. End with "Regards," on the last line and nothing after it.\n\n`
      + `The email you are replying to (from ${from}, subject "${subj}"):\n${body.slice(0, 1800)}`, opts);
  }

  // a course mail that talks about a quiz or deadline but gives no date the calendar could read
  async function aiFindDate(m) {
    const body = mailText(bodyText(await rawSource(m, 300_000))).slice(0, 2500);
    const sent = new Date(m.ts).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const r = await aiAsk(`This email was sent to a student on ${sent}. It mentions a quiz, exam or deadline. Find the date it happens or is due.\n`
      + `Answer in JSON: found (false if the email gives no date), date as YYYY-MM-DD (work out words like "next Friday" from the sent date), `
      + `time as HH:MM in 24-hour format or "" if none, what: 2 to 5 words such as "Quiz 2" or "Assignment 3 due".\n\nSubject: ${m.subj}\n\n${body}`,
    { schema: { type: "object", properties: { found: { type: "boolean" }, date: { type: "string" }, time: { type: "string" }, what: { type: "string" } }, required: ["found", "date", "time", "what"] } });
    const d = r.found && String(r.date).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!d) return null;
    const ts = new Date(+d[1], d[2] - 1, +d[3], 12).getTime();
    if (ts < m.ts - DAY || ts > m.ts + 150 * DAY) return null; // a date the model got badly wrong
    return { ts, time: /^\d{2}:\d{2}$/.test(r.time) ? r.time : "", what: cleanLine(r.what).slice(0, 60) };
  }

  // ---------- styles for Webmail+ parts (the webmail-wide look is in theme.css) ----------
  const style = document.createElement("style");
  style.textContent = `
  :root{--bs-font:"Inter",-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,sans-serif;
    --bs-page:#fff;--bs-soft:#f7f7f8;--bs-fg:#18181b;--bs-mut:#71717a;--bs-line:#ececef;--bs-hov:#f4f4f5;--bs-sel:#eef0fd;
    --bs-acc:#4f46e5;--bs-mark:#fef3c7;--bs-chip:#f4f4f5;--bs-warn:#b45309;--bs-shadow:0 8px 24px rgba(0,0,0,.10)}
  html.dark-mode{--bs-page:#18181b;--bs-soft:#141416;--bs-fg:#e4e4e7;--bs-mut:#a1a1aa;--bs-line:#27272a;--bs-hov:#232326;--bs-sel:#25263a;
    --bs-acc:#a5b4fc;--bs-mark:#4a3b12;--bs-chip:#27272a;--bs-warn:#fbbf24;--bs-shadow:0 8px 24px rgba(0,0,0,.4)}
  .bs-card{background:var(--bs-page);border:1px solid var(--bs-line);border-radius:10px;box-shadow:var(--bs-shadow)}
  #bs-panel,#bs-cal,#bs-modal>div,#bs-side,#bs-help>div,#bs-pop{font-family:var(--bs-font);color:var(--bs-fg);-webkit-font-smoothing:antialiased}
  #bs-panel{position:fixed;z-index:9999;display:flex;flex-direction:column;background:var(--bs-page);font-size:14px;line-height:1.45;border-right:1px solid var(--bs-line)}
  #bs-panel[hidden],#bs-help[hidden],#bs-cal[hidden],#bs-modal[hidden]{display:none}
  #bs-panel .bs-h{padding:16px 20px 12px;border-bottom:1px solid var(--bs-line)}
  #bs-panel .bs-h1{display:flex;align-items:center;gap:10px}
  #bs-panel .bs-h1 b{font-size:17px;font-weight:600;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .bs-x{border:0;background:none;color:var(--bs-mut);width:28px;height:28px;border-radius:6px;font-size:18px;line-height:1;cursor:pointer;flex:none}
  .bs-x:hover{color:var(--bs-fg);background:var(--bs-hov)}
  #bs-panel .bs-meta{color:var(--bs-mut);font-size:12.5px;margin-top:2px}
  #bs-panel a,#bs-side a,#bs-cal a,#bs-modal a{color:var(--bs-acc);cursor:pointer;text-decoration:none}
  .bs-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
  .bs-chipbtn{border:1px solid var(--bs-line);background:var(--bs-page);color:var(--bs-mut);border-radius:6px;padding:3px 10px;font:500 12.5px var(--bs-font);cursor:pointer}
  .bs-chipbtn.on{background:var(--bs-fg);border-color:var(--bs-fg);color:var(--bs-page)}
  .bs-chipbtn:hover:not(.on){color:var(--bs-fg);background:var(--bs-hov)}
  .bs-btn{border:1px solid var(--bs-acc);border-radius:7px;padding:6px 12px;font:500 13px var(--bs-font);cursor:pointer;background:var(--bs-acc);color:#fff}
  html.dark-mode .bs-btn:not(.ghost){color:#18181b}
  .bs-btn.ghost{background:var(--bs-page);border-color:var(--bs-line);color:var(--bs-fg)}
  .bs-btn.ghost:hover{background:var(--bs-hov)}
  #bs-panel .bs-bar{height:2px;background:var(--bs-line);margin-top:10px;overflow:hidden}
  #bs-panel .bs-bar i{display:block;height:100%;background:var(--bs-acc);transition:width .3s}
  #bs-panel .bs-list{overflow:auto;flex:1}
  #bs-panel .bs-group{padding:14px 20px 6px;font-size:11.5px;font-weight:600;color:var(--bs-mut);text-transform:uppercase;letter-spacing:.05em}
  #bs-panel .bs-r{display:flex;gap:12px;padding:10px 20px;cursor:pointer;align-items:flex-start;border-bottom:1px solid var(--bs-line)}
  #bs-panel .bs-r:hover{background:var(--bs-hov)}
  #bs-panel .bs-r.sel{background:var(--bs-sel)}
  .bs-av{flex:none;width:32px;height:32px;border-radius:50%;display:grid;place-items:center;background:var(--bs-chip);color:var(--bs-mut);font-weight:600;font-size:13px;margin-top:1px}
  #bs-panel .bs-c{flex:1;min-width:0}
  #bs-panel .bs-t{display:flex;gap:8px;font-size:12.5px;color:var(--bs-mut)}
  #bs-panel .bs-t span:first-child{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #bs-panel .bs-tags{display:flex;gap:8px;margin-top:3px}#bs-panel .bs-tags:empty{display:none}
  #bs-panel .bs-s{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:1px}
  #bs-panel .bs-u .bs-s,#bs-panel .bs-u .bs-t span:first-child{font-weight:600;color:var(--bs-fg)}
  #bs-panel .bs-u .bs-s::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--bs-acc);margin:0 7px 2px 0}
  .bs-chip{display:inline-block;font-size:11px;font-weight:500;padding:0 6px;border-radius:4px;background:var(--bs-chip);color:var(--bs-mut);margin-left:6px;vertical-align:1px}
  .bs-cchip{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:500;color:var(--bs-mut);vertical-align:1px}
  .bs-cchip::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--c)}
  #bs-panel mark{background:var(--bs-mark);color:inherit;border-radius:2px;padding:0 1px}
  .bs-empty{padding:32px 16px;color:var(--bs-mut);text-align:center}
  #bs-panel .bs-foot{padding:10px 20px;color:var(--bs-mut);font-size:12.5px;border-top:1px solid var(--bs-line);display:flex;gap:14px;flex-wrap:wrap}
  #bs-panel .bs-files{margin:6px 0 0;padding:0;list-style:none;font-size:13px}#bs-panel .bs-files li{padding:2px 0}
  #bs-panel .bs-act{font-size:12.5px;margin-top:4px;display:flex;gap:12px}
  .bs-ev{display:flex;gap:12px;align-items:center;padding:8px 10px;margin:2px 0;border-radius:8px;cursor:pointer}
  #bs-panel .bs-ev{margin:0 10px}
  .bs-ev:hover{background:var(--bs-hov)}
  .bs-ev .w{flex:none;text-align:center;width:34px;border-right:2px solid var(--c,var(--bs-line));padding-right:10px}
  .bs-ev .w b{display:block;font-size:16px;font-weight:600;line-height:1.1}.bs-ev .w span{font-size:10.5px;color:var(--bs-mut);text-transform:uppercase}
  .bs-ev .t{flex:1;min-width:0}.bs-ev .t div{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .bs-ev .t b{font-weight:500}
  .bs-ev .t .s{font-size:12px;color:var(--bs-mut)}
  .bs-ev .soon{color:var(--bs-warn)}
  /* sidebar */
  #bs-side{margin:6px 8px 18px;font-size:13.5px;line-height:1.4}
  #bs-side h4{margin:18px 10px 4px;font:600 11px var(--bs-font);color:var(--bs-mut);text-transform:uppercase;letter-spacing:.06em;display:flex;align-items:center;gap:6px}
  #bs-side h4 span{flex:1;cursor:pointer}
  #bs-side h4 a{font-weight:500;text-transform:none;letter-spacing:0;font-size:12px}
  #bs-side .bs-i{display:flex;align-items:center;gap:10px;padding:6px 10px;border-radius:8px;cursor:pointer;white-space:nowrap;margin:1px 0}
  #bs-side .bs-i:hover{background:var(--bs-hov)}
  #bs-side .bs-i.on{background:var(--bs-hov);font-weight:600}
  #bs-side .bs-i .ic{width:16px;height:16px;flex:none;fill:none;stroke:var(--bs-mut);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
  #bs-side .bs-i.on .ic{stroke:var(--bs-acc)}
  #bs-side .bs-i .n{flex:1;overflow:hidden;text-overflow:ellipsis}
  #bs-side .bs-i .c{font-size:12px;color:var(--bs-mut);font-variant-numeric:tabular-nums}
  #bs-side .bs-i .c.u{color:var(--bs-acc);font-weight:600}
  #bs-side .bs-cdot{width:7px;height:7px;border-radius:50%;flex:none;margin:0 4.5px}
  #bs-side .bs-more{padding:4px 10px;font-size:12.5px;color:var(--bs-mut)}
  #bs-side .bs-ev{padding:6px 10px}
  #bs-side label{cursor:pointer;display:flex;gap:6px;align-items:center}
  /* calendar */
  #bs-cal{position:fixed;z-index:9998;display:flex;flex-direction:column;background:var(--bs-page);font-size:14px}
  #bs-cal .bs-ch{display:flex;align-items:center;gap:10px;padding:16px 24px 10px;flex-wrap:wrap}
  #bs-cal .bs-ch h2{margin:0;font:600 20px var(--bs-font);min-width:180px}
  #bs-cal .nav{display:flex;gap:4px}
  #bs-cal .nav button{border:1px solid var(--bs-line);background:var(--bs-page);color:var(--bs-fg);border-radius:7px;height:30px;min-width:30px;padding:0 10px;cursor:pointer;font:500 13px var(--bs-font)}
  #bs-cal .nav button:hover{background:var(--bs-hov)}
  #bs-cal .sp{flex:1}
  #bs-cal .filters{padding:0 24px 14px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}
  #bs-cal .body{flex:1;display:flex;gap:20px;padding:0 24px 20px;min-height:0}
  #bs-cal .month{flex:1;display:grid;grid-template-columns:repeat(7,1fr);grid-auto-rows:1fr;border-top:1px solid var(--bs-line);border-left:1px solid var(--bs-line);min-width:0}
  #bs-cal .dow{font:600 11px var(--bs-font);color:var(--bs-mut);text-transform:uppercase;letter-spacing:.05em;padding:8px;border-right:1px solid var(--bs-line);border-bottom:1px solid var(--bs-line)}
  #bs-cal .day{border-right:1px solid var(--bs-line);border-bottom:1px solid var(--bs-line);padding:6px;min-height:0;overflow:hidden;cursor:pointer;display:flex;flex-direction:column;gap:2px}
  #bs-cal .day:hover{background:var(--bs-soft)}
  #bs-cal .day.out .num{opacity:.4}
  #bs-cal .day .num{font:500 12.5px var(--bs-font);color:var(--bs-mut);margin-bottom:2px}
  #bs-cal .day.today .num b{background:var(--bs-acc);color:#fff;border-radius:999px;padding:1px 7px}
  html.dark-mode #bs-cal .day.today .num b{color:#18181b}
  #bs-cal .pill{font:500 11.5px/1.4 var(--bs-font);padding:1px 6px;border-radius:4px;color:var(--bs-fg);background:var(--bs-chip);border-left:3px solid var(--c);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}
  #bs-cal .pill:hover{background:var(--bs-line)}
  #bs-cal .pill.past{opacity:.5}
  #bs-cal .more{font-size:11px;color:var(--bs-mut);padding-left:4px}
  #bs-cal .side{width:280px;flex:none;overflow:auto}
  #bs-cal .side h3{margin:2px 10px 6px;font:600 11px var(--bs-font);color:var(--bs-mut);text-transform:uppercase;letter-spacing:.05em}
  #bs-pop .m.q{font-style:italic;border-left:2px solid var(--bs-line);padding-left:8px;margin:6px 0}
  #bs-cal .bs-chk{padding:9px 10px;margin:4px 0;border:1px dashed var(--bs-line);border-radius:8px;font-size:13px}
  #bs-cal .bs-chk .t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#bs-cal .bs-chk .t b{font-weight:500}
  #bs-cal .bs-chk .s{color:var(--bs-mut);font-size:12px;margin-top:3px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  #bs-cal .bs-chk .a{display:flex;gap:12px;margin-top:5px;font-size:12px}
  #bs-pop{position:fixed;z-index:10001;width:290px;padding:14px 16px}
  #bs-pop h5{margin:6px 0 4px;font:600 15px var(--bs-font)}
  #bs-pop .m{color:var(--bs-mut);font-size:12.5px;margin:2px 0}
  #bs-pop .a{display:flex;gap:6px;margin-top:12px;flex-wrap:wrap}
  /* modal */
  #bs-modal,#bs-help{position:fixed;inset:0;z-index:10002;background:rgba(0,0,0,.35);display:grid;place-items:center}
  #bs-modal>div,#bs-help>div{background:var(--bs-page);border:1px solid var(--bs-line);border-radius:12px;padding:20px 22px;width:min(500px,92vw);max-height:84vh;overflow:auto;box-shadow:var(--bs-shadow);font-size:14px;line-height:1.5}
  #bs-modal h3,#bs-help h3{margin:0 0 4px;font:600 17px var(--bs-font)}
  #bs-modal .sub{color:var(--bs-mut);font-size:13px;margin-bottom:14px}
  #bs-modal .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:6px}
  #bs-modal .opt{display:flex;gap:8px;align-items:center;padding:7px 10px;border:1px solid var(--bs-line);border-radius:8px;cursor:pointer}
  #bs-modal .opt input{accent-color:var(--bs-acc)}
  #bs-modal .opt small{color:var(--bs-mut);margin-left:auto}
  #bs-modal input[type=text],#bs-modal input[type=date],#bs-modal input[type=time],#bs-modal select{font:14px var(--bs-font);padding:6px 10px;border:1px solid var(--bs-line);border-radius:7px;background:var(--bs-page);color:var(--bs-fg)}
  #bs-modal .row{display:flex;gap:8px;margin-top:10px;align-items:center;flex-wrap:wrap}
  #bs-modal .end{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
  #bs-help kbd{display:inline-block;min-width:18px;text-align:center;border:1px solid var(--bs-line);border-bottom-width:2px;border-radius:4px;padding:0 5px;font:12px ui-monospace,monospace;margin-right:2px}
  #bs-help code{background:var(--bs-chip);padding:0 5px;border-radius:4px}
  #messagelist tr.bs-muted-row{display:none}`;
  document.head.appendChild(style);
  document.documentElement.classList.toggle("bs-theme", !!settings.theme);
  try { localStorage.setItem("bs-theme", settings.theme ? "1" : "0"); } catch {}

  const avatar = (name) => {
    const n = name.replace(/\(.*?\)|<.*?>|"/g, "").trim() || "?";
    return `<span class="bs-av">${esc(n[0].toUpperCase())}</span>`;
  };
  const courseChip = (c) => c ? `<span class="bs-cchip" style="--c:${colorOf(c)}">${esc(c)}</span>` : "";
  function highlighter(terms) {
    terms = terms.filter(Boolean);
    if (!terms.length) return esc;
    const re = new RegExp("(" + terms.map((t) => [...t].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^\\p{L}\\p{N}]*")).join("|") + ")", "giu");
    return (s) => String(s).split(re).map((part, i) => (i % 2 ? `<mark>${esc(part)}</mark>` : esc(part))).join("");
  }
  const ago = (ts) => { if (!ts) return "never"; const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : Math.round(m / 60) + " h ago"; };
  const evColor = (e) => (e.type === "quiz" || e.type === "deadline") && e.course ? colorOf(e.course) : TYPE_COLORS[e.type] || TYPE_COLORS.other;
  function evCard(e, i) {
    const d = new Date(e.ts), soon = e.ts - Date.now() < 2 * DAY;
    return `<div class="bs-ev" data-ev="${i}" style="--c:${evColor(e)}"><div class="w"><b class="${soon ? "soon" : ""}">${d.getDate()}</b><span>${d.toLocaleDateString([], { month: "short" })}</span></div>
      <div class="t"><div><b>${esc(e.title)}</b></div><div class="s">${e.course ? esc(e.course) + " · " : ""}${esc(showWhen(e.ts, e.hasTime))}${e.type === "quiz" ? " · quiz/exam" : ""}</div></div></div>`;
  }

  // ---------- results panel (over the message list) ----------
  // view: { q, cat: all|course|notice|people, unread, att, course, mode: list|attachments, title }
  let panel, view = null, shown = [], sel = -1, bodies = { q: null, rows: null };
  let aiPick = { q: null, state: "", rows: null, ctrl: null }; // what on-device AI picked for a plain-English search
  const searchInput = () => document.querySelector('#mailsearchlist input[name="_q"], input#mailsearchform, input[name="_q"]');
  const listRect = () => (document.querySelector("#layout-list") || document.querySelector("#messagelist-content") || document.body).getBoundingClientRect();
  function placePanel() {
    const r = listRect(), inp = searchInput();
    const top = inp && inp.offsetParent ? inp.getBoundingClientRect().bottom + 8 : r.top + 50;
    Object.assign(panel.style, { left: r.left + "px", top: top + "px", width: r.width + "px", height: Math.max(r.bottom - top, 320) + "px" });
  }
  function openView(v) {
    if (v.mode === "calendar" || v.mode === "upcoming") return openCalendar();
    closeCalendar();
    view = { cat: "all", unread: false, att: false, q: "", mode: "list", ...v };
    sel = -1;
    if (!panel) { panel = document.createElement("div"); panel.id = "bs-panel"; document.body.appendChild(panel); }
    panel.hidden = false;
    placePanel();
    renderPanel();
    renderSide();
  }
  function closePanel() { if (panel) panel.hidden = true; view = null; sel = -1; if (aiPick.ctrl) aiPick.ctrl.abort(); aiPick = { q: null, state: "", rows: null, ctrl: null }; renderSide(); }
  window.addEventListener("resize", () => { if (panel && !panel.hidden) placePanel(); if (cal && !cal.hidden) placeCalendar(); });

  function currentRows() {
    const f = parseQuery(view.q || "");
    if (view.unread) f.unread = true;
    if (view.att) f.att = true;
    if (view.flagged) f.flagged = true;
    const hideMuted = settings.hideMuted && view.cat !== "notice" && !view.q && !view.comp && !view.flagged;
    const inView = (m) => (view.cat === "all" ? view.q || !m.sent : m.cat === view.cat) && (!view.course || m.course === view.course) && (!view.comp || m.comp)
      && !(hideMuted && mutedTags.has(m.tag));
    if (naturalQuery(view.q)) {
      // a sentence: closest mails first, and the ones on-device AI picked (after Enter) above them
      const terms = looseTerms(view.q), need = terms.length >= 3 ? 1.5 : 1, scored = [];
      const g = { ...f, terms: [] };
      const deep = aiPick.q === view.q && aiPick.deep; // after Enter: the words inside the top mails count too
      for (const m of flat) if (inView(m) && matches(m, g)) {
        const k = m.mbox + ":" + m.uid, sc = deep && deep.has(k) ? deep.get(k) : looseScore(m, terms);
        if (sc >= need) scored.push([sc, m]);
      }
      scored.sort((a, b) => b[0] - a[0] || b[1].ts - a[1].ts);
      let rows = scored.map((x) => x[1]), picked = 0;
      if (aiPick.q === view.q && aiPick.rows && aiPick.rows.length) {
        // picks are kept as "mbox:uid": the index may have been re-read since
        const top = aiPick.rows.map((k) => byKey.get(k)).filter((m) => m && inView(m)), set = new Set(top);
        rows = top.concat(rows.filter((m) => !set.has(m)));
        picked = top.length;
      }
      return { rows, f: { ...f, terms }, natural: true, picked };
    }
    let rows = flat.filter((m) => inView(m) && matches(m, f));
    if (view.q && bodies.q === view.q && bodies.rows) {
      const have = new Set(rows.map((m) => m.mbox + ":" + m.uid));
      rows = rows.concat(bodies.rows.filter((m) => !have.has(m.mbox + ":" + m.uid) && (view.cat === "all" ? view.q || !m.sent : m.cat === view.cat)))
        .sort((a, b) => b.ts - a.ts || +b.uid - +a.uid);
    }
    return { rows, f };
  }

  function rowHtml(m, i, hl) {
    return `<div class="bs-r${m.seen ? "" : " bs-u"}${i === sel ? " sel" : ""}" data-i="${i}">${avatar(m.from)}
      <div class="bs-c"><div class="bs-t"><span>${m.sent ? "To: " : ""}${hl(m.from)}</span><span>${showDate(m.ts)}</span></div>
      <div class="bs-s">${hl(m.subj || "(no subject)")}</div>
      <div class="bs-tags">${m.course && !view.course ? courseChip(m.course) : ""}${m.att ? '<span class="bs-chip" style="margin:0">Files</span>' : ""}${m.mbox !== "INBOX" ? `<span class="bs-chip" style="margin:0">${esc(m.mbox)}</span>` : ""}${m.body ? '<span class="bs-chip" style="margin:0">in body</span>' : ""}</div>
      ${view.mode === "attachments" ? `<div class="bs-act"><a data-files="${i}">Show files</a></div><ul class="bs-files" data-fl="${i}"></ul>` : ""}
      ${view.cat === "notice" && m.tag ? `<div class="bs-act"><a data-mute="${esc(m.tag)}">${mutedTags.has(m.tag) ? "Unmute" : "Mute"} [${esc(m.tag)}]</a></div>` : ""}</div></div>`;
  }

  function renderPanel() {
    if (!panel || panel.hidden || !view) return;
    const { rows, f, natural, picked } = currentRows();
    shown = rows;
    const hl = highlighter(f.terms.concat(f.from, f.subject));
    const pct = status.total ? Math.round((100 * status.done) / status.total) : 0;
    const unreadN = rows.filter((m) => !m.seen).length;
    const title = view.title || (view.q ? `${rows.length.toLocaleString()} result${rows.length === 1 ? "" : "s"} for “${esc(view.q)}”` : "Mail");
    const meta = status.building
      ? `Reading your mail for the first time: ${status.done}/${status.total} pages. Results fill in as it goes.`
      : `${rows.length.toLocaleString()} mails${unreadN ? ` · ${unreadN} unread` : ""} · updated ${ago(status.updated)}`;
    const chip = (key, label, on) => `<button class="bs-chipbtn${on ? " on" : ""}" data-chip="${key}">${label}</button>`;
    let list = "";
    if (!rows.length) list = `<div class="bs-empty">${status.building ? "Nothing yet, still reading your mail…" : view.q ? "No mails match. Try fewer words." : "Nothing here."}</div>`;
    else if (view.mode === "attachments" && !view.q) {
      const groups = new Map();
      rows.slice(0, MAX_SHOWN).forEach((m, i) => { const g = m.course || "Other"; if (!groups.has(g)) groups.set(g, []); groups.get(g).push([m, i]); });
      list = [...groups.entries()].sort((a, b) => (a[0] === "Other") - (b[0] === "Other") || a[0].localeCompare(b[0]))
        .map(([g, items]) => `<div class="bs-group">${esc(g)} · ${items.length}</div>` + items.map(([m, i]) => rowHtml(m, i, hl)).join("")).join("");
    } else if (natural) {
      const shownRows = rows.slice(0, MAX_SHOWN);
      list = (picked ? `<div class="bs-group">Best match${picked > 1 ? "es" : ""} · on-device AI</div>` + shownRows.slice(0, picked).map((m, i) => rowHtml(m, i, hl)).join("") : "")
        + (shownRows.length > picked ? `<div class="bs-group">${picked ? "Other close matches" : "Closest matches"}</div>` + shownRows.slice(picked).map((m, i) => rowHtml(m, i + picked, hl)).join("") : "");
    } else list = rows.slice(0, MAX_SHOWN).map((m, i) => rowHtml(m, i, hl)).join("");
    if (rows.length > MAX_SHOWN) list += `<div class="bs-empty">Showing the newest ${MAX_SHOWN}. Add a word or filter to narrow it down.</div>`;
    const courseEv = view.course ? upcoming(60).filter((e) => e.course === view.course) : [];
    const foot = [];
    if (natural) foot.push(aiPick.q === view.q && aiPick.state === "reading" ? "Reading the closest mails…"
      : aiPick.q === view.q && aiPick.state === "read" ? "Ranked by what the closest mails say."
      : aiPick.q === view.q && aiPick.state === "thinking" ? "On-device AI is picking the best match… (can take a little while on some laptops)"
      : aiPick.q === view.q && aiPick.state === "done" ? (picked ? "On-device AI picked the best match. Always glance at the mail." : "On-device AI found no clear match, so these are the closest by wording.")
      : aiPick.q === view.q && aiPick.state === "error" ? "On-device AI couldn't answer this time; these are the closest by wording."
      : aiReady() ? "Press Enter to read these mails and let on-device AI pick the best match." : "Press Enter to also read inside the closest mails.");
    else if (view.q) foot.push(bodies.q === view.q ? (bodies.rows ? "Includes matches inside mail bodies." : "Also checking inside mail bodies…") : "Press Enter to also search inside mail bodies.");
    if (unreadN) foot.push(`<a data-markread>Mark ${unreadN > 1 ? "all " + unreadN : "it"} as read</a>`);
    if (view.q) foot.push('<a data-native title="the webmail\'s own search">Use webmail search</a>');
      panel.innerHTML = `<div class="bs-h"><div class="bs-h1">${view.course ? `<span class="bs-cdot" style="width:9px;height:9px;border-radius:50%;background:${colorOf(view.course)}"></span>` : ""}<b>${title}</b><button class="bs-x" title="Close (Esc)">×</button></div>
      <div class="bs-meta">${meta}</div>
      <div class="bs-chips">${view.course || view.comp || view.flagged ? "" : chip("all", "All", view.cat === "all") + chip("course", "Courses", view.cat === "course") + chip("notice", "Notices", view.cat === "notice") + chip("people", "People", view.cat === "people") + (view.q ? chip("sent", "Sent", view.cat === "sent") : "")}${chip("unread", "Unread", view.unread)}${chip("att", "Files", view.att)}</div>
      ${status.building ? `<div class="bs-bar"><i style="width:${pct}%"></i></div>` : ""}</div>
      <div class="bs-list">${courseEv.length ? `<div class="bs-group">Coming up</div>` + courseEv.map((e) => evCard(e, "c" + allEvents().indexOf(e))).join("") + '<div class="bs-group">All mails</div>' : ""}${list}</div>
      ${foot.length ? `<div class="bs-foot">${foot.join("")}</div>` : ""}`;
    wirePanel();
  }

  // Enter on a sentence: read the top mails themselves (many course mails share one subject, like Moodle's
  // "Course Project Instructions"), re-rank by what they say, then let on-device AI pick the one you mean
  const mailBodies = new Map(); // "mbox:uid" -> readable text, for this page visit
  async function bodyOf(m) {
    const k = m.mbox + ":" + m.uid;
    if (!mailBodies.has(k)) mailBodies.set(k, mailText(bodyText(await rawSource(m, 200_000))).slice(0, 4000));
    return mailBodies.get(k);
  }
  function bestLine(body, terms) {
    const words = terms.filter((t) => !/\d/.test(t)).length ? terms.filter((t) => !/\d/.test(t)) : terms; // a course code is in every line of a course mail
    let best = "", bs = -1;
    for (const line of body.split(/(?<=[.!?])\s+|\n+/)) {
      if (line.length < 12) continue;
      const v = sum(termHits(norm(line), words));
      if (v > bs) { bs = v; best = line; }
    }
    return best.replace(/\s+/g, " ").slice(0, 200);
  }
  async function aiSearch(q) {
    if (aiPick.ctrl) aiPick.ctrl.abort();
    const ctrl = new AbortController();
    aiPick = { q, state: "reading", rows: null, ctrl, deep: null };
    const terms = looseTerms(q);
    const cands = currentRows().rows.slice(0, 30);
    if (!cands.length) { aiPick.state = ""; return renderPanel(); }
    renderPanel();
    const deep = new Map(), texts = new Map();
    for (let i = 0; i < cands.length; i += 4) {
      await Promise.all(cands.slice(i, i + 4).map(async (m) => {
        try {
          const b = await bodyOf(m), inBody = termHits(norm(b), terms), inSubj = termHits(m.hay, terms);
          texts.set(m.mbox + ":" + m.uid, b);
          deep.set(m.mbox + ":" + m.uid, sum(inSubj.map((v, i) => Math.max(v, 0.8 * inBody[i]))));
        } catch { deep.set(m.mbox + ":" + m.uid, looseScore(m, terms)); }
      }));
      if (ctrl.signal.aborted || aiPick.q !== q) return;
    }
    aiPick.deep = deep;
    if (!aiReady()) { aiPick.state = "read"; sel = -1; return renderPanel(); }
    aiPick.state = "thinking";
    renderPanel();
    // the top 8 after reading, one line each: date | sender | subject | the line that matches best
    const top = currentRows().rows.slice(0, 8);
    const day = (ts) => new Date(ts).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
    const lines = top.map((m, i) => `${i + 1}. ${day(m.ts)} | ${m.sent ? "to " : ""}${m.from.replace(/\s*\(via[^)]*\)?/i, "").slice(0, 40)} | ${m.subj.slice(0, 100)}`
      + (texts.has(m.mbox + ":" + m.uid) ? ` | "${bestLine(texts.get(m.mbox + ":" + m.uid), terms)}"` : "")).join("\n");
    try {
      // numbers limited to the list (a small model otherwise answers "10" for a list of 8)
      const nums = top.map((_, i) => i + 1);
      const r = await aiAsk(`${todayLine()} A student is searching their inbox for: "${q}"\n\nMails (number. date | sender | subject | a line from the mail):\n${lines}\n\n`
        + `Which mail is the student looking for? Reply with JSON {"best": <number of the best mail>, "also": [<numbers of other mails that could fit>]}. Use 0 for best if none fits.`,
      { signal: ctrl.signal, schema: { type: "object", properties: { best: { type: "integer", enum: [0, ...nums] }, also: { type: "array", items: { type: "integer", enum: nums }, maxItems: 2 } }, required: ["best", "also"] } });
      if (aiPick.q !== q) return;
      const picks = r.best ? [...new Set([r.best, ...(r.also || [])])].filter((n) => n >= 1 && n <= top.length).map((n) => top[n - 1].mbox + ":" + top[n - 1].uid) : [];
      Object.assign(aiPick, { state: "done", rows: picks, ctrl: null });
    } catch (e) {
      if (aiPick.q !== q || e.name === "AbortError") return;
      console.warn("[webmail+] AI search failed", e);
      Object.assign(aiPick, { state: "error", ctrl: null });
    }
    sel = -1;
    renderPanel();
  }

  function wirePanel() {
    panel.querySelector(".bs-x").onclick = closePanel;
    panel.querySelectorAll("[data-chip]").forEach((b) => (b.onclick = () => {
      const k = b.dataset.chip;
      if (k === "unread") view.unread = !view.unread;
      else if (k === "att") view.att = !view.att;
      else { view.cat = k; view.course = ""; view.title = { all: "", course: "Courses", notice: "Notices", people: "People" }[k] || (view.q ? "" : view.title); }
      sel = -1; renderPanel(); renderSide();
    }));
    const nat = panel.querySelector("[data-native]");
    if (nat) nat.onclick = () => { closePanel(); rcmail.command("search"); };
    const mr = panel.querySelector("[data-markread]");
    if (mr) mr.onclick = () => markRead(shown.filter((m) => !m.seen));
    panel.querySelectorAll("[data-ev]").forEach((el) => (el.onclick = (ev) => showPop(allEvents()[+el.dataset.ev.slice(1)], el)));
    panel.querySelectorAll(".bs-r[data-i]").forEach((el) => (el.onclick = (ev) => {
      const mute = ev.target.closest("[data-mute]");
      if (mute) { ev.stopPropagation(); return setMuted(mute.dataset.mute, !mutedTags.has(mute.dataset.mute)); }
      const files = ev.target.closest("[data-files]");
      if (files) { ev.stopPropagation(); return showFiles(+files.dataset.files, files); }
      if (ev.target.closest(".bs-files")) return;
      pick(+el.dataset.i);
    }));
  }

  // ---------- calendar ----------
  let cal, calMonth = (() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); })();
  function placeCalendar() {
    const r = listRect();
    Object.assign(cal.style, { left: r.left + "px", top: r.top + "px", width: window.innerWidth - r.left + "px", height: Math.max(window.innerHeight - r.top, 400) + "px" });
  }
  function openCalendar() {
    if (panel) panel.hidden = true;
    view = { mode: "calendar" };
    if (!cal) { cal = document.createElement("div"); cal.id = "bs-cal"; document.body.appendChild(cal); }
    cal.hidden = false;
    placeCalendar();
    renderCalendar();
    renderSide();
  }
  function closeCalendar() { if (cal) cal.hidden = true; closePop(); if (view && view.mode === "calendar") view = null; }
  function renderCalendar() {
    if (!cal || cal.hidden) return;
    const evs = events(), c = settings.cal, mine = myCourseSet();
    const first = new Date(calMonth), startDow = (first.getDay() + 6) % 7; // weeks start on Monday
    const gridStart = new Date(first); gridStart.setDate(1 - startDow);
    const weeks = Math.ceil((startDow + new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()) / 7);
    const byDay = new Map();
    evs.forEach((e) => { const k = new Date(e.ts).toDateString(); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(e); });
    const today = new Date().toDateString(), now = Date.now();
    let cells = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => `<div class="dow">${d}</div>`).join("");
    for (let i = 0; i < weeks * 7; i++) {
      const d = new Date(gridStart); d.setDate(gridStart.getDate() + i);
      const list = (byDay.get(d.toDateString()) || []).sort((a, b) => a.ts - b.ts);
      cells += `<div class="day${d.getMonth() !== first.getMonth() ? " out" : ""}${d.toDateString() === today ? " today" : ""}" data-day="${d.getTime()}">
        <div class="num"><b>${d.getDate()}</b></div>
        ${list.slice(0, 3).map((e) => `<div class="pill${e.ts < now ? " past" : ""}" style="--c:${evColor(e)}" data-eid="${esc(e.id)}" title="${esc((e.course ? e.course + " · " : "") + e.title + " · " + showWhen(e.ts, e.hasTime))}">${esc((e.course ? e.course.replace(" ", "") + " " : "") + e.title)}</div>`).join("")}
        ${list.length > 3 ? `<div class="more">+${list.length - 3} more</div>` : ""}</div>`;
    }
    const chk = checks();
    const next = evs.filter((e) => e.ts > now - 6 * 3600 * 1000 && e.ts < now + 14 * DAY);
    const tchip = (k) => `<button class="bs-chipbtn${c[k] ? " on" : ""}" data-type="${k}">${TYPES[k]}</button>`;
    cal.innerHTML = `<div class="bs-ch"><h2>${first.toLocaleDateString([], { month: "long", year: "numeric" })}</h2>
        <div class="nav"><button data-nav="-1" title="Previous month">‹</button><button data-nav="0">Today</button><button data-nav="1" title="Next month">›</button></div>
        <div class="sp"></div><button class="bs-btn ghost" data-export title="Download the coming deadlines for Google / Apple Calendar">Export .ics</button>
        <button class="bs-btn" data-add>+ Add</button><button class="bs-x" title="Close (Esc)">×</button></div>
      <div class="filters">${Object.keys(TYPES).map(tchip).join("")}
        ${mine ? `<button class="bs-chipbtn${c.myOnly ? " on" : ""}" data-myonly>My courses only</button>` : ""}
        ${hiddenEvents.size ? `<a data-unhide style="font-size:12.5px;margin-left:6px">Show ${hiddenEvents.size} hidden</a>` : ""}
        ${scanning ? '<span class="bs-chip">reading recent mails for dates…</span>' : ""}</div>
      <div class="body"><div class="month" style="grid-template-rows:auto repeat(${weeks},1fr)">${cells}</div>
        <div class="side"><h3>Next 2 weeks</h3>${next.length ? next.map((e) => evCard(e, "c" + allEvents().indexOf(e))).join("") : '<div class="bs-empty">Nothing coming up with these filters.</div>'}
        ${chk.length ? `<h3 style="margin-top:18px">Check these · ${chk.length}</h3><div class="bs-more" style="font-size:12px;color:var(--bs-mut);margin:-2px 0 6px">Course mails about a quiz or deadline where no date could be read.</div>`
          + chk.slice(0, 12).map((c, i) => `<div class="bs-chk" data-chk="${i}"><div class="t">${courseChip(c.course)} <b>${esc(c.title)}</b></div>
            <div class="s">${esc(c.detail)}</div><div class="a"><a data-open>Open</a>${aiReady() ? '<a data-aidate title="On-device AI reads the mail and suggests the date; you confirm it">Find date</a>' : ""}<a data-add>Add date</a><a data-dismiss>Dismiss</a></div></div>`).join("") : ""}
        <div class="bs-more" style="font-size:12px;color:var(--bs-mut);margin-top:8px">Dates are read from your course and notice mails (start dates are left out). Always check the mail itself.</div></div></div>`;
    cal.querySelector(".bs-x").onclick = closeCalendar;
    cal.querySelectorAll("[data-nav]").forEach((b) => (b.onclick = () => {
      const n = +b.dataset.nav;
      calMonth = n ? new Date(calMonth.getFullYear(), calMonth.getMonth() + n, 1) : (() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); })();
      renderCalendar();
    }));
    cal.querySelectorAll("[data-type]").forEach((b) => (b.onclick = () => { c[b.dataset.type] = !c[b.dataset.type]; saveSettings(); update(); }));
    const mo = cal.querySelector("[data-myonly]"); if (mo) mo.onclick = () => { c.myOnly = !c.myOnly; saveSettings(); update(); };
    const uh = cal.querySelector("[data-unhide]"); if (uh) uh.onclick = () => { hiddenEvents.clear(); ls.set("bs-hidden-events", []); update(); };
    cal.querySelector("[data-export]").onclick = () => { const list = events().filter((e) => e.ts > Date.now() - DAY); if (list.length) icsFor(list); };
    cal.querySelector("[data-add]").onclick = () => addEventModal(Date.now());
    cal.querySelectorAll("[data-eid]").forEach((p) => (p.onclick = (ev) => { ev.stopPropagation(); showPop(allEvents().find((e) => e.id === p.dataset.eid), p); }));
    cal.querySelectorAll("[data-ev]").forEach((el) => (el.onclick = () => showPop(allEvents()[+el.dataset.ev.slice(1)], el)));
    cal.querySelectorAll("[data-chk]").forEach((el) => {
      const c = chk[+el.dataset.chk];
      el.querySelector("[data-open]").onclick = () => { closeCalendar(); openMail(c.m); };
      el.querySelector("[data-add]").onclick = () => addEventModal(Date.now(), { title: c.title, course: c.course, type: QUIZ_RE.test(c.title + " " + c.detail) ? "quiz" : "deadline", dismiss: c.id });
      el.querySelector("[data-dismiss]").onclick = () => hideEvent(c.id);
      const fd = el.querySelector("[data-aidate]");
      if (fd) fd.onclick = async () => {
        if (fd.dataset.busy) return;
        fd.dataset.busy = 1; fd.textContent = "Reading the mail…";
        try {
          const r = await aiFindDate(c.m);
          if (!r) { fd.textContent = "No date in it"; return; }
          fd.textContent = "Find date"; delete fd.dataset.busy;
          addEventModal(r.ts, { title: (r.what && !/^(quiz|exam|deadline|assignment)$/i.test(r.what) ? r.what : c.title), course: c.course, time: r.time,
            type: QUIZ_RE.test(r.what + " " + c.title + " " + c.detail) ? "quiz" : "deadline", dismiss: c.id, note: "Date suggested by on-device AI from the mail. Check it before adding." });
        } catch (e) { console.warn("[webmail+] find date failed", e); fd.textContent = "Couldn't read it"; }
      };
    });
    cal.querySelectorAll(".day").forEach((d) => (d.onclick = () => addEventModal(+d.dataset.day)));
  }

  let pop;
  function closePop() { if (pop) { pop.remove(); pop = null; } }
  function showPop(e, anchor) {
    closePop();
    if (!e) return;
    pop = document.createElement("div");
    pop.id = "bs-pop"; pop.className = "bs-card";
    pop.innerHTML = `<div style="display:flex;gap:8px;align-items:center;margin-bottom:6px">${courseChip(e.course)}<span class="bs-chip" style="margin:0">${esc(TYPES[e.type] || "Date")}</span></div>
      <h5>${esc(e.title)}</h5><div class="m">${esc(showWhen(e.ts, e.hasTime))}</div>
      ${e.detail && e.detail !== e.title ? `<div class="m">${esc(e.detail)}</div>` : ""}${e.src ? `<div class="m q">“${esc(e.src)}”</div>` : ""}${e.m ? `<div class="m">From ${esc(e.m.from)}</div>` : ""}
      <div class="a">${e.m ? '<button class="bs-btn" data-open>Open mail</button>' : ""}<button class="bs-btn ghost" data-gcal title="Opens Google Calendar with this filled in">Google Calendar</button><button class="bs-btn ghost" data-ics title="Download for Apple Calendar or Outlook">.ics</button>
      <button class="bs-btn ghost" data-hide>${e.manual ? "Delete" : "Hide"}</button></div>`;
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    const left = Math.min(r.left, window.innerWidth - 316), top = r.bottom + 6 + 220 > window.innerHeight ? Math.max(8, r.top - 226) : r.bottom + 6;
    Object.assign(pop.style, { left: Math.max(8, left) + "px", top: top + "px" });
    const o = pop.querySelector("[data-open]");
    if (o) o.onclick = () => { closePop(); closeCalendar(); openMail(e.m); };
    pop.querySelector("[data-ics]").onclick = () => icsFor(e);
    pop.querySelector("[data-gcal]").onclick = () => window.open(gcalUrl(e), "_blank", "noopener");
    pop.querySelector("[data-hide]").onclick = () => { closePop(); e.manual ? removeManual(e.id) : hideEvent(e.id); };
    setTimeout(() => document.addEventListener("mousedown", function off(ev) { if (pop && !pop.contains(ev.target)) { closePop(); document.removeEventListener("mousedown", off); } }), 0);
  }

  // ---------- modals: add an event, pick your courses ----------
  let modal;
  function showModal(html, wire) {
    if (!modal) { modal = document.createElement("div"); modal.id = "bs-modal"; document.body.appendChild(modal); modal.onclick = (e) => { if (e.target === modal) modal.hidden = true; }; }
    modal.innerHTML = `<div>${html}</div>`;
    modal.hidden = false;
    wire(modal);
  }
  function addEventModal(ts, preset = {}) {
    const d = new Date(ts), iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const courses = settings.myCourses || [...detectedCourses.keys()].sort();
    showModal(`<h3>Add to calendar</h3><div class="sub">${esc(preset.note || "Your own entry; only you see it.")}</div>
      <input type="text" data-f="title" placeholder="e.g. EE 229 Assignment 2 due" value="${esc(preset.title || "")}" style="width:100%;box-sizing:border-box">
      <div class="row"><input type="date" data-f="date" value="${iso}"><input type="time" data-f="time" value="${esc(preset.time || "")}">
        <select data-f="type">${Object.keys(TYPES).map((k) => `<option value="${k}"${k === (preset.type || "deadline") ? " selected" : ""}>${TYPES[k]}</option>`).join("")}</select>
        <select data-f="course"><option value="">No course</option>${courses.map((c) => `<option${c === preset.course ? " selected" : ""}>${esc(c)}</option>`).join("")}</select></div>
      <div class="end"><button class="bs-btn ghost" data-cancel>Cancel</button><button class="bs-btn" data-save>Add</button></div>`, (m) => {
      const f = (k) => m.querySelector(`[data-f="${k}"]`);
      f("title").focus();
      m.querySelector("[data-cancel]").onclick = () => (m.hidden = true);
      m.querySelector("[data-save]").onclick = () => {
        const title = f("title").value.trim(), [y, mo, da] = f("date").value.split("-").map(Number);
        if (!title || !y) return f("title").focus();
        const [hh, mm] = (f("time").value || "23:59").split(":").map(Number);
        if (preset.dismiss) hideEvent(preset.dismiss);
        addManual({ id: "manual:" + Date.now(), ts: new Date(y, mo - 1, da, hh, mm).getTime(), hasTime: !!f("time").value, type: f("type").value, title, course: f("course").value });
        m.hidden = true;
      };
    });
  }
  function coursesModal() {
    const mine = myCourseSet();
    const recent = Date.now() - 150 * DAY;
    const all = [...detectedCourses.entries()].filter(([, v]) => v.last > recent).sort((a, b) => b[1].last - a[1].last);
    const chosen = new Set(mine || all.map(([c]) => c));
    (settings.myCourses || []).forEach((c) => { if (!detectedCourses.has(c)) all.push([c, { n: 0, last: 0 }]); });
    const opts = () => all.map(([c, v]) => `<label class="opt${chosen.has(c) ? " on" : ""}"><input type="checkbox" data-c="${esc(c)}" ${chosen.has(c) ? "checked" : ""}>
      <span class="bs-cdot" style="width:10px;height:10px;border-radius:4px;background:${colorOf(c)}"></span><b>${esc(c)}</b><small>${v.n || ""}</small></label>`).join("");
    showModal(`<h3>My courses</h3><div class="sub">Tick the courses you're taking this semester. Only these show in the sidebar, the Courses view and the calendar. Untick wrong guesses too.</div>
      <div class="grid" data-grid>${opts()}</div>
      <div class="row"><input type="text" data-new placeholder="Add a course, e.g. MA 109" style="flex:1"><button class="bs-btn ghost" data-addc>Add</button></div>
      <div class="end"><button class="bs-btn ghost" data-reset title="Go back to showing every course found">Show all found</button><button class="bs-btn" data-save>Save</button></div>`, (m) => {
      const wireOpts = () => m.querySelectorAll("[data-c]").forEach((cb) => (cb.onchange = () => { cb.checked ? chosen.add(cb.dataset.c) : chosen.delete(cb.dataset.c); cb.closest(".opt").classList.toggle("on", cb.checked); }));
      wireOpts();
      const add = () => {
        const c = courseCode(m.querySelector("[data-new]").value);
        if (!c) return;
        if (!all.some(([x]) => x === c)) all.unshift([c, detectedCourses.get(c) || { n: 0, last: 0 }]);
        chosen.add(c);
        m.querySelector("[data-grid]").innerHTML = opts(); wireOpts();
        m.querySelector("[data-new]").value = "";
      };
      m.querySelector("[data-addc]").onclick = add;
      m.querySelector("[data-new]").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); add(); } };
      m.querySelector("[data-reset]").onclick = () => { settings.myCourses = null; saveSettings(); rebuildFlat(); m.hidden = true; update(); };
      m.querySelector("[data-save]").onclick = () => { settings.myCourses = [...chosen].sort(); saveSettings(); rebuildFlat(); m.hidden = true; update(); };
    });
  }

  // ---------- sidebar ----------
  const ICONS = {
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    brief: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18"/>',
    trophy: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/>',
    inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    clip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
    flag: '<path d="M4 22V4a1 1 0 0 1 1-1h12l-2 4 2 4H5"/>',
    cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  };
  let side, sideOpen = ls.get("bs-side-open", { courses: true, upcoming: true, lists: false });
  function ensureSide() {
    if (side && document.body.contains(side)) return side;
    const anchor = document.querySelector("#mailboxlist");
    if (!anchor) return null;
    side = document.createElement("div");
    side.id = "bs-side";
    anchor.parentElement.appendChild(side);
    return side;
  }
  function renderSide() {
    if (!ensureSide()) return;
    const recent = Date.now() - 150 * DAY;
    const mine = myCourseSet();
    const courseList = mine ? [...mine].sort().map((c) => [c, detectedCourses.get(c) || { n: 0, u: 0 }])
      : [...detectedCourses.entries()].filter(([, c]) => c.n >= 2 && c.last > recent).sort((a, b) => a[0].localeCompare(b[0]));
    const count = (pred) => flat.reduce((n, m) => n + (pred(m) ? 1 : 0), 0);
    const unread = (cat) => count((m) => !m.seen && !m.sent && (!cat || m.cat === cat) && !(settings.hideMuted && cat !== "notice" && mutedTags.has(m.tag)));
    const isOn = (k, course) => !!view && ((k === "calendar" && view.mode === "calendar") || (k === "attachments" && view.mode === "attachments")
      || (k === "comp" && view.comp) || (k === "flagged" && view.flagged) || (k === "unread" && view.unread && !view.q && view.cat === "all")
      || (course ? view.course === course : view.mode === "list" && !view.q && !view.course && !view.unread && !view.comp && !view.flagged && view.cat === k));
    const item = (key, icon, bg, label, n, u, course = "") => `<div class="bs-i${isOn(key, course) ? " on" : ""}" data-v="${key}" ${course ? `data-course="${esc(course)}"` : ""}>
      ${icon ? `<svg class="ic" viewBox="0 0 24 24">${ICONS[icon]}</svg>` : bg ? `<span class="bs-cdot" style="background:${bg}"></span>` : ""}<span class="n">${esc(label)}</span>${u ? `<span class="c u">${u}</span>` : n ? `<span class="c">${n}</span>` : ""}</div>`;
    const soon = upcoming(21);
    const tags = new Map();
    for (const m of flat) if (m.tag && m.cat === "notice" && m.ts > recent) tags.set(m.tag, (tags.get(m.tag) || 0) + 1);
    const tagList = [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    side.innerHTML = `
      <h4><span>Smart views</span><a data-help title="Shortcuts and search tips">?</a></h4>
      ${item("flagged", "flag", null, "Flagged", count((m) => m.flagged && !m.sent), 0)}
      ${item("course", "book", null, "Courses", 0, unread("course"))}
      ${item("notice", "bell", null, "Notices", 0, unread("notice"))}
      ${item("people", "user", null, "People", 0, unread("people"))}
      ${item("comp", "trophy", null, "Competitions", 0, count((m) => m.comp && !m.seen))}
      ${item("unread", "inbox", null, "All unread", 0, unread())}
      ${item("attachments", "clip", null, "Files", 0, 0)}
      ${item("calendar", "cal", null, "Calendar", soon.length, 0)}
      <h4><span data-toggle="courses">${sideOpen.courses ? "▾" : "▸"} My courses</span><a data-editcourses title="Choose your courses">Edit</a></h4>
      ${sideOpen.courses ? (courseList.length ? courseList.map(([c, v]) => item("courseX", "", colorOf(c), c, v.n, v.u, c)).join("")
        : `<div class="bs-more">${status.building ? "Reading your mail…" : "No courses yet. <a data-editcourses>Add yours</a>"}</div>`) : ""}
      ${sideOpen.courses && !mine && courseList.length ? '<div class="bs-more">Auto-detected. <a data-editcourses>Pick yours</a></div>' : ""}
      <h4><span data-toggle="upcoming">${sideOpen.upcoming ? "▾" : "▸"} Coming up</span></h4>
      ${sideOpen.upcoming ? (soon.length ? soon.slice(0, 5).map((e) => evCard(e, "c" + allEvents().indexOf(e))).join("") + (soon.length > 5 ? `<div class="bs-more"><a data-v="calendar">See all ${soon.length}</a></div>` : "")
        : `<div class="bs-more">${status.building || scanning ? "Looking for dates…" : "Nothing due in the next 3 weeks"}</div>`) : ""}
      ${sideOpen.upcoming && checks().length ? `<div class="bs-more"><a data-v="calendar">${checks().length} course mail${checks().length > 1 ? "s" : ""} to check for dates</a></div>` : ""}
      <h4><span data-toggle="lists">${sideOpen.lists ? "▾" : "▸"} Mailing lists</span></h4>
      ${sideOpen.lists ? tagList.map(([t, n]) => `<div class="bs-i" data-tag="${esc(t)}" title="Click to ${mutedTags.has(t) ? "unmute" : "mute"}">
        <span class="n" style="${mutedTags.has(t) ? "opacity:.5;text-decoration:line-through" : ""}">${esc(t)}</span><span class="c">${n}</span></div>`).join("")
        + `<div class="bs-more"><label><input type="checkbox" data-set="hideMuted" ${settings.hideMuted ? "checked" : ""}> Hide muted lists from Inbox</label></div>` : ""}
      <div class="bs-more" style="margin-top:12px"><label><input type="checkbox" data-set="theme" ${settings.theme ? "checked" : ""}> Webmail+ look</label></div>
      ${ai.state && ai.state !== "none" ? `<div class="bs-more"><label title="TL;DR on long mails, plain-English search, reply drafts. Runs on this laptop with Chrome's built-in model; nothing is sent anywhere."><input type="checkbox" data-set="ai" ${aiWanted() ? "checked" : ""}> On-device AI</label>
        ${!aiWanted() ? "" : ai.state === "downloading" ? `<div style="margin:2px 0 0 22px">Downloading the model${ai.progress ? " · " + Math.round(ai.progress * 100) + "%" : "…"}</div>`
          : ai.state === "downloadable" ? `<div style="margin:2px 0 0 22px"><a data-aidl>Download the model</a> (one time)</div>` : ""}</div>` : ""}`;
    side.querySelectorAll("[data-v]").forEach((el) => (el.onclick = () => {
      const v = el.dataset.v;
      if (v === "calendar") openCalendar();
      else if (v === "attachments") openView({ mode: "attachments", att: true, title: "Files" });
      else if (v === "unread") openView({ unread: true, title: "All unread" });
      else if (v === "comp") openView({ comp: true, title: "Competitions" });
      else if (v === "flagged") openView({ flagged: true, title: "Flagged" });
      else if (v === "courseX") openView({ cat: "course", course: el.dataset.course, title: el.dataset.course });
      else openView({ cat: v, title: { course: "Courses", notice: "Notices", people: "People" }[v] });
    }));
    side.querySelectorAll("[data-ev]").forEach((el) => (el.onclick = () => showPop(allEvents()[+el.dataset.ev.slice(1)], el)));
    side.querySelectorAll("[data-toggle]").forEach((el) => (el.onclick = () => { sideOpen[el.dataset.toggle] = !sideOpen[el.dataset.toggle]; ls.set("bs-side-open", sideOpen); renderSide(); }));
    side.querySelectorAll("[data-editcourses]").forEach((el) => (el.onclick = coursesModal));
    side.querySelectorAll("[data-tag]").forEach((el) => (el.onclick = () => setMuted(el.dataset.tag, !mutedTags.has(el.dataset.tag))));
    side.querySelectorAll("[data-set]").forEach((el) => (el.onchange = () => { settings[el.dataset.set] = el.checked; saveSettings(); update(); }));
    const dl = side.querySelector("[data-aidl]");
    if (dl) dl.onclick = () => aiDownload();
    const help = side.querySelector("[data-help]");
    if (help) help.onclick = showHelp;
  }
  // Reply, Forward, Delete in the webmail toolbar only work on the mail the webmail thinks is selected.
  // A mail in the open folder is simply selected in the list; any other one is opened in the preview pane
  // and the webmail is told which mail that is, until you click a row in the list again.
  let pickedUid = null;
  function tellWebmail(m) {
    const rc = window.rcmail;
    if (!rc) return false;
    const list = rc.message_list;
    if (list && !list.__bsHooked) {
      list.__bsHooked = true;
      list.addEventListener?.("select", () => { if (pickedUid != null && rc.env.uid == pickedUid) rc.env.uid = null; pickedUid = null; });
    }
    if (list && m.mbox === rc.env.mailbox && list.rows && list.rows[m.uid]) {
      list.select(m.uid); // the webmail opens the preview itself and enables its buttons
      return true;
    }
    pickedUid = null;
    list?.clear_selection?.();
    rc.env.uid = m.uid;
    rc.env.messages = rc.env.messages || {};
    rc.env.messages[m.uid] = Object.assign(rc.env.messages[m.uid] || {}, { mbox: m.mbox });
    pickedUid = m.uid;
    const cmds = rc.env.message_commands || ["show", "reply", "reply-all", "reply-list", "move", "copy", "delete", "open", "mark",
      "edit", "viewsource", "bounce", "print", "load-attachment", "download-attachment", "download", "forward", "forward-inline", "forward-attachment"];
    rc.enable_command?.(cmds, true);
    if (!rc.env.list_post) rc.enable_command?.("reply-list", false);
    return false;
  }
  function openMail(m) {
    const frame = document.querySelector("#messagecontframe");
    if (frame && frame.offsetParent !== null) {
      try { if (tellWebmail(m)) { m.seen = 1; const row = index.folders[m.mbox]?.rows[m.uid]; if (row) row[3] = 1; return; } } catch (e) {}
    }
    const qs = new URLSearchParams({ _task: "mail", _uid: m.uid, _mbox: m.mbox });
    if (frame && frame.offsetParent !== null) {
      qs.set("_action", "preview"); qs.set("_framed", "1"); frame.src = "./?" + qs;
      document.querySelector("#layout-content")?.classList.remove("hidden"); // small screens
    } else { qs.set("_action", "show"); window.open("./?" + qs, "_blank"); }
    m.seen = 1;
    const row = index.folders[m.mbox]?.rows[m.uid]; if (row) row[3] = 1;
  }
  function pick(i) {
    const m = shown[i];
    if (!m) return;
    sel = i;
    panel.querySelectorAll(".bs-r[data-i]").forEach((el) => el.classList.toggle("sel", +el.dataset.i === i));
    const el = panel.querySelector(`.bs-r[data-i="${i}"]`);
    if (el) { el.classList.remove("bs-u"); el.scrollIntoView?.({ block: "nearest" }); }
    openMail(m);
    renderSide();
  }

  async function showFiles(i, link) {
    const m = shown[i], ul = panel.querySelector(`[data-fl="${i}"]`);
    if (!m || !ul) return;
    link.textContent = "Loading…";
    try {
      const parts = mimeParts(await rawSource(m, 25_000_000)).filter((p) => p.name || (p.attachment && !/^text\//.test(p.ctype)));
      ul.innerHTML = parts.length ? parts.map((p) => {
        const href = "./?" + new URLSearchParams({ _task: "mail", _action: "get", _uid: m.uid, _mbox: m.mbox, _part: p.id, _download: "1" });
        return `<li><a href="${href}" target="_blank">${esc(p.name || "attachment " + p.id)}</a></li>`;
      }).join("") : "<li>No files found in this mail.</li>";
      link.remove();
    } catch (e) { link.textContent = "Couldn't load files"; }
  }

  async function markRead(list) {
    if (!list.length) return;
    if (list.length > 20 && !confirm(`Mark ${list.length} mails as read?`)) return;
    const byBox = new Map();
    for (const m of list) { if (!byBox.has(m.mbox)) byBox.set(m.mbox, []); byBox.get(m.mbox).push(m); }
    try {
      for (const [mbox, ms] of byBox) {
        for (let i = 0; i < ms.length; i += 300) {
          await rcPost("mark", { _uid: ms.slice(i, i + 300).map((m) => m.uid).join(","), _flag: "read", _mbox: mbox });
        }
        ms.forEach((m) => { m.seen = 1; const r = index.folders[mbox]?.rows[m.uid]; if (r) r[3] = 1; });
      }
      saveIndex();
      rcmail.command("checkmail"); // let the webmail refresh its own unread counts
    } catch (e) { alert("Couldn't mark them as read: " + e.message); }
    update();
  }

  // hide muted lists in the webmail's own message list
  function applyMutes() {
    const rows = document.querySelectorAll("#messagelist tbody tr");
    const on = settings.hideMuted && mutedTags.size;
    const box = rcmail.env.mailbox;
    for (const tr of rows) {
      let hide = false;
      if (on && box === "INBOX") {
        const subj = (tr.querySelector("span.subject a") || tr.querySelector("span.subject") || tr.querySelector("td.subject a") || tr).textContent || "";
        hide = mutedTags.has(listTag(subj.trim()));
      }
      tr.classList.toggle("bs-muted-row", hide);
    }
  }
  const listObserver = new MutationObserver(() => applyMutes());
  const watchList = () => { const tb = document.querySelector("#messagelist tbody"); if (tb) listObserver.observe(tb, { childList: true }); applyMutes(); };

  // ---------- on-device AI in the open mail: TL;DR and reply drafts ----------
  const AI_CSS = `#bs-ai{font:14px/1.5 "Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;margin:0 0 16px;padding:10px 14px;border-radius:10px;
      background:#f6f6fb;border:1px solid #e8e8f0;color:#27272a}
    html.dark-mode #bs-ai{background:#1f1f24;border-color:#2e2e35;color:#e4e4e7}
    #bs-ai .k{font-weight:600;color:#4f46e5;margin-right:8px;font-size:12px;letter-spacing:.04em}html.dark-mode #bs-ai .k{color:#a5b4fc}
    #bs-ai .mut{color:#71717a}html.dark-mode #bs-ai .mut{color:#a1a1aa}
    #bs-ai .a{display:flex;gap:16px;flex-wrap:wrap;margin-top:4px;font-size:12.5px}
    #bs-ai a{color:#4f46e5;cursor:pointer;text-decoration:none}html.dark-mode #bs-ai a{color:#a5b4fc}#bs-ai a:hover{text-decoration:underline}
    #bs-ai .chips{display:flex;gap:6px;flex-wrap:wrap;margin:10px 0 8px}
    #bs-ai .chips button,#bs-ai .b{border:1px solid #e4e4e7;background:#fff;color:#3f3f46;border-radius:6px;padding:3px 10px;font:500 12.5px inherit;cursor:pointer}
    html.dark-mode #bs-ai .chips button,html.dark-mode #bs-ai .b{background:#27272a;border-color:#3f3f46;color:#e4e4e7}
    #bs-ai .chips button:hover,#bs-ai .b:hover{border-color:#a1a1aa}
    #bs-ai .b.p{background:#4f46e5;border-color:#4f46e5;color:#fff}html.dark-mode #bs-ai .b.p{background:#a5b4fc;border-color:#a5b4fc;color:#18181b}
    #bs-ai input,#bs-ai textarea{width:100%;box-sizing:border-box;font:13.5px/1.5 inherit;padding:7px 10px;border:1px solid #e4e4e7;border-radius:7px;background:#fff;color:inherit}
    html.dark-mode #bs-ai input,html.dark-mode #bs-ai textarea{background:#18181b;border-color:#3f3f46}
    #bs-ai textarea{min-height:130px;margin-top:8px;resize:vertical}
    #bs-ai .row{display:flex;gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap}`;
  let aiMailCtrl = null, aiMailSeq = 0;
  // replying makes sense to a person, not to a mailing list or a no-reply robot
  const canReply = (from, email, m) => !(m && (m.tag || m.sent)) && !/no-?reply|do-?not-?reply|donotreply|moodle|notification|mailer-daemon/i.test(from + " " + email);
  async function aiDecorate(win, doc) {
    if (aiMailCtrl) { aiMailCtrl.abort(); aiMailCtrl = null; }
    const seq = ++aiMailSeq;
    const env = win && win.rcmail && win.rcmail.env, box = doc && doc.querySelector("#messagebody");
    if (!env || !box || !env.uid || doc.querySelector("#bs-ai") || !aiWanted()) return;
    if (!ai.state) await aiCheck();
    if (ai.state === "none" || seq !== aiMailSeq) return;
    const key = (env.mailbox || "INBOX") + ":" + env.uid, m = byKey.get(key);
    let body = "";
    try { body = m ? await bodyOf(m) : ""; } catch {}
    if (!body) body = mailText(box.innerText);
    if (seq !== aiMailSeq || doc.querySelector("#bs-ai") || !doc.defaultView) return; // another mail opened meanwhile
    const subj = m ? m.subj : (doc.querySelector("h2.subject") || {}).textContent?.replace(/^\s*Subject:\s*/i, "").trim() || "";
    const fromEl = doc.querySelector("#message-header .from a, .header .from a, #message-header .from");
    const from = m ? m.from : (fromEl ? fromEl.textContent.trim() : ""), email = m ? m.email : (fromEl && fromEl.getAttribute("title")) || "";
    const long = body.length >= 700 && !(m && m.sent), reply = canReply(from, email, m) && body.length > 40;
    if (!long && !reply) return;
    if (!doc.getElementById("bs-ai-css")) { const st = doc.createElement("style"); st.id = "bs-ai-css"; st.textContent = AI_CSS; doc.head.appendChild(st); }
    const bar = doc.createElement("div");
    bar.id = "bs-ai";
    box.parentElement.insertBefore(bar, box);
    const ctrl = (aiMailCtrl = new AbortController());
    win.addEventListener("pagehide", () => ctrl.abort(), { once: true });
    const actions = () => (reply ? `<div class="a"><a data-reply>Draft a reply</a></div>` : "");
    const render = (line, more = "") => {
      bar.innerHTML = (line ? `<div><span class="k">TL;DR</span>${line}</div>` : "") + (more || actions());
      const r = bar.querySelector("[data-reply]"); if (r) r.onclick = () => replyBox();
      const dl = bar.querySelector("[data-dl]"); if (dl) dl.onclick = async () => { dl.textContent = "Downloading…"; await aiDownload(); bar.remove(); aiDecorate(win, doc); };
    };
    if (ai.state !== "available") {
      if (!long) return bar.remove();
      return render("", `<div class="mut">A one-line TL;DR can sit here, written on your laptop by Chrome's built-in AI. ${ai.state === "downloading"
        ? "The model is still downloading…" : "<a data-dl>Download the model</a> (one time, a few GB)."}</div>`);
    }
    if (long && tldrCache[key]) render(esc(tldrCache[key]));
    else if (long) {
      render('<span class="mut">reading…</span>', " ");
      try {
        const t = await tldr(body, subj, from, { signal: ctrl.signal, onText: (s) => { if (!ctrl.signal.aborted) render(esc(cleanLine(s)) + ' <span class="mut">…</span>', " "); } });
        if (t) saveTldr(key, t);
        if (!ctrl.signal.aborted) render(esc(t));
      } catch (e) {
        if (e.name === "AbortError") return;
        console.warn("[webmail+] TL;DR failed", e);
        render('<span class="mut">Couldn\'t write a TL;DR for this one.</span>');
      }
    } else render("");

    function replyBox() {
      bar.innerHTML = `<div><span class="k">REPLY</span><span class="mut">Pick what to say, or type it. The draft is written on your laptop and you edit it before sending.</span></div>
        <div class="chips">${Object.entries({ thanks: "Thanks, got it", attend: "I'll be there / will do", extension: "Ask for an extension", doubt: "Ask a doubt", decline: "Can't make it" })
          .map(([k, l]) => `<button data-i="${k}">${l}</button>`).join("")}</div>
        <div class="row" style="flex-wrap:nowrap"><input data-own placeholder="Or say it in a few words, e.g. ask if the lab can be done on Friday instead"><button class="b p" data-go>Write</button></div>
        <textarea data-out hidden></textarea>
        <div class="row" data-done hidden><button class="b p" data-use>Use in reply</button><button class="b" data-copy>Copy</button><a data-close style="margin-left:auto">Close</a></div>
        <div class="a"><a data-close>Close</a></div>`;
      const out = bar.querySelector("[data-out]"), own = bar.querySelector("[data-own]"), done = bar.querySelector("[data-done]");
      bar.querySelectorAll("[data-close]").forEach((c) => (c.onclick = () => { ctrl.abort(); bar.remove(); aiDecorate(win, doc); }));
      let job = null;
      const write = async (intent) => {
        if (job) job.abort();
        const j = (job = new AbortController());
        ctrl.signal.addEventListener("abort", () => j.abort(), { once: true });
        out.hidden = false; done.hidden = true; out.value = "Writing… (this takes a little while on-device)";
        try {
          const text = await draftReply(body, subj, from, intent, { signal: j.signal, onText: (s) => { out.value = s; } });
          out.value = text.replace(/\n{3,}/g, "\n\n").trim();
          done.hidden = false;
        } catch (e) { if (e.name !== "AbortError") { out.value = "Couldn't write a draft this time."; console.warn("[webmail+] reply draft failed", e); } }
      };
      bar.querySelectorAll("[data-i]").forEach((b) => (b.onclick = () => write(REPLY_INTENTS[b.dataset.i])));
      bar.querySelector("[data-go]").onclick = () => { if (own.value.trim()) write(own.value.trim()); else own.focus(); };
      own.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter" && own.value.trim()) { e.preventDefault(); write(own.value.trim()); } };
      out.onkeydown = (e) => e.stopPropagation();
      bar.querySelector("[data-copy]").onclick = async (e) => { try { await win.navigator.clipboard.writeText(out.value); e.target.textContent = "Copied"; } catch { out.select(); } };
      bar.querySelector("[data-use]").onclick = () => {
        try { localStorage.setItem("bs-ai-draft", JSON.stringify({ text: out.value.trim(), at: Date.now() })); } catch {}
        (win.rcmail || rcmail).command("reply");
      };
    }
  }
  // ---------- image attachments shown inside the open mail ----------
  const IMG_EXT = /\.(jpe?g|png|gif|webp|bmp|avif|heic|heif)$/i;
  const IMG_CSS = `#bs-imgs{margin:18px 0 8px;font:13px/1.4 "Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#52525b}
    html.dark-mode #bs-imgs{color:#a1a1aa}
    #bs-imgs .h{display:flex;gap:12px;align-items:baseline;margin:0 0 8px}#bs-imgs .h b{font-weight:600;color:#27272a}html.dark-mode #bs-imgs .h b{color:#e4e4e7}
    #bs-imgs .h a{color:#4f46e5;cursor:pointer;text-decoration:none;font-size:12.5px}html.dark-mode #bs-imgs .h a{color:#a5b4fc}#bs-imgs .h a:hover{text-decoration:underline}
    #bs-imgs .g{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px}
    #bs-imgs.big .g{grid-template-columns:1fr}
    #bs-imgs figure{margin:0;border-radius:8px;overflow:hidden;background:#f4f4f5;border:1px solid #e4e4e7;cursor:zoom-in;position:relative}
    html.dark-mode #bs-imgs figure{background:#1f1f24;border-color:#2e2e35}
    #bs-imgs img{display:block;width:100%;height:170px;object-fit:cover}
    #bs-imgs.big img{height:auto;max-height:none;object-fit:contain}
    #bs-imgs figcaption{position:absolute;left:0;right:0;bottom:0;padding:14px 8px 5px;font-size:11.5px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
      background:linear-gradient(transparent,rgba(0,0,0,.55));opacity:0;transition:opacity .15s}
    #bs-imgs figure:hover figcaption{opacity:1}
    #bs-imgs figure.bad{cursor:default;display:flex;align-items:center;justify-content:center;height:170px}#bs-imgs.big figure.bad{height:80px}
    #bs-lb{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.88);display:flex;align-items:center;justify-content:center;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
    #bs-lb img{max-width:92vw;max-height:86vh;object-fit:contain;box-shadow:0 10px 40px rgba(0,0,0,.5)}
    #bs-lb .t{position:absolute;left:0;right:0;bottom:14px;text-align:center;color:#d4d4d8}
    #bs-lb .t a{color:#a5b4fc;margin-left:14px;text-decoration:none}
    #bs-lb button{position:absolute;background:rgba(255,255,255,.12);color:#fff;border:0;border-radius:50%;width:42px;height:42px;font-size:22px;cursor:pointer}
    #bs-lb button:hover{background:rgba(255,255,255,.25)}
    #bs-lb .x{top:14px;right:14px}#bs-lb .p{left:14px;top:50%;transform:translateY(-50%)}#bs-lb .n{right:14px;top:50%;transform:translateY(-50%)}`;
  // image attachments listed above the mail: [{ part, name, href }]
  function imageAttachments(doc) {
    const out = [], seen = new Set();
    doc.querySelectorAll("#attachment-list li, .attachmentslist li").forEach((li) => {
      const a = li.querySelector("a[href*='_part=']");
      if (!a) return;
      let url; try { url = new URL(a.getAttribute("href"), doc.baseURI); } catch { return; }
      const part = url.searchParams.get("_part");
      const name = (li.querySelector(".attachment-name") || a).textContent.replace(/\s*\(~?[\d.,]+\s*[KMG]?B\)\s*$/i, "").trim();
      if (!part || seen.has(part) || !(IMG_EXT.test(name) || /(^|\s)image(\s|$)/.test(li.className))) return;
      seen.add(part);
      out.push({ part, name, a, url });
    });
    return out;
  }
  // a mail app that puts photos between bits of text leaves empty text parts, which the webmail draws as blank white boxes
  function hideEmptyParts(doc) {
    const parts = [...doc.querySelectorAll("#messagebody .message-part, #messagebody .message-htmlpart")];
    if (parts.length < 2) return;
    parts.forEach((p) => {
      if (p.innerText.replace(/[\s\u00a0\u200b]+/g, "") || p.querySelector("img, video, audio, iframe, object, embed, canvas, svg, input, button")) return;
      p.style.display = "none";
      const hr = p.previousElementSibling;
      if (hr && hr.tagName === "HR") hr.style.display = "none";
    });
  }
  function inlineImages(win, doc) {
    const env = win && win.rcmail && win.rcmail.env, box = doc && doc.querySelector("#messagebody");
    if (!env || !box || !env.uid || doc.querySelector("#bs-imgs") || doc.__bsImgs) return;
    doc.__bsImgs = true;
    const list = imageAttachments(doc);
    if (!list.length) return;
    const partOf = (href) => { try { const u = new URL(href, doc.baseURI); return u.searchParams.get("_download") === "1" ? null : u.searchParams.get("_part"); } catch { return null; } };
    // the webmail often shows photos under the mail already (with Show / Download); keep those, don't show them twice
    const shownParts = new Set([...doc.querySelectorAll(".image-attachment img, #messagebody img[src*='_part=']")].map((i) => partOf(i.getAttribute("src"))));
    const grid = list.map((x, i) => i).filter((i) => !shownParts.has(list[i].part));
    const raw = new Set();
    // start from the webmail's own link for the file (it carries the session token) and switch it to show the image itself
    const link = (x, set) => { const u = new URL(x.url); ["_frame", "_download", "_embed", "_mimeclass", "_thumb"].forEach((k) => u.searchParams.delete(k));
      Object.entries(set).forEach(([k, v]) => u.searchParams.set(k, v)); return u.href; };
    const src = (x) => link(x, raw.has(x.part) ? {} : { _embed: "1", _mimeclass: "image" });
    const dl = (x) => link(x, { _download: "1" });
    if (!doc.getElementById("bs-imgs-css")) { const st = doc.createElement("style"); st.id = "bs-imgs-css"; st.textContent = IMG_CSS; doc.head.appendChild(st); }
    if (grid.length) {
      const big = localStorage.getItem("bs-imgs-big") === "1";
      const g = doc.createElement("div");
      g.id = "bs-imgs";
      if (big) g.className = "big";
      g.innerHTML = `<div class="h"><b>${grid.length} image${grid.length > 1 ? "s" : ""}</b><a data-size>${big ? "Show as grid" : "Show full size"}</a></div>
        <div class="g">${grid.map((i) => `<figure data-i="${i}"><img loading="lazy" decoding="async" alt="${esc(list[i].name)}" src="${esc(src(list[i]))}"><figcaption>${esc(list[i].name)}</figcaption></figure>`).join("")}</div>`;
      box.parentElement.insertBefore(g, box.nextSibling);
      g.querySelectorAll("figure").forEach((f) => {
        const x = list[+f.dataset.i], img = f.querySelector("img");
        img.addEventListener("error", () => {
          if (!raw.has(x.part)) { raw.add(x.part); img.src = src(x); return; }
          f.classList.add("bad"); f.innerHTML = `<span>Couldn't preview ${esc(x.name)}</span>`;
        });
      });
      g.querySelector("[data-size]").onclick = (e) => {
        const on = g.classList.toggle("big");
        try { localStorage.setItem("bs-imgs-big", on ? "1" : "0"); } catch {}
        e.target.textContent = on ? "Show as grid" : "Show full size";
      };
      g.querySelector(".g").onclick = (e) => { const f = e.target.closest("figure:not(.bad)"); if (f) open(+f.dataset.i); };
    }
    // clicking an image's name in the attachment list, or the webmail's own photo / "Show", opens it here, not in a new window
    doc.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
      const a = e.target.closest && e.target.closest("a");
      if (!a) return;
      let i = list.findIndex((x) => x.a === a);
      if (i < 0 && a.closest(".image-attachment")) { const p = partOf(a.getAttribute("href") || ""); i = p ? list.findIndex((x) => x.part === p) : -1; }
      if (i < 0) return;
      e.preventDefault(); e.stopPropagation(); open(i);
    }, true);

    function open(i) {
      doc.getElementById("bs-lb")?.remove();
      const lb = doc.createElement("div");
      lb.id = "bs-lb"; lb.tabIndex = -1;
      const many = list.length > 1;
      const draw = () => {
        const x = list[i];
        lb.innerHTML = `<img alt="${esc(x.name)}" src="${esc(src(x))}">
          <div class="t">${esc(x.name)}${many ? ` · ${i + 1} of ${list.length}` : ""}<a href="${esc(dl(x))}">Download</a></div>
          <button class="x" title="Close (Esc)">×</button>${many ? `<button class="p" title="Previous (←)">‹</button><button class="n" title="Next (→)">›</button>` : ""}`;
      };
      const fix = () => { const im = lb.querySelector("img"), x = list[i]; im.onerror = () => { if (!raw.has(x.part)) { raw.add(x.part); im.src = src(x); } }; };
      const step = (d) => { i = (i + d + list.length) % list.length; draw(); fix(); };
      const close = () => { lb.remove(); doc.removeEventListener("keydown", key, true); };
      const key = (e) => {
        if (e.key === "Escape") close();
        else if (e.key === "ArrowLeft" && many) step(-1);
        else if (e.key === "ArrowRight" && many) step(1);
        else return;
        e.preventDefault(); e.stopPropagation();
      };
      lb.onclick = (e) => {
        if (e.target.closest(".p")) step(-1);
        else if (e.target.closest(".n")) step(1);
        else if (e.target.closest(".x") || e.target === lb) close();
      };
      doc.addEventListener("keydown", key, true);
      draw(); fix();
      doc.body.appendChild(lb);
      lb.focus();
    }
  }

  function decorateMail(win, doc) {
    try { hideEmptyParts(doc); } catch (e) { console.warn("[webmail+] empty parts", e); }
    try { inlineImages(win, doc); } catch (e) { console.warn("[webmail+] inline images", e); }
    try { aiDecorate(win, doc); } catch (e) { console.warn("[webmail+] AI bar", e); }
  }
  function watchPreview() {
    const frame = document.querySelector("#messagecontframe");
    if (frame && !frame.__bsAi) {
      frame.__bsAi = true;
      frame.addEventListener("load", () => { try { decorateMail(frame.contentWindow, frame.contentDocument); } catch (e) { console.warn("[webmail+] mail view", e); } });
    }
    if (rcmail.env.action === "show") decorateMail(window, document); // a mail opened on its own page
  }

  // ---------- help + keyboard ----------
  let help;
  function showHelp() {
    if (!help) {
      help = document.createElement("div");
      help.id = "bs-help";
      help.innerHTML = `<div><h3>Webmail+ shortcuts</h3>
        <p><kbd>/</kbd> search · <kbd>Esc</kbd> close · <kbd>j</kbd><kbd>k</kbd> or <kbd>↓</kbd><kbd>↑</kbd> move through results · <kbd>Enter</kbd> open<br>
        <kbd>g</kbd> then <kbd>u</kbd> unread · <kbd>c</kbd> courses · <kbd>n</kbd> notices · <kbd>p</kbd> people · <kbd>x</kbd> competitions · <kbd>f</kbd> flagged · <kbd>d</kbd> calendar · <kbd>a</kbd> files<br>
        <kbd>?</kbd> this help</p>
        <b>Search tips</b><p>Words match subject and sender, ignoring spaces and dashes (EE229 = EE 229).<br>
        <code>from:mulleti</code> <code>subject:quiz</code> <code>course:EE229</code> <code>is:unread</code> <code>is:flagged</code> <code>has:attachment</code><br>
        <code>newer:7d</code> <code>older:1m</code> <code>after:2026-09-01</code> <code>before:2026-10-01</code> <code>in:inbox</code><br>
        Press <kbd>Enter</kbd> to also search inside mail bodies; <kbd>Shift</kbd>+<kbd>Enter</kbd> for the webmail's own search.<br>
        Or just describe it: <code>the mail about changing the DS 203 project groups</code>. With on-device AI, <kbd>Enter</kbd> picks the best match.</p>
        <b>On-device AI</b><p>Where Chrome has its built-in model: a one-line TL;DR on long mails, reply drafts, plain-English search and "Find date" for course mails
        the calendar couldn't read. It runs on your laptop; no mail is sent anywhere. Switch it off in the sidebar.</p>
        <p style="color:var(--bs-mut);font-size:12.5px">Your mail list stays in this browser. Calendar dates are read from mail text, so always check the mail itself. Edit your courses from <b>My courses → Edit</b>.</p>
        <div style="text-align:right"><button class="bs-btn" data-close>Close</button></div></div>`;
      document.body.appendChild(help);
      help.onclick = (e) => { if (e.target === help || e.target.closest("[data-close]")) help.hidden = true; };
    }
    help.hidden = false;
  }

  const isSearchBox = (el) => el instanceof HTMLInputElement && (el.name === "_q" || !!el.closest("#mailsearchlist, #mailsearchform, .searchbar"))
    && !el.closest("#addressbook-search, #quicksearchbar-addressbook");
  const typingIn = (el) => el && (el.isContentEditable || /^(input|textarea|select)$/i.test(el.tagName));

  let typingTimer;
  document.addEventListener("input", (e) => {
    if (!isSearchBox(e.target)) return;
    clearTimeout(typingTimer);
    const input = e.target;
    typingTimer = setTimeout(() => {
      const q = input.value.trim();
      if (q.length < 2) { if (view && view.q) closePanel(); return; }
      if (view && view.mode === "list" && view.q) { view.q = q; sel = -1; renderPanel(); }
      else openView({ q, cat: isSentBox(rcmail.env.mailbox) ? "sent" : "all" });
      if (!flat.length) refreshIndex();
    }, 120);
  }, true);

  let gPending = 0;
  document.addEventListener("keydown", (e) => {
    if (help && !help.hidden && e.key === "Escape") { help.hidden = true; return; }
    if (e.key === "Escape" && modal && !modal.hidden) { modal.hidden = true; return; }
    if (e.key === "Escape" && pop) { closePop(); return; }
    if (e.key === "Escape" && cal && !cal.hidden) { closeCalendar(); renderSide(); return; }
    if (e.key === "Escape" && panel && !panel.hidden) { closePanel(); return; }
    if (modal && !modal.hidden) return;
    const open = panel && !panel.hidden;
    const inSearch = isSearchBox(e.target);
    const move = (d) => { e.preventDefault(); pick(Math.max(0, Math.min(shown.length - 1, sel + d))); };
    if (open && (e.key === "ArrowDown" || e.key === "ArrowUp") && (inSearch || !typingIn(e.target))) return move(e.key === "ArrowDown" ? 1 : -1);
    if (inSearch) {
      if (e.key !== "Enter" || e.shiftKey) return;
      const q = e.target.value.trim();
      e.preventDefault(); e.stopImmediatePropagation();
      if (!q) return closePanel();
      if (open && sel >= 0 && view.q === q) return pick(sel);
      if (!(view && view.mode === "list" && view.q)) openView({ q, cat: isSentBox(rcmail.env.mailbox) ? "sent" : "all" }); else { view.q = q; renderPanel(); }
      refreshIndex();
      if (naturalQuery(q)) { aiSearch(q); return; }
      bodies = { q, rows: null };
      renderPanel();
      searchBodies(q).then((rows) => { if (bodies.q === q) { bodies.rows = rows; renderPanel(); } });
      return;
    }
    if (typingIn(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (open && (e.key === "j" || e.key === "k")) return move(e.key === "j" ? 1 : -1);
    if (open && e.key === "Enter" && sel >= 0) { e.preventDefault(); return pick(sel); }
    if (e.key === "/") { const inp = searchInput(); if (inp) { e.preventDefault(); inp.focus(); inp.select(); } return; }
    if (e.key === "?") { e.preventDefault(); return showHelp(); }
    if (e.key === "g") { gPending = Date.now(); return; }
    if (Date.now() - gPending < 1200) {
      gPending = 0;
      const go = { u: () => openView({ unread: true, title: "All unread" }), c: () => openView({ cat: "course", title: "Courses" }),
        n: () => openView({ cat: "notice", title: "Notices" }), x: () => openView({ comp: true, title: "Competitions" }), f: () => openView({ flagged: true, title: "Flagged" }), p: () => openView({ cat: "people", title: "People" }),
        d: () => openCalendar(), a: () => openView({ mode: "attachments", att: true, title: "Files" }) }[e.key];
      if (go) { e.preventDefault(); go(); }
    }
  }, true);

  // ---------- start ----------
  let updateQueued = false;
  function update() {
    if (updateQueued) return;
    updateQueued = true;
    requestAnimationFrame(() => { updateQueued = false; renderSide(); renderPanel(); renderCalendar(); });
  }
  if (rcmail.addEventListener) {
    rcmail.addEventListener("listupdate", () => applyMutes());
    rcmail.addEventListener("init", watchList);
  }
  // flagging or unflagging in the webmail updates the Flagged view straight away
  if (typeof rcmail.set_message_status === "function") {
    const orig = rcmail.set_message_status;
    rcmail.set_message_status = function (id, flag, status) {
      const out = orig.apply(this, arguments);
      try {
        if (flag === "flagged" || flag === "unflagged") {
          const on = flag === "flagged" ? !!status : !status;
          const [uid, b64] = String(id).split("-");
          const mbox = b64 ? atobSafe(b64) : rcmail.env.mailbox || "INBOX";
          const row = index.folders[mbox]?.rows[uid], m = byKey.get(mbox + ":" + uid);
          if (row) { row[6] = on ? 1 : 0; saveIndex(); }
          if (m) { m.flagged = on ? 1 : 0; update(); }
        }
      } catch (e) {}
      return out;
    };
  }
  // clicking a folder or Mail in the menu goes straight back to the normal list
  document.addEventListener("click", (e) => {
    if (!e.target.closest || !e.target.closest("#mailboxlist a, #layout-menu a.mail, #layout-menu a[href*='_task=mail']")) return;
    if ((panel && !panel.hidden) || (cal && !cal.hidden)) { closeCalendar(); closePanel(); }
  }, true);
  watchList();
  renderSide();
  watchPreview();
  aiCheck().then((st) => {
    if (st === "none") return;
    renderSide();
    // load the model in the background once the page has settled, so the first TL;DR doesn't wait for it
    if (st === "available" && aiWanted()) setTimeout(() => baseLM().catch(() => {}), 5000);
  });
  setTimeout(() => refreshIndex(), 2500);
  setInterval(() => refreshIndex(), 10 * 60 * 1000);
  console.log("[webmail+] ready,", flat.length, "mails indexed");
})();
