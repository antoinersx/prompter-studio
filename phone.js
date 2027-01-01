/* Prompter Studio — phone mode: one camera + voice-following teleprompter on the same screen. */
(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const F = window.Follow, TEST = new URLSearchParams(location.search).has("test");
  const VERSION = "1.3.0-phone";

  // ---------- settings ----------
  const DEF = { script: "", scriptId: "", mode: "voice", facing: "user", layout: "top", quality: "1080", font: 32, ph: 42, rl: 22, speed: 60, mirror: false, lang: "en-US", frontDeviceId: "", backDeviceId: "" };
  const S = (() => { try { return Object.assign({}, DEF, JSON.parse(localStorage.getItem("ps.phone") || "{}")); } catch { return { ...DEF }; } })();
  let saveT; const save = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { localStorage.setItem("ps.phone", JSON.stringify(S)); } catch { /* private mode */ } }, 250); };
  const SCRIPT_BASE = new URL("scripts/", location.href).href;

  // ---------- helpers ----------
  const pad = n => String(n).padStart(2, "0");
  const fmtClock = s => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${pad(s % 60)}`; };
  const fmtTC = s => s == null ? "--:--.--" : `${pad(Math.floor(s / 60))}:${(s % 60).toFixed(2).padStart(5, "0")}`;
  const fmtMB = b => (b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : Math.round(b / 1e6) + " MB");
  let toastT;
  function toast(msg, warn, ms = 4000) { const t = $("toast"); t.textContent = msg; t.className = warn ? "warn" : ""; t.style.display = "block"; clearTimeout(toastT); toastT = setTimeout(() => (t.style.display = "none"), ms); }

  // ---------- script model + prompter ----------
  function makeFollower(m) {
    const sentStarts = [];
    for (const t of m.tokens) if (t.sent && t.normEnd > t.normStart) sentStarts.push(t.normStart);
    const sectionStarts = m.sections.map(x => m.tokens[x.tok] ? m.tokens[x.tok].normStart : m.norm.length);
    return new F.Follower(m.norm, { sentStarts, sectionStarts });
  }
  const normOpts = () => ({ pinyin: /^zh/i.test(S.lang || "") });
  let M = window.ScriptModel.parse(S.script, F, normOpts()), follower = makeFollower(M), curTok = 0, doneUpTo = 0;
  let tops = [], heights = [], pos = 0, target = 0, playing = false, hold = false, counting = false, lastTs = 0;
  const box = $("script");

  const isLandscape = () => innerWidth > innerHeight;
  // Which short edge the front lens is on when the phone is sideways.
  const lensRight = () => (screen.orientation ? screen.orientation.angle === 270 : window.orientation === -90);
  function applyStyle() {
    document.body.classList.toggle("landscape", isLandscape());
    document.body.classList.toggle("lens-right", isLandscape() && lensRight());
    document.documentElement.style.setProperty("--ph", S.ph + "%");
    box.style.fontSize = S.font + "px";
    $("readline").style.top = S.rl + "%";
    $("flip").classList.toggle("mirror", !!S.mirror);
    document.body.classList.toggle("textonly", S.layout === "textonly");
    $("preview").classList.toggle("mirror", S.facing === "user");
    requestAnimationFrame(() => { measure(); snap(); updateFrameGuide(); });
  }

  function render() {
    box.textContent = "";
    for (const t of M.tokens) t.el = null;
    if (!M.tokens.length) { const p = document.createElement("div"); p.className = "para"; p.style.color = "#888"; p.textContent = "Tap ✎ Script to paste your text."; box.appendChild(p); }
    for (const b of M.blocks) {
      if (b.type === "sec") { const el = document.createElement("div"); el.className = "sec"; el.textContent = b.title; box.appendChild(el); continue; }
      const p = document.createElement("div"); p.className = "para";
      for (let i = b.start; i <= b.end; i++) {
        const t = M.tokens[i];
        if (t.br) p.appendChild(document.createElement("br")); else if (i > b.start) p.appendChild(document.createTextNode(" "));
        const s = document.createElement("span"); s.className = "w" + (t.cue ? " cue" : "") + (t.em ? " em" : ""); s.textContent = t.raw; t.el = s; p.appendChild(s);
      }
      box.appendChild(p);
    }
    doneUpTo = 0; paint(curTok, true); measure(); snap();
    const words = M.norm.length; $("wc").textContent = `${words} words · ~${fmtClock(words / 150 * 60)}`;
  }
  function measure() { tops = M.tokens.map(t => (t.el ? t.el.offsetTop : 0)); heights = M.tokens.map(t => (t.el ? t.el.offsetHeight : 0)); }
  function centerY(i) { if (!M.tokens.length) return 0; if (i >= M.tokens.length) { const k = M.tokens.length - 1; return tops[k] + heights[k] * 1.5; } return tops[i] + heights[i] / 2; }
  function tokAtY(y) {
    if (!M.tokens.length) return 0;
    let lo = 0, hi = M.tokens.length - 1, a = 0;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (tops[m] <= y) { a = m; lo = m + 1; } else hi = m - 1; }
    while (a > 0 && tops[a - 1] === tops[a]) a--;
    if (a === M.tokens.length - 1 && y > tops[a] + heights[a] * 1.2) return M.tokens.length;
    return a;
  }
  const clampTok = i => Math.max(0, Math.min(M.tokens.length, i));
  function paint(i, force) {
    i = clampTok(i);
    const from = force ? 0 : Math.min(doneUpTo, i), to = force ? M.tokens.length : Math.max(doneUpTo, i) + 1;
    for (let k = from; k < Math.min(to, M.tokens.length); k++) { const el = M.tokens[k].el; if (!el) continue; el.classList.toggle("done", k < i); el.classList.toggle("cur", k === i && S.mode === "voice"); }
    doneUpTo = i;
  }
  function setTok(i) { i = clampTok(i); if (i !== curTok || doneUpTo !== i) { curTok = i; paint(i, false); } }
  function smoothTargetY(i) {
    if (!M.tokens.length || !tops.length) return 0;
    if (i >= M.tokens.length) return centerY(M.tokens.length);
    const y0 = centerY(i), rowTop = tops[i];
    let lo = i, hi = i;
    while (lo > 0 && tops[lo - 1] === rowTop) lo--;
    while (hi + 1 < M.tokens.length && tops[hi + 1] === rowTop) hi++;
    const nextY = hi + 1 < M.tokens.length ? centerY(hi + 1) : y0;
    const count = hi - lo + 1;
    return y0 + (nextY - y0) * (count > 1 ? (i - lo) / count : 0);
  }
  let scrollVel = 0, manualGlideUntil = 0;
  function snap() { target = pos = (S.mode === "voice" ? smoothTargetY(curTok) : centerY(curTok)); scrollVel = 0; }
  function gotoTok(i) {
    const prevNorm = follower.cursor;
    i = clampTok(i);
    if (S.mode === "voice") {
      const nextNorm = M.tokens[i] ? M.tokens[i].normStart : M.norm.length;
      follower.setCursor(nextNorm);
      heardReset({ manual: true, jumpedBack: nextNorm < prevNorm, prevNorm });
      manualGlideUntil = performance.now() + 500;
    }
    setTok(i); paint(i, true);
    target = S.mode === "voice" ? smoothTargetY(i) : centerY(i);
    if (S.mode === "manual") { pos = target; scrollVel = 0; }
  }
  const startOf = (i, f) => { for (let k = Math.min(i, M.tokens.length - 1); k >= 0; k--) if (M.tokens[k][f]) return k; return 0; };
  const nextFlag = (i, f) => { for (let k = i + 1; k < M.tokens.length; k++) if (M.tokens[k][f]) return k; return M.tokens.length; };
  const prevFlag = (i, f) => { for (let k = Math.min(i, M.tokens.length) - 1; k >= 0; k--) if (M.tokens[k][f]) return k; return 0; };
  function sentenceText(i) { if (!M.tokens.length) return ""; const s = startOf(Math.min(i, M.tokens.length - 1), "sent"), e = Math.min(nextFlag(s, "sent"), M.tokens.length); return M.tokens.slice(s, e).filter(t => !t.cue).map(t => t.raw).join(" "); }

  function loop(ts) {
    const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0; lastTs = ts;
    const ph = $("prompter").clientHeight, readY = ph * S.rl / 100;
    if (S.mode === "manual") {
      if (playing && !counting && !dragging) pos += S.speed * (S.font / 40) * dt;
      pos = Math.max(0, Math.min(pos, centerY(M.tokens.length)));
      scrollVel = 0;
      if (!dragging) setTok(tokAtY(pos));
    } else if (!dragging && dt > 0) {
      const w = performance.now() < manualGlideUntil ? 16 : 5.5;
      const diff = pos - target;
      const exp = Math.exp(-w * dt);
      const nextPos = target + (diff + (scrollVel + w * diff) * dt) * exp;
      scrollVel = (scrollVel - (scrollVel + w * diff) * w * dt) * exp;
      pos = nextPos;
    }
    box.style.transform = `translate3d(0, ${(readY - pos).toFixed(2)}px, 0)`;
    requestAnimationFrame(loop);
  }

  // drag the text to scroll back / forward
  let dragging = false, dragY = 0, dragPos = 0, moved = false;
  $("prompter").addEventListener("pointerdown", e => { dragging = true; moved = false; dragY = e.clientY; dragPos = pos; scrollVel = 0; });
  window.addEventListener("pointermove", e => { if (!dragging) return; const dy = e.clientY - dragY; if (Math.abs(dy) > 8) moved = true; if (moved) pos = Math.max(0, dragPos - dy * (S.mirror ? 1 : 1)); });
  window.addEventListener("pointerup", () => {
    if (!dragging) return; dragging = false;
    if (moved) { const ph = $("prompter").clientHeight; gotoTok(tokAtY(pos)); void ph; }
    else togglePause();
  });

  // ---------- voice follow ----------
  let rec = null, wantSpeech = false, heard = [], interim = [], lastHeard = 0, speechOn = false;
  let recSeenWords = new Map(), recCutWords = new Map(), navIgnoreUntil = 0, avoidNorm = -1, avoidUntil = 0;
  function stripCutPrefix(words, cutWords) {
    if (!cutWords || !cutWords.length) return words;
    let k = 0;
    while (k < cutWords.length && k < words.length && F.same(words[k], cutWords[k])) k++;
    return k > 0 ? words.slice(k) : words;
  }
  function heardReset(opts) {
    heard = []; interim = [];
    for (const [idx, w] of recSeenWords) recCutWords.set(idx, w.slice());
    if (opts && opts.manual && opts.jumpedBack) {
      const t = performance.now();
      navIgnoreUntil = t + 250;
      if (t >= avoidUntil || avoidNorm < 0) avoidNorm = typeof opts.prevNorm === "number" ? opts.prevNorm : -1;
      avoidUntil = t + 2500;
    } else if (opts && opts.manual) {
      navIgnoreUntil = performance.now() + 150;
      avoidNorm = -1; avoidUntil = 0;
    } else {
      navIgnoreUntil = 0; avoidNorm = -1; avoidUntil = 0;
    }
  }
  function startSpeech() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast("This browser has no speech recognition. Use Manual scroll (Safari on iPhone needs Siri/Dictation turned on).", true, 6000); return; }
    wantSpeech = true; if (rec) return;
    recSeenWords.clear(); recCutWords.clear();
    const r = new SR(); r.continuous = true; r.interimResults = true; r.lang = S.lang;
    r.onstart = () => { if (rec !== r) return; speechOn = true; };
    r.onresult = e => {
      if (rec !== r) return;
      const t = performance.now(), ignoring = t < navIgnoreUntil;
      const tmp = [];
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i], words = F.normalizePhrase(res[0].transcript, normOpts());
        recSeenWords.set(i, words);
        if (res.isFinal) {
          if (recording) take.transcript.push({ t: +now().toFixed(2), text: res[0].transcript.trim() });
          if (!ignoring) {
            const fresh = stripCutPrefix(words, recCutWords.get(i));
            if (fresh.length) heard.push(...fresh);
          }
          recSeenWords.delete(i); recCutWords.delete(i);
        } else if (ignoring) {
          recCutWords.set(i, words.slice());
        } else {
          const fresh = stripCutPrefix(words, recCutWords.get(i));
          if (fresh.length) tmp.push(...fresh);
        }
      }
      if (heard.length > 60) heard = heard.slice(-60);
      interim = tmp; lastHeard = t; if (!ignoring) feed();
    };
    r.onerror = e => {
      if (rec !== r) return;
      if (e.error === "no-speech" || e.error === "aborted") return;
      if (e.error === "not-allowed" || e.error === "service-not-allowed") toast("Speech recognition isn't allowed. On iPhone: Settings › Siri › turn on Siri or Dictation, then reload. Manual scroll still works.", true, 7000);
      else if (e.error === "audio-capture") toast("Voice follow can't hear the mic on this phone while the camera records. Switch to Manual scroll.", true, 7000);
      else if (e.error === "network") toast("Voice follow needs an internet connection here. Manual scroll still works.", true, 6000);
    };
    r.onend = () => { if (rec !== r) return; rec = null; speechOn = false; if (wantSpeech && S.mode === "voice") setTimeout(() => { if (wantSpeech && !rec) startSpeech(); }, 200); };
    rec = r; try { r.start(); } catch { /* already started */ }
  }
  function stopSpeech() {
    wantSpeech = false;
    const old = rec; rec = null; speechOn = false;
    if (old) { old.onstart = old.onresult = old.onerror = old.onend = null; try { old.abort(); } catch { /* ignore */ } }
  }
  function feed() {
    if (hold || S.mode !== "voice" || counting) return;
    const activeAvoid = performance.now() < avoidUntil ? avoidNorm : -1;
    const ev = follower.update(heard.concat(interim).slice(-16), { avoidNorm: activeAvoid }); if (!ev) return;
    if (ev.type === "advance" && avoidUntil) { avoidNorm = -1; avoidUntil = 0; }
    const t = ev.to >= M.norm.length ? M.tokens.length : M.normTok[ev.to];
    setTok(t); target = smoothTargetY(curTok);
    if (ev.type === "resay") mark("re-say", { auto: true }); else if (ev.type === "skip") mark("skip-ahead", { auto: true });
  }

  // ---------- camera ----------
  let stream = null, openedLandscape = false, activeZoom = null, videoDevices = [], cameraOpening = false, cameraGen = 0;
  const audioConstraints = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  function selectedDeviceKey() { return S.facing === "user" ? "frontDeviceId" : "backDeviceId"; }
  function trackSettings() {
    try { return stream && stream.getVideoTracks()[0] ? stream.getVideoTracks()[0].getSettings() : {}; }
    catch { return {}; }
  }
  function actualVideoSize() {
    const v = $("preview"), s = trackSettings();
    const w = (v && v.videoWidth) || s.width || 0;
    const h = (v && v.videoHeight) || s.height || 0;
    return { w, h };
  }
  function outputSize() {
    const { w, h } = actualVideoSize();
    if (w && h) return { w, h };
    const short = S.quality === "720" ? 960 : 1440, long = S.quality === "720" ? 1280 : 1920;
    return isLandscape() ? { w: long, h: S.quality === "720" ? 720 : 1080 } : { w: short, h: long };
  }
  function recommendedCrop(w, h, wide) {
    if (!w || !h) return null;
    const targetAr = wide ? (16 / 9) : (9 / 16);
    const curAr = w / h;
    if (Math.abs(curAr - targetAr) < 0.03) return null;
    if (curAr > targetAr) {
      const cw = Math.round((h * targetAr) / 2) * 2;
      const x = Math.round((w - cw) / 2);
      return `crop=${cw}:${h}:${x}:0`;
    }
    const ch = Math.round((w / targetAr) / 2) * 2;
    const y = Math.round((h - ch) / 2);
    return `crop=${w}:${ch}:0:${y}`;
  }
  function updateFrameGuide() {
    const guide = $("frameGuide"), boxEl = $("frameGuideBox"), badge = $("camBadge"), v = $("preview");
    const { w, h } = actualVideoSize();
    if (badge) {
      const parts = [];
      if (w && h) parts.push(`${w}×${h}`);
      if (typeof activeZoom === "number") parts.push(`${activeZoom.toFixed(1)}x`);
      badge.textContent = parts.join(" · ");
      badge.style.display = parts.length ? "inline-block" : "none";
    }
    if (!guide || !boxEl || !v || !w || !h || S.layout === "textonly") {
      if (guide) guide.style.display = "none";
      return;
    }
    const wide = (recState === "recording" || recState === "finalizing") ? openedLandscape : isLandscape();
    const targetAr = wide ? (16 / 9) : (9 / 16);
    const srcAr = w / h;
    if (Math.abs(srcAr - targetAr) < 0.04) {
      guide.style.display = "none";
      return;
    }
    // Compute the exact rendered rect of object-fit:contain video inside the viewport.
    const vw = v.clientWidth || innerWidth, vh = v.clientHeight || innerHeight;
    if (!vw || !vh) { guide.style.display = "none"; return; }
    let rw, rh, rx, ry;
    if (vw / vh > srcAr) { rh = vh; rw = rh * srcAr; rx = (vw - rw) / 2; ry = 0; }
    else { rw = vw; rh = rw / srcAr; rx = 0; ry = (vh - rh) / 2; }
    let gw, gh, gx, gy;
    if (srcAr > targetAr) { gh = rh; gw = gh * targetAr; gx = rx + (rw - gw) / 2; gy = ry; }
    else { gw = rw; gh = gw / targetAr; gx = rx; gy = ry + (rh - gh) / 2; }
    boxEl.style.left = Math.round(gx) + "px";
    boxEl.style.top = Math.round(gy) + "px";
    boxEl.style.width = Math.round(gw) + "px";
    boxEl.style.height = Math.round(gh) + "px";
    guide.style.display = "block";
  }
  async function refreshCameraDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      videoDevices = all.filter(d => d.kind === "videoinput");
    } catch { videoDevices = []; }
    const sel = $("cameraDevice"), lbl = $("camDevLbl");
    if (!sel || !lbl) return videoDevices;
    const facingRe = S.facing === "user" ? /front|user|facetime|true\s*depth|selfie/i : /back|rear|environment|wide|ultra|tele/i;
    const otherRe = S.facing === "user" ? /back|rear|environment|desk\s*view/i : /front|user|facetime|true\s*depth|selfie|desk\s*view/i;
    const filtered = videoDevices.filter(d => !d.label || facingRe.test(d.label) || !otherRe.test(d.label));
    const list = filtered.length ? filtered : videoDevices;
    if (list.length <= 1) {
      sel.style.display = "none"; lbl.style.display = "none";
      return videoDevices;
    }
    const curId = S[selectedDeviceKey()] || "";
    sel.textContent = "";
    const autoOpt = document.createElement("option");
    autoOpt.value = ""; autoOpt.textContent = "Auto (widest native lens)";
    sel.appendChild(autoOpt);
    list.forEach((d, idx) => {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || `Camera ${idx + 1}`;
      sel.appendChild(opt);
    });
    sel.value = list.some(d => d.deviceId === curId) ? curId : "";
    sel.style.display = "block"; lbl.style.display = "block";
    return videoDevices;
  }
  function pickAutoFrontDeviceId(devices) {
    // Only auto-pick a specific front device if multiple front lenses exist and labels distinguish them
    // (avoiding Desk View / Continuity / telephoto virtual cameras).
    const fronts = devices.filter(d => d.label && /front|facetime|true\s*depth|selfie/i.test(d.label) && !/desk\s*view|continuity/i.test(d.label));
    if (fronts.length <= 1) return "";
    const wide = fronts.find(d => /ultra\s*wide|wide/i.test(d.label)) || fronts.find(d => !/tele/i.test(d.label)) || fronts[0];
    return wide ? wide.deviceId : "";
  }
  async function applyWidestZoom(track) {
    activeZoom = null;
    if (!track || !track.getCapabilities) return;
    try {
      const caps = track.getCapabilities();
      if (caps && caps.zoom && typeof caps.zoom.min === "number") {
        // Pin zoom to 1.0 when in range (widest uncropped 1x FOV), else caps.zoom.min.
        const maxZ = typeof caps.zoom.max === "number" ? caps.zoom.max : caps.zoom.min;
        const targetZoom = (caps.zoom.min <= 1 && maxZ >= 1) ? 1 : caps.zoom.min;
        try { await track.applyConstraints({ advanced: [{ zoom: targetZoom }] }); }
        catch { try { await track.applyConstraints({ zoom: targetZoom }); } catch { /* ignore */ } }
        const s = track.getSettings ? track.getSettings() : {};
        activeZoom = typeof s.zoom === "number" ? s.zoom : targetZoom;
      } else {
        const s = track.getSettings ? track.getSettings() : {};
        if (typeof s.zoom === "number") activeZoom = s.zoom;
      }
    } catch { /* ignore */ }
  }
  function buildCameraTries(wide, deviceId) {
    const base = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: S.facing } };
    const fr = { ideal: 30, max: 30 };
    if (wide) {
      const long = S.quality === "720" ? 1280 : 1920, short = S.quality === "720" ? 720 : 1080;
      const h43 = S.quality === "720" ? 960 : 1440;
      return [
        { acceptCrop: false, video: Object.assign({}, base, { width: { ideal: long }, height: { ideal: short }, aspectRatio: { ideal: 16 / 9 }, frameRate: fr }) },
        { acceptCrop: false, video: Object.assign({}, base, { width: { ideal: long }, height: { ideal: h43 }, aspectRatio: { ideal: 4 / 3 }, frameRate: fr }) },
        { acceptCrop: true, video: Object.assign({}, base, { width: { ideal: long }, height: { ideal: short }, frameRate: fr }) },
        { acceptCrop: true, video: Object.assign({}, base) },
      ];
    }
    // Portrait: NEVER ask for 9:16 (1080x1920) first — on iOS Safari (which ignores resizeMode),
    // requesting 9:16 selects a cropped/zoomed video preset instead of the wider native 3:4 sensor.
    const w34 = S.quality === "720" ? 960 : 1440, h34 = S.quality === "720" ? 1280 : 1920;
    return [
      { acceptCrop: false, video: Object.assign({}, base, { width: { ideal: w34 }, height: { ideal: h34 }, aspectRatio: { ideal: 3 / 4 }, frameRate: fr }) },
      { acceptCrop: false, video: Object.assign({}, base, { aspectRatio: { exact: 3 / 4 }, width: { ideal: w34 }, frameRate: fr }) },
      { acceptCrop: false, video: Object.assign({}, base, { aspectRatio: { ideal: 3 / 4 }, frameRate: fr }) },
      { acceptCrop: false, video: Object.assign({}, base, { aspectRatio: { exact: 4 / 3 }, width: { ideal: h34 }, frameRate: fr }) },
      { acceptCrop: true, video: Object.assign({}, base, { aspectRatio: { exact: 3 / 4 }, width: { ideal: w34 }, height: { ideal: h34 }, frameRate: fr }) },
      { acceptCrop: true, video: Object.assign({}, base, { aspectRatio: { exact: 4 / 3 }, width: { ideal: h34 }, height: { ideal: w34 }, frameRate: fr }) },
      { acceptCrop: true, video: Object.assign({}, base, { frameRate: fr }) },
      { acceptCrop: true, video: Object.assign({}, base) },
    ];
  }
  async function openCamera() {
    if (recState !== "idle") return false;
    const myGen = ++cameraGen;
    cameraOpening = true;
    try {
      if (stream) stream.getTracks().forEach(t => t.stop());
      const wide = isLandscape();
      openedLandscape = wide;
      const savedId = S[selectedDeviceKey()] || "";
      const tries = buildCameraTries(wide, savedId);
      if (savedId) tries.push(...buildCameraTries(wide, ""));
      let lastErr = null, fallback = null, fallbackScore = -1;
      stream = null;
      for (const { video, acceptCrop } of tries) {
        if (myGen !== cameraGen || recState !== "idle") {
          if (fallback) fallback.getTracks().forEach(t => t.stop());
          return false;
        }
        try {
          const next = await navigator.mediaDevices.getUserMedia({ video, audio: audioConstraints });
          if (myGen !== cameraGen || recState !== "idle") {
            next.getTracks().forEach(t => t.stop());
            if (fallback) fallback.getTracks().forEach(t => t.stop());
            return false;
          }
          const settings = next.getVideoTracks()[0].getSettings();
          const mode = settings.resizeMode;
          const w = settings.width || 0, h = settings.height || 0;
          const ar = (w && h) ? (w / h) : 1;
          // In portrait, prefer verified native 3:4 / 4:3 / 1:1 sensor modes (0.65 <= ar <= 1.5)
          // over cropped 9:16 (ar < 0.65) or landscape 16:9 (ar > 1.5), even when resizeMode is absent.
          const isWideInPortrait = !wide && w > 0 && h > 0 && ar > 1.5;
          const isNarrowCropInPortrait = !wide && w > 0 && h > 0 && ar < 0.65;
          const isUaCropped = !acceptCrop && mode === "crop-and-scale";
          if (isWideInPortrait || (!acceptCrop && isNarrowCropInPortrait) || isUaCropped) {
            // Score fallbacks: 3 = 3:4/4:3/1:1 (even if UA-cropped), 2 = tall 9:16, 1 = landscape 16:9.
            const score = wide ? 1 : (!isWideInPortrait && !isNarrowCropInPortrait ? 3 : (!isWideInPortrait ? 2 : 1));
            if (score > fallbackScore) {
              if (fallback) fallback.getTracks().forEach(t => t.stop());
              fallback = next;
              fallbackScore = score;
            } else {
              next.getTracks().forEach(t => t.stop());
            }
            continue;
          }
          stream = next;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!stream && fallback) stream = fallback;
      else if (fallback) fallback.getTracks().forEach(t => t.stop());
      if (!stream) {
        const name = lastErr && lastErr.name ? lastErr.name : "error";
        $("startHint").textContent = `Camera/mic blocked (${name}). On iPhone: Settings › Safari › Camera and Microphone › Allow, then reload.`;
        $("start").style.display = "flex"; return false;
      }
      const track = stream.getVideoTracks()[0];
      await applyWidestZoom(track);
      const devices = await refreshCameraDevices();
      // If no explicit front camera was saved and multiple distinct front cameras exist, switch to widest automatically.
      if (S.facing === "user" && !savedId && myGen === cameraGen && recState === "idle") {
        const curId = track.getSettings ? (track.getSettings().deviceId || "") : "";
        const preferred = pickAutoFrontDeviceId(devices);
        if (preferred && curId && preferred !== curId) {
          try {
            const alt = await navigator.mediaDevices.getUserMedia({ video: buildCameraTries(wide, preferred)[0].video, audio: audioConstraints });
            if (myGen !== cameraGen || recState !== "idle") {
              alt.getTracks().forEach(t => t.stop());
              return false;
            }
            stream.getTracks().forEach(t => t.stop());
            stream = alt;
            await applyWidestZoom(stream.getVideoTracks()[0]);
          } catch { /* keep current stream */ }
        }
      }
      const pv = $("preview");
      pv.srcObject = stream;
      pv.onloadedmetadata = () => updateFrameGuide();
      pv.onresize = () => updateFrameGuide();
      applyStyle();
      return true;
    } finally {
      if (myGen === cameraGen) cameraOpening = false;
    }
  }

  // ---------- recording ----------
  // Record the direct camera + mic stream (no canvas re-draw / captureStream jitter).
  // Commit each timeslice chunk as its own closed OPFS segment file so a mid-take
  // storage error never discards earlier footage. After Stop, remux fragmented MP4 ->
  // standard faststart MP4 via zero-copy Mp4Remux.
  let recState = "idle"; // "idle" | "starting" | "recording" | "finalizing"
  let recorder = null, recording = false, take = null, bytes = 0, wakeLock = null, hasUnsavedTake = false, updatePending = false;
  let opfsRoot = null, opfsSupported = null, lastTabOpfsPrefix = "";
  const now = () => (take ? (performance.now() - take.t0) / 1000 : 0);
  // Avoid pinning avc1.640028 (H.264 Level 4.0) because 1440x1920 exceeds Level 4.0 macroblock limits.
  const MIMES = ["video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=h264,opus", "video/webm"];
  const OPFS_TEMP_RE = /_phone(?:_\d+(?:_[a-z0-9]+)?)?(?:\.raw|_p\d+\.part)\b|_phone\.(?:mp4|webm)$/i;
  function cleanContainerMime(mime, ext) {
    if (ext === ".mp4" || (mime && mime.toLowerCase().includes("mp4"))) return "video/mp4";
    if (ext === ".webm" || (mime && mime.toLowerCase().includes("webm"))) return "video/webm";
    return (mime || "video/mp4").split(";")[0].trim() || "video/mp4";
  }
  async function getOpfsRoot() {
    if (opfsRoot) return opfsRoot;
    if (!navigator.storage || !navigator.storage.getDirectory) return null;
    try { opfsRoot = await navigator.storage.getDirectory(); return opfsRoot; }
    catch { return null; }
  }
  async function probeOpfsWritable(root) {
    if (!root) return false;
    if (opfsSupported !== null) return opfsSupported;
    try {
      const fh = await root.getFileHandle(".ps_probe", { create: true });
      opfsSupported = typeof fh.createWritable === "function";
      try { await root.removeEntry(".ps_probe"); } catch { /* ignore */ }
      return opfsSupported;
    } catch {
      opfsSupported = false;
      return false;
    }
  }
  async function writeOpfsSegment(root, fileName, blob) {
    const fh = await root.getFileHandle(fileName, { create: true });
    const w = await fh.createWritable();
    try {
      await w.write(blob);
      await w.close();
      return fh;
    } catch (err) {
      try { await w.abort(); } catch { /* ignore */ }
      try { await root.removeEntry(fileName); } catch { /* ignore */ }
      throw err;
    }
  }
  async function removeOpfsByPrefix(prefix) {
    if (!prefix) return;
    const root = await getOpfsRoot();
    if (!root || typeof root.keys !== "function") return;
    try {
      for await (const name of root.keys()) {
        if (name.startsWith(prefix)) {
          try { await root.removeEntry(name); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }
  async function sweepOpfs(keepPrefix, onlyOldMs) {
    const root = await getOpfsRoot();
    if (!root || typeof root.keys !== "function") return;
    try {
      const nowMs = Date.now();
      for await (const name of root.keys()) {
        if (keepPrefix && name.startsWith(keepPrefix)) continue;
        if (!OPFS_TEMP_RE.test(name)) continue;
        if (onlyOldMs > 0) {
          const m = name.match(/_phone_(\d+)_/);
          if (m && (nowMs - Number(m[1])) < onlyOldMs) continue;
        }
        try { await root.removeEntry(name); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  function isSafeToReload() {
    const saveOpen = $("save") && $("save").classList.contains("open");
    return recState === "idle" && !recording && !counting && !hasUnsavedTake && !saveOpen;
  }
  function syncUpdatePill() {
    const pill = $("updatePill");
    if (!pill) return;
    pill.classList.toggle("show", updatePending && isSafeToReload());
  }
  function mark(type, extra) {
    if (recState !== "recording" || !take) return;
    take.markers.push(Object.assign({ t: +now().toFixed(2), type, sentence: sentenceText(curTok), wordIndex: curTok }, extra || {}));
  }

  async function startRec() {
    if (recState !== "idle" || cameraOpening || !stream) return;
    const saveOpen = $("save") && $("save").classList.contains("open");
    if (hasUnsavedTake || saveOpen) {
      toast("Save or close the current take before starting a new recording.", true, 4000);
      return;
    }
    recState = "starting";
    const stamp = Date.now();
    const d = new Date(stamp);
    const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}_phone`;
    const opfsPrefix = `${name}_${stamp}_${Math.random().toString(36).slice(2, 6)}_`;
    // Only remove this tab's own previous take segments + >24h orphans so another open tab's active recording is never touched.
    if (lastTabOpfsPrefix) {
      const prevPrefix = lastTabOpfsPrefix;
      lastTabOpfsPrefix = "";
      await removeOpfsByPrefix(prevPrefix);
    }
    await sweepOpfs(opfsPrefix, 86400000);
    if (recState !== "starting" || !stream) { recState = "idle"; return; }

    const mime = MIMES.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";
    const vbr = S.quality === "1080hi" ? 10e6 : S.quality === "720" ? 3.5e6 : 6e6;
    const ext = mime.includes("webm") ? ".webm" : ".mp4";
    const capSize = actualVideoSize();
    const capWide = openedLandscape;

    const root = await getOpfsRoot();
    const useOpfs = await probeOpfsWritable(root);
    if (recState !== "starting" || !stream) { recState = "idle"; return; }

    const cur = {
      name, started: d, t0: performance.now(), markers: [], transcript: [], mime, ext,
      file: null, rawFile: null, remux: null, ready: false, incomplete: false, finalized: false,
      captureSize: capSize, captureWide: capWide,
      // Ordered parts: each entry is either { kind: "opfs", handle, size } or { kind: "mem", blob, size }.
      parts: [], bytes: 0, opfsPrefix, opfsRoot: useOpfs ? root : null, opfsFailed: false, partSeq: 0,
      done: null, stopped: false,
    };

    let r;
    try {
      r = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: vbr, audioBitsPerSecond: 192000 });
    } catch (err) {
      recState = "idle";
      toast(`Recording isn't supported here (${err.name}).`, true);
      return;
    }

    let chain = Promise.resolve();
    r.ondataavailable = e => {
      if (!e.data || !e.data.size) return;
      const blob = e.data;
      cur.bytes += blob.size;
      if (take === cur) bytes = cur.bytes;
      if (cur.opfsRoot) {
        // Serialize every chunk through chain so order is strictly preserved even across a mid-take quota fallback.
        const segIdx = cur.partSeq++;
        chain = chain.then(() => {
          if (cur.opfsFailed) {
            cur.parts.push({ kind: "mem", blob, size: blob.size });
            return;
          }
          const segName = `${cur.opfsPrefix}p${segIdx}.part`;
          return writeOpfsSegment(cur.opfsRoot, segName, blob).then(fh => {
            cur.parts.push({ kind: "opfs", handle: fh, size: blob.size });
          }).catch(() => {
            if (!cur.opfsFailed) {
              cur.opfsFailed = true;
              toast("On-device storage full — keeping remaining chunks in memory. Stop soon to save.", true, 7000);
            }
            cur.parts.push({ kind: "mem", blob, size: blob.size });
          });
        });
      } else {
        cur.parts.push({ kind: "mem", blob, size: blob.size });
      }
    };
    r.onerror = ev => {
      const msg = ev && ev.error && ev.error.name ? ev.error.name : "recorder error";
      toast(`Recording interrupted (${msg}). Saving what was captured…`, true, 6000);
      if (take === cur && recState === "recording") stopRec();
    };
    cur.done = new Promise(res => {
      r.onstop = () => {
        cur.stopped = true;
        chain.then(res, res);
        // Handle unexpected OS/camera stop while still in "recording" state.
        if (take === cur && recState === "recording") stopRec();
      };
    });

    try {
      r.start(2000);
    } catch (err) {
      recState = "idle";
      toast(`Could not start recording (${err.name}).`, true);
      return;
    }

    take = cur;
    recorder = r;
    bytes = 0;
    lastTabOpfsPrefix = cur.opfsPrefix;
    recState = "recording";
    recording = true;
    hasUnsavedTake = true;
    syncUpdatePill();
    document.body.classList.add("recording");
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { wakeLock = null; }
    mark("start");
    countdown();
  }
  function countdown() {
    const el = $("count"); counting = true; let n = 3; el.style.display = "flex"; el.textContent = n;
    const iv = setInterval(() => { n--; if (n <= 0) { clearInterval(iv); el.style.display = "none"; counting = false; if (S.mode === "manual") playing = true; heard = []; interim = []; } else el.textContent = n; }, 1000);
  }
  function setSaveButtonsEnabled(enabled, allowClose) {
    for (const id of ["bSaveVideo", "bDownloadVideo", "bSaveAll", "bDownloadSidecars"]) {
      const el = $(id); if (el) el.disabled = !enabled;
    }
    if ($("bClose")) $("bClose").disabled = allowClose === undefined ? !enabled : !allowClose;
  }
  async function finalizeTake(cur, elapsedSec) {
    if (cur.finalized) return;
    cur.finalized = true;
    const containerMime = cleanContainerMime(cur.mime, cur.ext);
    const blobParts = [];
    let readFailed = false;
    for (const part of cur.parts) {
      if (part.kind === "opfs") {
        try {
          const f = await part.handle.getFile();
          if (f.size !== part.size) readFailed = true;
          blobParts.push(f);
        } catch {
          readFailed = true;
        }
      } else {
        blobParts.push(part.blob);
      }
    }
    cur.parts = [];

    const rawBlob = blobParts.length ? new Blob(blobParts, { type: containerMime }) : null;
    const actualBytes = rawBlob ? rawBlob.size : 0;
    const truncated = readFailed || actualBytes === 0 || (cur.bytes > 0 && actualBytes !== cur.bytes);
    if (truncated) {
      cur.incomplete = true;
      if (take === cur) {
        recState = "idle";
        if ($("saveTitle")) $("saveTitle").textContent = "Recording incomplete";
        $("saveInfo").textContent = `${cur.name}${cur.ext} · ${fmtMB(actualBytes)} of ${fmtMB(cur.bytes)}`;
        if ($("saveStatus")) $("saveStatus").textContent = actualBytes === 0
          ? "On-device storage failed to finalize this take (0 bytes written). Free storage space and try again."
          : `On-device storage read failed (${fmtMB(actualBytes)} of ${fmtMB(cur.bytes)} recovered); export disabled to avoid saving a corrupted file.`;
        setSaveButtonsEnabled(false, true);
      }
      return;
    }

    const rawFile = new File([rawBlob], cur.name + cur.ext, { type: containerMime });
    cur.rawFile = rawFile;

    let finalBlob = rawBlob;
    let remuxInfo = { remuxed: false, reason: "skipped" };
    if (window.Mp4Remux) {
      if (containerMime === "video/mp4") {
        remuxInfo = await window.Mp4Remux.remuxFragmentedMp4(rawBlob);
        if (remuxInfo.remuxed && remuxInfo.blob) finalBlob = remuxInfo.blob;
      } else if (containerMime === "video/webm") {
        const wres = await window.Mp4Remux.fixWebmDuration(rawBlob, elapsedSec * 1000);
        remuxInfo = { remuxed: !!wres.fixed, reason: wres.fixed ? "webm-duration" : "unchanged" };
        if (wres.fixed && wres.blob) finalBlob = wres.blob;
      }
    }

    // Always use clean container MIME ("video/mp4" or "video/webm") — never ";codecs=..." — so iOS Web Share / AirDrop accepts it.
    const finalFile = new File([finalBlob], cur.name + cur.ext, { type: containerMime });
    cur.file = finalFile;
    cur.remux = remuxInfo;
    cur.duration = (remuxInfo.stats && remuxInfo.stats.durationSec) || elapsedSec;
    cur.incomplete = false;
    cur.ready = true;
    if (take !== cur) return;
    recState = "idle";

    const s = trackSettings();
    const w = (cur.captureSize && cur.captureSize.w) || actualVideoSize().w || s.width;
    const h = (cur.captureSize && cur.captureSize.h) || actualVideoSize().h || s.height;
    const crop = recommendedCrop(w, h, cur.captureWide);
    cur.meta = {
      app: "Prompter Studio (phone)", version: VERSION, take: cur.name, started: cur.started.toISOString(),
      durationSec: cur.duration, wallDurationSec: elapsedSec,
      files: {
        cam: {
          file: finalFile.name, mime: containerMime, recorderMime: cur.mime, bytes: finalFile.size,
          facing: S.facing, orientation: cur.captureWide ? "landscape" : "portrait",
          width: w, height: h, frameRate: s.frameRate || 30,
          zoom: activeZoom, resizeMode: s.resizeMode || null, recommendedCrop: crop,
          remuxed: !!remuxInfo.remuxed, remuxReason: remuxInfo.reason || null,
          fixedDurations: remuxInfo.stats ? remuxInfo.stats.fixedDurations : 0,
          startPtsSec: remuxInfo.stats ? remuxInfo.stats.startPtsSec : 0,
        }
      },
      prompter: { mode: S.mode, lang: S.lang },
      note: "Single camera with its own audio. Markers are seconds from the start of the video file."
    };
    if ($("saveTitle")) $("saveTitle").textContent = "Take ready on this phone";
    $("saveInfo").textContent = `${finalFile.name} · ${fmtClock(cur.duration)} · ${fmtMB(finalFile.size)}`;
    if ($("saveStatus")) {
      if (remuxInfo.remuxed && containerMime === "video/mp4") {
        const fixNote = remuxInfo.stats && remuxInfo.stats.fixedDurations
          ? ` (repaired ${remuxInfo.stats.fixedDurations} timestamp${remuxInfo.stats.fixedDurations === 1 ? "" : "s"})`
          : "";
        $("saveStatus").textContent = `Faststart MP4 ready for Photos & AirDrop${fixNote}.`;
      } else if (remuxInfo.reason === "already-monolithic") {
        $("saveStatus").textContent = "Standard MP4 ready for Photos & AirDrop.";
      } else if (remuxInfo.reason === "webm-duration") {
        $("saveStatus").textContent = "WebM ready with duration metadata.";
      } else if (remuxInfo.reason === "error" || remuxInfo.reason === "hybrid-moov-samples" || remuxInfo.reason === "tfdt-discontinuity" || remuxInfo.reason === "source-edts" || remuxInfo.reason === "no-sync-samples") {
        $("saveStatus").textContent = "Saved original recording (MP4 remux skipped to preserve exact source timeline).";
      } else {
        $("saveStatus").textContent = "Video ready to share or download.";
      }
    }
    setSaveButtonsEnabled(true, true);
  }
  async function stopRec() {
    if (recState !== "recording" || !take) return;
    const cur = take;
    const curRecorder = recorder;
    mark("stop");
    recState = "finalizing";
    recording = false;
    document.body.classList.remove("recording");
    playing = false;

    const elapsedSec = +((performance.now() - cur.t0) / 1000).toFixed(2);
    if ($("saveTitle")) $("saveTitle").textContent = "Finalizing take…";
    $("saveInfo").textContent = `${cur.name}${cur.ext} · ${fmtClock(elapsedSec)} · ${fmtMB(cur.bytes)}`;
    if ($("saveStatus")) $("saveStatus").textContent = "Finalizing video for Photos & AirDrop…";
    if ($("bDownloadSidecars")) $("bDownloadSidecars").style.display = "none";
    // Lock ALL save-sheet actions including Close until finalization completes so OPFS cannot be destroyed mid-flush.
    setSaveButtonsEnabled(false, false);
    $("markers").innerHTML = cur.markers.map(m => `<div>${fmtTC(m.t)} <b>${m.type.toUpperCase()}</b> ${m.sentence ? "“" + m.sentence.slice(0, 60).replace(/</g, "&lt;") + "”" : ""}</div>`).join("");
    openSheet("save");

    if (curRecorder && curRecorder.state !== "inactive") {
      try { curRecorder.stop(); } catch { /* ignore */ }
    }
    let drained = false;
    await Promise.race([
      cur.done.then(() => { drained = true; }),
      new Promise(r => setTimeout(r, 15000)),
    ]);
    try { wakeLock && (await wakeLock.release()); } catch { /* ignore */ }
    wakeLock = null;

    if (!drained) {
      cur.incomplete = true;
      if ($("saveTitle")) $("saveTitle").textContent = "Still finalizing…";
      if ($("saveStatus")) $("saveStatus").textContent = "Storage is still flushing chunks (taking >15s). Keep this open and buttons will unlock as soon as it finishes, or tap Close to abandon.";
      setSaveButtonsEnabled(false, true);
      // Resume finalization automatically if the flush finishes after the 15s grace period.
      cur.done.then(() => {
        if (take === cur && !cur.finalized) finalizeTake(cur, elapsedSec);
      });
      return;
    }

    await finalizeTake(cur, elapsedSec);
  }
  function sideFiles() {
    const txt = (n, s, type = "text/plain") => new File([s], `${take.name}_${n}`, { type });
    return [
      txt("markers.json", JSON.stringify(take.markers, null, 2), "application/json"),
      txt("markers.txt", take.markers.map(m => `${fmtTC(m.t)}  ${m.type.toUpperCase().padEnd(12)}  ${m.sentence ? "“" + m.sentence + "”" : ""}`).join("\n") + "\n"),
      txt("transcript.json", JSON.stringify(take.transcript, null, 2), "application/json"),
      txt("script.md", S.script),
      txt("session.json", JSON.stringify(take.meta, null, 2), "application/json"),
    ];
  }
  function downloadFiles(files) {
    for (const f of files) {
      const url = URL.createObjectURL(f);
      const a = document.createElement("a");
      a.href = url; a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120000);
    }
  }
  // Keep navigator.share() synchronous inside the click handler (no await before share)
  // so Safari preserves transient user activation.
  function share(files, opts) {
    if (!files || !files.length || !files[0]) return;
    const shareData = { files, title: (opts && opts.title) || (take && take.name) || "Prompter take" };
    if (navigator.canShare && navigator.canShare({ files })) {
      // Do NOT clear hasUnsavedTake on share() resolve — AirDrop transfer may still be in progress
      // and the save sheet remains open; only explicit Close clears hasUnsavedTake.
      navigator.share(shareData).catch(err => {
        if (err && err.name === "AbortError") return;
        if (opts && opts.fallbackSidecars && opts.sidecars && opts.sidecars.length) {
          if ($("bDownloadSidecars")) $("bDownloadSidecars").style.display = "block";
          toast("iOS couldn't bundle video + markers together. Tap 'Share / AirDrop video' for the MP4, or 'Download markers & script'.", true, 6500);
          return;
        }
        toast(`Share sheet unavailable (${err && err.name ? err.name : "error"}) — use Download video below.`, true, 5000);
      });
      return;
    }
    // If mixed video + markers is rejected by canShare, try sharing sidecars separately or reveal Download markers button.
    if (opts && opts.fallbackSidecars && opts.sidecars) {
      if ($("bDownloadSidecars")) $("bDownloadSidecars").style.display = "block";
      if (navigator.canShare && navigator.canShare({ files: opts.sidecars })) {
        navigator.share({ files: opts.sidecars, title: take.name + " markers" }).catch(err => {
          if (err && err.name !== "AbortError") toast("Tap 'Download markers & script' below.", true, 4000);
        });
        toast("Sharing markers separately — tap 'Share / AirDrop video' for the MP4.", false, 5000);
        return;
      }
      downloadFiles(opts.sidecars);
      toast("Downloaded markers & script. Tap 'Share / AirDrop video' or 'Download video' for the MP4.", false, 5500);
      return;
    }
    // Do NOT clear hasUnsavedTake on synthetic <a download> click — browser gives no completion confirmation.
    downloadFiles(files);
  }

  // ---------- actions ----------
  function togglePause() {
    if (S.mode === "manual") playing = !playing; else { hold = !hold; if (!hold) { heard = []; interim = []; } }
    updateHud();
  }
  let lastRetake = 0, lastRetakeTarget = 0;
  function retake() {
    if (!M.tokens.length) return;
    const t = performance.now(); let s;
    if (t - lastRetake < 1500) s = startOf(Math.max(0, lastRetakeTarget - 1), "sent");
    else { s = startOf(Math.min(curTok, M.tokens.length - 1), "sent"); if (s === curTok || curTok >= M.tokens.length) s = startOf(Math.max(0, Math.min(curTok, M.tokens.length) - 1), "sent"); }
    lastRetake = t; lastRetakeTarget = s; gotoTok(s); mark("retake");
    if (!recording) toast("Back to the start of the sentence.", false, 1200);
  }
  function setMode(m) {
    S.mode = m; save(); playing = false; hold = false;
    segOn("mode", m);
    if (m === "voice") { follower.setCursor(M.tokens[curTok] ? M.tokens[curTok].normStart : M.norm.length); heardReset(false); startSpeech(); } else stopSpeech();
    paint(curTok, true); snap(); updateHud();
  }
  function updateHud() {
    const st = $("state");
    st.textContent = S.mode === "voice" ? (hold ? "VOICE · HOLD" : speechOn ? "VOICE" : "VOICE · STARTING") : (playing ? "MANUAL" : "MANUAL · PAUSED");
    st.className = (hold || (S.mode === "manual" && !playing)) ? "hold" : "";
    $("holdLbl").textContent = S.mode === "voice" ? (hold ? "Release" : "Hold") : (playing ? "Pause" : "Play");
    $("vdot").className = "dot" + (speechOn ? (performance.now() - lastHeard < 600 ? " heard" : " on") : "");
    $("rectime").textContent = fmtClock(now()) + (recording ? ` · ${fmtMB(bytes)}` : "");
  }

  // ---------- preloaded script library (GitHub Pages /scripts) ----------
  let libItems = [], libLoading = false;
  const undo = [];
  function sortLib(items) {
    return items.slice().sort((a, b) => {
      const d = String(b.date || "").localeCompare(String(a.date || ""));
      if (d) return d;
      return String(b.id || b.file || "").localeCompare(String(a.id || a.file || ""));
    });
  }
  function renderLib() {
    const list = $("libList"), empty = $("libEmpty"), err = $("libErr");
    if (!list) return;
    list.textContent = "";
    empty.style.display = libItems.length ? "none" : "block";
    for (const item of libItems) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "libItem" + (item.id === S.scriptId ? " on" : "");
      btn.dataset.id = item.id;
      const date = document.createElement("span"); date.className = "libDate"; date.textContent = item.date || "";
      const title = document.createElement("span"); title.className = "libTitle"; title.textContent = item.title || item.file || item.id;
      btn.appendChild(date); btn.appendChild(title);
      btn.onclick = () => loadLibItem(item);
      list.appendChild(btn);
    }
    if (!err.textContent) err.style.display = "none";
  }
  async function fetchLibManifest() {
    const url = new URL("manifest.json", SCRIPT_BASE);
    url.searchParams.set("t", String(Date.now()));
    const r = await fetch(url.href, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    const items = Array.isArray(j) ? j : (Array.isArray(j.scripts) ? j.scripts : []);
    return sortLib(items.filter(x => x && (x.file || x.path)));
  }
  async function loadLibItem(item) {
    if (!item) return;
    const file = item.file || item.path;
    const url = new URL(file, SCRIPT_BASE);
    url.searchParams.set("t", String(Date.now()));
    try {
      const r = await fetch(url.href, { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const text = await r.text();
      if (S.script.trim() && S.script !== text) undo.push(S.script);
      $("text").value = S.script = text;
      S.scriptId = item.id || file;
      save();
      curTok = 0; follower.setCursor(0); heardReset({ manual: true });
      reparse(); renderLib();
      $("bUndo").disabled = !undo.length;
      toast(`Loaded “${item.title || file}”`);
    } catch (e) {
      toast("Could not load script: " + (e && e.message ? e.message : e), true);
    }
  }
  async function refreshLib(opts) {
    if (libLoading) return;
    libLoading = true;
    const err = $("libErr");
    if (err) { err.style.display = "none"; err.textContent = ""; }
    try {
      libItems = await fetchLibManifest();
      renderLib();
      if (opts && opts.autoload && !S.script.trim() && libItems.length) await loadLibItem(libItems[0]);
      else if (opts && opts.toast) toast(libItems.length ? `${libItems.length} script${libItems.length === 1 ? "" : "s"} ready` : "Library is empty");
    } catch (e) {
      if (err) {
        err.textContent = "Could not load the script library. Check your connection, then tap Refresh.";
        err.style.display = "block";
      }
      if (opts && opts.toast) toast("Script library unavailable", true);
    } finally {
      libLoading = false;
    }
  }

  // ---------- sheets / inputs ----------
  function openSheet(id) { document.querySelectorAll(".sheet").forEach(s => s.classList.toggle("open", s.id === id)); }
  function closeSheets() { document.querySelectorAll(".sheet").forEach(s => s.classList.remove("open")); }
  function segOn(id, v) { document.querySelectorAll(`#${id} button`).forEach(b => b.classList.toggle("on", b.dataset.v === v)); }
  function reparse() { const keep = curTok; M = window.ScriptModel.parse(S.script, F, normOpts()); follower = makeFollower(M); curTok = clampTok(keep); follower.setCursor(M.tokens[curTok] ? M.tokens[curTok].normStart : M.norm.length); render(); }
  function charsPerLine() {
    const probe = document.createElement("span"); probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap";
    probe.textContent = "The real upside comes from spotting early signals and once you know"; box.appendChild(probe);
    const avg = probe.offsetWidth / probe.textContent.length; probe.remove();
    return Math.max(12, Math.min(40, Math.floor(box.clientWidth / avg * 0.94)));
  }

  function bind() {
    const ta = $("text"); ta.value = S.script;
    let rt; ta.addEventListener("input", () => { S.script = ta.value; S.scriptId = ""; save(); clearTimeout(rt); rt = setTimeout(reparse, 400); renderLib(); });
    $("bLibRefresh").onclick = () => refreshLib({ toast: true });
    $("bFormat").onclick = () => {
      if (!S.script.trim()) return toast("Paste a script first.");
      const res = window.Format.formatScript(S.script, { maxChars: charsPerLine(), spell: true });
      if (res.text === S.script) return toast("Already formatted for this screen.");
      undo.push(S.script); ta.value = S.script = res.text; save(); reparse(); $("bUndo").disabled = false;
      toast(`Formatted for this screen.${res.stats.longSentences.length ? ` ${res.stats.longSentences.length} long sentence(s) to split.` : ""}`);
    };
    $("bUndo").onclick = () => { if (!undo.length) return; ta.value = S.script = undo.pop(); S.scriptId = ""; save(); reparse(); $("bUndo").disabled = !undo.length; renderLib(); };
    $("bLoad").onclick = () => $("file").click();
    $("file").onchange = async e => { const f = e.target.files[0]; if (!f) return; ta.value = S.script = await f.text(); S.scriptId = ""; save(); reparse(); renderLib(); };
    document.querySelectorAll("#mode button").forEach(b => (b.onclick = () => setMode(b.dataset.v)));
    document.querySelectorAll("#facing button").forEach(b => (b.onclick = async () => { if (recState !== "idle") return toast("Stop recording first."); S.facing = b.dataset.v; save(); segOn("facing", S.facing); await openCamera(); }));
    document.querySelectorAll("#layout button").forEach(b => (b.onclick = () => { S.layout = b.dataset.v; save(); segOn("layout", S.layout); applyStyle(); }));
    $("quality").value = S.quality; $("quality").onchange = async e => { if (recState !== "idle") return; S.quality = e.target.value; save(); await openCamera(); };
    if ($("cameraDevice")) $("cameraDevice").onchange = async e => { if (recState !== "idle") return; S[selectedDeviceKey()] = e.target.value; save(); await openCamera(); };
    const slider = (id, key, out, fmt) => { $(id).value = S[key]; $(out).textContent = fmt(S[key]); $(id).oninput = e => { S[key] = +e.target.value; $(out).textContent = fmt(S[key]); save(); applyStyle(); }; };
    slider("font", "font", "fsv", v => v + "px"); slider("ph", "ph", "phv", v => v + "%"); slider("rl", "rl", "rlv", v => v + "%"); slider("speed", "speed", "spv", v => String(v));
    $("mirror").checked = S.mirror; $("mirror").onchange = e => { S.mirror = e.target.checked; save(); applyStyle(); };
    $("lang").value = S.lang; $("lang").onchange = e => { S.lang = e.target.value; save(); reparse(); if (rec) { stopSpeech(); startSpeech(); } };
    $("bScript").onclick = () => { if (recState !== "idle") return toast("Stop recording to edit the script."); openSheet("setup"); };
    $("bDone").onclick = () => { closeSheets(); render(); };
    $("bRetake").onclick = retake;
    $("bKeep").onclick = () => { mark("keep"); toast(recording ? "★ Kept" : "Keep marks work while recording.", false, 900); };
    $("bHold").onclick = togglePause;
    $("rec").onclick = () => { if (recState === "idle") startRec(); else if (recState === "recording") stopRec(); };
    $("bSaveVideo").onclick = () => { if (take && take.ready && take.file) share([take.file], { title: take.name }); };
    if ($("bDownloadVideo")) $("bDownloadVideo").onclick = () => { if (take && take.ready && take.file) downloadFiles([take.file]); };
    $("bSaveAll").onclick = () => { if (take && take.ready && take.file) { const side = sideFiles(); share([take.file, ...side], { title: take.name, fallbackSidecars: true, sidecars: side }); } };
    if ($("bDownloadSidecars")) $("bDownloadSidecars").onclick = () => { if (take && take.ready && take.meta) downloadFiles(sideFiles()); };
    $("bClose").onclick = () => {
      if (recState === "finalizing" && take && !take.incomplete) return;
      if (recState === "finalizing") recState = "idle";
      hasUnsavedTake = false;
      closeSheets();
      syncUpdatePill();
    };
    if ($("updatePill")) $("updatePill").onclick = () => {
      if (!isSafeToReload()) {
        toast("Finish saving or close your current take before reloading.", true, 4000);
        return;
      }
      location.reload();
    };
    $("bStart").onclick = async () => {
      if (await openCamera()) {
        $("start").style.display = "none";
        if (S.mode === "voice") startSpeech();
        if (!S.script.trim()) {
          openSheet("setup");
          await refreshLib({ autoload: true });
        }
      }
    };
    let armed = 0;
    document.addEventListener("keydown", e => {
      if (/^(TEXTAREA|INPUT|SELECT)$/.test(e.target.tagName) && e.target.type !== "range" && e.target.type !== "checkbox") return;
      const k = e.key; let h = true;
      if (k === "Enter" && e.shiftKey) { if (recState === "idle") startRec(); else if (recState === "recording") { if (performance.now() - armed < 2000) stopRec(); else { armed = performance.now(); toast("Press again to stop."); } } }
      else if (k === " " || k === "Enter") togglePause();
      else if (k === "r" || k === "R" || k === "PageUp") retake();
      else if (k === "k" || k === "K") mark("keep");
      else if (k === "ArrowDown" || k === "PageDown" || k === "ArrowRight") gotoTok(nextFlag(curTok, "sent"));
      else if (k === "ArrowUp" || k === "ArrowLeft") gotoTok(startOf(curTok, "sent") === curTok ? prevFlag(curTok, "sent") : startOf(curTok, "sent"));
      else h = false;
      if (h) e.preventDefault();
    });
    let turnT;
    window.addEventListener("resize", () => {
      applyStyle();
      clearTimeout(turnT);
      turnT = setTimeout(() => {
        // The on-screen keyboard also resizes the page, so ignore changes while typing.
        if (!stream || isLandscape() === openedLandscape || document.activeElement === $("text")) return;
        if (recState !== "idle" || counting) toast("Phone turned while recording. Stop and start again to change the video shape.", true, 6000);
        else openCamera();
      }, 400);
    });
    document.addEventListener("visibilitychange", () => { if (document.hidden && recording) toast("Keep this screen open while recording — leaving the page can stop the camera.", true, 6000); });
  }

  // ---------- init ----------
  if ($("startVer")) $("startVer").textContent = `v${VERSION}`;
  if ($("setupVer")) $("setupVer").textContent = `Prompter Studio · v${VERSION}`;
  segOn("mode", S.mode); segOn("facing", S.facing); segOn("layout", S.layout);
  bind(); applyStyle(); render(); requestAnimationFrame(loop); setInterval(updateHud, 250);
  refreshLib({ autoload: !S.script.trim() });
  // Only sweep stale OPFS fragments older than 24h on startup so a recent crash isn't wiped prematurely.
  sweepOpfs("", 86400000);
  if ("serviceWorker" in navigator && !TEST) {
    let swHadController = !!navigator.serviceWorker.controller;
    let swReloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!swHadController || swReloading) { swHadController = true; return; }
      if (isSafeToReload()) {
        swReloading = true;
        location.reload();
      } else {
        updatePending = true;
        syncUpdatePill();
      }
    });
    navigator.serviceWorker.register(new URL("sw.js", location.href).href, { updateViaCache: "none" })
      .then(reg => {
        reg.update().catch(() => {});
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") reg.update().catch(() => {});
        });
      })
      .catch(() => {});
  }
  if (!navigator.mediaDevices || !window.MediaRecorder) $("startHint").textContent = "This browser can't record video. Use Safari on iPhone (iOS 15+) or Chrome on Android.";
  if (!window.isSecureContext) $("startHint").textContent = "Open this page over https (the camera is blocked on plain http).";

  if (TEST) window.__pp = { VERSION, S, get M() { return M; }, get curTok() { return curTok; }, get recording() { return recording; }, get recState() { return recState; }, get take() { return take; },
    get libItems() { return libItems; }, refreshLib, loadLibItem, trackSettings, outputSize, actualVideoSize, cleanContainerMime, recommendedCrop,
    openCamera, startRec, stopRec, retake, setMode, gotoTok, sideFiles, share, hear: t => { heard.push(...F.normalizePhrase(t)); feed(); }, charsPerLine };
})();
