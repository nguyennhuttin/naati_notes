# NAATI CCL Exam Simulator Plan

## Context

The user wants to practice NAATI CCL Vietnamese ⇄ English interpreting like the real exam—hearing spoken segments, taking notes, speaking after a chime, and reviewing—using the 36 validated dialogues already in `topics/*.md`. We will build a lightweight local web app (`app/`) backed by Python's already-installed `Flask` and Microsoft Edge Neural TTS (`edge-tts`) with cached MP3 audio, an exam-accurate chime/repeat/recording workflow, Mock Exam + Practice modes, an optional hidden-by-default scratchpad, and post-dialogue self-review against the model translations and topic traps.

## Approach

### 1. Environment & gitignore
- Install `edge-tts` into the active Python environment (`/home/e008828/.venvs/general/bin/python3 -m pip install edge-tts`).
- Create `.gitignore` at repo root ignoring `app/audio_cache/`, `__pycache__/`, and `*.pyc` so generated MP3 caches are never committed.

### 2. Markdown parser & dialogue index (`app/parser.py`)
No reusable parser exists in the repo (`scripts/check_dialogues.py` only prints validation counts and returns errors; keep `scripts/check_dialogues.py` untouched).
Create `app/parser.py` exposing:
- `load_all_dialogues(topics_dir: Path) -> list[dict]`
- `clean_text_for_tts(raw: str) -> str`
- `extract_key_terms(raw: str) -> list[str]` (captures `**...**` bolded spans from source/translation before stripping markdown, so the review screen can highlight critical numbers, dates, names, and terms)

Parsing rules (verified across all 12 files, 36 dialogues, 502 segments, 186 traps):
- Reuse the exact segment regex from `scripts/check_dialogues.py`: `SEG = re.compile(r'^\*\*\[(\d+)\] (.+?) — (EN|VI), (\d+) words?:\*\* (.+)$')`.
- Parse topic heading `# (\d+) – (.+)` → `topic_num`, `topic_name`, `topic_slug` (file stem, e.g. `04-health`).
- Parse each `## Dialogue (\d+) – (.+)` heading → `dialogue_num`, `title`, stable ID `f"{topic_slug}-d{dialogue_num}"`.
- Parse the metadata table rows `| Domain | ... |`, `| English speaker | ... |`, `| Vietnamese speaker | ... |`, `| Scenario | ... |`.
- Detect speaker gender per side (`"female"` if `"female"` in lowercased speaker string, else `"male"`; all 36 dialogues explicitly specify `(female)` or `(male)`).
- For each segment line and its immediately following `→ *...*` line:
  - Strip leading `🔵 ` / `🟢 ` from `speaker` and leading `🟡` from translation.
  - Strip trailing `<br>` from source text.
  - Keep `source_html` / `translation_html` (converting `**...**` to `<strong>...</strong>` with HTML escaping first) for review display, and `source_tts` (plain text with `**`, `*`, `<br>`, emoji stripped) for TTS.
  - Record `index` (1..N), `speaker`, `lang` (`"EN"` | `"VI"`), `words` (int), `gender` (from English or Vietnamese speaker metadata matching `lang`), `source_tts`, `source_html`, `translation_html`, `key_terms`.
- Parse `## Traps` bullets (`- ...`) at the end of each topic file and attach `traps: list[str]` (HTML-formatted for `**bold**` and `*italic*`) to each dialogue in that topic.
- Error handling: if a topic file has missing metadata or malformed segment, raise `ValueError` with file and line number rather than silently skipping.

### 3. TTS synthesis & disk cache (`app/tts.py`)
No TTS helper exists in the repo. Create `app/tts.py` exposing:
- `VOICE_MAP`:
  - `("EN", "female")`: `"en-AU-NatashaNeural"`
  - `("EN", "male")`: `"en-AU-WilliamNeural"`
  - `("VI", "female")`: `"vi-VN-HoaiMyNeural"`
  - `("VI", "male")`: `"vi-VN-NamMinhNeural"`
- `get_segment_audio(dialogue_id: str, seg_index: int, text: str, lang: str, gender: str, cache_dir: Path) -> Path`
  - Compute a short content hash (`sha256(f"{voice}:{text}".encode())[:12]`) so any future edit to `topics/*.md` automatically invalidates only the edited segment's cached MP3.
  - Cache path: `cache_dir / dialogue_id / f"{seg_index:02d}-{hash}.mp3"`.
  - If file exists and size > 0, return immediately.
  - Otherwise synthesize via `edge_tts.Communicate(text, voice)` into a temp file in the same directory and `os.replace` atomically.
  - Use a per-key `threading.Lock` so concurrent prefetch + play requests for the same segment don't double-fetch.
  - Error handling: on network/TTS failure, delete any partial temp file and raise `RuntimeError` so the HTTP endpoint returns `502` with a clear message (the frontend surfaces a retry button and optional browser `speechSynthesis` fallback if offline).

