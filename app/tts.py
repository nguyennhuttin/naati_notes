"""Microsoft Edge Neural TTS synthesis with content-hashed disk cache."""
from __future__ import annotations

import asyncio
import hashlib
import os
import ssl
import threading
from pathlib import Path

import edge_tts
import edge_tts.communicate as _edge_comm

# edge-tts hardcodes certifi's CA bundle; respect SSL_CERT_FILE/REQUESTS_CA_BUNDLE (e.g. corporate proxies).
_ca_bundle = os.environ.get('SSL_CERT_FILE') or os.environ.get('REQUESTS_CA_BUNDLE')
if _ca_bundle and Path(_ca_bundle).is_file():
    _edge_comm._SSL_CTX = ssl.create_default_context(cafile=_ca_bundle)
VOICE_MAP: dict[tuple[str, str], str] = {
    ('EN', 'female'): 'en-AU-NatashaNeural',
    ('EN', 'male'): 'en-AU-WilliamNeural',
    ('VI', 'female'): 'vi-VN-HoaiMyNeural',
    ('VI', 'male'): 'vi-VN-NamMinhNeural',
}

_locks_guard = threading.Lock()
_key_locks: dict[str, threading.Lock] = {}


def _get_lock(key: str) -> threading.Lock:
    with _locks_guard:
        lock = _key_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _key_locks[key] = lock
        return lock


def voice_for(lang: str, gender: str) -> str:
    key = (lang, gender)
    if key not in VOICE_MAP:
        raise ValueError(f'unsupported voice key: {key!r}')
    return VOICE_MAP[key]


def segment_cache_path(
    dialogue_id: str,
    seg_index: int,
    text: str,
    lang: str,
    gender: str,
    cache_dir: Path,
) -> Path:
    voice = voice_for(lang, gender)
    digest = hashlib.sha256(f'{voice}:{text}'.encode('utf-8')).hexdigest()[:12]
    return cache_dir / dialogue_id / f'{seg_index:02d}-{digest}.mp3'


def is_segment_cached(
    dialogue_id: str,
    seg_index: int,
    text: str,
    lang: str,
    gender: str,
    cache_dir: Path,
) -> bool:
    p = segment_cache_path(dialogue_id, seg_index, text, lang, gender, cache_dir)
    return p.is_file() and p.stat().st_size > 0


async def _synthesize_to_file(text: str, voice: str, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f'.{target.name}.{os.getpid()}.{threading.get_ident()}.tmp')
    try:
        comm = edge_tts.Communicate(text, voice)
        await comm.save(str(tmp))
        if not tmp.is_file() or tmp.stat().st_size == 0:
            raise RuntimeError('edge-tts produced an empty audio file')
        os.replace(tmp, target)
    except Exception as exc:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
        raise RuntimeError(f'TTS synthesis failed for {voice}: {exc}') from exc


def get_segment_audio(
    dialogue_id: str,
    seg_index: int,
    text: str,
    lang: str,
    gender: str,
    cache_dir: Path,
) -> Path:
    """Return cached MP3 path for a segment, synthesizing via edge-tts on cache miss."""
    target = segment_cache_path(dialogue_id, seg_index, text, lang, gender, cache_dir)
    if target.is_file() and target.stat().st_size > 0:
        return target

    voice = voice_for(lang, gender)
    lock = _get_lock(str(target))
    with lock:
        if target.is_file() and target.stat().st_size > 0:
            return target
        asyncio.run(_synthesize_to_file(text, voice, target))
        return target


async def prefetch_segments(
    dialogue_id: str,
    segments: list[dict],
    cache_dir: Path,
    concurrency: int = 4,
) -> tuple[int, int]:
    """Synthesize any uncached segments for a dialogue. Returns (cached_count, total)."""
    sem = asyncio.Semaphore(concurrency)

    async def _one(seg: dict) -> bool:
        target = segment_cache_path(
            dialogue_id, seg['index'], seg['source_tts'], seg['lang'], seg['gender'], cache_dir
        )
        if target.is_file() and target.stat().st_size > 0:
            return True
        voice = voice_for(seg['lang'], seg['gender'])
        async with sem:
            if target.is_file() and target.stat().st_size > 0:
                return True
            await _synthesize_to_file(seg['source_tts'], voice, target)
            return True

    results = await asyncio.gather(*(_one(s) for s in segments), return_exceptions=True)
    cached = sum(1 for r in results if r is True)
    return cached, len(segments)
