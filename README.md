<p align="center"><img src="icons/icon128.png" width="72" alt=""></p>

<h1 align="center">IITB Webmail+</h1>

<p align="center">A Chrome extension that makes <a href="https://webmail.iitb.ac.in">webmail.iitb.ac.in</a> fast and pleasant to use:<br>
instant search, your courses, a deadline calendar and a clean minimal look.</p>

<p align="center"><img src="docs/search.png" alt="Instant search in IITB webmail" width="900"></p>

## Why

The webmail's built-in search is slow, misses mails, and stops working for some accounts after an
address change (for example roll-number id to name id). Course mails, notices and deadlines all land
in one long list. Webmail+ fixes that from inside the page you already use. No new app, no password.

## Features

- **Instant search as you type.** `EE229` also finds `EE 229` and `EE-229`. Searches every received
  and sent mail, not just the current page. Searching from the Sent folder shows only sent mail. Press **Enter** to also look inside mail bodies.
  Filters: `from:` `subject:` `course:` `is:unread` `is:flagged` `has:attachment` `in:` `after:2026-09-01`
  `before:` `newer:7d` `older:1m`.
- **Smart views** in the sidebar: Flagged, Courses, Notices, People, Competitions, All unread, Files, Calendar.
- **My courses.** Detected from Moodle and course mails. Click **Edit** to tick the courses you're
  taking this semester or add a missing code. Each course gets its own view with unread count.
- **Calendar** of quizzes, exams and assignment deadlines read from your course mails. It understands
  "23rd Oct", "23/10", "Friday (23/10)", "2026-10-23", "tomorrow", "next Friday", "in 2 days",
  "by EOD", "2359 hrs" and more, and skips start dates, crib sessions, paper reviews and cancelled
  dates. You decide what shows, can hide wrong entries, add your own, and export to
  Google / Apple Calendar (`.ics`).
- **Check these**: course mails that talk about a quiz or deadline but give no readable date are
  listed next to the calendar, so nothing slips by silently.
- **Competitions**: hackathons, challenges, contests and case comps in one place, without seminars
  and talks.
- **Files finder**: every mail with an attachment, grouped by course, with direct downloads.
- **Image attachments inside the mail.** Photos attached to a mail show as a grid under it; click one
  to see it full size, with arrow keys to flip through. No more opening each in a new window. Blank
  boxes that some mail apps leave between photos are hidden.
- **Mute mailing lists** like `[S.Events]` so they stop cluttering the Inbox (nothing is deleted).
- **Plain-English search.** Type what you remember, like `the mail about changing the DS 203 project groups`.
  Mails are ranked by how many of your words (or close ones: groups/teams, changed/revised) they share; press
  **Enter** to also read inside the closest mails, since many course mails share one subject.
- **Google Calendar button** on every calendar entry, next to the `.ics` download.
- **Mark a whole view as read**, and keyboard shortcuts (press `?`).
- **Minimal theme** for the whole webmail with light and dark mode. Untick "Webmail+ look" in the
  sidebar to get the stock design back.

### On-device AI (optional)

If your Chrome has its built-in AI model (Gemini Nano, Chrome 148 or newer on most Windows, Mac and Linux
laptops with 16 GB RAM or a decent GPU), Webmail+ also gives you:

- **TL;DR**: a one-line summary on top of long circulars and course mails, cached so it is written once.
- **Smarter search**: after you press Enter on a plain-English search, the model picks the mail you mean.
- **Reply drafts**: pick "Thanks", "Ask for an extension", "Ask a doubt"… or type a few words, get a short
  draft, edit it, then "Use in reply" puts it at the top of the reply.
- **Find date**: for course mails the calendar couldn't read a date from, the model suggests one and you confirm it.

It all runs on your laptop through Chrome's Prompt API: no API key, no account, and no mail is sent anywhere.
The first time, Chrome downloads the model (a few GB, once); the sidebar shows a **Download the model** link
if it is needed. On slower laptops a TL;DR takes a few seconds and appears as it is written. Untick
**On-device AI** in the sidebar to switch it all off. In browsers without the model nothing changes.

<table>
<tr><td><img src="docs/calendar.png" alt="Deadline calendar"></td><td><img src="docs/calendar-dark.png" alt="Calendar in dark mode"></td></tr>
<tr><td><img src="docs/course.png" alt="A course view"></td><td><img src="docs/courses.png" alt="Picking your courses"></td></tr>
</table>

## Install (2 minutes)

1. Click the green **Code** button on this page, then **Download ZIP**, and unzip it somewhere you'll keep it.
2. Open `chrome://extensions` (works in Chrome, Brave, Edge and Arc).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the unzipped folder (the one containing `manifest.json`).
5. Open or reload [webmail.iitb.ac.in](https://webmail.iitb.ac.in). The first time, it takes a minute
   to read your mail list in the background; search works while it fills in.

**Updating:** download the new ZIP, replace the folder's contents, click the reload icon on
IITB Webmail+ in `chrome://extensions`, then reload webmail.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `/` | Jump to search |
| `j` `k` or `↓` `↑`, `Enter` | Move through results, open |
| `g` then `f` / `u` / `c` / `n` / `p` / `x` | Flagged, Unread, Courses, Notices, People, Competitions |
| `g` then `d` / `a` | Calendar, Files |
| `Esc` | Close the panel |
| `?` | Help |

## Privacy

- Runs only on `webmail.iitb.ac.in` and uses the session you are already logged in with. It never
  asks for or sees your password or SSO token.
- Your mail list (subjects, senders, dates) is kept in your own browser's local storage, per account.
- Nothing is sent anywhere else: no server, no analytics, no third-party requests. The optional AI features
  use the model built into Chrome on your own laptop.
- Mail bodies are read only for recent course and notice mails (to find dates), the closest matches of a
  plain-English search after you press Enter, and the mail you open (for a TL;DR), using the webmail's
  "view source", which does not mark mail as read.

## How it works

Roundcube (the software behind IITB webmail) loads the message list over a small JSON API. The
extension calls the same API in the background, page by page, to build a local index of your
received and sent mail (Drafts, Trash and Junk are skipped; sent mail only shows up in search), then searches and groups that index
instantly. Dates for the calendar are parsed from subjects and recent mail bodies. The look is plain
CSS on top of Roundcube's Elastic skin.

| File | What it does |
| --- | --- |
| `manifest.json` | Chrome extension manifest (MV3) |
| `content.js` | Search, index, sidebar, calendar, course picker |
| `theme.css` + `early.js` | The minimal theme, applied before the page paints |

## Tests

`node tests/run.js` checks the date reader against sample course mails (`tests/cases.js`).
Found a mail it gets wrong? Add it there.

## Contributing

Issues and pull requests are welcome, especially better date parsing for course mails and support
for other browsers. Dates are read from free text, so always check the original mail before a
deadline.

## License

[MIT](LICENSE) © 2026 Pranav Jaju. Not affiliated with IIT Bombay.
