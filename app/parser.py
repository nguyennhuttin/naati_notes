"""Parse NAATI CCL topic markdown files into structured dialogues."""
from __future__ import annotations

import html
import re
from pathlib import Path

# Mirrors scripts/check_dialogues.py
SEG_RE = re.compile(r'^\*\*\[(\d+)\] (.+?) — (EN|VI), (\d+) words?:\*\* (.+)$')
TOPIC_RE = re.compile(r'^# (\d+) – (.+)$')
DIALOGUE_RE = re.compile(r'^## Dialogue (\d+) – (.+)$')
TABLE_ROW_RE = re.compile(r'^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|$')
BR_RE = re.compile(r'<br\s*/?>', re.IGNORECASE)
EMOJI_RE = re.compile(r'[🔵🟢🟡]')
BOLD_SPAN_RE = re.compile(r'\*\*(.+?)\*\*')
ITALIC_SPAN_RE = re.compile(r'(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)')


def _strip_edge_markers(text: str) -> str:
    text = BR_RE.sub('', text)
    text = EMOJI_RE.sub('', text)
    return text.strip()


def clean_text_for_tts(raw: str) -> str:
    """Return plain spoken text with markdown, <br>, and colour markers removed."""
    s = _strip_edge_markers(raw)
    s = s.replace('*', '')
    return re.sub(r'\s+', ' ', s).strip()


def extract_key_terms(raw: str) -> list[str]:
    """Extract bolded (**...**) key details as plain strings."""
    cleaned = _strip_edge_markers(raw)
    terms: list[str] = []
    # Walk ** delimiters to tolerate occasional nested ** in source markdown.
    parts = cleaned.split('**')
    for i in range(1, len(parts), 2):
        term = parts[i].replace('*', '').strip()
        if term:
            terms.append(term)
    return terms


def _format_inline_html(raw: str, *, allow_italic: bool = False) -> str:
    """Escape HTML and render **bold** (and optionally *italic*) safely."""
    s = html.escape(_strip_edge_markers(raw), quote=False)
    # Collapse nested ** inside bold spans (e.g. **thuốc giảm **đau** như paracetamol**)
    # by converting balanced ** pairs sequentially and removing any stray **.
    out: list[str] = []
    parts = s.split('**')
    for idx, part in enumerate(parts):
        if idx % 2 == 1 and idx < len(parts) - 1:
            out.append(f'<strong>{part}</strong>')
        else:
            out.append(part)
    rendered = ''.join(out).replace('**', '')
    if allow_italic:
        rendered = ITALIC_SPAN_RE.sub(r'<em>\1</em>', rendered)
    return rendered


def _detect_gender(speaker_meta: str) -> str:
    return 'female' if 'female' in speaker_meta.lower() else 'male'


