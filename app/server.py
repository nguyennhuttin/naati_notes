"""Local Flask server for the NAATI CCL Exam Simulator."""
from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path

from flask import Flask, jsonify, send_file, send_from_directory

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from app.parser import load_all_dialogues  # noqa: E402
from app.tts import get_segment_audio, is_segment_cached, prefetch_segments  # noqa: E402

TOPICS_DIR = REPO_ROOT / 'topics'
STATIC_DIR = Path(__file__).resolve().parent / 'static'
CACHE_DIR = Path(__file__).resolve().parent / 'audio_cache'

app = Flask(__name__, static_folder=str(STATIC_DIR), static_url_path='/static')

_DIALOGUES = load_all_dialogues(TOPICS_DIR)
_DIALOGUE_BY_ID = {d['id']: d for d in _DIALOGUES}


def _cached_count(d: dict) -> int:
    return sum(
        1
        for seg in d['segments']
        if is_segment_cached(d['id'], seg['index'], seg['source_tts'], seg['lang'], seg['gender'], CACHE_DIR)
    )


@app.get('/')
def index():
    return send_from_directory(STATIC_DIR, 'index.html')


@app.get('/api/dialogues')
def list_dialogues():
    items = [
        {
            'id': d['id'],
            'topic_num': d['topic_num'],
            'topic_name': d['topic_name'],
            'topic_slug': d['topic_slug'],
            'dialogue_num': d['dialogue_num'],
            'title': d['title'],
            'domain': d['domain'],
            'english_speaker': d['english_speaker'],
            'vietnamese_speaker': d['vietnamese_speaker'],
            'scenario': d['scenario'],
            'segment_count': d['segment_count'],
            'en_words': d['en_words'],
            'vi_words': d['vi_words'],
            'total_words': d['total_words'],
            'cached_segments': _cached_count(d),
        }
        for d in _DIALOGUES
    ]
    return jsonify(items)


@app.get('/api/dialogues/<dialogue_id>')
def get_dialogue(dialogue_id: str):
    d = _DIALOGUE_BY_ID.get(dialogue_id)
    if d is None:
        return jsonify({'error': f'Unknown dialogue: {dialogue_id}'}), 404
    return jsonify({**d, 'cached_segments': _cached_count(d)})


@app.get('/api/audio/<dialogue_id>/<int:seg_index>')
def get_audio(dialogue_id: str, seg_index: int):
    d = _DIALOGUE_BY_ID.get(dialogue_id)
    if d is None:
        return jsonify({'error': f'Unknown dialogue: {dialogue_id}'}), 404
    seg = next((s for s in d['segments'] if s['index'] == seg_index), None)
    if seg is None:
        return jsonify({'error': f'Unknown segment {seg_index} in {dialogue_id}'}), 404

    try:
        path = get_segment_audio(
            dialogue_id,
            seg['index'],
            seg['source_tts'],
            seg['lang'],
            seg['gender'],
            CACHE_DIR,
        )
    except RuntimeError as exc:
        return jsonify({'error': str(exc)}), 502

    resp = send_file(path, mimetype='audio/mpeg', conditional=True)
    resp.headers['Cache-Control'] = 'public, max-age=31536000'
    return resp


@app.post('/api/prefetch/<dialogue_id>')
def prefetch_dialogue(dialogue_id: str):
    d = _DIALOGUE_BY_ID.get(dialogue_id)
    if d is None:
        return jsonify({'error': f'Unknown dialogue: {dialogue_id}'}), 404
    cached, total = asyncio.run(prefetch_segments(dialogue_id, d['segments'], CACHE_DIR, concurrency=4))
    return jsonify({'dialogue_id': dialogue_id, 'total': total, 'cached': cached})


async def _pregenerate_all() -> None:
    total_done = 0
    total_all = sum(d['segment_count'] for d in _DIALOGUES)
    for d in _DIALOGUES:
        cached, count = await prefetch_segments(d['id'], d['segments'], CACHE_DIR, concurrency=4)
        total_done += cached
        print(f'[{total_done}/{total_all}] {d["id"]}: {cached}/{count} cached', flush=True)


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description='NAATI CCL Exam Simulator server')
    ap.add_argument('--pregenerate', action='store_true', help='Pre-cache MP3s for all dialogues and exit')
    ap.add_argument('--port', type=int, default=int(os.environ.get('PORT', '5050')))
    args = ap.parse_args()

    if args.pregenerate:
        asyncio.run(_pregenerate_all())
        sys.exit(0)

    print(f'NAATI CCL Simulator running at http://127.0.0.1:{args.port} ({len(_DIALOGUES)} dialogues)')
    app.run(host='127.0.0.1', port=args.port, threaded=True)
