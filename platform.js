/* platform.js: the one adapter for everything outside the page (rule 10).
 * The UI only calls Platform.*; swap this file to run as a native wrapper or local server.
 *   Platform.startMic(onSamples)  -> { sampleRate, stop(), settings }   (throws {code,message})
 *   Platform.decodeFile(file)     -> { samples: Float32Array (mono), sampleRate, seconds }
 *   Platform.store.get/set        -> per-device storage (localStorage, safe if blocked)
 *   Platform.keepAwake(on)        -> screen wake lock while listening
 *   Platform.copy(text)           -> clipboard, resolves true/false
 */
(function () {
  'use strict';

  let ctx = null;

  function audioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!ctx || ctx.state === 'closed') ctx = new AC();
    return ctx;
  }

  const WORKLET = `
    class MicTap extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
      process(inputs) {
        const ch = inputs[0];
        if (ch && ch.length) {
          const len = ch[0].length, k = ch.length;
          for (let i = 0; i < len; i++) {
            let s = 0; for (let c = 0; c < k; c++) s += ch[c][i];
            this.buf[this.n++] = s / k;
            if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
          }
        }
        return true;
      }
    }
    registerProcessor('mic-tap', MicTap);`;

  async function startMic(onSamples) {
    // Must be called straight from a tap: create and resume the context before any await.
    const ac = audioContext();
    const resumed = ac.resume();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw { code: 'no-mic', message: 'This browser does not allow microphone access here.' };
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      throw {
        code: denied ? 'denied' : 'no-mic',
        message: denied
          ? 'Microphone access was blocked. Allow the mic for this page in your browser settings, or use the hosted app.'
          : 'No microphone was found.',
      };
    }
    await resumed;
    const src = ac.createMediaStreamSource(stream);
    let node = null, legacy = null;
    try {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      await ac.audioWorklet.addModule(url);
      node = new AudioWorkletNode(ac, 'mic-tap');
      node.port.onmessage = (e) => onSamples(e.data);
      src.connect(node);
      // Some browsers only pull a worklet that reaches the output; keep it silent.
      const mute = ac.createGain(); mute.gain.value = 0;
      node.connect(mute).connect(ac.destination);
    } catch (_) {
      legacy = ac.createScriptProcessor(2048, 1, 1);
      legacy.onaudioprocess = (e) => onSamples(e.inputBuffer.getChannelData(0).slice(0));
      src.connect(legacy);
      const mute = ac.createGain(); mute.gain.value = 0;
      legacy.connect(mute).connect(ac.destination);
    }
    const track = stream.getAudioTracks()[0];
    const settings = track && track.getSettings ? track.getSettings() : {};
    return {
      sampleRate: ac.sampleRate,
      settings,
      stop() {
        try { src.disconnect(); } catch (_) {}
        if (node) { node.port.onmessage = null; try { node.disconnect(); } catch (_) {} }
        if (legacy) { legacy.onaudioprocess = null; try { legacy.disconnect(); } catch (_) {} }
        stream.getTracks().forEach((t) => t.stop());
      },
    };
  }

  async function decodeFile(file) {
    const data = await file.arrayBuffer();
    const ac = audioContext();
    const buf = await new Promise((res, rej) => {
      const p = ac.decodeAudioData(data, res, rej);
      if (p && p.then) p.then(res, rej);
    });
    const n = buf.length, k = buf.numberOfChannels;
    const mono = new Float32Array(n);
    for (let c = 0; c < k; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += d[i] / k;
    }
    return { samples: mono, sampleRate: buf.sampleRate, seconds: buf.duration };
  }

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch (_) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {}
    },
  };

  let lock = null;
  async function keepAwake(on) {
    try {
      if (on && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        lock = await navigator.wakeLock.request('screen');
      } else if (!on && lock) {
        await lock.release(); lock = null;
      }
    } catch (_) { lock = null; }
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (_) { return false; }
  }

  // Installable app when hosted on its own (not inside a claude.ai artifact, where this is refused).
  try {
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  } catch (_) {}

  // 'unavailable' when the browser or frame cannot give mic access at all (e.g. inside a claude.ai artifact).
  async function micStatus() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.isSecureContext) return 'unavailable';
    try {
      const pol = document.featurePolicy || document.permissionsPolicy;
      if (pol && pol.allowsFeature && !pol.allowsFeature('microphone')) return 'unavailable';
    } catch (_) {}
    try {
      const p = await navigator.permissions.query({ name: 'microphone' });
      if (p.state === 'denied') return 'unavailable';
      return p.state === 'granted' ? 'granted' : 'ask';
    } catch (_) { return 'ask'; }
  }

  window.Platform = { startMic, decodeFile, store, keepAwake, copy, micStatus };
})();
