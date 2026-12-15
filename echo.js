/* 박쥐 레이더: 주기적 처프 → 마이크 → 정합 필터(상관) → 거리 프로필 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  const T = 4096; // 처프 반복 주기(샘플). 48kHz에서 85ms → 최대 약 14m
  const C = 343; // 음속 m/s
  const CHIRP_SEC = 0.008;
  const MAX_RANGE = 8; // 계산하는 최대 거리 m
  const MIN_RANGE = 0.3; // 이보다 가까우면 직접음에 묻힌다
  const BANDS = { quiet: [18000, 21500], balanced: [17000, 21000], wide: [15000, 21000] };

  const st = {
    mode: 'off', session: 0,
    ctx: null, stream: null, src: null, gain: null, tap: null,
    fs: 48000, band: 'balanced', viewRange: 4, view: 'motion', volume: 0.5,
    timeBuf: null, raf: 0, lastProc: 0,
    Sre: null, Sim: null, re: new Float64Array(T), im: new Float64Array(T),
    K: 0, locked: -1, lockMiss: 0, frames: 0, bgFrames: 0, relocks: 0, glitches: 0, skipRun: 0, change: 0, readyShown: false,
    stat: null, bgRe: null, bgIm: null, motion: null, bgReady: false,
    peaks: [], target: null, targetSmooth: null, far: null, directDb: 0,
  };
  window.__echo = st; // 디버그용

  // ---------- FFT (기수 2, 제자리) ----------
  function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sgn = inverse ? 1 : -1;
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (sgn * 2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < h; k++) {
          const a = i + k, b = a + h;
          const br = re[b] * cr - im[b] * ci, bi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - br; im[b] = im[a] - bi;
          re[a] += br; im[a] += bi;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  // ---------- 처프 만들기 ----------
  function makeChirp(fs, band) {
    const [f1, f2] = BANDS[band];
    const n = Math.round(CHIRP_SEC * fs);
    const out = new Float32Array(T);
    const k = (f2 - f1) / (2 * CHIRP_SEC);
    for (let i = 0; i < n; i++) {
      const t = i / fs;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      out[i] = w * Math.sin(2 * Math.PI * (f1 * t + k * t * t));
    }
    return out;
  }

  function applyBand() {
    const chirp = makeChirp(st.fs, st.band);
    st.Sre = Float64Array.from(chirp);
    st.Sim = new Float64Array(T);
    fft(st.Sre, st.Sim, false);
    if (!st.ctx) return;
    const buf = st.ctx.createBuffer(1, T, st.fs);
    buf.copyToChannel(chirp, 0);
    if (st.src) { try { st.src.stop(); } catch (_) { /* 이미 멈춤 */ } st.src.disconnect(); }
    const src = st.ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(st.gain);
    src.start();
    st.src = src;
    resetBackground(true);
  }

  function resetBackground(full) {
    st.bgReady = false;
    st.bgFrames = 0;
    st.targetSmooth = null;
    if (full) { st.locked = -1; st.frames = 0; st.readyShown = false; }
  }

  // ---------- 시작 / 정지 ----------
  async function start() {
    if (st.mode !== 'off') return;
    const session = ++st.session;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus('이 브라우저에서는 마이크를 쓸 수 없습니다. Chrome이나 Edge로 여세요.', 'bad');
      return;
    }
    setStatus('마이크 권한을 요청합니다…');
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
    } catch (e) {
      setStatus('마이크를 쓸 수 없습니다: ' + (e && e.message ? e.message : e), 'bad');
      return;
    }
    if (session !== st.session) { stream.getTracks().forEach((t) => t.stop()); return; }

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.resume();
    st.ctx = ctx;
    st.stream = stream;
    st.fs = ctx.sampleRate;
    if (st.fs / 2 < 21500) setStatus('이 장치는 표본율이 낮아 고음이 잘립니다(' + st.fs + 'Hz).', 'warn');

    // AnalyserNode는 오디오 스레드에서 최신 T개 샘플을 끊김 없이 모아 둔다.
    // (메인 스레드로 샘플을 넘기는 방식은 화면이 바쁠 때 조각이 빠져 거리가 틀어진다)
    const mic = ctx.createMediaStreamSource(stream);
    const tap = ctx.createAnalyser();
    tap.fftSize = T;
    tap.smoothingTimeConstant = 0;
    mic.connect(tap);
    st.tap = tap;
    st.timeBuf = new Float32Array(T);

    st.gain = ctx.createGain();
    st.gain.gain.value = 0;
    st.gain.connect(ctx.destination);
    st.gain.gain.setTargetAtTime(st.volume, ctx.currentTime, 0.05);

    st.K = Math.min(T - 1, Math.ceil(((2 * MAX_RANGE) / C) * st.fs));
    st.stat = new Float64Array(st.K);
    st.bgRe = new Float64Array(st.K);
    st.bgIm = new Float64Array(st.K);
    st.motion = new Float64Array(st.K);
    st.pRe = new Float64Array(st.K);
    st.pIm = new Float64Array(st.K);
    applyBand();

    st.mode = 'run';
    $('startBtn').textContent = '정지';
    $('startBtn').classList.add('stop');
    $('resetBtn').disabled = false;
    if (st.fs / 2 >= 21500) setStatus('배경을 잡는 중… 2초만 가만히 있어 주세요.');
    st.raf = requestAnimationFrame(loop);
  }

  function stop() {
    st.session++;
    cancelAnimationFrame(st.raf);
    const { ctx, stream, gain } = st;
    if (gain && ctx) gain.gain.setTargetAtTime(0, ctx.currentTime, 0.03);
    setTimeout(() => {
      try { ctx && ctx.close(); } catch (_) { /* 이미 닫힘 */ }
      if (stream) stream.getTracks().forEach((t) => t.stop());
    }, 200);
    Object.assign(st, { mode: 'off', ctx: null, stream: null, src: null, gain: null, tap: null });
    $('startBtn').textContent = '시작';
    $('startBtn').classList.remove('stop');
    $('resetBtn').disabled = true;
    setStatus('정지했습니다.');
    $('statusSub').textContent = '';
  }

  function setStatus(msg, kind) {
    const el = $('status');
    el.textContent = msg;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  // ---------- 약 85ms마다 최신 한 주기를 처리 ----------
  function loop(now) {
    if (st.mode !== 'run') return;
    st.raf = requestAnimationFrame(loop);
    if (now - (st.lastProc || 0) < 80) return;
    st.lastProc = now;
    st.tap.getFloatTimeDomainData(st.timeBuf);
    if (processFrame() !== false) draw();
  }

  // ---------- 한 주기 처리 ----------
  function processFrame() {
    const { re, im, Sre, Sim, timeBuf } = st;
    for (let i = 0; i < T; i++) { re[i] = timeBuf[i]; im[i] = 0; }
    fft(re, im, false);
    // 처프와의 상관 = X · conj(S). 음의 주파수는 버려 복소(해석) 신호로 만든다.
    for (let k = 0; k < T; k++) {
      const a = re[k], b = im[k], c = Sre[k], d = Sim[k];
      let w = k === 0 || k === T / 2 ? 1 : k < T / 2 ? 2 : 0;
      re[k] = (a * c + b * d) * w;
      im[k] = (b * c - a * d) * w;
    }
    fft(re, im, true);

    // 가장 센 봉우리 = 스피커→마이크 직접음 = 거리 0
    let n0 = 0, best = -1;
    for (let i = 0; i < T; i++) {
      const p = re[i] * re[i] + im[i] * im[i];
      if (p > best) { best = p; n0 = i; }
    }
    // 1칸 흔들림은 무시하고, 그보다 크게 밀리면 바로 따라간다.
    // 모든 거리는 직접음 기준이라, 다시 맞춰도 배경은 그대로 쓸 수 있다.
    if (st.locked < 0) st.locked = n0;
    else {
      const d = Math.min(Math.abs(n0 - st.locked), T - Math.abs(n0 - st.locked));
      if (d > 1) { st.locked = n0; st.relocks++; }
    }

    const L = st.locked;
    const rr = re[L], ri = im[L];
    const r2 = rr * rr + ri * ri || 1e-30;
    st.directDb = 10 * Math.log10(r2);
    const K = st.K;
    const { pRe, pIm } = st;
    for (let k = 0; k < K; k++) {
      const idx = (L + k) % T;
      const cr = re[idx], ci = im[idx];
      // 직접음 기준으로 크기·위상을 맞춘다(직접음 = 1)
      pRe[k] = (cr * rr + ci * ri) / r2;
      pIm[k] = (ci * rr - cr * ri) / r2;
    }

    // 장면 대부분이 한꺼번에 바뀌었다면 입력이 끊긴 프레임이다 → 버린다.
    // (사람 한 명이 움직이면 일부만 바뀐다)
    if (st.bgReady) {
      let diff = 0, ref = 0;
      for (let k = kOf(MIN_RANGE); k < K; k++) {
        const dr = pRe[k] - st.bgRe[k], di = pIm[k] - st.bgIm[k];
        diff += dr * dr + di * di;
        ref += st.bgRe[k] * st.bgRe[k] + st.bgIm[k] * st.bgIm[k];
      }
      st.change = diff / (ref || 1e-30);
      if (st.change > 0.5 && st.skipRun < 8) { st.glitches++; st.skipRun++; return false; }
      if (st.skipRun >= 8) { st.skipRun = 0; resetBackground(false); } // 진짜로 장면이 바뀜(노트북을 옮김 등)
      st.skipRun = 0;
    }

    const alphaStat = st.frames < 5 ? 1 / (st.frames + 1) : 0.2;
    const alphaBg = 0.08;
    for (let k = 0; k < K; k++) {
      const pr = pRe[k], pi = pIm[k];
      const pow = pr * pr + pi * pi;
      st.stat[k] += (pow - st.stat[k]) * alphaStat;
      if (!st.bgReady) {
        st.bgRe[k] = pr; st.bgIm[k] = pi; st.motion[k] = 0;
      } else {
        const dr = pr - st.bgRe[k], di = pi - st.bgIm[k];
        st.motion[k] = dr * dr + di * di;
        st.bgRe[k] += dr * alphaBg;
        st.bgIm[k] += di * alphaBg;
      }
    }
    st.bgReady = true;
    st.bgFrames++;
    st.frames++;
    analyse();
  }

  const kOf = (m) => Math.round(((2 * m) / C) * st.fs);
  const mOf = (k) => (k / st.fs) * C / 2;

  function median(arr) {
    const s = Array.from(arr).sort((a, b) => a - b);
    return s.length ? s[s.length >> 1] : 0;
  }

  // ---------- 봉우리 찾기 ----------
  function analyse() {
    const k0 = kOf(MIN_RANGE), k1 = Math.min(st.K - 1, kOf(st.viewRange));
    const [f1, f2] = BANDS[st.band];
    const res = Math.max(4, Math.round((st.fs / (f2 - f1)) * 1.5)); // 분해능 정도의 칸 수

    // 정지 반사체: 반사 세기의 국소 최댓값
    const sdb = new Float64Array(st.K);
    for (let k = 0; k < st.K; k++) sdb[k] = 10 * Math.log10(st.stat[k] + 1e-30);
    const floorS = median(sdb.subarray(k0, k1 + 1));
    const cands = [];
    for (let k = k0; k <= k1; k++) {
      if (sdb[k] < floorS + 10) continue;
      let isMax = true;
      for (let j = Math.max(0, k - res); j <= Math.min(st.K - 1, k + res); j++) if (sdb[j] > sdb[k]) { isMax = false; break; }
      if (isMax) cands.push({ m: mOf(k), db: sdb[k], above: sdb[k] - floorS });
    }
    cands.sort((a, b) => b.db - a.db);
    st.peaks = cands.slice(0, 6).sort((a, b) => a.m - b.m);
    st.far = cands.length ? Math.max(...cands.filter((c) => c.above > 14).map((c) => c.m), -Infinity) : null;
    if (!Number.isFinite(st.far)) st.far = null;
    st.floorS = floorS;

    // 움직이는 것: 움직임 세기의 최댓값(±res 칸 합)
    const mdb = new Float64Array(st.K);
    for (let k = 0; k < st.K; k++) mdb[k] = 10 * Math.log10(st.motion[k] + 1e-30);
    st.floorM = median(mdb.subarray(k0, k1 + 1));
    let bestK = -1, bestV = 0;
    for (let k = k0; k <= k1; k++) {
      let s = 0;
      for (let j = Math.max(0, k - 3); j <= Math.min(st.K - 1, k + 3); j++) s += st.motion[j];
      if (s > bestV) { bestV = s; bestK = k; }
    }
    const peakDb = 10 * Math.log10(bestV / 7 + 1e-30);
    st.target = st.bgFrames > 12 && bestK >= 0 && peakDb > st.floorM + 15 ? mOf(bestK) : null;
    if (st.target != null) {
      st.targetSmooth = st.targetSmooth == null || Math.abs(st.targetSmooth - st.target) > 0.6
        ? st.target : st.targetSmooth + (st.target - st.targetSmooth) * 0.35;
    }
    st.targetDb = peakDb - st.floorM;
  }

  // ---------- 그리기 ----------
  const LUT = (() => {
    const stops = [
      [0.0, [0, 0, 4]], [0.15, [27, 12, 65]], [0.3, [74, 12, 107]], [0.45, [120, 28, 109]],
      [0.6, [165, 44, 96]], [0.72, [207, 68, 70]], [0.84, [237, 105, 37]], [0.93, [251, 155, 6]], [1.0, [252, 255, 164]],
    ];
    const lut = new Uint8ClampedArray(256 * 3);
    for (let i = 0; i < 256; i++) {
      const u = i / 255;
      let j = 0;
      while (j < stops.length - 2 && u > stops[j + 1][0]) j++;
      const [u0, c0] = stops[j], [u1, c1] = stops[j + 1];
      const t = Math.max(0, Math.min(1, (u - u0) / (u1 - u0)));
      for (let q = 0; q < 3; q++) lut[i * 3 + q] = c0[q] + (c1[q] - c0[q]) * t;
    }
    return lut;
  })();

  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(cv.clientWidth * dpr)), h = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; return true; }
    return false;
  }

  function renderTicks() {
    const box = $('ticks');
    box.innerHTML = '';
    const step = st.viewRange > 4 ? 1 : 0.5;
    for (let m = step; m < st.viewRange; m += step) {
      const el = document.createElement('div');
      el.className = 'tick';
      el.style.top = (100 - (m / st.viewRange) * 100) + '%';
      const s = document.createElement('span');
      s.textContent = m.toFixed(1) + ' m';
      el.append(s);
      box.append(el);
    }
  }

  let colImg = null;
  function draw() {
    const cv = $('wf');
    const g = cv.getContext('2d');
    if (fitCanvas(cv)) { g.fillStyle = '#000'; g.fillRect(0, 0, cv.width, cv.height); }
    const W = cv.width, H = cv.height, dpr = window.devicePixelRatio || 1;
    const s = Math.max(2, Math.round(3 * dpr));
    g.drawImage(cv, -s, 0);
    if (!colImg || colImg.width !== s || colImg.height !== H) colImg = g.createImageData(s, H);
    const data = colImg.data;
    const kView = kOf(st.viewRange);
    const motionView = st.view === 'motion';
    const arr = motionView ? st.motion : st.stat;
    const lo = motionView ? st.floorM + 4 : st.floorS + 2;
    const span = motionView ? 36 : 45;
    const kBlind = kOf(MIN_RANGE);
    for (let y = 0; y < H; y++) {
      const kf = (1 - (y + 0.5) / H) * kView;
      const k = Math.min(st.K - 1, Math.max(0, Math.round(kf)));
      let u = 0;
      if (k >= kBlind) {
        const v = 10 * Math.log10(arr[k] + 1e-30);
        u = Math.max(0, Math.min(1, (v - lo) / span));
      }
      const ci = Math.round(u * 255) * 3;
      const dim = k < kBlind ? 0.35 : 1;
      for (let x = 0; x < s; x++) {
        const p = (y * s + x) * 4;
        data[p] = LUT[ci] * dim + (k < kBlind ? 18 : 0);
        data[p + 1] = LUT[ci + 1] * dim + (k < kBlind ? 22 : 0);
        data[p + 2] = LUT[ci + 2] * dim + (k < kBlind ? 30 : 0);
        data[p + 3] = 255;
      }
    }
    g.putImageData(colImg, W - s, 0);
    // 움직이는 대상 표시
    if (motionView && st.target != null) {
      const y = (1 - st.targetSmooth / st.viewRange) * H;
      g.fillStyle = '#36d6c3';
      g.fillRect(W - s, y - 2 * dpr, s, 4 * dpr);
    }
    drawProfile();
    updatePanels();
  }

  function drawProfile() {
    const cv = $('pf');
    fitCanvas(cv);
    const g = cv.getContext('2d');
    const W = cv.width, H = cv.height, dpr = window.devicePixelRatio || 1;
    g.clearRect(0, 0, W, H);
    const kView = kOf(st.viewRange), kBlind = kOf(MIN_RANGE);
    const top = st.floorS + 50, bot = st.floorS - 8;
    const X = (k) => (k / kView) * W;
    const Y = (db) => ((top - db) / (top - bot)) * H;

    g.fillStyle = 'rgba(255,255,255,0.04)';
    g.fillRect(0, 0, X(kBlind), H);
    g.strokeStyle = '#1f2a37';
    g.lineWidth = 1;
    const step = st.viewRange > 4 ? 1 : 0.5;
    for (let m = step; m < st.viewRange; m += step) {
      const x = Math.round(X(kOf(m))) + 0.5;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
    }

    const line = (arr, offset, color) => {
      g.beginPath();
      for (let px = 0; px <= W; px += Math.max(1, dpr)) {
        const k = Math.min(st.K - 1, Math.round((px / W) * kView));
        const y = Y(10 * Math.log10(arr[k] + 1e-30) + offset);
        if (px === 0) g.moveTo(px, y); else g.lineTo(px, y);
      }
      g.strokeStyle = color;
      g.lineWidth = 1.5 * dpr;
      g.stroke();
    };
    // 움직임 선은 반사 선과 같은 축에 맞춰 그린다(바닥 잡음끼리 맞춤)
    line(st.motion, st.floorS - st.floorM, 'rgba(54,214,195,0.8)');
    line(st.stat, 0, '#ffd166');

    g.font = 11 * dpr + 'px Consolas, monospace';
    for (const p of st.peaks) {
      const x = X(kOf(p.m)), y = Y(p.db);
      g.fillStyle = '#ffd166';
      g.beginPath(); g.arc(x, y, 3.5 * dpr, 0, Math.PI * 2); g.fill();
      const label = p.m.toFixed(2) + 'm';
      const tw = g.measureText(label).width;
      g.fillStyle = 'rgba(9,13,18,0.85)';
      g.fillRect(x - tw / 2 - 3 * dpr, y - 20 * dpr, tw + 6 * dpr, 14 * dpr);
      g.fillStyle = '#e6edf3';
      g.fillText(label, x - tw / 2, y - 9 * dpr);
    }
    g.fillStyle = '#8a97a6';
    for (let m = step; m < st.viewRange; m += step) g.fillText(m.toFixed(1) + 'm', X(kOf(m)) + 3 * dpr, H - 4 * dpr);
  }

  function updatePanels() {
    if (!st.readyShown && st.frames >= 25 && st.mode === 'run') {
      st.readyShown = true;
      setStatus('준비 완료. "전체 반사"에서 벽을, "움직임만"에서 사람을 보세요.', 'ok');
    }
    $('statusSub').textContent = '직접음 ' + st.directDb.toFixed(0) + ' dB · 거리 분해능 약 ' +
      ((C / (2 * (BANDS[st.band][1] - BANDS[st.band][0]))) * 100).toFixed(1) + ' cm · 프레임 ' + st.frames;

    if (st.target != null) {
      $('target').innerHTML = st.targetSmooth.toFixed(2) + '<small>m</small>';
      $('targetHint').textContent = '움직임 세기 +' + st.targetDb.toFixed(0) + ' dB';
    } else {
      $('target').textContent = '—';
      $('targetHint').textContent = st.bgFrames > 12 ? '움직이는 것이 없습니다' : '배경 잡는 중…';
    }
    $('far').innerHTML = st.far != null ? st.far.toFixed(2) + '<small>m</small>' : '—';

    const box = $('peaks');
    if (!st.peaks.length) { box.innerHTML = '<div class="empty">아직 없음</div>'; return; }
    const maxA = Math.max(...st.peaks.map((p) => p.above));
    box.innerHTML = '';
    for (const p of st.peaks) {
      const row = document.createElement('div');
      row.className = 'pk';
      row.innerHTML = '<span class="d"></span><div><div class="bar"></div></div><span class="db"></span>';
      row.children[0].textContent = p.m.toFixed(2) + ' m';
      row.querySelector('.bar').style.width = Math.max(6, (p.above / maxA) * 100) + '%';
      row.children[2].textContent = '+' + p.above.toFixed(0) + 'dB';
      box.append(row);
    }
  }

  // ---------- 조작 ----------
  $('startBtn').addEventListener('click', () => (st.mode === 'off' ? start() : stop()));
  $('resetBtn').addEventListener('click', () => { resetBackground(true); setStatus('배경을 다시 잡는 중…'); });
  $('viewSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    st.view = b.dataset.v;
    for (const x of $('viewSeg').children) x.classList.toggle('on', x === b);
  });
  $('bandSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    st.band = b.dataset.b;
    for (const x of $('bandSeg').children) x.classList.toggle('on', x === b);
    if (st.ctx) applyBand();
  });
  $('range').addEventListener('input', (e) => {
    st.viewRange = Number(e.target.value);
    $('rangeVal').textContent = st.viewRange.toFixed(1) + ' m';
    renderTicks();
  });
  $('vol').addEventListener('input', (e) => {
    st.volume = Number(e.target.value) / 100;
    $('volVal').textContent = e.target.value + '%';
    if (st.gain && st.ctx) st.gain.gain.setTargetAtTime(st.volume, st.ctx.currentTime, 0.03);
  });
  window.addEventListener('resize', renderTicks);
  renderTicks();

  if (new URLSearchParams(location.search).has('autostart')) start();
})();
