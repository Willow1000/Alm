# Cluely (open clone)

A Cluely-style live assistant for Linux, laid out and behaving the way
[Cluely's documentation](https://docs.cluely.com/feature/liveinsights) describes. It
listens to your calls, reads your screen, and answers in real time.

Built on [Prat011/free-cluely](https://github.com/Prat011/free-cluely) (Electron + React).

## What it does

**Nav bar.** Drag handle, logo (opens the dashboard), audio toggle, the blue session
button (start, then a timer; click to end), the eye (invisibility) and X (hide).

**Live Insights card.**

- Mode dropdown: the active "Customize Cluely" prompt.
- Show transcript: switch between the transcript and insights. Speech from your
  speakers is *Them*, your microphone is *Me*.
- Default actions: *What should I say next?*, *Follow up questions*, *Fact check*,
  *Who am I talking to?*, *Recap*.
- Ask AI: type and press `Ctrl+Enter`. The lightning icon turns on Smart Mode (a
  stronger model, for coding and hard problems). *Get answer* (`Ctrl+Shift+Enter`)
  answers from your screen and the call with no typing.

**Dynamic insights.** Questions, keywords and suggestions detected in the call appear
under the card. Click one, or press `Tab` while the overlay has focus, to answer the
top one. By default a question put to you is answered automatically; turn that off in
Settings to only show it.

**Insert into a field.** Each finished answer has an Insert button, and `Ctrl+Shift+Space`
inserts the latest one: click into a text field in any app first and the answer goes
in at the cursor. Headings and Markdown are left out, and where an answer contains
code only the code is inserted. An answer to several questions gets a button for each.
It never submits anything. It works by pasting, then puts your clipboard back, so
fields that refuse pasting won't take it and terminals need their own paste key. Needs
X11 and `python3`.

**After the call.** Ending a session saves it under Activity in the dashboard with a
summary, action items, a follow-up email, the transcript and the AI chat. Summaries are
editable, and *Resume session* continues a meeting with its context.

**Prepare interview.** Choosing Cluely for Interviews (or "Prepare interview" in the
dashboard) opens a screen with a box each for your CV, the job description, and notes on
the company and interviewers, plus the role and company. Drop a file on a box, press
`Ctrl+V` to paste a screenshot into the highlighted one, or use Upload, Paste text or
Link. "Start interview" then begins the session, optionally invisible. "New interview"
clears it for the next one.

**AI interviewers.** On the Prepare screen, set "Who is interviewing you?" to "An AI
interviewer" for automated interviews such as Zara, and give its name if you know it.
Cluely then ignores the agent's introduction, instructions and acknowledgements, waits
for it to finish speaking before answering, treats a question it both speaks and shows
on screen as one question, does not answer again when it repeats itself, and writes
answers to be spoken aloud in about a minute.

**Interview records.** When an interview session ends, its files are written to their
own folder under `interviews/` in the project, named by date, company and role, for
example `interviews/2026-10-07_1014_Zentra-Payments_Senior-Backend-Engineer/`:

- `..._transcript.md`: everything said, with times, as Interviewer and Me.
- `..._questions-summary.md`: every question asked, aloud or on screen, with when it
  came up and what you answered, plus topics covered and what to follow up.
- `..._notes.md`: summary, key points, action items and a follow-up email.
- `..._suggested-answers.md`: the answers Cluely showed you.

The folder is ignored by git. Change the location in Settings; "Open files" on a
meeting in the dashboard opens its folder.

**Customize Cluely.** Every mode holds a system prompt and materials used in every
answer. Materials can be PDFs, Word documents, slides, spreadsheets, text files,
screenshots and photos, links to web pages, or pasted text. Each is read once when
added: long material is condensed into a fact sheet so it does not slow down live
answers, and screenshots and scans are read by Gemini, leaving out page clutter.
Older Word files, slides and spreadsheets need LibreOffice installed.

**Vigilant modes.** A mode can be set to "Stay vigilant" (on by default for Cluely
for Interviews). During a session in such a mode it:

- watches the screen continuously and answers new questions or problems as they
  appear, without being asked;
- checks everything said in the call and answers the moment a question is asked, a
  task is set, or something needs a reaction, in a single step so it is quick;
- follows your own spoken answers and the screen, and once it is confident you have
  finished with a question it clears that response and waits for the next one;
- keeps going through provider errors, retrying rather than switching itself off.

Selecting a vigilant mode, or going invisible while one is active, starts the session
by itself, so there is nothing to click before it begins watching. It does not start at
launch. It uses noticeably more requests than a normal session.

Two additions that are not in Cluely:

- **Watch screen** answers questions automatically as they appear on screen or scroll
  into view, and skips ones it has already answered. It waits until the screen has
  been still for two seconds (adjustable in Settings) so pages finish loading first,
  and ignores areas that never stop moving, such as a video tile.
- **Phone mirror** shows everything on your phone over Wi-Fi so nothing is drawn on
  the computer. This is how invisibility works on Linux (see below).

## Setup

Requires Node.js, plus `parec` for audio capture (package `pulseaudio-utils`; works
with PipeWire).

```bash
npm install
npm run setup:whisper   # optional but recommended: local transcription
npm start
```

`setup:whisper` installs [faster-whisper](https://github.com/SYSTRAN/faster-whisper)
into `~/.config/Cluely/whisper-venv` and downloads the `base` model (about 145 MB).
With it, speech is transcribed on your computer: private, free, no quota, and fast:
about 0.3 s for a short sentence and 0.5 s for a 15 s one with `base` on a laptop CPU
(`small` is more accurate and takes about 0.7 to 1.3 s). Whisper normally pads every
utterance to 30 seconds of audio; Cluely encodes only as much as was said, which is
three to five times quicker. Without it, transcription uses Gemini.
Switch between the two, or pick another Whisper model, under Settings → Transcription.

Click the logo on the nav bar to open the dashboard, go to **Settings**, and paste a
Gemini API key from <https://aistudio.google.com/apikey>. Alternatively put
`GEMINI_API_KEY=...` in a `.env` file in this folder.

The free tier of the Gemini API runs out quickly: a live session makes a request per
utterance to detect insights, more for answers, and one more per utterance if Gemini is
also doing the transcription. Use local transcription and, for real use, enable
billing on the key.

Ollama is supported for answers (`USE_OLLAMA=true`, or pick it in Settings; use a
vision model if you want it to read the screen). With local transcription and Ollama
nothing leaves your computer.

To build an installable package: `npm run dist` (output in `release/`).

## Shortcuts

| Keys | Action |
| --- | --- |
| `Ctrl+Enter` | Ask AI about your screen, audio or chat |
| `Ctrl+Shift+Enter` | Get answer, no typing |
| `Ctrl+Shift+Space` | Insert the latest answer into the focused field |
| `Tab` (overlay focused) | Answer the top dynamic insight |
| `Ctrl+Shift+\` | Start or end a session |
| `Ctrl+R` | Clear session context |
| `Ctrl+\` | Hide and show Cluely |
| `Ctrl+Left` / `Ctrl+Right` | Move Cluely |
| `Ctrl+Up` / `Ctrl+Down` | Scroll the answer |

All of these can be changed or disabled in Settings. Every shortcut except hide/show
is only claimed while the overlay is visible, so other apps get those keys back when
you hide it. The exception is the phone mirror: with it on, ask, get answer and clear
keep working while the overlay is hidden.

## Things to know

- **Invisibility.** On Windows and macOS the eye toggles the OS feature that keeps a
  window out of screen shares. Linux has no such feature, so a visible overlay shows
  up if you share your whole screen. On Linux, turn on the phone mirror in Settings,
  scan the QR code, and click the eye: the overlay and tray icon disappear and
  everything continues on your phone. Sharing a single window instead of the whole
  screen also leaves the overlay out.
- **Phone mirror security.** The link contains a secret token, but the connection is
  plain HTTP on your local network. Use it on a network you trust; "New link" in
  Settings revokes the old one. If your phone can't connect, your firewall may be
  blocking the port (default 8765).
- **Slow or busy models.** If a model is overloaded, rate limited or not responding,
  the app falls back to lighter models and waits longer on a second attempt.
- **What leaves your machine.** With Gemini, screen
  captures (when you ask, and on each settled screen change while Watch is on) and
  your transcript are sent to Google, plus the audio of each utterance if transcription
  is set to Gemini rather than local. Settings, transcripts and notes are stored
  locally under `~/.config/Cluely`.
- **Echo.** On speakers rather than headphones, your microphone also hears the call.
  Microphone audio that coincides with call audio is dropped as echo, so talking over
  the other side can be missed. Headphones avoid this.
- **Talking to it.** Something you say aloud that is addressed to the assistant rather
  than the call is answered automatically.
- **Diagnostics.** `~/.config/Cluely/cluely.log` records what was heard and how long
  transcription took (timings and sizes only, never the words).
- **Platforms.** Listening is implemented for Linux only.

## Not included

These parts of Cluely depend on its accounts and servers: sign-in and billing,
calendar meeting alerts and automatic session end, pre-call briefs, shareable public
links to notes, CRM/ATS integrations, team knowledge-base sync, coaching reports, and
auto-launch at login.

## Layout

- `electron/` main process: `main.ts` (windows, shortcuts, sessions, insights, IPC),
  `audio.ts` (capture and utterance splitting), `whisper.ts` (local transcription;
  its worker is `assets/whisper_server.py`), `llm.ts` (Gemini and Ollama with fallback), `watch.ts` (screen change detection), `mirror.ts` (phone mirror; its page
  is `assets/mirror.html`), `prompts.ts`, `sessions.ts`, `config.ts`.
- `src/` renderer: `Overlay.tsx` (nav bar, Live Insights card, dynamic insights),
  `Dashboard.tsx` (activity, modes, settings).
