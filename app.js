/* 초음파 소나 화면 로직: 오디오 입출력 → 도플러 분석 → 그리기 */
(function () {
  'use strict';
  const D = window.SonarDSP;
  const $ = (id) => document.getElementById(id);

  const FFT_SIZE = 8192; // 48kHz에서 칸 하나 ≈ 5.9Hz
  const VIEW_HZ = 400; // 송신음 위아래로 보여 줄 범위
  const BASE_FRAMES = 40; // 기준선 단계마다 쓰는 프레임 수
  const CAL_FREQS = [17000, 17500, 18000, 18500, 19000, 19500, 20000, 20500, 21000];

  const st = {
    session: 0,
    mode: 'off', // off | calibrating | wait | baseline | run
    ctx: null, osc: null, gain: null, analyser: null, stream: null, spec: null,
    binHz: 0, f0: 19000, viewF: 19000, volume: 0.35, marginDb: 6,
    dop: null, tracker: null, last: null, calib: [],
    floorDb: null, peakDb: null, lastT: 0, raf: 0, speedSmooth: 0,
    events: [],
  };
  window.__sonar = st; // 디버그용

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- 상태 표시 ----------
  function setStatus(msg, kind) {
    const el = $('status');
    el.textContent = msg;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }
  function setSub(msg) {
    $('statusSub').textContent = msg;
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
    if (session !== st.session) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.resume();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    analyser.smoothingTimeConstant = 0.25;
    src.connect(analyser); // 스피커로는 보내지 않는다(하울링 방지)

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = CAL_FREQS[0];
    const gain = ctx.createGain();
    gain.gain.value = 0;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    gain.gain.setTargetAtTime(st.volume, ctx.currentTime, 0.04); // 천천히 키워 '딱' 소리를 막는다

    Object.assign(st, {
      ctx, stream, analyser, osc, gain,
      spec: new Float32Array(analyser.frequencyBinCount),
      binHz: ctx.sampleRate / FFT_SIZE,
      floorDb: null, peakDb: null, last: null, events: [],
    });
    st.dop = D.createDoppler({ binHz: st.binHz, f0: st.f0, maxShiftHz: VIEW_HZ, marginDb: st.marginDb });
    st.tracker = D.createGestureTracker();
    resetCounts();

    $('startBtn').textContent = '정지';
    $('startBtn').classList.add('stop');
    $('recalBtn').disabled = false;
    $('rebaseBtn').disabled = false;
    st.lastT = performance.now();
    st.raf = requestAnimationFrame(loop);
    await calibrate();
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
    Object.assign(st, { mode: 'off', ctx: null, stream: null, analyser: null, osc: null, gain: null });
    $('startBtn').textContent = '시작';
    $('startBtn').classList.remove('stop');
    $('recalBtn').disabled = true;
    $('rebaseBtn').disabled = true;
    setStatus('정지했습니다.');
    setSub('');
    showDirection(null);
  }

  function setTone(f) {
    st.viewF = f;
    if (st.osc && st.ctx) st.osc.frequency.setValueAtTime(f, st.ctx.currentTime);
    $('fLabel').textContent = '송신음 ' + (f / 1000).toFixed(1) + ' kHz';
  }

  // ---------- 1단계: 주파수 찾기 ----------
  async function calibrate() {
    const session = st.session;
    st.mode = 'calibrating';
    showDirection(null);
    const nyq = st.ctx.sampleRate / 2;
    const freqs = CAL_FREQS.filter((f) => f + VIEW_HZ + 300 < nyq);
    const results = [];
    st.calib = results;
    renderCalib(results, null, freqs);
    for (const f of freqs) {
      setStatus('스피커와 마이크 궁합을 보는 중… ' + (f / 1000).toFixed(1) + ' kHz');
      setSub('가만히 있어 주세요.');
      setTone(f);
      await sleep(260); // 분석 창(약 0.17초)이 새 소리로 채워질 때까지
      if (session !== st.session) return;
      const snrs = [];
      for (let i = 0; i < 6; i++) {
        st.analyser.getFloatFrequencyData(st.spec);
        snrs.push(D.measureTone(st.spec, st.binHz, f).snr);
        await sleep(35);
      }
      if (session !== st.session) return;
      snrs.sort((a, b) => a - b);
      results.push({ f, snr: snrs[snrs.length >> 1] });
      renderCalib(results, null, freqs);
    }

    const pick = D.chooseFrequency(results);
    let warn = '';
    if (pick) {
      st.f0 = pick.f;
      if (pick.audible) warn = '18kHz 이상이 약해서 ' + (pick.f / 1000).toFixed(1) + 'kHz를 씁니다. 조금 들릴 수 있습니다.';
    } else {
      const best = results.reduce((a, b) => (b.snr > a.snr ? b : a), results[0] || { f: 19000, snr: 0 });
      st.f0 = best.f;
      warn = '초음파가 마이크에 거의 안 잡힙니다. 볼륨을 올리거나 아래 "안 될 때"를 보세요.';
    }
    renderCalib(results, st.f0, freqs);
    $('freq').value = st.f0;
    $('freqVal').textContent = (st.f0 / 1000).toFixed(1) + ' kHz';
    setTone(st.f0);
    await sleep(260);
    if (session !== st.session) return;
    startBaseline(warn);
  }

  // ---------- 2단계: 정지 기준선 ----------
  function startBaseline(warn) {
    if (!st.dop || !st.ctx) return;
    st.dop.setF0(st.f0);
    st.dop.startBaseline(BASE_FRAMES);
    st.tracker.reset();
    st.mode = 'baseline';
    st.pendingWarn = warn || '';
    setStatus('기준을 잡는 중… 1~2초만 움직이지 마세요.');
    setSub('');
  }

  let baseTimer = 0;
  function scheduleBaseline(ms) {
    clearTimeout(baseTimer);
    if (st.mode === 'off' || st.mode === 'calibrating') return;
    st.mode = 'wait'; // 타이머가 끝날 때까지 분석을 쉰다
    showDirection(null);
    setStatus('설정이 바뀌어 기준을 다시 잡습니다…');
    baseTimer = setTimeout(() => startBaseline(), ms);
  }

  // ---------- 매 프레임 ----------
  function loop(now) {
    st.raf = requestAnimationFrame(loop);
    const dt = Math.min(0.1, (now - st.lastT) / 1000);
    st.lastT = now;
    if (!st.analyser) return;
    st.analyser.getFloatFrequencyData(st.spec);

    const tone = D.measureTone(st.spec, st.binHz, st.viewF);
    st.floorDb = st.floorDb == null ? tone.floorDb : st.floorDb + (tone.floorDb - st.floorDb) * 0.05;
    st.peakDb = st.peakDb == null ? tone.peakDb : st.peakDb + (tone.peakDb - st.peakDb) * 0.1;

    let r = null;
    if (st.mode === 'baseline' || st.mode === 'run') {
      r = st.dop.frame(st.spec);
      st.last = r;
      if (st.mode === 'baseline' && r.phase === 'ready') {
        st.mode = 'run';
        if (st.pendingWarn) setStatus(st.pendingWarn, 'warn');
        else setStatus('준비 완료. 손을 노트북 쪽으로 밀었다 당겨 보세요.', 'ok');
      }
      if (st.mode === 'run') {
        const ev = st.tracker.update(now / 1000, r.motion, r.velocity, dt);
        if (ev) addEvent(ev);
      }
    }

    drawWaterfall(tone.peakBin, st.mode === 'run' ? r : null);
    drawSpectrum(tone.peakBin);
    if (st.mode === 'run') {
      showDirection(r);
      setSub('수신 SNR ' + (st.peakDb - st.floorDb).toFixed(0) + ' dB · 반사 세기 ' + r.strengthDb.toFixed(1) + ' dB · 문턱 ' + r.thresholdDb.toFixed(1) + ' dB');
    } else if (st.mode === 'baseline') {
      setSub('수신 SNR ' + (st.peakDb - st.floorDb).toFixed(0) + ' dB');
    }
  }

  // ---------- 방향·속도·위치 ----------
  function showDirection(r) {
    const icon = $('dirIcon'), text = $('dirText'), ball = $('ball');
    if (!r) {
      icon.textContent = '·';
      icon.style.color = '';
      text.textContent = st.mode === 'off' ? '대기 중' : '준비 중';
      $('speed').textContent = '— cm/s';
      $('meterFill').style.width = '0%';
      ball.style.top = '50%';
      ball.className = 'ball';
      return;
    }
    const v = r.velocity;
    let dir = 'still';
    if (r.motion && v > 0.05) dir = 'up';
    else if (r.motion && v < -0.05) dir = 'down';
    else if (r.motion) dir = 'move';

    const map = {
      up: ['↑', '다가옴', 'var(--up)'],
      down: ['↓', '멀어짐', 'var(--down)'],
      move: ['↕', '움직임', 'var(--text)'],
      still: ['·', '정지', ''],
    }[dir];
    icon.textContent = map[0];
    text.textContent = map[1];
    icon.style.color = map[2];

    st.speedSmooth += (Math.abs(v) * 100 - st.speedSmooth) * 0.25;
    $('speed').textContent = (r.motion ? st.speedSmooth : 0).toFixed(0) + ' cm/s';

    // 반사 세기 막대: 문턱이 40% 지점에 오도록
    const span = Math.max(4, r.marginDb) * 2.5;
    const base = r.thresholdDb - r.marginDb;
    const u = Math.max(0, Math.min(1, (r.strengthDb - base) / span));
    const fill = $('meterFill');
    fill.style.width = (u * 100).toFixed(1) + '%';
    fill.style.background = dir === 'up' ? 'var(--up)' : dir === 'down' ? 'var(--down)' : 'var(--muted)';

    const pos = st.tracker.pos; // m, 다가가면 +
    const pct = 50 - (pos / 0.2) * 42;
    ball.style.top = pct.toFixed(1) + '%';
    ball.className = 'ball' + (dir === 'up' ? ' up' : dir === 'down' ? ' down' : '');
  }

  // ---------- 손동작 기록 ----------
  function resetCounts() {
    for (const id of ['cPush', 'cPull', 'cTap']) $(id).querySelector('.n').textContent = '0';
    $('log').innerHTML = '';
  }

  function addEvent(ev) {
    const c = st.tracker.counts;
    const cards = { push: 'cPush', pull: 'cPull', tap: 'cTap' };
    $('cPush').querySelector('.n').textContent = c.push;
    $('cPull').querySelector('.n').textContent = c.pull;
    $('cTap').querySelector('.n').textContent = c.tap;
    const card = $(cards[ev.type]);
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');

    const label = { push: '↑ 밀기', pull: '↓ 당기기', tap: '✦ 탭 (밀고 당기기)' }[ev.type];
    const chip = document.createElement('div');
    chip.className = 'chip ' + ev.type;
    chip.innerHTML = '<span></span><span class="mono"></span>';
    chip.children[0].textContent = label;
    chip.children[1].textContent = '약 ' + Math.abs(ev.disp * 100).toFixed(0) + ' cm';
    const log = $('log');
    log.prepend(chip);
    while (log.children.length > 4) log.lastChild.remove();
    st.events.push(ev);
  }

  // ---------- 그리기: 스펙트로그램 ----------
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
      for (let k = 0; k < 3; k++) lut[i * 3 + k] = c0[k] + (c1[k] - c0[k]) * t;
    }
    return lut;
  })();

  function fitCanvas(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(cv.clientWidth * dpr));
    const h = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
      return true;
    }
    return false;
  }

  let colImg = null;
  function drawWaterfall(centerBin, r) {
    const cv = $('wf');
    const g = cv.getContext('2d');
    if (fitCanvas(cv)) {
      g.fillStyle = '#000';
      g.fillRect(0, 0, cv.width, cv.height);
    }
    const W = cv.width, H = cv.height;
    const dpr = window.devicePixelRatio || 1;
    const s = Math.max(1, Math.round(2 * dpr));
    g.drawImage(cv, -s, 0);
    if (!colImg || colImg.width !== s || colImg.height !== H) colImg = g.createImageData(s, H);
    const data = colImg.data;
    const lo = st.floorDb + 4;
    const range = 52;
    const spec = st.spec;
    const strip = Math.round(4 * dpr);
    const mark = r && r.motion ? (r.velocity > 0.05 ? [54, 214, 195] : r.velocity < -0.05 ? [255, 154, 82] : [200, 200, 200]) : null;

    for (let y = 0; y < H; y++) {
      let R, G, B;
      if (mark && (y < strip || y >= H - strip)) {
        [R, G, B] = mark;
      } else {
        const hz = VIEW_HZ - ((y + 0.5) / H) * 2 * VIEW_HZ;
        const fb = centerBin + hz / st.binHz;
        const i0 = Math.floor(fb), fr = fb - i0;
        const v = D.safeDb(spec[i0]) * (1 - fr) + D.safeDb(spec[i0 + 1]) * fr;
        const u = Math.max(0, Math.min(1, (v - lo) / range));
        const ci = Math.round(Math.pow(u, 0.9) * 255) * 3;
        R = LUT[ci]; G = LUT[ci + 1]; B = LUT[ci + 2];
      }
      for (let x = 0; x < s; x++) {
        const p = (y * s + x) * 4;
        data[p] = R; data[p + 1] = G; data[p + 2] = B; data[p + 3] = 255;
      }
    }
    g.putImageData(colImg, W - s, 0);
  }

  // ---------- 그리기: 현재 스펙트럼 ----------
  function drawSpectrum(centerBin) {
    const cv = $('sp');
    fitCanvas(cv);
    const g = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    const dpr = window.devicePixelRatio || 1;
    g.clearRect(0, 0, W, H);
    const top = st.peakDb + 4, bot = st.floorDb - 6;
    const X = (hz) => ((hz + VIEW_HZ) / (2 * VIEW_HZ)) * W;
    const Y = (db) => ((top - db) / (top - bot)) * H;

    // 눈금
    g.strokeStyle = '#1f2a37';
    g.lineWidth = 1;
    g.fillStyle = '#5f6d7c';
    g.font = 11 * dpr + 'px Consolas, monospace';
    for (let hz = -VIEW_HZ; hz <= VIEW_HZ; hz += 100) {
      const x = Math.round(X(hz)) + 0.5;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
    }
    // 송신음 바로 옆(분석 제외 구간)
    if (st.dop) {
      const gh = st.dop.info.guardBins * st.binHz;
      g.fillStyle = 'rgba(255,255,255,0.05)';
      g.fillRect(X(-gh), 0, X(gh) - X(-gh), H);
    }

    // 기준선
    if (st.dop && (st.dop.phase === 'noise' || st.dop.phase === 'ready')) {
      const b = st.dop.baseline, m = st.dop.info.maxBins;
      g.strokeStyle = '#5b6b7d';
      g.lineWidth = 1.5 * dpr;
      g.beginPath();
      for (let k = 0; k < b.length; k++) {
        const hz = (k - m) * st.binHz;
        const y = Y(10 * Math.log10(b[k] + 1e-30));
        if (k === 0) g.moveTo(X(hz), y); else g.lineTo(X(hz), y);
      }
      g.stroke();
    }

    // 지금
    const nb = Math.ceil(VIEW_HZ / st.binHz);
    g.beginPath();
    for (let k = -nb; k <= nb; k++) {
      const y = Y(D.safeDb(st.spec[centerBin + k]));
      if (k === -nb) g.moveTo(X(k * st.binHz), y); else g.lineTo(X(k * st.binHz), y);
    }
    g.strokeStyle = '#ffd166';
    g.lineWidth = 1.6 * dpr;
    g.stroke();
    g.lineTo(X(nb * st.binHz), H);
    g.lineTo(X(-nb * st.binHz), H);
    g.closePath();
    g.fillStyle = 'rgba(255,209,102,0.10)';
    g.fill();

    // 눈금 글자는 그래프 위에 쓴다
    g.font = 11 * dpr + 'px Consolas, monospace';
    for (let hz = -VIEW_HZ + 100; hz < VIEW_HZ; hz += 100) {
      const label = hz === 0 ? '0 Hz' : (hz > 0 ? '+' : '') + hz;
      const x = Math.round(X(hz)) + 3 * dpr;
      g.fillStyle = 'rgba(9,13,18,0.85)';
      g.fillRect(x - 2 * dpr, 2 * dpr, g.measureText(label).width + 4 * dpr, 14 * dpr);
      g.fillStyle = '#8a97a6';
      g.fillText(label, x, 13 * dpr);
    }
  }

  // ---------- 보정 막대 ----------
  function renderCalib(results, pickF, freqs) {
    $('calib').classList.add('show');
    const box = $('calibBars');
    box.innerHTML = '';
    for (const f of freqs) {
      const r = results.find((x) => x.f === f);
      const el = document.createElement('div');
      el.className = 'cb' + (f === pickF ? ' pick' : '');
      const bar = document.createElement('div');
      bar.className = 'bar';
      const snr = r ? Math.max(0, r.snr) : 0;
      bar.style.height = Math.min(100, (snr / 80) * 100) + '%';
      const lab = document.createElement('div');
      lab.className = 'mono';
      lab.textContent = (f / 1000).toFixed(1) + (r ? ' · ' + snr.toFixed(0) : '');
      el.append(bar, lab);
      box.append(el);
    }
    $('calibNote').textContent = pickF ? '선택: ' + (pickF / 1000).toFixed(1) + ' kHz (단위: dB)' : '측정 중… (단위: dB)';
  }

  // ---------- 조작 ----------
  $('startBtn').addEventListener('click', () => (st.mode === 'off' ? start() : stop()));
  $('recalBtn').addEventListener('click', () => {
    if (st.mode === 'off' || st.mode === 'calibrating') return;
    clearTimeout(baseTimer);
    calibrate();
  });
  $('rebaseBtn').addEventListener('click', () => {
    if (st.mode === 'off' || st.mode === 'calibrating') return;
    clearTimeout(baseTimer);
    startBaseline();
  });
  $('freq').addEventListener('input', (e) => {
    $('freqVal').textContent = (e.target.value / 1000).toFixed(1) + ' kHz';
  });
  $('freq').addEventListener('change', (e) => {
    st.f0 = Number(e.target.value);
    if (st.mode === 'off' || st.mode === 'calibrating') return;
    setTone(st.f0);
    st.pendingWarn = st.f0 < 18000 ? '18kHz 아래는 들릴 수 있습니다.' : '';
    scheduleBaseline(300);
  });
  $('vol').addEventListener('input', (e) => {
    st.volume = Number(e.target.value) / 100;
    $('volVal').textContent = e.target.value + '%';
    if (st.gain && st.ctx) st.gain.gain.setTargetAtTime(st.volume, st.ctx.currentTime, 0.03);
    scheduleBaseline(400);
  });
  $('sens').addEventListener('input', (e) => {
    st.marginDb = 16 - Number(e.target.value);
    $('sensVal').textContent = e.target.value;
    if (st.dop) st.dop.setMargin(st.marginDb);
  });

  if (new URLSearchParams(location.search).has('autostart')) start();
})();
