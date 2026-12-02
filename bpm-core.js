/* bpm-core.js: the shared tempo engine for live mic, audio files and tap tempo.
 * Pure JavaScript, no browser APIs, so it runs in the page and in Node tests.
 *
 * Method (MIT-style, written for this project):
 *   1. OnsetTracker turns raw samples into an onset-strength envelope at ~200 frames/s,
 *      from three bands (kick < 150 Hz, full band, hats > 2 kHz): positive jumps in log energy.
 *   2. estimateTempo autocorrelates the envelope and scores every BPM in the chosen range
 *      by its first 8 beat multiples, with a mild prior toward the middle of the range.
 *      Searching only inside the range is what stops half/double tempo errors.
 *   3. LiveTempo re-estimates every second over the last 12 s and locks once
 *      5 estimates in a row agree within 0.5 BPM.
 *   4. analyzeSamples does the same over a whole file in 12 s windows.
 *   5. TapTempo: median of the last 8 tap intervals, resets after a 2 s gap.
 */
(function (root) {
  'use strict';

  const FRAME_RATE = 200;

  const RANGES = {
    '80-160': [80, 160, 'Hip-hop, house, downtempo'],
    '100-180': [100, 180, 'Most dance music'],
    '120-180': [120, 180, 'Techno, psytrance, DnB'],
    '150-190': [150, 190, 'DnB, jungle'],
  };

  class OnsetTracker {
    constructor(sampleRate) {
      this.sr = sampleRate;
      this.hop = Math.max(1, Math.round(sampleRate / FRAME_RATE));
      this.fr = sampleRate / this.hop;
      this.aLow = Math.exp((-2 * Math.PI * 150) / sampleRate);
      this.aMid = Math.exp((-2 * Math.PI * 2000) / sampleRate);
      this.l1 = 0; this.l2 = 0; this.m1 = 0;
      this.eL = 0; this.eA = 0; this.eH = 0; this.n = 0;
      this.prev = null;
      this.level = 0; // recent RMS, for the input meter
    }

    /** Feed mono samples; returns an array of new onset values (may be empty). */
    push(x) {
      const out = [];
      const aL = this.aLow, bL = 1 - aL, aM = this.aMid, bM = 1 - aM;
      let { l1, l2, m1, eL, eA, eH, n } = this;
      for (let i = 0; i < x.length; i++) {
        const s = x[i];
        l1 = bL * s + aL * l1;
        l2 = bL * l1 + aL * l2;
        m1 = bM * s + aM * m1;
        const hi = s - m1;
        eL += l2 * l2; eA += s * s; eH += hi * hi;
        if (++n === this.hop) {
          out.push(this._frame(eL / n, eA / n, eH / n));
          eL = eA = eH = 0; n = 0;
        }
      }
      Object.assign(this, { l1, l2, m1, eL, eA, eH, n });
      return out;
    }

    _frame(eL, eA, eH) {
      const g = 1000;
      const cur = [Math.log1p(g * eL), Math.log1p(g * eA), Math.log1p(g * eH)];
      this.level = 0.9 * this.level + 0.1 * Math.sqrt(eA);
      let o = 0;
      if (this.prev) {
        const w = [1.0, 0.5, 0.5];
        for (let b = 0; b < 3; b++) o += w[b] * Math.max(0, cur[b] - this.prev[b]);
      }
      this.prev = cur;
      return o;
    }
  }

  function prepare(env, fr) {
    const N = env.length, w = Math.max(1, Math.round(fr * 0.15));
    const o = new Float64Array(N);
    // running mean via prefix sums
    const ps = new Float64Array(N + 1);
    for (let i = 0; i < N; i++) ps[i + 1] = ps[i] + env[i];
    let mean = 0;
    for (let i = 0; i < N; i++) {
      const a = Math.max(0, i - w), b = Math.min(N, i + w + 1);
      o[i] = Math.max(0, env[i] - (ps[b] - ps[a]) / (b - a));
      mean += o[i];
    }
    mean /= N || 1;
    for (let i = 0; i < N; i++) o[i] -= mean;
    return o;
  }

  function lerp(arr, x) {
    const i = Math.floor(x), f = x - i;
    if (i + 1 >= arr.length) return arr[arr.length - 1];
    return arr[i] * (1 - f) + arr[i + 1] * f;
  }

  /**
   * Estimate tempo from an onset envelope.
   * Returns { bpm, confidence (0..1), period (frames), phase (frames before the end), alt } or null.
   */
  function estimateTempo(env, fr, minBpm, maxBpm) {
    const N = env.length;
    if (N < fr * 4) return null;
    const o = prepare(env, fr);
    let energy = 0;
    for (let i = 0; i < N; i++) energy += o[i] * o[i];
    if (energy <= 1e-9) return null;

    const maxLag = Math.min(N - 2, Math.ceil((60 * fr) / minBpm) * 8 + 2);
    const ac = new Float64Array(maxLag + 1);
    for (let L = 1; L <= maxLag; L++) {
      let s = 0;
      for (let i = 0; i + L < N; i++) s += o[i] * o[i + L];
      ac[L] = s / (N - L);
    }

    const center = Math.sqrt(minBpm * maxBpm);
    const step = 0.05;
    const bpms = [], scores = [];
    for (let bpm = minBpm; bpm <= maxBpm + 1e-9; bpm += step) {
      const L = (60 * fr) / bpm;
      let s = 0, wsum = 0;
      for (let k = 1; k <= 8; k++) {
        const kL = k * L;
        if (kL >= maxLag || kL > N / 2) break;
        const w = 1 / Math.sqrt(k);
        s += w * lerp(ac, kL);
        wsum += w;
      }
      if (!wsum) continue;
      const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / center) / 0.8, 2));
      bpms.push(bpm);
      scores.push((s / wsum) * (0.85 + 0.15 * prior));
    }
    if (!scores.length) return null;

    let bi = 0;
    for (let i = 1; i < scores.length; i++) if (scores[i] > scores[bi]) bi = i;
    let bpm = bpms[bi];
    if (bi > 0 && bi < scores.length - 1) {
      const a = scores[bi - 1], b = scores[bi], c = scores[bi + 1];
      const d = a - 2 * b + c;
      if (d < 0) bpm += (step * 0.5 * (a - c)) / d;
    }

    // Confidence: how far the peak stands above the typical score, scaled by the zero-lag energy.
    const sorted = scores.slice().sort((x, y) => x - y);
    const med = sorted[sorted.length >> 1];
    const ac0 = energy / N;
    const confidence = Math.max(0, Math.min(1, ((scores[bi] - med) / ac0) * 2.5));

    // Second-best candidate outside +-4% of the winner (for the "other reading" hint).
    let alt = null, ai = -1;
    for (let i = 0; i < scores.length; i++) {
      if (Math.abs(bpms[i] - bpm) / bpm < 0.04) continue;
      if (ai < 0 || scores[i] > scores[ai]) ai = i;
    }
    if (ai >= 0) alt = bpms[ai];

    // Beat phase over the last ~4 s, for the beat light.
    const P = (60 * fr) / bpm;
    const span = Math.min(N, Math.round(fr * 4));
    let bestPhase = 0, bestVal = -Infinity;
    for (let ph = 0; ph < P; ph += 1) {
      let v = 0;
      for (let t = N - 1 - ph; t >= N - span; t -= P) v += o[Math.round(t)] || 0;
      if (v > bestVal) { bestVal = v; bestPhase = ph; }
    }

    return { bpm, confidence, period: P, phase: bestPhase, alt };
  }

  function median(a) {
    const s = a.slice().sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /** Live listening: push samples, call update() about once a second. */
  class LiveTempo {
    constructor(sampleRate, range) {
      this.tracker = new OnsetTracker(sampleRate);
      this.fr = this.tracker.fr;
      this.maxFrames = Math.round(this.fr * 12);
      this.env = [];
      this.setRange(range);
    }
    setRange(range) {
      this.range = range;
      this.history = [];
      this.locked = null;
      this.driftSince = null;
    }
    push(samples) {
      const f = this.tracker.push(samples);
      for (const v of f) this.env.push(v);
      if (this.env.length > this.maxFrames) this.env.splice(0, this.env.length - this.maxFrames);
    }
    get seconds() { return this.env.length / this.fr; }
    get level() { return this.tracker.level; }

    update(nowSec) {
      const [lo, hi] = this.range;
      const r = estimateTempo(this.env, this.fr, lo, hi);
      if (!r) return { state: this.seconds < 4 ? 'listening' : 'quiet', listened: this.seconds };
      const good = r.confidence >= 0.25;
      if (good) this.history.push(r.bpm);
      if (this.history.length > 8) this.history.shift();

      const last5 = this.history.slice(-5);
      const agree = last5.length === 5 && Math.max(...last5) - Math.min(...last5) <= 1.0;
      let display = this.history.length ? median(this.history.slice(-5)) : r.bpm;

      if (this.locked != null) {
        if (Math.abs(r.bpm - this.locked) / this.locked > 0.03 && good) {
          if (this.driftSince == null) this.driftSince = nowSec;
          if (nowSec - this.driftSince >= 4) { this.locked = null; this.history = [r.bpm]; this.driftSince = null; }
        } else {
          this.driftSince = null;
          if (good) this.locked = 0.8 * this.locked + 0.2 * r.bpm;
        }
      } else if (agree) {
        this.locked = median(last5);
      }
      if (this.locked != null) display = this.locked;

      const spread = last5.length > 1 ? Math.max(...last5) - Math.min(...last5) : 99;
      const stability = this.locked != null ? 1 : Math.max(0, Math.min(1, (last5.length / 5) * (1 - Math.min(spread, 6) / 6)));
      return {
        state: this.locked != null ? 'locked' : 'settling',
        bpm: display, raw: r.bpm, confidence: r.confidence, stability,
        period: r.period / this.fr, phase: r.phase / this.fr, alt: r.alt, listened: this.seconds,
      };
    }
  }

  /** Analyse a whole file's mono samples. onProgress(fraction) is optional. */
  function analyzeSamples(samples, sampleRate, range, onProgress) {
    const tr = new OnsetTracker(sampleRate);
    const env = [];
    const chunk = sampleRate * 5;
    for (let i = 0; i < samples.length; i += chunk) {
      for (const v of tr.push(samples.subarray(i, Math.min(samples.length, i + chunk)))) env.push(v);
      if (onProgress) onProgress(0.5 * Math.min(1, (i + chunk) / samples.length));
    }
    const fr = tr.fr, win = Math.round(fr * 12), hop = Math.round(fr * 6);
    const [lo, hi] = range;
    const ests = [];
    if (env.length < win) {
      const r = estimateTempo(env, fr, lo, hi);
      if (r) ests.push({ t: 0, bpm: r.bpm, c: r.confidence });
    } else {
      for (let s = 0; s + win <= env.length; s += hop) {
        const r = estimateTempo(env.slice(s, s + win), fr, lo, hi);
        if (r) ests.push({ t: s / fr, bpm: r.bpm, c: r.confidence });
        if (onProgress) onProgress(0.5 + 0.5 * ((s + win) / env.length));
      }
    }
    if (!ests.length) return null;
    // Weighted vote in 0.5 BPM bins, then the confidence-weighted mean inside the winning bin.
    const bins = new Map();
    for (const e of ests) {
      const k = Math.round(e.bpm * 2);
      bins.set(k, (bins.get(k) || 0) + e.c + 0.05);
    }
    let bestK = null, bestW = -1;
    for (const [k, w] of bins) {
      const ww = w + 0.5 * ((bins.get(k - 1) || 0) + (bins.get(k + 1) || 0));
      if (ww > bestW) { bestW = ww; bestK = k; }
    }
    const inBin = ests.filter((e) => Math.abs(e.bpm * 2 - bestK) <= 1);
    const wsum = inBin.reduce((a, e) => a + e.c + 0.05, 0);
    const bpm = inBin.reduce((a, e) => a + e.bpm * (e.c + 0.05), 0) / wsum;
    const share = inBin.length / ests.length;
    const confidence = Math.min(1, share * (inBin.reduce((a, e) => a + e.c, 0) / inBin.length) * 1.6);
    const varies = share < 0.6;
    return { bpm, confidence, share, varies, windows: ests, seconds: samples.length / sampleRate };
  }

  /** Tap tempo. tap(ms) returns { bpm, taps } or { bpm: null }. */
  class TapTempo {
    constructor() { this.times = []; }
    reset() { this.times = []; }
    tap(ms) {
      const last = this.times[this.times.length - 1];
      if (last != null && ms - last > 2000) this.times = [];
      this.times.push(ms);
      if (this.times.length > 9) this.times.shift();
      const n = this.times.length;
      if (n < 3) return { bpm: null, taps: n };
      const iv = [];
      for (let i = 1; i < n; i++) iv.push(this.times[i] - this.times[i - 1]);
      const m = median(iv);
      const kept = iv.filter((d) => Math.abs(d - m) / m <= 0.2);
      const avg = kept.reduce((a, b) => a + b, 0) / kept.length;
      return { bpm: 60000 / avg, taps: n };
    }
  }

  const api = { FRAME_RATE, RANGES, OnsetTracker, estimateTempo, LiveTempo, analyzeSamples, TapTempo, median };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BPMCore = api;
})(typeof self !== 'undefined' ? self : this);
