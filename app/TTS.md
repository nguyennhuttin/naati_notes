# TTS Architecture & Tradeoffs

Technical reference for how speech synthesis works in `app/`.

## Overview

The practice app uses **cloud neural TTS on cache miss** (`edge-tts` → Microsoft Edge Read Aloud service) backed by a **local MP3 disk cache**, plus an optional **local browser fallback** (`window.speechSynthesis`). No local TTS model weights are shipped or downloaded.

```mermaid
flowchart LR
  UI[Browser app.js] -->|default| API["GET /api/audio/&lt;dialogue_id&gt;/&lt;seg&gt;"]
  API -->|cache hit| Disk[(app/audio_cache/*.mp3)]
  API -->|cache miss| Edge[edge-tts → Microsoft Edge TTS]
  Edge -->|atomic write| Disk
  UI -->|Browser TTS fallback| WebSpeech[window.speechSynthesis]
```

## Primary Engine: Microsoft Edge Neural TTS (`app/tts.py`)

- **Library:** `edge-tts` streams segment text over TLS WebSocket (`wss://`) to Microsoft Edge's online Read Aloud backend (the same underlying Azure Neural TTS voices, accessed without an API key or Azure account).
- **Voices:** Selected from `VOICE_MAP` (`app/tts.py`) using segment language and speaker gender parsed from `topics/*.md`:

| Language | Gender | Voice |
|---|---|---|
| EN | female | `en-AU-NatashaNeural` |
| EN | male | `en-AU-WilliamNeural` |
| VI | female | `vi-VN-HoaiMyNeural` |
| VI | male | `vi-VN-NamMinhNeural` |

- **Text preparation:** `app/parser.py` (`clean_text_for_tts`) strips Markdown emphasis, `<br>`, and speaker emojis before synthesis so only spoken text is sent.

## Caching & Concurrency

- **Path format:** `app/audio_cache/<dialogue_id>/<NN>-<sha256[:12]>.mp3`, where the hash covers `"{voice}:{text}"`. Editing a dialogue line invalidates only that segment's MP3.
- **Atomic writes & locking:** `_synthesize_to_file` writes to a temp file and swaps it in with `os.replace`. `get_segment_audio` guards each target path with a per-key `threading.Lock` so concurrent play + prefetch requests do not duplicate synthesis.
- **Serving:** `GET /api/audio/<dialogue_id>/<seg_index>` (`app/server.py`) returns the MP3 with `Cache-Control: public, max-age=31536000` (or HTTP `502` JSON on synthesis failure).
- **Pre-caching:**
  - Per-dialogue: `POST /api/prefetch/<dialogue_id>` (concurrency 4 via `asyncio.Semaphore`).
  - Full offline pack: `python3 app/server.py --pregenerate` caches all 502 segments across all 36 dialogues. Once cached, playback is completely offline.

## Fallback Engine: Browser Web Speech API (`app/static/app.js`)

- Enabled via the **Browser TTS fallback** toggle in the top bar (or the **Use Browser TTS** button shown on an audio load error).
- Uses `window.speechSynthesis` with OS/browser-installed voices (`playViaBrowserTTS`). Works offline with zero cache, at lower and OS-dependent voice quality.

## Security, Privacy & Reliability

- **Transport security:** `edge-tts` connects over TLS (`wss://`). `app/tts.py` also honors `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` so certificate verification works behind corporate proxies (overriding `edge-tts`'s default `certifi` bundle).
- **Data privacy:** On cache miss, segment text is transmitted to Microsoft's servers. Acceptable for generic NAATI study dialogues in `topics/*.md`; do not feed confidential or personal text into it.
- **Operational risk:** The Edge Read Aloud endpoint is **unofficial and reverse-engineered**, with no SLA. Microsoft periodically rotates client tokens/headers or rate-limits requests, which can break cache misses until `edge-tts` is upgraded. Running `--pregenerate` eliminates this dependency during study sessions.

## Alternatives & Industry Context

| Use case | Typical standard | Tradeoffs |
|---|---|---|
| Local personal study tools (this repo) | `edge-tts` + local MP3 cache | Free, minimal install, strong `en-AU` and `vi-VN` neural voices; unofficial endpoint |
| Production / commercial apps | **Azure AI Speech** (official paid API for the same voices), Google Cloud TTS, AWS Polly, OpenAI TTS, ElevenLabs | Requires API key and billing; documented SLA and commercial terms |
| Fully offline / private local TTS | **Piper** (ONNX, ~50–100 MB/voice, has `vi_VN`), **Kokoro** (strong EN, limited VI), heavier neural models (XTTS, F5-TTS) | No network calls; requires downloading models and trades off Vietnamese/Australian quality or CPU/GPU overhead |
| Zero-dependency browser fallback | Web Speech API (`window.speechSynthesis`) | Built into browsers; robotic/inconsistent across OSes |