### 4. Local Flask server (`app/server.py`)
Flask 3.1.2 is already installed; no extra web framework needed. Create `app/server.py` (runnable via `python3 app/server.py`, binding `127.0.0.1:5050` with `PORT` env override):
- `GET /` → serves `app/static/index.html`.
- `GET /api/dialogues` → returns JSON list of all 36 dialogues (metadata, topic, segment count, word totals, and `cached_segments` count so the UI can show which dialogues are already cached).
- `GET /api/dialogues/<dialogue_id>` → returns full dialogue JSON including segments (`source_html`, `translation_html`, `key_terms`, `lang`, `speaker`, `words`) and topic `traps`. Returns `404` if unknown ID.
- `GET /api/audio/<dialogue_id>/<int:seg_index>` → calls `get_segment_audio(...)` and serves the MP3 with `Cache-Control: public, max-age=31536000`. Returns `404` for invalid dialogue/segment, `502` JSON error if `edge-tts` fails.
- `POST /api/prefetch/<dialogue_id>` → kicks off sequential/bounded-async synthesis for all segments of a dialogue (or returns immediately if all cached) and returns `{ "dialogue_id": ..., "total": N, "cached": N }`. Frontend calls this when a dialogue starts (and prefetches segment `i+1` while segment `i` plays) so playback feels instant.
- Optional convenience: `python3 app/server.py --pregenerate` CLI flag to pre-cache all 502 segments offline in one batch if the user wants full offline use later. (Keep it to ~15 lines using `asyncio.Semaphore(4)`.)

### 5. Single-page exam UI (`app/static/index.html`, `app/static/app.js`, `app/static/style.css`)
Zero build step, vanilla HTML/CSS/JS, using browser Web Audio API (for the NAATI chime) and `MediaRecorder` API (for mic recording).

#### Views & Modes
1. **Home / Picker view**:
   - **Mock Exam button**: randomly picks 2 dialogues from **2 different topics** (preferring Dialogue 3 or mixing across all 3, with a simple checkbox "Official-style Dialogue 3 only" unchecked by default). Shows exam briefing (2 dialogues, 20-minute countdown timer, 1 free repeat per dialogue, pen & paper recommended).
   - **Practice list**: grouped by the 12 topics, showing Dialogue 1, 2, 3 with badges (`D3 = Exam-style`, word count, cached indicator). Includes a toggle: **"Show translation after each segment"** (off by default in Practice, always off in Mock Exam).

2. **Exam / Dialogue Runner view** (mirrors real NAATI CCL flow from `README.md`):
   - Top bar: Dialogue title, `Segment X / N`, Scenario briefing card (always visible, just like the real test briefing), Repeat counter (`Free repeat: 1 left` → `Repeats used: 1 (further repeats penalised)`), and Timer (20:00 countdown in Mock Exam mode; elapsed timer in Practice mode).
   - **No transcript shown during playback/speaking** (hidden by default; Practice mode has an optional "Peek / Reveal after recording" toggle).
   - **Segment state machine**:
     - `IDLE` → button **"Play Segment [Space]"**.
     - `PLAYING` → plays `/api/audio/<id>/<seg>`, prefetches next segment, shows speaker role + language badge (`EN — Dr Collins` / `VI — Mr Pham`) and waveform/playing indicator.
     - `CHIME_WAIT` → 1.5s pause after audio ends, then plays a synthesized two-tone chime via Web Audio API (`880 Hz` sine with smooth envelope, 250ms, no external audio file needed).
     - `RECORDING` → automatically starts `MediaRecorder` (requests mic permission once at session start; if mic denied/unavailable, degrades cleanly to a speaking timer without crashing and shows a banner). Shows live mic level meter + elapsed speaking seconds + **"Finish Segment [Space]"** button.
     - `READY_NEXT` → stores recorded audio `Blob` URL in memory for this segment. Shows **"Next Segment [Space]"** (or **"Finish Dialogue"** on last segment). In Practice mode with reveal-after-segment enabled, shows the source + model translation inline here.
   - **Repeat button (`R`)**:
     - Available during `PLAYING`, `CHIME_WAIT`, or immediately after `CHIME_WAIT` before the user finishes recording (matching NAATI rule: repeat before interpreting).
     - Clicking Repeat replays the current segment audio, discards any in-progress recording for that segment, and increments `repeatsUsed`. Repeat #1 is marked free; repeat #2+ displays an amber warning badge (`Repeat #2 — may lose marks`).
   - **Optional Scratchpad toggle (`N`)**:
     - Hidden by default (banner reminds: *"Use blank paper & pen like the real exam, or press N for scratchpad"*).
     - When toggled open, shows a clean textarea + collapsible quick reference of the repo's note-taking symbols from `README.md` (`↑ ↓ → ← ✓ ✗ ? ! $ w/ w/o ∵ ∴ 2wk Dr appt gov`).
   - **Mock Exam transition**: after Dialogue 1 finishes, transitions directly to Dialogue 2 briefing (keeping the shared 20-min countdown running), then opens the combined Review screen for both dialogues at the end.

