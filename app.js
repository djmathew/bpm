/* app.js: the screen. Uses BPMCore (engine) and Platform (adapter) only. */
(function () {
  'use strict';
  const C = window.BPMCore, P = window.Platform;
  const $ = (id) => document.getElementById(id);

  const state = {
    mode: 'listen',
    rangeKey: P.store.get('bpm.range', '100-180'),
    reading: null,   // { bpm, source, label, confidence, stability, status }
    mult: 1,
    saved: P.store.get('bpm.saved', []),
  };
  if (!C.RANGES[state.rangeKey]) state.rangeKey = '100-180';

  // ---------- readout ----------
  const meter = $('meter');
  for (let i = 0; i < 10; i++) meter.appendChild(document.createElement('i'));

  function shown() {
    return state.reading && state.reading.bpm ? state.reading.bpm * state.mult : null;
  }

  function renderReadout() {
    const r = state.reading, v = shown();
    const bpmEl = $('bpm');
    bpmEl.textContent = v ? v.toFixed(1) : (r ? '\u2026' : 'Ready');
    bpmEl.classList.toggle('ready', !v);
    bpmEl.classList.toggle('dim', !!v && r && r.status !== 'locked' && r.status !== 'done');
    $('unit').hidden = !v;
    $('meter').hidden = !r;
    $('actions').hidden = !v;
    const st = $('status');
    st.textContent = '';
    if (r && r.pill) {
      const pill = document.createElement('span');
      pill.className = 'pill ' + r.pill;
      pill.textContent = r.pill;
      st.appendChild(pill);
    }
    if (r) st.appendChild(document.createTextNode(r.text));
    const stab = r && r.stability != null ? r.stability : 0;
    const on = Math.round(stab * 10);
    [...meter.children].forEach((el, i) => el.classList.toggle('on', i < on));
    meter.classList.toggle('low', stab < 0.6);
    $('srcLabel').textContent = r ? r.sourceLabel : 'Tempo';
    const has = !!v;
    $('half').disabled = !has; $('dbl').disabled = !has; $('save').disabled = !has;
  }

  function setReading(r) { state.reading = r; renderReadout(); }

  $('half').onclick = () => { state.mult /= 2; renderReadout(); };
  $('dbl').onclick = () => { state.mult *= 2; renderReadout(); };
  $('save').onclick = () => {
    const v = shown(); if (!v) return;
    const r = state.reading;
    state.saved.unshift({ bpm: +v.toFixed(1), source: r.source, label: r.label || '', at: Date.now() });
    state.saved = state.saved.slice(0, 50);
    P.store.set('bpm.saved', state.saved);
    renderSaved();
    $('save').textContent = 'Saved';
    setTimeout(() => ($('save').textContent = 'Save'), 1200);
  };

  // beat light
  let beatTimer = null;
  function scheduleBeats(periodSec, phaseSec) {
    clearTimeout(beatTimer);
    if (!periodSec) return;
    const led = $('led');
    const box = document.querySelector('.readout');
    const flash = () => { led.classList.add('on'); box.classList.add('pulse'); setTimeout(() => { led.classList.remove('on'); box.classList.remove('pulse'); }, 90); };
    let next = (periodSec - (phaseSec % periodSec)) * 1000;
    const tick = () => { flash(); beatTimer = setTimeout(tick, periodSec * 1000); };
    beatTimer = setTimeout(tick, next);
  }
  function stopBeats() { clearTimeout(beatTimer); $('led').classList.remove('on'); document.querySelector('.readout').classList.remove('pulse'); }

  // ---------- modes ----------
  function setMode(m) {
    if (m !== state.mode && state.mode === 'listen' && mic) stopListening('Stopped.');
    state.mode = m;
    document.querySelectorAll('.modes button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === m)));
    ['listen', 'tap', 'file'].forEach((k) => ($('panel-' + k).hidden = k !== m));
  }
  document.querySelectorAll('.modes button').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));

  // ---------- listen ----------
  let mic = null, live = null, loop = null, t0 = 0;
  async function startListening() {
    const btn = $('listenBtn');
    btn.disabled = true; btn.textContent = 'Starting\u2026';
    $('micNote').hidden = true;
    state.mult = 1;
    const range = C.RANGES[state.rangeKey];
    try {
      mic = await P.startMic((samples) => { if (live) live.push(samples); });
    } catch (e) {
      mic = null;
      btn.disabled = false; btn.textContent = 'Start listening';
      if (e && e.code === 'denied') { micUnavailable(e.message); return; }
      $('micNote').textContent = (e && e.message) || 'The microphone could not start.';
      $('micNote').hidden = false;
      return;
    }
    live = new C.LiveTempo(mic.sampleRate, range);
    const s = mic.settings || {};
    if (s.echoCancellation || s.noiseSuppression || s.autoGainControl) {
      $('micNote').textContent = 'This phone kept its voice processing on, which can soften kick drums. Readings may take longer.';
      $('micNote').hidden = false;
    }
    P.keepAwake(true);
    t0 = performance.now();
    btn.disabled = false; btn.textContent = 'Stop'; btn.classList.add('stop');
    setReading({ source: 'listen', sourceLabel: 'Listening', pill: 'listening', text: 'Listening\u2026', stability: 0 });
    loop = setInterval(tickListen, 1000);
    levelLoop();
  }

  function tickListen() {
    if (!live) return;
    const d = $('micDiag'); d.hidden = false; d.textContent = 'Mic: ' + mic.diagnostics();
    if (!mic.receiving && performance.now() - t0 > 3000) {
      setReading({ source: 'listen', sourceLabel: 'Listening', pill: 'listening',
        text: 'No sound is reaching the app. Stop, then Start again. If it keeps happening, screenshot the Mic line below.', stability: 0 });
      return;
    }
    const u = live.update((performance.now() - t0) / 1000);
    const secs = Math.round(u.listened);
    if (!u.bpm) {
      setReading({ source: 'listen', sourceLabel: 'Listening', pill: 'listening',
        text: u.state === 'quiet' ? `No clear beat yet (${secs} s). Move closer to a speaker.` : `Listening\u2026 ${secs} s`, stability: 0 });
      return;
    }
    const locked = u.state === 'locked';
    let text = locked ? `${secs} s listened` : `Settling\u2026 ${secs} s`;
    if (!locked && u.confidence < 0.25) text = `Weak beat, still trying (${secs} s)`;
    setReading({ source: 'listen', sourceLabel: 'Listening', label: 'Live', bpm: u.bpm, status: u.state,
      pill: locked ? 'locked' : 'settling', text, stability: u.stability, confidence: u.confidence });
    if (u.confidence >= 0.25) scheduleBeats(u.period * (1 / state.mult), u.phase); else stopBeats();
  }

  let levelRaf = null;
  function levelLoop() {
    cancelAnimationFrame(levelRaf);
    const el = $('level');
    const f = () => {
      if (!live) { el.style.width = '0'; return; }
      el.style.width = Math.min(100, Math.round(live.level * 400)) + '%';
      levelRaf = requestAnimationFrame(f);
    };
    f();
  }

  function stopListening(msg) {
    clearInterval(loop); loop = null;
    if (mic) mic.stop();
    mic = null; live = null;
    stopBeats();
    P.keepAwake(false);
    const btn = $('listenBtn');
    btn.textContent = 'Start listening'; btn.classList.remove('stop'); btn.disabled = false;
    if (state.reading && state.reading.source === 'listen') {
      const r = Object.assign({}, state.reading);
      r.sourceLabel = 'Last live reading';
      r.pill = r.bpm ? (r.status === 'locked' ? 'locked' : 'settling') : '';
      r.text = msg || 'Stopped.';
      if (r.status === 'locked') r.status = 'done';
      setReading(r);
    }
  }

  $('listenBtn').onclick = () => (mic ? stopListening('Stopped.') : startListening());

  function micUnavailable(msg) {
    const btn = $('listenBtn');
    btn.disabled = !!msg ? false : true;
    btn.textContent = msg ? 'Try again' : 'Mic not available here';
    $('micNote').textContent = msg || 'Live listening is blocked inside claude.ai. Open https://djmathew.github.io/bpm/ for the mic. Tap and Track file work here.';
    $('micNote').hidden = false;
    if (!msg) setMode('tap');
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && mic) stopListening('Paused because the app went to the background. Tap Start to listen again.');
  });

  // ---------- tap ----------
  const tapper = new C.TapTempo();
  function doTap() {
    const r = tapper.tap(performance.now());
    const pad = $('tapPad');
    pad.classList.add('hit'); setTimeout(() => pad.classList.remove('hit'), 80);
    state.mult = 1;
    if (!r.bpm) {
      $('tapInfo').textContent = `${r.taps} tap${r.taps > 1 ? 's' : ''}. Keep going.`;
      setReading({ source: 'tap', sourceLabel: 'Tap tempo', pill: '', text: 'Keep tapping\u2026', stability: r.taps / 10 });
      return;
    }
    $('tapInfo').textContent = `${r.taps} taps. Stop for 2 s to start over.`;
    setReading({ source: 'tap', sourceLabel: 'Tap tempo', label: 'Tap', bpm: r.bpm, status: r.taps >= 6 ? 'locked' : 'settling',
      pill: r.taps >= 6 ? 'locked' : 'settling', text: `Average of the last ${Math.min(8, r.taps - 1)} beats`, stability: Math.min(1, r.taps / 9) });
  }
  $('tapPad').addEventListener('pointerdown', (e) => { e.preventDefault(); doTap(); });
  $('tapPad').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doTap(); } });
  document.addEventListener('keydown', (e) => {
    if (state.mode === 'tap' && e.code === 'Space' && !e.repeat) { e.preventDefault(); doTap(); }
  });
  $('tapReset').onclick = () => { tapper.reset(); $('tapInfo').textContent = 'Tap at least 3 times. Space bar works too.'; setReading(null); };

  // ---------- file ----------
  async function analyzeFile(file) {
    if (!file) return;
    state.mult = 1;
    $('fileName').textContent = file.name;
    $('progWrap').hidden = false; $('prog').style.width = '5%';
    setReading({ source: 'file', sourceLabel: 'Track file', pill: '', text: 'Reading the file\u2026', stability: 0 });
    let dec;
    try {
      dec = await P.decodeFile(file);
    } catch (_) {
      $('progWrap').hidden = true;
      setReading({ source: 'file', sourceLabel: 'Track file', pill: '', text: 'This file could not be decoded here. Try an MP3, M4A or WAV.', stability: 0 });
      return;
    }
    // Let the progress bar paint between chunks of work.
    await new Promise((r) => setTimeout(r, 30));
    const res = C.analyzeSamples(dec.samples, dec.sampleRate, C.RANGES[state.rangeKey], (f) => ($('prog').style.width = Math.round(5 + f * 95) + '%'));
    $('progWrap').hidden = true;
    if (!res) {
      setReading({ source: 'file', sourceLabel: 'Track file', pill: '', text: 'No steady beat found in this track.', stability: 0 });
      return;
    }
    const mins = Math.floor(dec.seconds / 60), secs = Math.round(dec.seconds % 60);
    const sure = res.confidence >= 0.5 && !res.varies;
    let text = `${mins}:${String(secs).padStart(2, '0')} analysed`;
    if (res.varies) text = `Tempo changes or the beat is unclear in parts. Check by tapping. (${mins}:${String(secs).padStart(2, '0')})`;
    else if (!sure) text = `Low confidence. Check by tapping. (${mins}:${String(secs).padStart(2, '0')})`;
    setReading({ source: 'file', sourceLabel: 'Track file', label: file.name.replace(/\.[^.]+$/, ''), bpm: res.bpm,
      status: sure ? 'done' : 'settling', pill: sure ? 'locked' : 'settling', text, stability: res.confidence });
  }
  $('fileInput').onchange = (e) => analyzeFile(e.target.files[0]);
  const drop = $('drop');
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileInput').click(); } });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); analyzeFile(e.dataTransfer.files[0]); });

  // ---------- range ----------
  function renderChips() {
    const box = $('chips'); box.textContent = '';
    for (const [k, [lo, hi, hint]] of Object.entries(C.RANGES)) {
      const b = document.createElement('button');
      b.className = 'chip'; b.setAttribute('aria-pressed', String(k === state.rangeKey));
      const t = document.createElement('b'); t.textContent = `${lo}\u2013${hi}`;
      const s = document.createElement('span'); s.textContent = hint;
      b.append(t, s);
      b.onclick = () => {
        state.rangeKey = k; P.store.set('bpm.range', k); state.mult = 1;
        if (live) live.setRange(C.RANGES[k]);
        renderChips();
      };
      box.appendChild(b);
    }
    const [lo, hi, hint] = C.RANGES[state.rangeKey];
    $('rangeHint').textContent = hint + '. The reading always lands inside this range, which stops half- and double-tempo mistakes.';
    $('rangeLabel').textContent = `Range ${lo}\u2013${hi}`;
  }

  // ---------- saved ----------
  const SRC = { listen: 'Live', tap: 'Tap', file: 'File' };
  function fmtTime(ms) {
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function renderSaved() {
    const ul = $('saved'); ul.textContent = '';
    const rows = state.saved.length ? state.saved : [{ bpm: 128.0, source: 'tap', label: 'Example: tap Save to keep a reading here', at: null, example: true }];
    for (const r of rows) {
      const li = document.createElement('li');
      if (r.example) li.className = 'example';
      const v = document.createElement('span'); v.className = 'v'; v.textContent = r.bpm.toFixed(1);
      const w = document.createElement('span'); w.className = 'what';
      const src = document.createElement('span'); src.className = 'src'; src.textContent = SRC[r.source] || r.source;
      w.append(src, document.createTextNode(r.label || ''));
      const t = document.createElement('span'); t.className = 'when'; t.textContent = r.at ? fmtTime(r.at) : '';
      li.append(v, w, t); ul.appendChild(li);
    }
    $('copyAll').disabled = !state.saved.length;
    $('savedTitle').textContent = state.saved.length ? `Saved readings (${state.saved.length})` : 'Saved readings';
  }
  $('copyAll').onclick = async (e) => {
    e.preventDefault(); e.stopPropagation();
    const text = state.saved.map((r) => `${r.bpm.toFixed(1)}\t${SRC[r.source] || r.source}\t${r.label || ''}`).join('\n');
    const ok = await P.copy(text);
    $('copyAll').textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => ($('copyAll').textContent = 'Copy list'), 1400);
  };

  renderChips(); renderSaved(); renderReadout(); setMode('listen');
  P.micStatus().then((st) => {
    if (st === 'unavailable') micUnavailable();
    else if (st === 'denied') micUnavailable('The microphone is blocked for this page. On iPhone: Settings > Apps > Safari > Microphone > Ask or Allow, then reload this page.');
  });
})();