def parse_topic_file(path: Path) -> list[dict]:
    """Parse one topics/NN-<slug>.md file into a list of dialogue dicts."""
    lines = path.read_text(encoding='utf-8').splitlines()
    topic_num: str | None = None
    topic_name: str | None = None
    topic_slug = path.stem

    dialogues: list[dict] = []
    traps: list[str] = []
    current: dict | None = None
    in_traps = False

    i = 0
    while i < len(lines):
        line = lines[i]
        lineno = i + 1

        if topic_num is None:
            tm = TOPIC_RE.match(line)
            if tm:
                topic_num, topic_name = tm.group(1), tm.group(2).strip()
                i += 1
                continue

        if line.strip() == '## Traps':
            current = None
            in_traps = True
            i += 1
            continue

        if in_traps:
            if line.startswith('## '):
                in_traps = False
            else:
                stripped = line.strip()
                if stripped.startswith('- '):
                    traps.append(_format_inline_html(stripped[2:].strip(), allow_italic=True))
                i += 1
                continue

        dm = DIALOGUE_RE.match(line)
        if dm:
            d_num = int(dm.group(1))
            current = {
                'id': f'{topic_slug}-d{d_num}',
                'topic_num': topic_num,
                'topic_name': topic_name,
                'topic_slug': topic_slug,
                'dialogue_num': d_num,
                'title': dm.group(2).strip(),
                'domain': '',
                'english_speaker': '',
                'vietnamese_speaker': '',
                'scenario': '',
                'segments': [],
                '_line': lineno,
            }
            dialogues.append(current)
            i += 1
            continue

        if current is not None and not current['segments']:
            rm = TABLE_ROW_RE.match(line)
            if rm:
                key, val = rm.group(1).strip().lower(), rm.group(2).strip()
                if key == 'domain':
                    current['domain'] = val
                elif key == 'english speaker':
                    current['english_speaker'] = val
                elif key == 'vietnamese speaker':
                    current['vietnamese_speaker'] = val
                elif key == 'scenario':
                    current['scenario'] = val
                i += 1
                continue

        sm = SEG_RE.match(line)
        if sm:
            if current is None:
                raise ValueError(f'{path}:{lineno}: segment outside any dialogue')
            seg_idx, raw_speaker, lang, stated_words, raw_src = sm.groups()
            tr_line = lines[i + 1] if i + 1 < len(lines) else ''
            if not tr_line.startswith('→ *') or not tr_line.rstrip().endswith('*'):
                raise ValueError(f'{path}:{lineno + 1}: missing or malformed translation line')
            raw_tr = tr_line[2:].strip()
            if raw_tr.startswith('*') and raw_tr.endswith('*') and len(raw_tr) >= 2:
                raw_tr = raw_tr[1:-1]

            speaker = _strip_edge_markers(raw_speaker)
            en_gender = _detect_gender(current['english_speaker'])
            vi_gender = _detect_gender(current['vietnamese_speaker'])
            gender = en_gender if lang == 'EN' else vi_gender

            key_terms = extract_key_terms(raw_src)
            for term in extract_key_terms(raw_tr):
                if term not in key_terms:
                    key_terms.append(term)

            current['segments'].append({
                'index': int(seg_idx),
                'speaker': speaker,
                'lang': lang,
                'words': int(stated_words),
                'gender': gender,
                'source_tts': clean_text_for_tts(raw_src),
                'source_html': _format_inline_html(raw_src),
                'translation_html': _format_inline_html(raw_tr),
                'key_terms': key_terms,
            })
            i += 2
            continue

        i += 1

    if topic_num is None or topic_name is None:
        raise ValueError(f'{path}:1: missing topic heading "# NN – Topic"')

    for d in dialogues:
        dline = d.pop('_line')
        for req in ('domain', 'english_speaker', 'vietnamese_speaker', 'scenario'):
            if not d[req]:
                raise ValueError(f'{path}:{dline}: dialogue {d["id"]} missing metadata "{req}"')
        if not d['segments']:
            raise ValueError(f'{path}:{dline}: dialogue {d["id"]} has no segments')
        d['en_words'] = sum(s['words'] for s in d['segments'] if s['lang'] == 'EN')
        d['vi_words'] = sum(s['words'] for s in d['segments'] if s['lang'] == 'VI')
        d['total_words'] = d['en_words'] + d['vi_words']
        d['segment_count'] = len(d['segments'])
        d['traps'] = traps

    return dialogues


def load_all_dialogues(topics_dir: Path) -> list[dict]:
    """Load and return all dialogues from sorted topics/*.md files."""
    dialogues: list[dict] = []
    for path in sorted(topics_dir.glob('*.md')):
        dialogues.extend(parse_topic_file(path))
    return dialogues


if __name__ == '__main__':
    repo_root = Path(__file__).resolve().parent.parent
    all_dialogues = load_all_dialogues(repo_root / 'topics')
    total_segs = sum(len(d['segments']) for d in all_dialogues)
    total_traps = sum(len(d['traps']) for d in all_dialogues if d['dialogue_num'] == 1)

    assert len(all_dialogues) == 36, f'expected 36 dialogues, got {len(all_dialogues)}'
    assert total_segs == 502, f'expected 502 segments, got {total_segs}'
    bad_tokens = ('🔵', '🟢', '🟡', '<br', '**')
    for d in all_dialogues:
        assert d['id'] and d['scenario'] and d['traps'], f'incomplete dialogue {d["id"]}'
        for seg in d['segments']:
            assert seg['source_tts'], f'empty source_tts in {d["id"]} seg {seg["index"]}'
            assert seg['translation_html'], f'empty translation in {d["id"]} seg {seg["index"]}'
            assert seg['lang'] in ('EN', 'VI')
            assert seg['gender'] in ('male', 'female')
            for tok in bad_tokens:
                assert tok not in seg['source_tts'], f'artifact {tok!r} in {d["id"]} seg {seg["index"]}'

    print(f'OK: {len(all_dialogues)} dialogues, {total_segs} segments, {total_traps} topic traps')