3. **Post-Dialogue Review view**:
   - Summary header: dialogue(s) completed, total time, repeats used (flagging >1 per dialogue), and self-check score tally.
   - Per-segment review cards (`1..N`):
     - Play original segment audio button (reuses `/api/audio/...`).
     - Play **your recorded interpretation** (`<audio controls>` from the recorded `Blob`).
     - Source text and Model translation side-by-side, with `<strong>` highlights on the bolded key details (numbers, dates, names, conditions).
     - 3-state self-rating toggle per segment: **Pass** / **Minor issue** (hesitation/register) / **Missed detail** (omission/distortion), updating the summary tally live (e.g., `12/14 clean`).
   - **Topic Traps panel** at the bottom: renders the topic's `## Traps` list so the user immediately checks false friends and register pitfalls for that domain.
   - **Retry Dialogue** / **New Mock Exam** / **Back to Topics** buttons.

### 6. README update
Add a brief `## Practice App` section (3–4 lines: install `edge-tts`, run `python3 app/server.py`, open `http://127.0.0.1:5050`) to `README.md` without altering exam rules or topic links.

## Critical files & anchors

- `scripts/check_dialogues.py` (lines 15–42): authoritative `SEG` regex and English-word-count logic to mirror in `app/parser.py`; do not modify this script.
- `topics/01-business.md` … `topics/12-social-services.md`: read-only data source (36 dialogues, 502 segments, 186 traps).
- `README.md` (lines 9–20, 78–91): exam flow rules (chime timing, 1 free repeat, 20-min timer, 2 different topics) and note-taking symbol table embedded in the UI scratchpad.

## Verification

1. **Parser self-check**: run a Python assert script (or `python3 -m app.parser`) verifying all 12 files load cleanly → `36 dialogues`, `502 segments`, every segment has non-empty `source_tts`, `translation_html`, valid `lang in ("EN", "VI")`, valid `gender in ("male", "female")`, and zero markdown/emoji artifacts (`🔵`, `🟢`, `🟡`, `<br>`, `**`) in `source_tts`.
2. **TTS & API check**: start `python3 app/server.py` locally, verify:
   - `GET /api/dialogues` returns HTTP 200 with 36 items.
   - `GET /api/audio/04-health-d3/1` returns HTTP 200 with `audio/mpeg`, non-zero bytes, and writes the cached file under `app/audio_cache/04-health-d3/`.
   - Second request to `GET /api/audio/04-health-d3/1` serves from cache without re-invoking TTS.
3. **Browser end-to-end check**: open `http://127.0.0.1:5050` in a real browser, verify Home picker renders all 12 topics / 36 dialogues, start a Practice dialogue and a Mock Exam, play segment 1, confirm chime/recording state transitions, repeat counter increments (1st free, 2nd warned), scratchpad toggles open/closed, and Review screen renders original audio + model translation + topic traps with zero console errors.
4. **Repo integrity**: run `python3 scripts/check_dialogues.py topics/*.md` to confirm zero `ERROR` lines and untouched dialogue files.

## Assumptions & contingencies

- **TTS network dependency**: `edge-tts` requires internet access the first time a segment is played (cached thereafter). If Microsoft Edge TTS endpoint is unreachable or rate-limited at runtime, the UI shows a non-blocking banner and offers a one-click toggle to use browser `speechSynthesis` (`en-AU` / `vi-VN`) so practice is never blocked.
- **Browser microphone**: `MediaRecorder` works on `http://127.0.0.1` (treated as a secure context by Chrome/Edge/Firefox). If running over WSL2 and accessed from Windows browser via `localhost:5050`, both `localhost` and `127.0.0.1` are secure contexts; if mic permission is denied, the app falls back to a speaking timer without recording.
- **No persistence across page reloads**: recordings and self-review tallies live in browser memory for the session (no database or saved audio files on disk).
