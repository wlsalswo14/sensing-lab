/*
 * 초음파 도플러 분석 함수 모음.
 * 브라우저(window.SonarDSP)와 Node(module.exports) 양쪽에서 쓴다.
 * 입력은 AnalyserNode.getFloatFrequencyData() 가 주는 dB 배열이다.
 */
(function (root) {
  'use strict';

  const SOUND_SPEED = 343; // m/s, 20°C 공기
  const RESIDUAL_MARGIN = Math.pow(10, 6 / 10); // 기준선보다 6dB 이상 큰 부분만 '움직임'으로 본다
  const MIN_NOISE_DB = -21; // 아주 조용한 환경에서도 문턱이 너무 낮아지지 않게

  function safeDb(v) {
    return Number.isFinite(v) ? v : -200;
  }

  function dbToPow(db) {
    return Math.pow(10, safeDb(db) / 10);
  }

  function findPeak(spec, center, radius) {
    let best = center;
    let bestDb = -Infinity;
    for (let i = center - radius; i <= center + radius; i++) {
      if (i < 0 || i >= spec.length) continue;
      const v = safeDb(spec[i]);
      if (v > bestDb) {
        bestDb = v;
        best = i;
      }
    }
    return { bin: best, db: bestDb };
  }

  // 송신음이 마이크에 얼마나 잘 잡히는지 잰다.
  // 바닥 잡음 = 송신음에서 300~700Hz 떨어진 칸들의 중앙값.
  function measureTone(spec, binHz, f0) {
    const c = Math.round(f0 / binHz);
    const peak = findPeak(spec, c, 3);
    const lo = Math.max(1, Math.round(300 / binHz));
    const hi = Math.round(700 / binHz);
    const vals = [];
    for (let k = lo; k <= hi; k++) {
      if (c - k >= 0) vals.push(safeDb(spec[c - k]));
      if (c + k < spec.length) vals.push(safeDb(spec[c + k]));
    }
    vals.sort((a, b) => a - b);
    const floorDb = vals.length ? vals[vals.length >> 1] : -200;
    return { peakBin: peak.bin, peakDb: peak.db, floorDb, snr: peak.db - floorDb };
  }

  // 보정 결과 [{f, snr}] 에서 쓸 주파수를 고른다.
  // 18kHz 이상(대부분 안 들림)을 우선한다.
  // 가장 좋은 SNR에서 6dB 안쪽이면 더 높은 주파수를 고른다.
  function chooseFrequency(results) {
    const usable = results.filter((r) => r.snr >= 25);
    const quiet = usable.filter((r) => r.f >= 18000);
    const pool = quiet.length ? quiet : usable;
    if (!pool.length) return null;
    const maxSnr = Math.max(...pool.map((r) => r.snr));
    const near = pool.filter((r) => r.snr >= maxSnr - 6);
    const best = near.reduce((a, b) => (b.f > a.f ? b : a));
    return { f: best.f, snr: best.snr, audible: best.f < 18000 };
  }

  function percentile(arr, p) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const i = Math.min(s.length - 1, Math.max(0, Math.round((s.length - 1) * p)));
    return s[i];
  }

  /*
   * 도플러 분석기.
   * 1) 가만히 있을 때의 스펙트럼을 기준선으로 저장한다.
   * 2) 매 프레임, 기준선보다 커진 부분(잔차)만 본다.
   * 3) 잔차가 송신음 위쪽이면 다가옴, 아래쪽이면 멀어짐.
   */
  function createDoppler(opts) {
    const binHz = opts.binHz;
    const maxBins = Math.max(4, Math.round((opts.maxShiftHz || 400) / binHz));
    const guardBins = Math.max(2, Math.round((opts.guardHz || 17) / binHz));
    const n = 2 * maxBins + 1;

    let f0 = opts.f0;
    let marginDb = opts.marginDb != null ? opts.marginDb : 6;
    let phase = 'idle'; // idle → mean → noise → ready
    let target = 0;
    let count = 0;
    let noiseSamples = [];
    let noiseDb = -20;

    const baseline = new Float64Array(n);
    const acc = new Float64Array(n);
    const power = new Float64Array(n);
    const residual = new Float64Array(n);

    function startBaseline(frames) {
      target = Math.max(5, frames | 0);
      count = 0;
      acc.fill(0);
      noiseSamples = [];
      phase = 'mean';
    }

    function analyse() {
      let eUp = 0;
      let eDown = 0;
      let wSum = 0;
      let bSum = 0;
      for (let k = 0; k < n; k++) {
        const d = k - maxBins;
        if (Math.abs(d) <= guardBins) {
          residual[k] = 0;
          continue;
        }
        const r = Math.max(0, power[k] - RESIDUAL_MARGIN * baseline[k]);
        residual[k] = r;
        bSum += baseline[k];
        if (d > 0) eUp += r;
        else eDown += r;
        wSum += r * d;
      }
      const eTot = eUp + eDown;
      const strengthDb = 10 * Math.log10(eTot / Math.max(bSum, 1e-30) + 1e-9);
      const shiftHz = eTot > 0 ? (wSum / eTot) * binHz : 0;
      const velocity = (SOUND_SPEED * shiftHz) / (2 * f0); // m/s, 다가오면 +
      const dir = eTot > 0 ? (eUp - eDown) / eTot : 0;
      return { eUp, eDown, strengthDb, shiftHz, velocity, dir };
    }

    function frame(spec) {
      const c = findPeak(spec, Math.round(f0 / binHz), 3).bin;
      for (let k = 0; k < n; k++) {
        const i = c - maxBins + k;
        power[k] = i >= 0 && i < spec.length ? dbToPow(spec[i]) : 0;
      }

      if (phase === 'mean') {
        for (let k = 0; k < n; k++) acc[k] += power[k];
        count++;
        if (count >= target) {
          for (let k = 0; k < n; k++) baseline[k] = acc[k] / count;
          count = 0;
          phase = 'noise';
        }
        return result(c, null);
      }

      if (phase === 'idle') return result(c, null);

      const a = analyse();
      if (phase === 'noise') {
        noiseSamples.push(a.strengthDb);
        count++;
        if (count >= target) {
          noiseDb = percentile(noiseSamples, 0.95);
          phase = 'ready';
        }
        return result(c, a);
      }

      // ready
      const thresholdDb = Math.max(noiseDb, MIN_NOISE_DB) + marginDb;
      const motion = a.strengthDb > thresholdDb;
      // 기준선을 천천히 따라가게 한다. 움직일 때는 거의 멈춘다.
      const rate = motion ? 0.001 : 0.01;
      for (let k = 0; k < n; k++) baseline[k] += (power[k] - baseline[k]) * rate;
      return result(c, a, motion, thresholdDb);
    }

    function result(c, a, motion, thresholdDb) {
      return {
        phase,
        centerBin: c,
        motion: !!motion,
        strengthDb: a ? a.strengthDb : -90,
        thresholdDb: thresholdDb != null ? thresholdDb : Math.max(noiseDb, MIN_NOISE_DB) + marginDb,
        noiseDb,
        marginDb,
        velocity: a && motion ? a.velocity : 0,
        rawVelocity: a ? a.velocity : 0,
        shiftHz: a ? a.shiftHz : 0,
        dir: a ? a.dir : 0,
      };
    }

    return {
      frame,
      startBaseline,
      setF0(f) {
        f0 = f;
      },
      setMargin(db) {
        marginDb = db;
      },
      get phase() {
        return phase;
      },
      get baseline() {
        return baseline;
      },
      get residual() {
        return residual;
      },
      info: { binHz, maxBins, guardBins, n },
    };
  }

  /*
   * 손동작 추적기.
   * 속도를 적분해 손 위치를 추정하고, 밀기·당기기·탭을 센다.
   */
  function createGestureTracker(opts) {
    const o = Object.assign(
      {
        vMin: 0.05, // m/s
        gapSec: 0.12, // 이 시간 넘게 끊기면 동작 끝
        minDur: 0.06,
        minDisp: 0.015, // m
        tapWindow: 0.7, // 밀고 이 시간 안에 당기면 탭
        decaySec: 5, // 손 위치가 가운데로 돌아오는 시간
        posLimit: 0.2, // m
      },
      opts || {}
    );
    let pos = 0;
    let state = 'idle';
    let segStart = 0;
    let lastSeen = 0;
    let segDisp = 0;
    let lastPushEnd = -1e9;
    const counts = { push: 0, pull: 0, tap: 0 };

    function finish() {
      const dur = lastSeen - segStart;
      const type = state;
      const disp = segDisp;
      state = 'idle';
      if (dur < o.minDur || Math.abs(disp) < o.minDisp) return null;
      if (type === 'push') {
        counts.push++;
        lastPushEnd = lastSeen;
        return { type: 'push', disp, t: lastSeen };
      }
      counts.pull++;
      if (segStart - lastPushEnd < o.tapWindow) {
        counts.tap++;
        lastPushEnd = -1e9;
        return { type: 'tap', disp, t: lastSeen };
      }
      return { type: 'pull', disp, t: lastSeen };
    }

    function update(t, motion, v, dt) {
      const vv = motion ? v : 0;
      pos += vv * dt;
      pos *= Math.exp(-dt / o.decaySec);
      pos = Math.max(-o.posLimit, Math.min(o.posLimit, pos));

      const cand = !motion ? 'idle' : v > o.vMin ? 'push' : v < -o.vMin ? 'pull' : 'idle';
      let ev = null;
      if (state !== 'idle') {
        if (cand === state) {
          lastSeen = t;
          segDisp += vv * dt;
        } else if (t - lastSeen > o.gapSec) {
          ev = finish();
        }
      }
      if (state === 'idle' && cand !== 'idle') {
        state = cand;
        segStart = t;
        lastSeen = t;
        segDisp = vv * dt;
      }
      return ev;
    }

    return {
      update,
      reset() {
        pos = 0;
        state = 'idle';
        lastPushEnd = -1e9;
      },
      get pos() {
        return pos;
      },
      get state() {
        return state;
      },
      counts,
    };
  }

  const api = {
    SOUND_SPEED,
    safeDb,
    dbToPow,
    measureTone,
    chooseFrequency,
    createDoppler,
    createGestureTracker,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SonarDSP = api;
})(typeof window !== 'undefined' ? window : globalThis);
