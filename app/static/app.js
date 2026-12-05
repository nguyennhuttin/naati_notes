(() => {
  'use strict';

  const MOCK_EXAM_SECONDS = 20 * 60;
  const CHIME_DELAY_MS = 1500;

  const $ = (id) => document.getElementById(id);

  const state = {
    catalog: [],
    mode: 'practice', // 'practice' | 'mock'
    revealAfterSegment: false,
    useBrowserTTS: false,

    // Active session
    queue: [], // array of loaded full dialogue objects (1 for practice, 2 for mock)
    queueIdx: 0,
    segIdx: 0, // 0-based into current dialogue.segments
    phase: 'IDLE', // IDLE | PLAYING | CHIME_WAIT | RECORDING | READY_NEXT

    // Per-dialogue tracking: [{ dialogue, repeatsUsed, recordings: Map<segIndex, blobUrl>, ratings: Map<segIndex, 'pass'|'minor'|'miss'> }]
    results: [],

    // Timers
    sessionStartMs: 0,
    timerInterval: null,
    timerSecondsLeft: MOCK_EXAM_SECONDS,
    chimeTimeout: null,
    recStartMs: 0,
    recTickInterval: null,

    // Audio / Mic
    audioEl: new Audio(),
    audioCtx: null,
    micStream: null,
    micAvailable: null, // null | true | false
    mediaRecorder: null,
    recChunks: [],
    analyser: null,
    meterRaf: null,
    prefetched: new Set(),
  };

  // ---------- Views ----------
  function showView(name) {
    ['home', 'runner', 'transition', 'review'].forEach((v) => {
      $(`view-${v}`).classList.toggle('hidden', v !== name);
    });
    window.scrollTo(0, 0);
  }

  function showBanner(msg, type = 'warn') {
    const el = $('global-banner');
    el.className = `banner banner-${type}`;
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function clearBanner() {
    $('global-banner').classList.add('hidden');
  }

  // ---------- Web Audio Chime ----------
  function getAudioCtx() {
    if (!state.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) state.audioCtx = new Ctx();
    }
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function playChime() {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.28, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.26);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.28);
  }

  // ---------- Microphone & Recording ----------
  async function ensureMic() {
    if (state.micAvailable === true && state.micStream) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      state.micAvailable = false;
      showMicWarning('Microphone recording is unavailable in this browser. Running with speaking timer only.');
      return false;
    }
    try {
      state.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.micAvailable = true;
      $('mic-banner').classList.add('hidden');
      return true;
    } catch {
      state.micAvailable = false;
      showMicWarning('Microphone access was denied or no mic was found. Running with speaking timer only.');
      return false;
    }
  }

  function showMicWarning(msg) {
    const el = $('mic-banner');
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function startRecording(segIndex) {
    state.recStartMs = Date.now();
    $('rec-seconds').textContent = '0.0s';
    clearInterval(state.recTickInterval);
    state.recTickInterval = setInterval(() => {
      const secs = (Date.now() - state.recStartMs) / 1000;
      $('rec-seconds').textContent = `${secs.toFixed(1)}s`;
    }, 100);

    if (!state.micAvailable || !state.micStream) {
      $('mic-meter-bar').style.width = '4%';
      return;
    }

    state.recChunks = [];
    try {
      const mr = new MediaRecorder(state.micStream);
      mr.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) state.recChunks.push(e.data);
      };
      mr.start();
      state.mediaRecorder = mr;
      startMicMeter();
    } catch {
      state.mediaRecorder = null;
    }
  }

  function stopRecording(saveToSegIndex = null) {
    clearInterval(state.recTickInterval);
    state.recTickInterval = null;
    stopMicMeter();

    return new Promise((resolve) => {
      const mr = state.mediaRecorder;
      state.mediaRecorder = null;
      if (!mr || mr.state === 'inactive') {
        resolve(null);
        return;
      }
      mr.onstop = () => {
        if (saveToSegIndex !== null && state.recChunks.length > 0) {
          const blob = new Blob(state.recChunks, { type: mr.mimeType || 'audio/webm' });
          const url = URL.createObjectURL(blob);
          const curRes = state.results[state.queueIdx];
          const prev = curRes.recordings.get(saveToSegIndex);
          if (prev) URL.revokeObjectURL(prev);
          curRes.recordings.set(saveToSegIndex, url);
          resolve(url);
        } else {
          resolve(null);
        }
      };
      mr.stop();
    });
  }

  function startMicMeter() {
    const ctx = getAudioCtx();
    if (!ctx || !state.micStream) return;
    try {
      const src = ctx.createMediaStreamSource(state.micStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      state.analyser = analyser;
      const data = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!state.analyser) return;
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (let i = 0; i < data.length; i++) {
          const v = Math.abs(data[i] - 128) / 128;
          if (v > peak) peak = v;
        }
        const pct = Math.min(100, Math.max(4, Math.round(peak * 220)));
        $('mic-meter-bar').style.width = `${pct}%`;
        state.meterRaf = requestAnimationFrame(tick);
      };
      state.meterRaf = requestAnimationFrame(tick);
    } catch {
      // Non-fatal: meter simply stays idle
    }
  }

  function stopMicMeter() {
    if (state.meterRaf) cancelAnimationFrame(state.meterRaf);
    state.meterRaf = null;
    state.analyser = null;
    $('mic-meter-bar').style.width = '4%';
  }

  // ---------- Timers ----------
  function formatTime(totalSeconds) {
    const neg = totalSeconds < 0;
    const s = Math.abs(Math.floor(totalSeconds));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return `${neg ? '-' : ''}${mm}:${ss}`;
  }

  function startSessionTimer() {
    clearInterval(state.timerInterval);
    state.sessionStartMs = Date.now();
    state.timerSecondsLeft = MOCK_EXAM_SECONDS;
    updateTimerDisplay();
    state.timerInterval = setInterval(() => {
      if (state.mode === 'mock') {
        state.timerSecondsLeft -= 1;
      }
      updateTimerDisplay();
    }, 1000);
  }

  function stopSessionTimer() {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }

  function updateTimerDisplay() {
    const el = $('runner-timer');
    if (state.mode === 'mock') {
      const formatted = formatTime(state.timerSecondsLeft);
      el.textContent = formatted;
      el.classList.toggle('warn', state.timerSecondsLeft <= 180 && state.timerSecondsLeft > 0);
      el.classList.toggle('danger', state.timerSecondsLeft <= 0);
      const transTimer = $('trans-timer');
      if (transTimer) transTimer.textContent = formatted;
    } else {
      const elapsed = Math.floor((Date.now() - state.sessionStartMs) / 1000);
      el.textContent = formatTime(elapsed);
      el.classList.remove('warn', 'danger');
    }
  }

  // ---------- Catalog / Home ----------
  async function loadCatalog() {
    try {
      const res = await fetch('/api/dialogues');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.catalog = await res.json();
      renderHome();
    } catch (err) {
      showBanner(`Could not load dialogues from server: ${err.message}`, 'error');
    }
  }

  function renderHome() {
    $('dialogue-count-pill').textContent = `${state.catalog.length} dialogues · 12 topics`;
    const byTopic = new Map();
    for (const d of state.catalog) {
      const key = `${d.topic_num} – ${d.topic_name}`;
      if (!byTopic.has(key)) byTopic.set(key, []);
      byTopic.get(key).push(d);
    }

    const grid = $('topics-grid');
    grid.innerHTML = '';
    for (const [topicLabel, items] of byTopic.entries()) {
      const card = document.createElement('div');
      card.className = 'topic-card';
      const [num, ...rest] = topicLabel.split(' – ');
      const h3 = document.createElement('h3');
      h3.innerHTML = `<span class="topic-num">${num}</span> ${rest.join(' – ')}`;
      card.appendChild(h3);

      for (const d of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'dialogue-row';
        const d3Badge = d.dialogue_num === 3 ? '<span class="badge badge-d3">Exam-style</span>' : '';
        const cachedBadge = d.cached_segments === d.segment_count
          ? '<span class="badge badge-cached">Cached</span>'
          : (d.cached_segments > 0 ? `<span class="badge badge-cached">${d.cached_segments}/${d.segment_count} cached</span>` : '');
        btn.innerHTML = `
          <div class="dialogue-row-main">
            <div class="dialogue-row-title">D${d.dialogue_num}: ${escapeHtml(d.title)}</div>
            <div class="dialogue-row-meta">
              <span>${d.segment_count} segs · ${d.total_words}w</span>
              ${d3Badge}
              ${cachedBadge}
            </div>
          </div>
          <span aria-hidden="true">→</span>
        `;
        btn.addEventListener('click', () => startPractice(d.id));
        card.appendChild(btn);
      }
      grid.appendChild(card);
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---------- Session Startup ----------
  async function fetchDialogue(id) {
    const res = await fetch(`/api/dialogues/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`Failed to load ${id}`);
    return res.json();
  }

  function triggerPrefetchDialogue(dialogueId) {
    fetch(`/api/prefetch/${encodeURIComponent(dialogueId)}`, { method: 'POST' }).catch(() => {});
  }

  function prefetchSegmentAudio(dialogueId, segIndex) {
    const key = `${dialogueId}:${segIndex}`;
    if (state.prefetched.has(key) || state.useBrowserTTS) return;
    state.prefetched.add(key);
    fetch(`/api/audio/${encodeURIComponent(dialogueId)}/${segIndex}`).catch(() => {
      state.prefetched.delete(key);
    });
  }

  async function startPractice(dialogueId) {
    clearBanner();
    state.mode = 'practice';
    state.revealAfterSegment = $('opt-reveal-after').checked;
    try {
      const dlg = await fetchDialogue(dialogueId);
      await beginSession([dlg]);
    } catch (err) {
      showBanner(err.message, 'error');
    }
  }

  async function startMockExam() {
    clearBanner();
    state.mode = 'mock';
    state.revealAfterSegment = false;
    const d3Only = $('opt-d3-only').checked;
    const pool = d3Only ? state.catalog.filter((d) => d.dialogue_num === 3) : state.catalog;
    const topics = [...new Set(pool.map((d) => d.topic_slug))];
    if (topics.length < 2) {
      showBanner('Need at least 2 topics to start a mock exam.', 'error');
      return;
    }
    // Shuffle topics and pick 2 distinct topics
    for (let i = topics.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [topics[i], topics[j]] = [topics[j], topics[i]];
    }
    const pickFrom = (slug) => {
      const cands = pool.filter((d) => d.topic_slug === slug);
      return cands[Math.floor(Math.random() * cands.length)];
    };
    const d1 = pickFrom(topics[0]);
    const d2 = pickFrom(topics[1]);
    try {
      const [full1, full2] = await Promise.all([fetchDialogue(d1.id), fetchDialogue(d2.id)]);
      await beginSession([full1, full2]);
    } catch (err) {
      showBanner(err.message, 'error');
    }
  }

  async function beginSession(dialogues) {
    cleanupSessionAudio();
    state.queue = dialogues;
    state.queueIdx = 0;
    state.results = dialogues.map((dialogue) => ({
      dialogue,
      repeatsUsed: 0,
      recordings: new Map(),
      ratings: new Map(),
    }));
    startSessionTimer();
    loadCurrentDialogueIntoRunner();
    showView('runner');
    // Request mic without blocking runner transition (permission prompts can stay pending).
    ensureMic();
  }

  function currentDialogue() {
    return state.queue[state.queueIdx];
  }

  function currentSegment() {
    return currentDialogue().segments[state.segIdx];
  }

  function loadCurrentDialogueIntoRunner() {
    const dlg = currentDialogue();
    state.segIdx = 0;
    state.phase = 'IDLE';

    $('runner-mode-badge').textContent = state.mode === 'mock'
      ? `Mock Exam · Dialogue ${state.queueIdx + 1} / ${state.queue.length}`
      : 'Practice';
    $('runner-title').textContent = `${dlg.topic_num} ${dlg.topic_name} — D${dlg.dialogue_num}: ${dlg.title}`;
    $('brief-domain').textContent = dlg.domain;
    $('brief-en').textContent = dlg.english_speaker;
    $('brief-vi').textContent = dlg.vietnamese_speaker;
    $('brief-scenario').textContent = dlg.scenario;
    $('scratchpad-input').value = '';
    $('scratchpad-panel').classList.add('hidden');
    $('scratchpad-reminder').classList.remove('hidden');

    triggerPrefetchDialogue(dlg.id);
    renderStage();
  }

  // ---------- Runner State Machine ----------
  function renderStage() {
    const dlg = currentDialogue();
    const seg = currentSegment();
    const res = state.results[state.queueIdx];

    $('runner-progress').textContent = `Segment ${seg.index} / ${dlg.segment_count}`;

    // Repeats pill
    const repEl = $('runner-repeats');
    if (res.repeatsUsed === 0) {
      repEl.textContent = 'Free repeat: 1 left';
      repEl.className = 'stat-pill';
    } else if (res.repeatsUsed === 1) {
      repEl.textContent = 'Repeats used: 1 (further repeats penalised)';
      repEl.className = 'stat-pill warn';
    } else {
      repEl.textContent = `Repeat #${res.repeatsUsed} — may lose marks`;
      repEl.className = 'stat-pill danger';
    }

    // Speaker badge
    const spkEl = $('stage-speaker-badge');
    if (state.phase === 'IDLE') {
      spkEl.textContent = `Up next: ${seg.lang} — ${seg.speaker}`;
      spkEl.className = `lang-badge ${seg.lang.toLowerCase()}`;
    } else {
      spkEl.textContent = `${seg.lang} — ${seg.speaker}`;
      spkEl.className = `lang-badge ${seg.lang.toLowerCase()}`;
    }

    // Visual state
    $('playing-indicator').classList.toggle('hidden', state.phase !== 'PLAYING');
    $('chime-indicator').classList.toggle('hidden', state.phase !== 'CHIME_WAIT');
    $('rec-indicator').classList.toggle('hidden', state.phase !== 'RECORDING');
    $('idle-indicator').classList.toggle('hidden', state.phase !== 'IDLE' && state.phase !== 'READY_NEXT');

    const primaryBtn = $('btn-primary-action');
    const repeatBtn = $('btn-repeat');
    const isLastSeg = state.segIdx >= dlg.segment_count - 1;

    $('audio-error-box').classList.add('hidden');

    if (state.phase === 'IDLE') {
      $('stage-state-label').textContent = `Ready for segment ${seg.index}`;
      $('idle-message').textContent = `Press Play to hear segment ${seg.index} (${seg.lang}).`;
      primaryBtn.innerHTML = 'Play Segment <kbd>Space</kbd>';
      primaryBtn.disabled = false;
      repeatBtn.disabled = true;
    } else if (state.phase === 'PLAYING') {
      $('stage-state-label').textContent = 'Listening… take notes';
      primaryBtn.innerHTML = 'Listening…';
      primaryBtn.disabled = true;
      repeatBtn.disabled = false;
    } else if (state.phase === 'CHIME_WAIT') {
      $('stage-state-label').textContent = 'Pause before chime…';
      primaryBtn.innerHTML = 'Wait for chime…';
      primaryBtn.disabled = true;
      repeatBtn.disabled = false;
    } else if (state.phase === 'RECORDING') {
      $('stage-state-label').textContent = 'Interpret aloud now';
      primaryBtn.innerHTML = 'Finish Segment <kbd>Space</kbd>';
      primaryBtn.disabled = false;
      repeatBtn.disabled = false;
    } else if (state.phase === 'READY_NEXT') {
      $('stage-state-label').textContent = `Segment ${seg.index} complete`;
      $('idle-message').textContent = isLastSeg
        ? 'Final segment recorded. Proceed to finish this dialogue.'
        : `Segment ${seg.index} recorded. Ready for segment ${seg.index + 1}.`;
      primaryBtn.innerHTML = isLastSeg
        ? (state.mode === 'mock' && state.queueIdx === 0 ? 'Continue to Dialogue 2 <kbd>Space</kbd>' : 'Finish & Review <kbd>Space</kbd>')
        : 'Next Segment <kbd>Space</kbd>';
      primaryBtn.disabled = false;
      repeatBtn.disabled = state.mode !== 'practice';
    }

    // Practice reveal / peek
    const showRevealInline = state.mode === 'practice' && state.phase === 'READY_NEXT' && state.revealAfterSegment;
    const showPeekBar = state.mode === 'practice' && state.phase === 'READY_NEXT' && !state.revealAfterSegment;
    $('practice-reveal').classList.toggle('hidden', !showRevealInline);
    $('peek-bar').classList.toggle('hidden', !showPeekBar);
    if (showRevealInline) {
      populateReveal(seg);
    }
  }

  function populateReveal(seg) {
    $('reveal-src-lang').textContent = `${seg.lang} · ${seg.speaker}`;
    $('reveal-src-text').innerHTML = seg.source_html;
    $('reveal-tr-text').innerHTML = seg.translation_html;
  }

  async function playCurrentSegment() {
    const dlg = currentDialogue();
    const seg = currentSegment();
    clearTimeout(state.chimeTimeout);
    stopAudioPlayback();

    state.phase = 'PLAYING';
    renderStage();

    // Prefetch next segment while current plays
    if (state.segIdx + 1 < dlg.segment_count) {
      prefetchSegmentAudio(dlg.id, dlg.segments[state.segIdx + 1].index);
    }

    if (state.useBrowserTTS) {
      playViaBrowserTTS(seg);
      return;
    }

    const url = `/api/audio/${encodeURIComponent(dlg.id)}/${seg.index}`;
    state.audioEl.onended = () => onSegmentAudioEnded();
    state.audioEl.onerror = () => {
      state.phase = 'IDLE';
      renderStage();
      $('audio-error-msg').textContent = 'Edge TTS audio failed (offline or rate-limited).';
      $('audio-error-box').classList.remove('hidden');
    };
    state.audioEl.src = url;
    try {
      await state.audioEl.play();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      state.phase = 'IDLE';
      renderStage();
      $('audio-error-msg').textContent = 'Audio playback was blocked or failed. Click Retry or switch to Browser TTS.';
      $('audio-error-box').classList.remove('hidden');
    }
  }

  function playViaBrowserTTS(seg) {
    if (!('speechSynthesis' in window)) {
      $('audio-error-msg').textContent = 'Browser speechSynthesis is not supported.';
      $('audio-error-box').classList.remove('hidden');
      state.phase = 'IDLE';
      renderStage();
      return;
    }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(seg.source_tts);
    u.lang = seg.lang === 'EN' ? 'en-AU' : 'vi-VN';
    u.onend = () => onSegmentAudioEnded();
    u.onerror = () => {
      state.phase = 'IDLE';
      renderStage();
      $('audio-error-msg').textContent = 'Browser TTS failed.';
      $('audio-error-box').classList.remove('hidden');
    };
    window.speechSynthesis.speak(u);
  }

  function onSegmentAudioEnded() {
    if (state.phase !== 'PLAYING') return;
    state.phase = 'CHIME_WAIT';
    renderStage();
    state.chimeTimeout = setTimeout(() => {
      if (state.phase !== 'CHIME_WAIT') return;
      playChime();
      state.phase = 'RECORDING';
      startRecording(currentSegment().index);
      renderStage();
    }, CHIME_DELAY_MS);
  }

  async function handlePrimaryAction() {
    if (state.phase === 'IDLE') {
      await playCurrentSegment();
    } else if (state.phase === 'RECORDING') {
      await stopRecording(currentSegment().index);
      state.phase = 'READY_NEXT';
      renderStage();
    } else if (state.phase === 'READY_NEXT') {
      const dlg = currentDialogue();
      if (state.segIdx < dlg.segment_count - 1) {
        state.segIdx += 1;
        state.phase = 'IDLE';
        renderStage();
        await playCurrentSegment();
      } else {
        await finishCurrentDialogue();
      }
    }
  }

  async function handleRepeat() {
    const allowed = state.mode === 'practice'
      ? ['PLAYING', 'CHIME_WAIT', 'RECORDING', 'READY_NEXT']
      : ['PLAYING', 'CHIME_WAIT', 'RECORDING'];
    if (!allowed.includes(state.phase)) return;
    clearTimeout(state.chimeTimeout);
    stopAudioPlayback();
    if (state.phase === 'RECORDING') {
      await stopRecording(null); // discard in-progress recording
    }
    state.results[state.queueIdx].repeatsUsed += 1;
    await playCurrentSegment();
  }

  function stopAudioPlayback() {
    state.audioEl.onended = null;
    state.audioEl.onerror = null;
    state.audioEl.pause();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }

  async function finishCurrentDialogue() {
    clearTimeout(state.chimeTimeout);
    stopAudioPlayback();
    await stopRecording(null);

    if (state.queueIdx < state.queue.length - 1) {
      state.queueIdx += 1;
      const next = currentDialogue();
      $('trans-title').textContent = `Up Next: ${next.topic_num} ${next.topic_name} — D${next.dialogue_num}: ${next.title}`;
      $('trans-scenario').textContent = next.scenario;
      $('trans-domain').textContent = next.domain;
      $('trans-en').textContent = next.english_speaker;
      $('trans-vi').textContent = next.vietnamese_speaker;
      updateTimerDisplay();
      triggerPrefetchDialogue(next.id);
      showView('transition');
    } else {
      stopSessionTimer();
      renderReview();
      showView('review');
    }
  }

  // ---------- Review View ----------
  function renderReview() {
    const elapsedSec = Math.floor((Date.now() - state.sessionStartMs) / 1000);
    $('review-mode-badge').textContent = state.mode === 'mock' ? 'Mock Exam Review' : 'Practice Review';
    $('review-title').textContent = state.results.map((r) => `D${r.dialogue.dialogue_num}: ${r.dialogue.title}`).join('  +  ');
    $('btn-retry-dialogue').classList.toggle('hidden', state.mode === 'mock');

    const container = $('review-dialogues-container');
    container.innerHTML = '';

    state.results.forEach((res, rIdx) => {
      const d = res.dialogue;
      const card = document.createElement('div');
      card.className = 'review-dialogue-card';

      const repeatFlag = res.repeatsUsed > 1
        ? `<span class="badge badge-warn">Repeats: ${res.repeatsUsed} (over 1 free limit)</span>`
        : `<span class="pill">Repeats: ${res.repeatsUsed} / 1 free</span>`;

      card.innerHTML = `
        <div class="seg-review-top">
          <div>
            <strong>${escapeHtml(d.topic_num + ' ' + d.topic_name)} — Dialogue ${d.dialogue_num}: ${escapeHtml(d.title)}</strong>
            <div class="muted" style="font-size:13px">${escapeHtml(d.scenario)}</div>
          </div>
          ${repeatFlag}
        </div>
      `;

      for (const seg of d.segments) {
        const segCard = document.createElement('div');
        segCard.className = 'seg-review-card';
        const recUrl = res.recordings.get(seg.index);
        const recHtml = recUrl
          ? `<audio controls src="${recUrl}" aria-label="Your recording for segment ${seg.index}"></audio>`
          : '<span class="muted" style="font-size:12.5px">No recording captured</span>';

        segCard.innerHTML = `
          <div class="seg-review-top">
            <span class="lang-badge ${seg.lang.toLowerCase()}">#${seg.index} · ${seg.lang} — ${escapeHtml(seg.speaker)} (${seg.words}w)</span>
            <div class="rating-group" data-ridx="${rIdx}" data-seg="${seg.index}">
              <button type="button" class="rate-btn" data-val="pass">Pass</button>
              <button type="button" class="rate-btn" data-val="minor">Minor issue</button>
              <button type="button" class="rate-btn" data-val="miss">Missed detail</button>
            </div>
          </div>
          <div class="seg-audio-row">
            <button type="button" class="btn btn-sm btn-secondary play-orig-btn" data-dlg="${escapeHtml(d.id)}" data-seg="${seg.index}">▶ Original audio</button>
            ${recHtml}
          </div>
          <div class="reveal-grid">
            <div>
              <div class="sub-label">Source (${seg.lang})</div>
              <p>${seg.source_html}</p>
            </div>
            <div>
              <div class="sub-label">Model translation</div>
              <p>${seg.translation_html}</p>
            </div>
          </div>
        `;
        card.appendChild(segCard);
      }

      // Topic traps panel
      if (d.traps && d.traps.length > 0) {
        const trapsBox = document.createElement('div');
        trapsBox.className = 'traps-box';
        trapsBox.innerHTML = `
          <h4>Topic Traps — ${escapeHtml(d.topic_name)}</h4>
          <ul>${d.traps.map((t) => `<li>${t}</li>`).join('')}</ul>
        `;
        card.appendChild(trapsBox);
      }

      container.appendChild(card);
    });

    // Wire original audio buttons
    container.querySelectorAll('.play-orig-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dlgId = btn.dataset.dlg;
        const segNum = btn.dataset.seg;
        stopAudioPlayback();
        state.audioEl.src = `/api/audio/${encodeURIComponent(dlgId)}/${segNum}`;
        state.audioEl.play().catch(() => {});
      });
    });

    // Wire 3-state rating buttons
    container.querySelectorAll('.rating-group').forEach((grp) => {
      const rIdx = Number(grp.dataset.ridx);
      const segNum = Number(grp.dataset.seg);
      grp.querySelectorAll('.rate-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const val = btn.dataset.val;
          const map = state.results[rIdx].ratings;
          if (map.get(segNum) === val) {
            map.delete(segNum);
          } else {
            map.set(segNum, val);
          }
          grp.querySelectorAll('.rate-btn').forEach((b) => {
            b.classList.remove('active-pass', 'active-minor', 'active-miss');
            if (map.get(segNum) === b.dataset.val) {
              b.classList.add(`active-${b.dataset.val}`);
            }
          });
          updateReviewSummary(elapsedSec);
        });
      });
    });

    updateReviewSummary(elapsedSec);
  }

  function updateReviewSummary(elapsedSec) {
    const totalSegs = state.results.reduce((acc, r) => acc + r.dialogue.segment_count, 0);
    const totalRepeats = state.results.reduce((acc, r) => acc + r.repeatsUsed, 0);
    let pass = 0, minor = 0, miss = 0;
    for (const r of state.results) {
      for (const v of r.ratings.values()) {
        if (v === 'pass') pass += 1;
        else if (v === 'minor') minor += 1;
        else if (v === 'miss') miss += 1;
      }
    }
    const rated = pass + minor + miss;
    $('review-summary').innerHTML = `
      <div class="summary-stat"><div class="k">Time</div><div class="v">${formatTime(elapsedSec)}</div></div>
      <div class="summary-stat"><div class="k">Repeats used</div><div class="v">${totalRepeats}</div></div>
      <div class="summary-stat"><div class="k">Self-check</div><div class="v">${pass}/${totalSegs} clean</div></div>
      <div class="summary-stat"><div class="k">Issues flagged</div><div class="v">${minor} minor · ${miss} missed</div></div>
      <div class="summary-stat"><div class="k">Rated</div><div class="v">${rated}/${totalSegs}</div></div>
    `;
  }

  // ---------- Cleanup ----------
  function cleanupSessionAudio() {
    clearTimeout(state.chimeTimeout);
    stopSessionTimer();
    stopAudioPlayback();
    stopMicMeter();
    if (state.mediaRecorder && state.mediaRecorder.state !== 'inactive') {
      try { state.mediaRecorder.stop(); } catch {}
    }
    state.mediaRecorder = null;
    for (const r of state.results) {
      for (const url of r.recordings.values()) {
        URL.revokeObjectURL(url);
      }
    }
  }

  function toggleScratchpad() {
    const panel = $('scratchpad-panel');
    const willOpen = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !willOpen);
    $('scratchpad-reminder').classList.toggle('hidden', willOpen);
    if (willOpen) $('scratchpad-input').focus();
  }

  // ---------- Event Wiring ----------
  $('home-brand').addEventListener('click', () => {
    cleanupSessionAudio();
    showView('home');
    loadCatalog();
  });

  $('browser-tts-toggle').addEventListener('change', (e) => {
    state.useBrowserTTS = e.target.checked;
  });

  $('btn-start-mock').addEventListener('click', startMockExam);
  $('btn-primary-action').addEventListener('click', handlePrimaryAction);
  $('btn-repeat').addEventListener('click', handleRepeat);
  $('btn-toggle-scratchpad').addEventListener('click', toggleScratchpad);

  $('btn-toggle-symbols').addEventListener('click', () => {
    $('symbols-ref').classList.toggle('hidden');
  });
  $('btn-clear-scratchpad').addEventListener('click', () => {
    $('scratchpad-input').value = '';
    $('scratchpad-input').focus();
  });

  $('btn-retry-audio').addEventListener('click', () => playCurrentSegment());
  $('btn-use-browser-tts').addEventListener('click', () => {
    state.useBrowserTTS = true;
    $('browser-tts-toggle').checked = true;
    playCurrentSegment();
  });

  $('btn-peek-open').addEventListener('click', () => {
    populateReveal(currentSegment());
    $('practice-reveal').classList.remove('hidden');
    $('peek-bar').classList.add('hidden');
  });
  $('btn-peek-toggle').addEventListener('click', () => {
    $('practice-reveal').classList.add('hidden');
    if (state.mode === 'practice' && state.phase === 'READY_NEXT') {
      $('peek-bar').classList.remove('hidden');
    }
  });

  $('btn-quit-runner').addEventListener('click', () => {
    cleanupSessionAudio();
    showView('home');
    loadCatalog();
  });

  $('btn-start-next-dialogue').addEventListener('click', () => {
    loadCurrentDialogueIntoRunner();
    showView('runner');
  });

  $('btn-retry-dialogue').addEventListener('click', () => {
    if (state.queue[0]) startPractice(state.queue[0].id);
  });
  $('btn-new-mock').addEventListener('click', startMockExam);
  $('btn-back-home').addEventListener('click', () => {
    cleanupSessionAudio();
    showView('home');
    loadCatalog();
  });

  // Keyboard shortcuts while in runner (ignored when typing in scratchpad)
  document.addEventListener('keydown', (e) => {
    if ($('view-runner').classList.contains('hidden')) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      if (e.key === 'Escape') {
        e.target.blur();
      }
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      if (!$('btn-primary-action').disabled) handlePrimaryAction();
    } else if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      if (!$('btn-repeat').disabled) handleRepeat();
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      toggleScratchpad();
    }
  });

  // Boot
  loadCatalog();
})();
