/* Prompter Studio — two-camera recorder with a voice-following teleprompter. */
(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const F = window.Follow;
  const TEST = new URLSearchParams(location.search).has("test");
  const VERSION = "1.0.0";
  const BANNED_MIC = /cam\s*link/i;   // HDMI capture audio: quiet camera mic, never the voice track
  const SHURE_MIC = /shure.*mv7/i;
  const CAM_LAG = /cam\s*link/i, CAM_LINK_LAG_MS = 155;   // 125 ms from lip movement on the Oct 17-30 takes, plus about 30 ms the audio path itself gains

  // ---------------- settings (remembered in this browser) ----------------
  const DEF = {
    script: "", wpm: 150, camA: "", camB: "", mic: "", res: "1920x1080", fps: "30", bitrate: 16,
    fontSize: 60, textWidth: 88, readLine: 33, speed: 70, mirror: false, mirrorCheck: true, lang: "en-US",
    onDevice: false, mode: "voice", takeName: "", spell: true, screen: false, helper: true,
  };
  const S = (() => { try { return Object.assign({}, DEF, JSON.parse(localStorage.getItem("ps.settings") || "{}")); } catch { return { ...DEF }; } })();
  let saveTimer;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { localStorage.setItem("ps.settings", JSON.stringify(S)); } catch { /* storage unavailable */ } }, 300);
  }

  // folder handle survives reloads via IndexedDB
  function idb() {
    return new Promise((res, rej) => {
      const r = indexedDB.open("prompter-studio", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  }
  async function idbGet(k) {
    try { const db = await idb(); return await new Promise(res => { const q = db.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); }
    catch { return undefined; }
  }
  async function idbSet(k, v) {
    try { const db = await idb(); await new Promise(res => { const tx = db.transaction("kv", "readwrite"); tx.objectStore("kv").put(v, k); tx.oncomplete = res; tx.onerror = res; }); }
    catch { /* ignore */ }
  }

  // ---------------- helpers ----------------
  const pad = n => String(n).padStart(2, "0");
  function fmtClock(sec) { sec = Math.max(0, Math.floor(sec)); const h = Math.floor(sec / 3600); const m = Math.floor(sec / 60) % 60; return (h ? h + ":" + pad(m) : pad(m)) + ":" + pad(sec % 60); }
  function fmtTC(sec) { if (sec == null) return "--:--:--.--"; const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60; return `${pad(h)}:${pad(m)}:${s.toFixed(2).padStart(5, "0")}`; }
  function fmtMB(b) { return b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : Math.round(b / 1e6) + " MB"; }
  function slug(s) { return String(s || "take").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "take"; }
  function download(blob, name) {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  // ---------------- warnings ----------------
  const warnMap = new Map();
  function warn(key, text) { if (text) warnMap.set(key, text); else warnMap.delete(key); renderWarnings(); }
  function renderWarnings() { $("warnings").innerHTML = [...warnMap.values()].map(t => `<div>⚠ ${t}</div>`).join(""); }
  let toastTimer;
  function toast(text, ms = 5000) { $("notice").textContent = text; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $("notice").textContent = ""; }, ms); }

  // ---------------- script model ----------------
  function makeFollower(model) {
    const sentStarts = [];
    for (const t of model.tokens) if (t.sent && t.normEnd > t.normStart) sentStarts.push(t.normStart);
    const sectionStarts = model.sections.map(x => model.tokens[x.tok] ? model.tokens[x.tok].normStart : model.norm.length);
    return new F.Follower(model.norm, { sentStarts, sectionStarts });
  }
  let M = parseScript(S.script);
  let follower = makeFollower(M);
  let curTok = 0;

  function normOpts() { return { pinyin: /^zh/i.test(S.lang || "") }; }
  function parseScript(text) { return window.ScriptModel.parse(text, F, normOpts()); }

  function tokForNorm(n) { return n >= M.norm.length ? M.tokens.length : M.normTok[n]; }
  function clampTok(i) { return Math.max(0, Math.min(M.tokens.length, i)); }

  function sentStartAtOrBefore(i) { for (let k = Math.min(i, M.tokens.length - 1); k >= 0; k--) if (M.tokens[k].sent) return k; return 0; }
  function nextFlag(i, flag) { for (let k = i + 1; k < M.tokens.length; k++) if (M.tokens[k][flag]) return k; return M.tokens.length; }
  function prevFlag(i, flag) { for (let k = Math.min(i, M.tokens.length) - 1; k >= 0; k--) if (M.tokens[k][flag]) return k; return 0; }
  function startOf(i, flag) { for (let k = Math.min(i, M.tokens.length - 1); k >= 0; k--) if (M.tokens[k][flag]) return k; return 0; }

  function sentenceText(i) {
    if (!M.tokens.length) return "";
    const s = startOf(Math.min(i, M.tokens.length - 1), "sent");
    const e = Math.min(nextFlag(s, "sent"), M.tokens.length);
    return M.tokens.slice(s, e).map(t => t.raw).join(" ");
  }

  function renderSectionBar() {
    const bar = $("sectionBar");
    if (!bar) return;
    bar.textContent = "";
    M.sections.forEach((sec, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.dataset.sec = String(idx);
      btn.textContent = idx < 9 ? `${idx + 1}. ${sec.title}` : sec.title;
      btn.title = idx < 9 ? `Jump to section (key ${idx + 1})` : "Jump to section";
      btn.onclick = () => { gotoTok(sec.tok); mark("section", { section: sec.title }); };
      bar.appendChild(btn);
    });
  }

  function updateScriptStats() {
    const words = M.norm.length;
    $("wordCount").textContent = `${words.toLocaleString()} words`;
    $("estRuntime").textContent = `~${fmtClock(words / (S.wpm || 150) * 60)} at ${S.wpm} wpm`;
    $("sectionCount").textContent = `${M.sections.length} section${M.sections.length === 1 ? "" : "s"}`;
    renderSectionBar();
  }

  let reparseTimer;
  function onScriptEdited() {
    clearTimeout(reparseTimer);
    reparseTimer = setTimeout(() => {
      const keep = curTok;
      M = parseScript(S.script);
      follower = makeFollower(M);
      curTok = clampTok(keep);
      follower.setCursor(M.tokens[curTok] ? M.tokens[curTok].normStart : M.norm.length);
      heardReset();
      updateScriptStats();
      renderPrompter();
    }, 500);
  }

  // ---------------- format for prompter ----------------
  const undoStack = [];

  // How many characters fit on one prompter line at the current text size and width.
  function charsPerLine() {
    const d = pd();
    if (d) {
      const box = d.getElementById("script");
      const probe = d.createElement("span");
      probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap";
      probe.textContent = "The real upside comes from spotting early signals and once you know what to look for";
      box.appendChild(probe);
      const avg = probe.offsetWidth / probe.textContent.length;
      probe.remove();
      if (avg > 0 && box.clientWidth > 0) return { n: Math.floor(box.clientWidth / avg * 0.94), measured: true };
    }
    // prompter not open: assume the Elgato Prompter's 1024-px-wide screen
    return { n: Math.floor(1024 * S.textWidth / 100 / (S.fontSize * 0.53) * 0.94), measured: false };
  }

  function formatNow() {
    if (!window.Format) return;
    if (!S.script.trim()) { toast("Paste a script first."); return; }
    const fit = charsPerLine();
    const max = Math.max(14, Math.min(40, fit.n));
    const res = window.Format.formatScript(S.script, { maxChars: max, spell: S.spell });
    if (res.text === S.script) { toast("Already formatted for this prompter size."); return; }
    undoStack.push(S.script); if (undoStack.length > 20) undoStack.shift();
    $("script").value = S.script = res.text; save(); onScriptEdited();
    $("undoFormat").disabled = false;
    const long = res.stats.longSentences.length;
    toast(`✓ Formatted: lines up to ${max} characters (${fit.measured ? "measured on your prompter" : "estimated for the Elgato screen — open the prompter for an exact fit"}).` +
      (long ? ` ${long} sentence${long > 1 ? "s are" : " is"} over 25 words — consider splitting: “${res.stats.longSentences[0]}”` : ""), long ? 12000 : 6000);
  }

  function undoFormat() {
    if (!undoStack.length) return;
    $("script").value = S.script = undoStack.pop(); save(); onScriptEdited();
    $("undoFormat").disabled = !undoStack.length;
    toast("Restored the script from before formatting.");
  }

  let aiFormatting = false;
  async function formatWithClaude() {
    if (aiFormatting) return;
    if (!S.script.trim()) { toast("Paste a script first."); return; }
    const btn = $("formatAiBtn");
    const origLabel = btn.textContent;
    const fit = charsPerLine();
    const max = Math.max(16, Math.min(48, fit.n));
    aiFormatting = true;
    btn.disabled = true;
    btn.textContent = "Formatting with Claude…";
    try {
      const r = await fetch("/api/format-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ script: S.script, maxChars: max, spell: S.spell }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.text) throw new Error(j.error || `HTTP ${r.status}`);
      undoStack.push(S.script); if (undoStack.length > 20) undoStack.shift();
      $("script").value = S.script = j.text; save(); onScriptEdited();
      $("undoFormat").disabled = false;
      toast(`✓ Formatted with local Claude (target ~${max} chars/line). Click Undo to revert.`, 7000);
    } catch (err) {
      toast(`Claude format failed: ${err.message}`, 9000);
    } finally {
      aiFormatting = false;
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  // ---------------- recording queue (preloaded scripts from other AI projects) ----------------
  let queueItems = [], activeQueueId = null, queueShowDone = false;

  function renderBrief() {
    const bar = $("briefBanner");
    if (!bar) return;
    const item = queueItems.find(x => x.id === activeQueueId);
    if (!item || (!item.brief && !item.project && !item.url)) { bar.classList.remove("show"); return; }
    $("briefProj").textContent = item.project || "SCRIPT";
    const fmtEl = $("briefFmt");
    if (fmtEl) {
      fmtEl.textContent = (item.format || "").toUpperCase();
      fmtEl.style.display = item.format ? "inline-block" : "none";
    }
    $("briefTitle").textContent = item.title || "";
    $("briefBody").textContent = item.brief || "No director brief provided.";
    const linkEl = $("briefLink");
    if (linkEl) {
      const safeUrl = /^https?:\/\//i.test(item.url || "") ? item.url : "";
      linkEl.href = safeUrl || "#";
      linkEl.textContent = safeUrl ? `↗ ${safeUrl}` : "";
      linkEl.style.display = safeUrl ? "inline-block" : "none";
    }
    $("briefDoneBtn").textContent = item.status === "done" ? "↺ Reopen" : "✓ Mark done";
    bar.classList.add("show");
  }

  function loadQueueItem(item) {
    if (!item) return;
    if (S.script.trim() && S.script !== item.script) {
      undoStack.push(S.script); if (undoStack.length > 20) undoStack.shift();
      $("undoFormat").disabled = false;
    }
    activeQueueId = item.id;
    $("script").value = S.script = item.script || "";
    if (item.title) {
      S.takeName = item.title;
      $("takeName").value = S.takeName;
    }
    save();
    clearTimeout(reparseTimer);
    M = parseScript(S.script);
    follower = makeFollower(M);
    curTok = 0;
    follower.setCursor(0);
    heardReset();
    updateScriptStats();
    renderPrompter();
    renderBrief();
    renderQueue();
    toast(`Loaded “${item.title}”${item.project ? ` (${item.project})` : ""}.`, 4000);
  }

  async function setQueueStatus(id, status) {
    try {
      const r = await fetch("/api/queue/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, status }),
      });
      if (!r.ok) return;
      if (status === "delete" && activeQueueId === id) activeQueueId = null;
      await loadQueue();
    } catch { /* ignore */ }
  }

  function renderQueue() {
    const list = $("queueList");
    if (!list) return;
    const pending = queueItems.filter(x => x.status !== "done");
    const visible = queueShowDone ? queueItems : pending;
    $("queueCount").textContent = String(pending.length);
    list.textContent = "";
    $("queueHint").style.display = visible.length ? "none" : "block";
    for (const item of visible) {
      const row = document.createElement("div");
      row.className = "qitem" + (item.id === activeQueueId ? " active" : "") + (item.status === "done" ? " done" : "");
      const meta = document.createElement("div");
      meta.className = "qmeta";
      const title = document.createElement("div");
      title.className = "qtitle";
      if (item.project) {
        const badge = document.createElement("span");
        badge.className = "qproj";
        badge.textContent = item.project;
        title.appendChild(badge);
      }
      if (item.format) {
        const fmt = document.createElement("span");
        fmt.className = "qfmt";
        fmt.textContent = item.format;
        title.appendChild(fmt);
      }
      const tspan = document.createElement("span");
      tspan.textContent = (item.priority === "high" ? "🔥 " : "") + (item.title || item.id);
      title.appendChild(tspan);
      meta.appendChild(title);
      if (item.brief) {
        const b = document.createElement("div");
        b.className = "qbrief";
        b.textContent = item.brief;
        meta.appendChild(b);
      }
      const loadBtn = document.createElement("button");
      loadBtn.type = "button";
      loadBtn.textContent = item.id === activeQueueId ? "Loaded" : "Load";
      loadBtn.onclick = () => loadQueueItem(item);
      const doneBtn = document.createElement("button");
      doneBtn.type = "button";
      doneBtn.title = item.status === "done" ? "Move back to pending" : "Mark recorded / done";
      doneBtn.textContent = item.status === "done" ? "↺" : "✓";
      doneBtn.onclick = () => setQueueStatus(item.id, item.status === "done" ? "pending" : "done");
      row.append(meta, loadBtn, doneBtn);
      list.appendChild(row);
    }
    renderBrief();
  }

  async function loadQueue(syncRemote) {
    try {
      const r = await fetch(syncRemote ? "/api/queue?sync=1" : "/api/queue");
      if (!r.ok) return;
      const j = await r.json();
      queueItems = Array.isArray(j.items) ? j.items : [];
      renderQueue();
    } catch { /* static server without /api/queue */ }
  }

  // ---------------- prompter window ----------------
  let pw = null, tops = [], heights = [], lastTs = 0, pos = 0, target = 0, playing = false, countdownActive = false, doneUpTo = 0;
  const pd = () => (pw && !pw.closed && pw.__psReady ? pw.document : null);

  function openPrompter(features) {
    if (pw && !pw.closed) { pw.focus(); return; }
    pw = window.open("prompter.html", "ps-prompter", features || "popup=yes,width=1024,height=600");
    if (!pw) { warn("popup", "Chrome blocked the prompter window. Click the pop-up icon in the address bar and allow pop-ups for this page."); return; }
    warn("popup");
    const onReady = () => {
      if (!pw || pw.closed || pw.__psReady) return;
      if (!pw.document.getElementById("script")) { setTimeout(onReady, 50); return; }
      pw.__psReady = true;
      pw.document.addEventListener("keydown", onKey);
      pw.document.addEventListener("wheel", onWheel, { passive: false });
      const mc = pw.document.getElementById("mirrorCheck");
      if (mc) mc.addEventListener("click", () => {
        if (mirrorCheckResolve) finishMirrorCheck(true);
        else showMirrorCheck(false);
      });
      pw.addEventListener("resize", () => { measure(); retarget(true); });
      pw.addEventListener("pagehide", () => { stopSpeech(); updateSpeechPill(); });
      renderPrompter();
      lastTs = 0;
      pw.requestAnimationFrame(loop);
      if (S.mode === "voice") startSpeech();
    };
    pw.addEventListener("load", onReady);
    setTimeout(onReady, 300);
  }

  async function placePrompter() {
    if (!("getScreenDetails" in window)) { toast("This Chrome can't place windows on a screen. Drag the prompter window onto the prompter screen instead."); openPrompter(); return; }
    try {
      const sd = await window.getScreenDetails();
      const pick = sd.screens.find(s => /prompter|elgato/i.test(s.label || "")) ||
        sd.screens.filter(s => s !== sd.currentScreen).sort((a, b) => a.width * a.height - b.width * b.height)[0];
      if (!pick) { toast("Only one screen found. Is the prompter display connected?"); return; }
      const feat = `popup=yes,left=${pick.availLeft},top=${pick.availTop},width=${pick.availWidth},height=${pick.availHeight}`;
      if (pw && !pw.closed) { pw.moveTo(pick.availLeft, pick.availTop); pw.resizeTo(pick.availWidth, pick.availHeight); pw.focus(); }
      else openPrompter(feat);
      toast(`Prompter placed on "${pick.label || "second screen"}". Press F in it for full screen.`);
    } catch (err) {
      toast("Window placement was not allowed. Drag the prompter window onto the prompter screen instead.");
      openPrompter();
    }
  }

  function renderPrompter() {
    const d = pd(); if (!d) return;
    const box = d.getElementById("script");
    box.textContent = "";
    for (const t of M.tokens) t.el = null;
    if (!M.tokens.length) {
      const p = d.createElement("div"); p.className = "para"; p.style.color = "#777"; p.textContent = "Paste your script in the main window.";
      box.appendChild(p);
    }
    for (const b of M.blocks) {
      if (b.type === "sec") {
        const el = d.createElement("div"); el.className = "sec"; el.textContent = b.title; box.appendChild(el);
      } else {
        const p = d.createElement("div"); p.className = "para";
        for (let i = b.start; i <= b.end; i++) {
          const t = M.tokens[i];
          if (t.br) p.appendChild(d.createElement("br")); else if (i > b.start) p.appendChild(d.createTextNode(" "));
          const s = d.createElement("span"); s.className = "w" + (t.cue ? " cue" : "") + (t.em ? " em" : ""); s.textContent = t.raw; t.el = s; p.appendChild(s);
        }
        box.appendChild(p);
      }
    }
    applyPrompterStyle();
    doneUpTo = 0; paintTo(curTok, true);
    retarget(true);
  }

  function applyPrompterStyle() {
    const d = pd(); if (!d) return;
    const box = d.getElementById("script");
    box.style.fontSize = S.fontSize + "px";
    box.style.lineHeight = "1.3";
    box.style.width = S.textWidth + "%";
    d.getElementById("readline").style.top = S.readLine + "%";
    d.getElementById("flip").classList.toggle("mirror", !!S.mirror);
    measure();
  }

  function measure() {
    tops = M.tokens.map(t => (t.el ? t.el.offsetTop : 0));
    heights = M.tokens.map(t => (t.el ? t.el.offsetHeight : 0));
  }

  function centerY(i) {
    if (!M.tokens.length) return 0;
    if (i >= M.tokens.length) { const k = M.tokens.length - 1; return tops[k] + heights[k] * 1.5; }
    return tops[i] + heights[i] / 2;
  }

  // Smooth sub-line target: glides continuously across the words on a visual line instead of snapping 1 full line at a time.
  function smoothTargetY(i) {
    if (!M.tokens.length || !tops.length) return 0;
    if (i >= M.tokens.length) return centerY(M.tokens.length);
    const y0 = centerY(i);
    const rowTop = tops[i];
    let lo = i, hi = i;
    while (lo > 0 && tops[lo - 1] === rowTop) lo--;
    while (hi + 1 < M.tokens.length && tops[hi + 1] === rowTop) hi++;
    const nextY = hi + 1 < M.tokens.length ? centerY(hi + 1) : y0;
    const count = hi - lo + 1;
    const frac = count > 1 ? (i - lo) / count : 0;
    return y0 + (nextY - y0) * frac;
  }

  // first token of the line sitting on the reading line
  function tokAtY(y) {
    if (!M.tokens.length) return 0;
    let lo = 0, hi = M.tokens.length - 1, ans = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (tops[mid] <= y) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    while (ans > 0 && tops[ans - 1] === tops[ans]) ans--;
    if (ans === M.tokens.length - 1 && y > tops[ans] + heights[ans] * 1.2) return M.tokens.length;
    return ans;
  }

  // colour words already read (dim) and the next word (amber, voice mode only)
  function paintTo(i, force) {
    i = clampTok(i);
    const from = force ? 0 : Math.min(doneUpTo, i), to = force ? M.tokens.length : Math.max(doneUpTo, i) + 1;
    for (let k = from; k < Math.min(to, M.tokens.length); k++) {
      const el = M.tokens[k].el; if (!el) continue;
      el.classList.toggle("done", k < i);
      el.classList.toggle("cur", k === i && S.mode === "voice");
    }
    doneUpTo = i;
  }

  function setCurTok(i) {
    i = clampTok(i);
    if (i === curTok && doneUpTo === i) return;
    curTok = i; paintTo(i, false);
  }

  let scrollVel = 0;
  function retarget(snap) {
    target = S.mode === "voice" ? smoothTargetY(curTok) : centerY(curTok);
    if (snap || S.mode === "manual") { pos = target; scrollVel = 0; }
  }

  function loop(ts) {
    if (!pw || pw.closed) return;
    const d = pw.document;
    const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0; lastTs = ts;
    const readY = pw.innerHeight * S.readLine / 100;
    if (S.mode === "manual") {
      if (playing && !countdownActive) pos += S.speed * (S.fontSize / 60) * dt;
      const maxPos = centerY(M.tokens.length);
      if (pos > maxPos) { pos = maxPos; playing = false; }
      if (pos < 0) pos = 0;
      scrollVel = 0;
      setCurTok(tokAtY(pos));
    } else if (dt > 0) {
      // Exact critically damped spring: C1-smooth velocity, zero overshoot, snappier on manual jumps.
      const w = performance.now() < manualGlideUntil ? 16 : 5.5;
      const diff = pos - target;
      const exp = Math.exp(-w * dt);
      const nextPos = target + (diff + (scrollVel + w * diff) * dt) * exp;
      scrollVel = (scrollVel - (scrollVel + w * diff) * w * dt) * exp;
      pos = nextPos;
    }
    d.getElementById("script").style.transform = `translate3d(0, ${(readY - pos).toFixed(2)}px, 0)`;
    pw.requestAnimationFrame(loop);
  }

  let scrollBackMarkTimer = null, scrollBackOrigin = null, manualGlideUntil = 0;
  function scheduleScrollBackRetake(prevTok, nextTok) {
    if (!recording || paused || nextTok >= prevTok) return;
    if (scrollBackOrigin == null) scrollBackOrigin = prevTok;
    clearTimeout(scrollBackMarkTimer);
    scrollBackMarkTimer = setTimeout(() => {
      const origin = scrollBackOrigin;
      scrollBackOrigin = null;
      scrollBackMarkTimer = null;
      if (recording && !paused && curTok < origin) {
        mark("retake", { auto: true, via: "scroll-back" });
      }
    }, 900);
  }

  function gotoTok(i, opts) {
    const prev = curTok;
    const prevNorm = follower.cursor;
    i = clampTok(i);
    if (S.mode === "voice") {
      const nextNorm = M.tokens[i] ? M.tokens[i].normStart : M.norm.length;
      follower.setCursor(nextNorm);
      heardReset({ manual: true, jumpedBack: nextNorm < prevNorm, prevNorm });
      manualGlideUntil = performance.now() + 500;
    }
    setCurTok(i);
    paintTo(i, true);
    target = S.mode === "voice" ? smoothTargetY(i) : centerY(i);
    if (S.mode === "manual") { pos = target; scrollVel = 0; }
    if (opts && opts.fromScrollBack) scheduleScrollBackRetake(prev, i);
    updateSpeechPill();
  }

  function onWheel(e) {
    e.preventDefault();
    if (!M.tokens.length || !pw || pw.closed) return;
    const prev = curTok;
    const prevNorm = follower.cursor;
    const scale = e.deltaMode === 1 ? S.fontSize * 1.3 : e.deltaMode === 2 ? pw.innerHeight : 1;
    const maxPos = centerY(M.tokens.length);
    const nextPos = Math.max(0, Math.min(maxPos, target + e.deltaY * scale));
    const tok = tokAtY(nextPos);
    if (S.mode === "voice") {
      const nextNorm = M.tokens[tok] ? M.tokens[tok].normStart : M.norm.length;
      follower.setCursor(nextNorm);
      heardReset({ manual: true, jumpedBack: nextNorm < prevNorm, prevNorm });
    }
    setCurTok(tok);
    paintTo(tok, true);
    target = pos = nextPos;
    scrollVel = 0;
    if (e.deltaY < 0) scheduleScrollBackRetake(prev, tok);
    updateSpeechPill();
  }

  // ---------------- voice follow (Chrome speech recognition) ----------------
  let rec = null, speechWanted = false, voiceHold = false, finalWords = [], interimWords = [], lastHeard = 0, speechState = "off", localFailed = false;
  let recSeenWords = new Map(), recCutWords = new Map(), navIgnoreUntil = 0, avoidNorm = -1, avoidUntil = 0;
  let speechStartTimer = null, speechUsePlainStart = false, lastSpeechBounce = 0;

  function stripCutPrefix(words, cutWords) {
    if (!cutWords || !cutWords.length) return words;
    let k = 0;
    while (k < cutWords.length && k < words.length && F.same(words[k], cutWords[k])) k++;
    return k > 0 ? words.slice(k) : words;
  }

  function isWaitingAtLine() { return performance.now() < avoidUntil; }

  function heardReset(opts) {
    finalWords = [];
    interimWords = [];
    for (const [idx, w] of recSeenWords) recCutWords.set(idx, w.slice());
    if (opts && opts.manual && opts.jumpedBack) {
      const now = performance.now();
      navIgnoreUntil = now + 250;
      if (now >= avoidUntil || avoidNorm < 0) {
        avoidNorm = typeof opts.prevNorm === "number" ? opts.prevNorm : -1;
      }
      avoidUntil = now + 2500;
    } else if (opts && opts.manual) {
      navIgnoreUntil = performance.now() + 150;
      avoidNorm = -1;
      avoidUntil = 0;
    } else {
      navIgnoreUntil = 0;
      avoidNorm = -1;
      avoidUntil = 0;
    }
  }

  function startSpeech() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { warn("speech", "Voice follow needs Google Chrome. This browser has no speech recognition, so use Manual scroll."); return; }
    speechWanted = true;
    if (rec) return;
    recSeenWords.clear();
    recCutWords.clear();
    clearTimeout(speechStartTimer);
    const r = new SR();
    r.continuous = true; r.interimResults = true; r.maxAlternatives = 1; r.lang = S.lang;
    if (S.onDevice && !localFailed && "processLocally" in r) { try { r.processLocally = true; } catch { /* unsupported */ } }
    r.onstart = () => { if (rec !== r) return; clearTimeout(speechStartTimer); speechState = "on"; warn("speech"); updateSpeechPill(); };
    r.onresult = e => { if (rec !== r) return; onSpeech(e); };
    r.onerror = e => {
      if (rec !== r) return;
      if (e.error === "no-speech" || e.error === "aborted") return;
      if ((e.error === "language-not-supported" || e.error === "service-not-allowed") && r.processLocally) {
        localFailed = true; toast("On-device speech isn't available for this language in your Chrome. Using Chrome's online speech instead.");
        return;
      }
      const msg = {
        "not-allowed": "Chrome blocked the microphone for speech. Allow the mic for this page.",
        "audio-capture": "Speech recognition can't hear a microphone. Check your Mac's input device.",
        "network": "Voice follow lost its connection (Chrome's speech runs online). Retrying… Manual scroll still works.",
      }[e.error] || "Speech recognition error: " + e.error;
      warn("speech", msg);
    };
    r.onend = () => {
      if (rec !== r) return;
      clearTimeout(speechStartTimer);
      rec = null; speechState = "off"; updateSpeechPill();
      if (speechWanted && pw && !pw.closed && S.mode === "voice") setTimeout(() => { if (speechWanted && !rec) startSpeech(); }, 250);
    };
    rec = r;
    const track = !speechUsePlainStart && micStream && micStream.getAudioTracks()[0];
    try { if (track) r.start(track.clone()); else r.start(); }
    catch { speechUsePlainStart = true; try { r.start(); } catch { /* already started */ } }
    speechStartTimer = setTimeout(() => {
      if (rec === r && speechState !== "on" && speechWanted) {
        speechUsePlainStart = true;
        try { r.abort(); } catch { /* ignore */ }
      }
    }, 3000);
  }

  function stopSpeech() {
    clearTimeout(speechStartTimer);
    speechWanted = false;
    const old = rec;
    rec = null; speechState = "off";
    if (old) {
      old.onstart = old.onresult = old.onerror = old.onend = null;
      try { old.abort(); } catch { /* ignore */ }
    }
    updateSpeechPill();
  }

  function restartSpeech(reason) {
    if (S.mode !== "voice") return;
    lastSpeechBounce = performance.now();
    speechUsePlainStart = true;
    stopSpeech();
    if (pw && !pw.closed) startSpeech();
    if (reason) toast(reason, 4000);
  }

  function onSpeech(e) {
    const now = performance.now();
    const ignoring = now < navIgnoreUntil;
    const interim = [];
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      const text = res[0].transcript;
      const words = F.normalizePhrase(text, normOpts());
      recSeenWords.set(i, words);
      if (res.isFinal) {
        if (recording && !paused && text.trim()) session.transcript.push({ t: +nowSec().toFixed(2), text: text.trim() });
        if (!ignoring) {
          const fresh = stripCutPrefix(words, recCutWords.get(i));
          if (fresh.length) finalWords.push(...fresh);
        }
        recSeenWords.delete(i);
        recCutWords.delete(i);
      } else if (ignoring) {
        recCutWords.set(i, words.slice());
      } else {
        const fresh = stripCutPrefix(words, recCutWords.get(i));
        if (fresh.length) interim.push(...fresh);
      }
    }
    if (finalWords.length > 60) finalWords = finalWords.slice(-60);
    interimWords = interim;
    lastHeard = now;
    if (!ignoring) feedHeard();
  }

  function feedHeard() {
    if (voiceHold || S.mode !== "voice" || countdownActive) return;
    const heard = finalWords.concat(interimWords).slice(-16);
    const activeAvoid = performance.now() < avoidUntil ? avoidNorm : -1;
    const ev = follower.update(heard, { avoidNorm: activeAvoid });
    if (!ev) return;
    if (ev.type === "advance" && avoidUntil) { avoidNorm = -1; avoidUntil = 0; updateSpeechPill(); }
    setCurTok(tokForNorm(follower.cursor));
    target = smoothTargetY(curTok);
    if (ev.type === "resay") mark("re-say", { auto: true, jumpedBackWords: ev.from - ev.to });
    else if (ev.type === "skip") mark("skip-ahead", { auto: true, skippedWords: ev.to - ev.from });
  }

  function updateSpeechPill() {
    const dot = $("speechDot");
    const heardRecently = performance.now() - lastHeard < 600;
    const on = speechState === "on";
    const waiting = isWaitingAtLine();
    dot.className = "speechdot" + (on ? (heardRecently ? " heard" : " on") : "");
    $("speechPill").lastChild.textContent = S.mode !== "voice" ? "voice off" : voiceHold ? "voice on hold" : waiting ? "waiting at line" : on ? "listening" : speechWanted ? "starting…" : "voice off";
    const d = pd();
    if (d) {
      d.getElementById("dot").className = "dot" + (on ? (heardRecently ? " heard" : " on") : "");
      const st = d.getElementById("state");
      st.textContent = S.mode === "voice" ? (voiceHold ? "VOICE · HOLD" : waiting ? "VOICE · WAITING AT LINE" : on ? "VOICE" : "VOICE · STARTING") : (playing ? "MANUAL" : "MANUAL · PAUSED");
      st.className = voiceHold || waiting || (S.mode === "manual" && !playing) ? "hold" : "";
    }
  }

  // ---------------- devices ----------------
  let camStreamA = null, camStreamB = null, micStream = null, audioCtx = null, analyser = null;
  const lastFrame = { A: 0, B: 0 };

  async function enableDevices() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      s.getTracks().forEach(t => t.stop());
    } catch (err) {
      warn("devices", "Camera/mic permission was refused. Click the camera icon in Chrome's address bar to allow it, then try again.");
      return;
    }
    warn("devices");
    await listDevices();
    await openStreams();
    $("enableDevices").textContent = "Refresh devices";
    $("deviceHint").textContent = "Pick cameras and mic below.";
  }

  async function listDevices() {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const cams = devs.filter(d => d.kind === "videoinput" && d.deviceId);
    const mics = devs.filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications" && !BANNED_MIC.test(d.label));
    const fill = (sel, list, value, allowNone) => {
      sel.innerHTML = (allowNone ? `<option value="">— none —</option>` : "") +
        list.map((d, i) => `<option value="${d.deviceId}">${(d.label || "Device " + (i + 1)).replace(/</g, "&lt;")}</option>`).join("");
      if (list.some(d => d.deviceId === value)) sel.value = value;
    };
    if (!cams.some(d => d.deviceId === S.camA)) S.camA = cams[0] ? cams[0].deviceId : "";
    if (!cams.some(d => d.deviceId === S.camB)) S.camB = cams.find(d => d.deviceId !== S.camA)?.deviceId || "";
    const shure = mics.find(d => SHURE_MIC.test(d.label));
    if (shure) S.mic = shure.deviceId;
    else if (!mics.some(d => d.deviceId === S.mic)) S.mic = mics[0] ? mics[0].deviceId : "";
    fill($("camA"), cams, S.camA, false);
    fill($("camB"), cams, S.camB, true);
    fill($("mic"), mics, S.mic, false);
    save();
    if (cams.length < 2) warn("cams", `Chrome sees ${cams.length} camera${cams.length === 1 ? "" : "s"}. Plug in the second camera and click Refresh devices.`);
    else warn("cams");
  }

  function videoConstraints(deviceId) {
    const [w, h] = S.res.split("x").map(Number);
    return { deviceId: { exact: deviceId }, width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: +S.fps } };
  }

  async function openStreams() {
    if (recording) { toast("Stop recording before changing devices."); return; }
    [camStreamA, camStreamB, micStream].forEach(s => s && s.getTracks().forEach(t => t.stop()));
    camStreamA = camStreamB = micStream = null;
    try {
      if (S.camA) camStreamA = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(S.camA), audio: false });
    } catch (err) { warn("camA", `Camera A failed to open (${err.name}). Another app may be using it.`); }
    try {
      if (S.camB && S.camB !== S.camA) camStreamB = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(S.camB), audio: false });
    } catch (err) { warn("camB", `Camera B failed to open (${err.name}). Try another USB port, or lower the resolution.`); }
    if (S.camB && S.camB === S.camA) warn("camB", "Camera A and Camera B are the same device. Pick a different Camera B.");
    else if (camStreamB || !S.camB) warn("camB");
    if (camStreamA) warn("camA");
    if (!S.mic) warn("mic", "No usable microphone found. Plug in the Shure MV7+ and click Refresh devices.");
    else try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: S.mic }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: 48000 } });
      const label = micStream.getAudioTracks()[0]?.label || "";
      warn("mic", SHURE_MIC.test(label) ? "" : `Recording with “${label || "unknown mic"}”, not the Shure MV7+. Plug in the Shure and click Refresh devices.`);
    } catch (err) { warn("mic", `Microphone failed to open (${err.name}).`); }
    attachPreview("A", camStreamA); attachPreview("B", camStreamB);
    startMeter();
    if (rec) { stopSpeech(); if (S.mode === "voice" && pw && !pw.closed) startSpeech(); }
  }

  function attachPreview(key, stream) {
    const v = $("prev" + key);
    v.srcObject = stream || null;
    $("res" + key).textContent = "";
    if (!stream) return;
    const tr = stream.getVideoTracks()[0];
    const st = tr.getSettings();
    $("res" + key).textContent = `${st.width}×${st.height} @ ${Math.round(st.frameRate || 0)}`;
    tr.onended = () => { warn("cam" + key + "lost", `Camera ${key} disconnected!`); $("box" + key).classList.add("bad"); if (recording) mark(`camera-${key}-lost`); };
    $("box" + key).classList.remove("bad"); warn("cam" + key + "lost");
    lastFrame[key] = performance.now();
    if ("requestVideoFrameCallback" in v) {
      const tick = () => { lastFrame[key] = performance.now(); if (v.srcObject === stream) v.requestVideoFrameCallback(tick); };
      v.requestVideoFrameCallback(tick);
    }
  }

  function startMeter() {
    if (!micStream) return;
    try {
      audioCtx = audioCtx || new AudioContext();
      if (audioCtx.state === "suspended") audioCtx.resume();
      const src = audioCtx.createMediaStreamSource(micStream);
      analyser = audioCtx.createAnalyser(); analyser.fftSize = 1024;
      src.connect(analyser);
    } catch { analyser = null; }
  }
  const meterBuf = new Float32Array(1024);
  let lastMeterTs = 0, speechStallMs = 0;
  function meterTick(ts) {
    const dt = lastMeterTs ? Math.min(100, ts - lastMeterTs) : 0;
    lastMeterTs = ts;
    if (analyser) {
      analyser.getFloatTimeDomainData(meterBuf);
      let sum = 0; for (let i = 0; i < meterBuf.length; i++) sum += meterBuf[i] * meterBuf[i];
      const db = 20 * Math.log10(Math.sqrt(sum / meterBuf.length) + 1e-8);
      $("meter").style.width = Math.max(0, Math.min(100, (db + 60) / 60 * 100)) + "%";
      // Watchdog: if the mic hears active speaking for >4.5s with zero SpeechRecognition results, bounce Chrome speech.
      const now = performance.now();
      if (S.mode === "voice" && !voiceHold && !countdownActive && pw && !pw.closed && speechState === "on") {
        if (now - lastHeard < 3000) {
          speechStallMs = 0;
        } else if (db > -34) {
          speechStallMs += dt;
          if (speechStallMs > 4500 && now - lastSpeechBounce > 10000) {
            speechStallMs = 0;
            restartSpeech("Voice follow stalled — restarted automatically.");
          }
        } else if (db < -42) {
          speechStallMs = Math.max(0, speechStallMs - dt * 0.5);
        }
      } else {
        speechStallMs = 0;
      }
    }
    requestAnimationFrame(meterTick);
  }

  // ---------------- screen (optional track) ----------------
  // Chrome shows its picker for every new capture, so the shared screen stays open between takes
  // (like the cameras) until "Stop sharing" or "Choose screen" again.
  let screenStream = null;
  const liveScreen = () => screenStream && screenStream.getVideoTracks()[0]?.readyState === "live" ? screenStream : null;

  async function pickScreen() {
    // Shift+Enter pressed in the prompter window gives that window the user gesture, not this one.
    const win = !navigator.userActivation?.isActive && pw && !pw.closed && pw.navigator.userActivation?.isActive ? pw : window;
    if (!win.navigator.mediaDevices?.getDisplayMedia) { toast("This browser can't record the screen. Use Google Chrome."); return null; }
    let s;
    try {
      s = await win.navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "monitor", frameRate: { ideal: 30, max: 30 }, width: { ideal: 3840 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
        systemAudio: "include", selfBrowserSurface: "exclude", surfaceSwitching: "include", monitorTypeSurfaces: "include",
      });
    } catch (err) {
      toast(err.name === "InvalidStateError" ? "Click “Choose screen” in this window first (Chrome needs a click here to open its screen picker)."
        : err.name === "NotAllowedError" ? "Screen sharing was cancelled or blocked (System Settings › Privacy & Security › Screen Recording › Google Chrome)."
          : `Screen capture failed (${err.name}).`, 9000);
      return null;
    }
    if (screenStream && screenStream !== s) screenStream.getTracks().forEach(t => t.stop());
    screenStream = s;
    const v = s.getVideoTracks()[0];
    v.contentHint = "detail";
    v.onended = () => {
      if (screenStream === s) screenStream = null;
      showScreen();
      if (recording) { warn("screenlost", "Screen sharing stopped: the take goes on without the screen."); mark("screen-lost"); }
    };
    warn("screenlost");
    showScreen();
    return s;
  }

  function showScreen() {
    const s = liveScreen(), st = s && s.getVideoTracks()[0].getSettings();
    $("screenLabel").textContent = !S.screen ? "Screen not recorded." : !s ? "Chrome asks which screen when you start recording." :
      `Sharing ${st.displaySurface || "screen"} ${st.width}×${st.height} · system audio: ${s.getAudioTracks().length ? "yes" : "no"}`;
  }

  // ---------------- TakesHelper: cursor, screen context, live upload, share link ----------------
  // Control socket ws://127.0.0.1:47811 (pipeline/record/helper, ControlProtocol.swift). The helper uploads the
  // part files from the take folder while recording and runs the finish pass after `stop`.
  const helper = { cfg: null, ws: null, ready: null, take: null, seq: 0, pending: new Map(), beat: null, state: "off", link: "" };
  const epochMs = perfMs => performance.timeOrigin + perfMs;

  function setHelperState(state) {
    helper.state = state;
    const pill = $("helperPill");
    pill.textContent = { off: "HELPER OFF", ready: "HELPER", live: "● HELPER", lost: "HELPER LOST", error: "HELPER ERROR" }[state] || state;
    pill.className = "pill" + (state === "live" ? " rec" : state === "lost" || state === "error" ? " saving" : "");
  }

  // Finds the absolute path of a folder created through its handle: write a probe file, ask the local server.
  async function locate(parent, folderName) {
    if (TEST && window.__psLocate) return window.__psLocate(folderName);   // tests record into OPFS, which has no path
    const probe = `ps-probe-${Math.random().toString(36).slice(2)}.txt`;
    await writeText(parent, probe, "");
    try {
      const r = await fetch(`/api/takes/locate?folder=${encodeURIComponent(folderName)}&probe=${probe}`, { cache: "no-store" });
      const j = await r.json().catch(() => { throw new Error("restart Prompter Studio (this server has no TakesHelper support)"); });
      if (!r.ok) throw new Error(j.error || r.status);
      return j;
    } finally { try { await parent.removeEntry(probe); } catch { /* leave it */ } }
  }

  function helperConnect() {
    if (helper.ws && helper.ws.readyState <= 1) return helper.ready;
    const ws = new WebSocket(`ws://127.0.0.1:${helper.cfg.port}`);
    helper.ws = ws;
    helper.ready = new Promise((res, rej) => { ws.onopen = () => res(ws); ws.onerror = () => rej(new Error("TakesHelper isn't running")); });
    helper.ready.catch(() => {});
    ws.onmessage = e => { try { onHelperEvent(JSON.parse(e.data)); } catch { /* not JSON */ } };
    ws.onclose = () => {
      if (helper.ws !== ws) return;
      helper.ws = null;
      if (helper.take) { setHelperState("lost"); setTimeout(() => helper.take && helperConnect().then(() => helperCall({ cmd: "status" })).catch(() => {}), 2000); }
    };
    return helper.ready;
  }

  // Sends a command; resolves with the helper's direct reply (state / pong / marker), rejects on error or timeout.
  function helperCall(msg, timeoutMs = 3000) {
    const ws = helper.ws;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error("not connected to TakesHelper"));
    const id = ++helper.seq;
    ws.send(JSON.stringify(Object.assign({ token: helper.cfg.token, id }, msg)));
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { helper.pending.delete(id); rej(new Error(`no answer to ${msg.cmd}`)); }, timeoutMs);
      helper.pending.set(id, { res, rej, timer });
    });
  }
  const helperSend = msg => helperCall(msg).catch(err => warn("helper", `TakesHelper: ${err.message}`));

  function onHelperEvent(ev) {
    const p = ev.id != null && helper.pending.get(ev.id);
    if (p) { helper.pending.delete(ev.id); clearTimeout(p.timer); ev.event === "error" ? p.rej(new Error(ev.message)) : p.res(ev); }
    if (ev.event === "state" && helper.take && ev.take === helper.take) {
      if (ev.state !== "idle") { setHelperState("live"); warn("helper"); }
      else if (recording) { setHelperState("error"); warn("helper", "TakesHelper stopped this take (no heartbeat for 30 s?). Cameras and mic keep recording."); }
    } else if (ev.event === "share" && ev.take === helper.take) {
      showLink(ev.url, "ready");
      helper.take = null; setHelperState("ready");
    }
  }

  async function openHelper() {
    try { await fetch("/api/takes/open-helper", { method: "POST" }); } catch { return; }
    for (let i = 0; i < 12; i++) {
      await new Promise(r => setTimeout(r, 500));
      try { await helperConnect(); return; } catch { /* still starting */ }
    }
  }

  // Heartbeat from a worker: its timers aren't throttled when Chrome puts this tab in the background.
  function startBeat() {
    if (helper.beat) return;
    helper.beat = new Worker(URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 5000)"], { type: "text/javascript" })));
    helper.beat.onmessage = () => {
      if (!helper.take) return;
      if (helper.ws && helper.ws.readyState === 1) helperCall({ cmd: "ping" }).catch(() => {});
      else helperConnect().catch(() => {});
    };
  }

  // Sets up the helper for a new take folder. Returns the absolute take path, or null (take records without it).
  async function helperPrepare(dir, folderName) {
    if (!S.helper || !dir) return null;
    try {
      const loc = await locate(rootDir, folderName);
      helper.cfg = loc;
      try { await helperConnect(); } catch { await openHelper(); await helperConnect(); }
      startBeat();
      return loc.path;
    } catch (err) {
      setHelperState("off");
      warn("helper", `No share link or screen context for this take: ${err.message}.`);
      return null;
    }
  }

  function showLink(url, note) {
    helper.link = url || "";
    $("shareLink").textContent = url || "";
    $("shareNote").textContent = url ? (note === "ready" ? "ready" : "uploading while you record") : "";
    $("shareRow").hidden = !url;
  }

  // takes.py live writes share.txt into the take folder a moment after the helper starts.
  async function watchShareTxt(dir, take) {
    for (let i = 0; i < 20 && helper.take === take && !helper.link; i++) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const url = (await (await (await dir.getFileHandle("share.txt")).getFile()).text()).split(/\s+/)[0];
        if (url && helper.take === take) { showLink(url, "live"); return; }
      } catch { /* not there yet */ }
    }
  }

  async function checkRootFolder() {
    if (!rootDir || !S.helper) return;
    try {
      if ((await rootDir.queryPermission({ mode: "readwrite" })) !== "granted") return;
      const loc = await locate(rootDir, "");
      $("folderLabel").textContent = `Saving into: ${loc.path}/<take folder> · share links on`;
    } catch (err) {
      $("folderLabel").textContent = `Saving into: ${rootDir.name}/<take folder> · no share link: ${err.message}`;
    }
  }

  // ---------------- recording ----------------
  let rootDir = null, recording = false, saving = false, starting = false, paused = false, session = null, stopArmedAt = 0;
  const VIDEO_MIMES = ["video/mp4;codecs=avc1.640028,mp4a.40.2", "video/mp4;codecs=avc1.4d0028,mp4a.40.2", "video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=h264,opus", "video/webm;codecs=vp9,opus", "video/webm"];
  const AUDIO_MIMES = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm"];
  const SCREEN_MIMES = ["video/mp4;codecs=avc1.640033", "video/mp4;codecs=avc1.640028", "video/mp4;codecs=avc1", "video/webm;codecs=vp9", "video/webm"];
  const SCREEN_BPS = 8e6;
  const pickMime = list => list.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";
  const extFor = m => (m.startsWith("video/mp4") ? ".mp4" : m.startsWith("audio/mp4") ? ".m4a" : ".webm");
  // Two clocks: the take clock (ms since t0, pauses included: startOffsetMs, pauses, the helper's files) and
  // recorded time (pauses removed, what the media files contain: markers and transcript `t`, in seconds).
  const takeMs = () => (session ? performance.now() - session.t0 : 0);
  const pausedMs = () => (session ? session.pauses.reduce((a, p) => a + ((p.endMs ?? takeMs()) - p.startMs), 0) : 0);
  const nowSec = () => (session ? (takeMs() - pausedMs()) / 1000 : 0);

  // Writes the recording in closed ~10 s part files, so a crash loses at most a few seconds.
  // On stop, the parts are joined into one file and removed.
  class PartSink {
    constructor(dir, base, ext, type) { Object.assign(this, { dir, base, ext, type, parts: [], buf: [], bytes: 0, lastFlush: performance.now(), chain: Promise.resolve(), rescue: [], no: 0 }); }
    push(blob) {
      if (!blob || !blob.size) return;
      this.buf.push(blob); this.bytes += blob.size;
      if (performance.now() - this.lastFlush > 10000) this.flush();
    }
    flush() {
      this.lastFlush = performance.now();
      if (!this.buf.length) return;
      const blobs = this.buf; this.buf = [];
      const name = `${this.base}.part${String(++this.no).padStart(4, "0")}${this.ext}`;
      this.chain = this.chain.then(async () => {
        const fh = await this.dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        for (const b of blobs) await w.write(b);
        await w.close();
        this.parts.push(name);
      }).catch(err => {
        this.rescue.push(...blobs);
        warn("disk", `Writing to disk failed (${err.name}). The take is being kept in memory and will download when you stop.`);
      });
    }
    async finish(progress) {
      this.flush();
      await this.chain;
      const out = `${this.base}${this.ext}`;
      if (this.parts.length) {
        await joinParts(this.dir, this.parts, out, progress);
      }
      if (this.rescue.length) download(new Blob(this.rescue, { type: this.type }), `${this.base}-rescued${this.ext}`);
      return out;
    }
  }

  class MemorySink {
    constructor(name, type) { this.name = name; this.type = type; this.buf = []; this.bytes = 0; }
    push(blob) { if (blob && blob.size) { this.buf.push(blob); this.bytes += blob.size; } }
    async finish() { download(new Blob(this.buf, { type: this.type }), this.name); return this.name; }
  }

  async function joinParts(dir, parts, outName, progress) {
    const fh = await dir.getFileHandle(outName, { create: true });
    const w = await fh.createWritable();
    for (let i = 0; i < parts.length; i++) {
      const f = await (await dir.getFileHandle(parts[i])).getFile();
      await w.write(f);
      if (progress) progress(i + 1, parts.length);
    }
    await w.close();
    for (const p of parts) { try { await dir.removeEntry(p); } catch { /* leave it */ } }
  }

  async function writeText(dir, name, text, type = "text/plain") {
    const blob = new Blob([text], { type });
    if (!dir) { download(blob, `${session ? session.folderName + "_" : ""}${name}`); return; }
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await w.write(blob); await w.close();
  }

  async function ensurePermission(handle) {
    try {
      if ((await handle.queryPermission({ mode: "readwrite" })) === "granted") return true;
      return (await handle.requestPermission({ mode: "readwrite" })) === "granted";
    } catch { return false; }
  }

  async function pickFolder() {
    if (!window.showDirectoryPicker) { toast("This browser can't write to a folder. Use Google Chrome."); return; }
    try {
      rootDir = await window.showDirectoryPicker({ id: "prompter-studio", mode: "readwrite", startIn: "videos" });
      await idbSet("rootDir", rootDir);
      showFolder();
    } catch { /* cancelled */ }
  }
  function showFolder() {
    $("folderLabel").textContent = rootDir ? `Saving into: ${rootDir.name}/<take folder>` : "No folder chosen: files will download when you stop.";
    checkRootFolder();
  }

  // ---------------- mirrored camera framing check on prompter ----------------
  let mirrorCheckActive = false, mirrorCheckResolve = null;

  function showMirrorCheck(mode) {
    const d = pd();
    if (!d) {
      if (mode) toast("Open the prompter window first to use Mirror check.");
      return false;
    }
    const el = d.getElementById("mirrorCheck");
    const vid = d.getElementById("mirrorCam");
    const hint = d.getElementById("mirrorHint");
    if (!el || !vid) return false;
    if (mode) {
      if (!camStreamA) { toast("Camera A isn't open. Click “Allow cameras and mic” first."); return false; }
      vid.srcObject = camStreamA;
      vid.play().catch(() => {});
      hint.textContent = mode === "prestart"
        ? "Check hair & center on yellow line · Space / Enter / click to start · Esc to cancel"
        : "Mirror framing check · Press C or Esc (or click) to close";
      el.classList.add("show");
      mirrorCheckActive = true;
      return true;
    }
    el.classList.remove("show");
    vid.srcObject = null;
    mirrorCheckActive = false;
    return false;
  }

  function finishMirrorCheck(proceed) {
    const res = mirrorCheckResolve;
    mirrorCheckResolve = null;
    showMirrorCheck(false);
    if (res) res(proceed);
  }

  function waitForMirrorCheck() {
    if (!showMirrorCheck("prestart")) return Promise.resolve(true);
    toast("Mirror check on prompter: check hair & centering, then press Space / Enter (or click Start again).", 8000);
    return new Promise(res => { mirrorCheckResolve = res; });
  }

  async function startRecording() {
    if (mirrorCheckResolve) { finishMirrorCheck(true); return; }
    if (recording || saving || starting) return;
    if (!window.MediaRecorder) { toast("This browser can't record. Use Google Chrome."); return; }
    if (!camStreamA) { toast("Camera A isn't open. Click “Allow cameras and mic” first."); return; }
    if (!TEST && S.mirrorCheck && pw && !pw.closed) {
      const ok = await waitForMirrorCheck();
      if (!ok) { toast("Recording cancelled during mirror check.", 3000); return; }
    } else if (mirrorCheckActive) {
      showMirrorCheck(false);
    }
    starting = true; setRecUI();
    try { await beginTake(); } finally { starting = false; startStep = ""; setRecUI(); }
  }

  // Each start step shows on the pill; the ones that can hang without the user's help give up after a few seconds.
  let startStep = "";
  function step(name, promise, ms) {
    startStep = name; setRecUI();
    if (!ms) return promise;
    let timer;
    return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${name} took over ${ms / 1000} s`)), ms); })])
      .finally(() => clearTimeout(timer));
  }

  async function beginTake() {
    // The screen picker first, while Chrome still counts the key press or click as a user gesture.
    let screen = null;
    if (S.screen && !(screen = liveScreen()) && !(screen = await step("pick a screen", pickScreen()))) return;
    let dir = null;
    const d = new Date();
    const folderName = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}_${slug(S.takeName)}`;
    if (rootDir) {
      if (await step("allow folder access", ensurePermission(rootDir))) {
        try { dir = await rootDir.getDirectoryHandle(folderName, { create: true }); }
        catch (err) { toast(`Couldn't create the take folder (${err.name}). Files will download instead.`); }
      } else toast("No permission to write to the recordings folder. Files will download instead.");
    }
    const takePath = await step("TakesHelper", helperPrepare(dir, folderName), 8000)
      .catch(err => { setHelperState("off"); warn("helper", `No share link or screen context for this take: ${err.message}.`); return null; });
    const vMime = pickMime(VIDEO_MIMES), aMime = pickMime(AUDIO_MIMES);
    let mic = micStream && micStream.getAudioTracks()[0];
    let audioSync = null;
    warn("sync");
    if (mic) {
      try {
        audioSync = await step("audio sync", window.AudioSync.start(mic, CAM_LAG.test($("camA").selectedOptions[0]?.textContent || "") ? CAM_LINK_LAG_MS : 0), 5000);
        mic = audioSync.track;
      } catch (err) { warn("sync", `Audio sync correction is off for this take (${err.message || err.name}). Clap at the start and end.`); }
    }
    const plan = [
      { key: "camA", stream: camStreamA, label: $("camA").selectedOptions[0]?.textContent },
      { key: "camB", stream: camStreamB, label: $("camB").selectedOptions[0]?.textContent },
    ].filter(p => p.stream);
    session = { folderName, dir, takePath, t0: performance.now(), markers: [], transcript: [], tracks: {}, pauses: [], audioSync, meta: Promise.resolve() };
    const s = session, t0 = s.t0;
    const recs = [];
    const make = (key, stream, mime, opts, label) => {
      const ext = extFor(mime);
      const sink = dir ? new PartSink(dir, key, ext, mime) : new MemorySink(`${folderName}_${key}${ext}`, mime);
      const mr = new MediaRecorder(stream, Object.assign({ mimeType: mime }, opts));
      const info = { key, file: dir ? key + ext : sink.name, mime, label: label || "", startOffsetMs: null, sink, mr };
      if (stream.getVideoTracks()[0]) info.video = stream.getVideoTracks()[0].getSettings();
      mr.ondataavailable = e => sink.push(e.data);
      mr.onstart = () => { info.startOffsetMs = +(performance.now() - t0).toFixed(1); };
      mr.onerror = e => warn("rec" + key, `Recorder ${key} error: ${e.error ? e.error.name : "unknown"}`);
      info.done = new Promise(res => { mr.onstop = res; });
      s.tracks[key] = info; recs.push(mr);
    };
    for (const p of plan) {
      const tracks = [p.stream.getVideoTracks()[0]]; if (mic) tracks.push(mic.clone());
      make(p.key, new MediaStream(tracks), vMime, { videoBitsPerSecond: Math.round(S.bitrate * 1e6), audioBitsPerSecond: 256000 }, p.label);
    }
    if (mic) make("mic", new MediaStream([mic.clone()]), aMime, { audioBitsPerSecond: 320000 }, $("mic").selectedOptions[0]?.textContent);
    if (screen) {
      const sv = screen.getVideoTracks()[0], sa = screen.getAudioTracks()[0];
      make("screen", new MediaStream([sv]), pickMime(SCREEN_MIMES), { videoBitsPerSecond: SCREEN_BPS }, sv.label);
      if (sa) make("system", new MediaStream([sa.clone()]), aMime, { audioBitsPerSecond: 256000 }, sa.label);
    }
    try { for (const mr of recs) mr.start(1000); }
    catch (err) { recs.forEach(r => { try { r.stop(); } catch { /* ignore */ } }); toast(`Recording failed to start (${err.name}).`); session = null; return; }
    recording = true; paused = false;
    $("markerLog").innerHTML = "";
    mark("start");
    if (!camStreamB) toast("Recording with Camera A only (Camera B isn't open).");
    setRecUI();
    countdown();
    showLink("");
    if (takePath) {
      helper.take = takePath;
      helperCall({ cmd: "start", take: takePath, source: "browser", t0: epochMs(t0) })
        .then(() => { setHelperState("live"); watchShareTxt(dir, takePath); })
        .catch(err => { if (helper.take === takePath) helper.take = null; setHelperState("error"); warn("helper", `TakesHelper didn't start this take: ${err.message}.`); });
    }
    // An early session.json (offsets, devices) so a crashed take can still be lined up.
    setTimeout(() => { if (session === s && recording) writeSession(s, false); }, 2000);
  }

  function isoLocal(d) {
    const o = -d.getTimezoneOffset(), a = Math.abs(o);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${o < 0 ? "-" : "+"}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
  }

  // session.json, take format v2 (pipeline/record/plans/shared-core.md §1) plus the fields prompter-takes reads.
  function sessionMeta(s, final) {
    const files = {};
    for (const t of Object.values(s.tracks)) {
      if (final && !t.saved) continue;
      files[t.key] = {
        file: t.file, kind: t.video ? "video" : "audio", mime: t.mime, bytes: t.sink.bytes, device: t.label,
        startOffsetMs: t.startOffsetMs, pausesRemoved: true,
        video: t.video ? Object.assign({}, t.video, t.key === "screen" ? { variableFrameRate: true } : {}) : null,
      };
    }
    return {
      version: 2, source: "browser", title: S.takeName || "take", state: final ? "stopped" : "recording",
      app: "Prompter Studio", take: S.takeName || "", folder: s.folderName,
      started: isoLocal(new Date(epochMs(s.t0))), durationSec: final ? s.durationSec : null, durationMs: final ? s.durationMs : null,
      pauses: s.pauses.map(p => ({ startMs: p.startMs, endMs: p.endMs })),
      files,
      clocks: "startOffsetMs and pauses are ms on the take clock (0 = started, pauses included). Every file has its pauses removed. markers.json and transcript.json t are seconds of recorded time (pauses removed, = time in the files); tTakeMs on each marker is the take clock.",
      sync: "All files start within a few ms (see startOffsetMs). Every camera file carries the same mic audio, delayed live to match Camera A (see audioSync). Audio-waveform sync lines the camera files up; a second camera with a different lag keeps that difference. The screen file has no audio: line it up with startOffsetMs.",
      audioSync: final ? s.audioSyncInfo : null,
      prompter: { mode: S.mode, lang: S.lang, wpm: S.wpm },
      context: s.takePath ? { cursor: "cursor.json", events: "context.jsonl" } : null,
      recorder: { name: "prompter-studio", version: VERSION, browser: (navigator.userAgent.match(/Chrome\/[\d.]+/) || [navigator.userAgent])[0] },
    };
  }

  function writeSession(s, final) {
    if (!s.dir && !final) return s.meta;
    s.meta = s.meta.then(() => writeText(s.dir, "session.json", JSON.stringify(sessionMeta(s, final), null, 2), "application/json"))
      .catch(err => warn("meta", `Saving session.json failed: ${err.name}`));
    return s.meta;
  }

  function countdown() {
    const d = pd(); if (!d) return;
    const el = d.getElementById("count");
    countdownActive = true; let n = 3;
    el.style.display = "flex"; el.textContent = n;
    const iv = setInterval(() => {
      n--;
      if (n <= 0) {
        clearInterval(iv); el.style.display = "none"; countdownActive = false;
        if (S.mode === "manual") playing = true;
        heardReset(); updateSpeechPill();
      } else el.textContent = n;
    }, 1000);
  }

  // Pause: every recorder pauses at once (the files skip the pause), the prompter holds, the helper logs it.
  function pauseRecording() {
    if (!recording || paused) return;
    const now = performance.now();
    for (const t of Object.values(session.tracks)) { try { if (t.mr.state === "recording") t.mr.pause(); } catch { /* track ended */ } }
    paused = true;
    session.pauses.push({ startMs: +(now - session.t0).toFixed(1), endMs: null });
    session.hold = { playing, voiceHold };
    playing = false; voiceHold = true;
    mark("pause");
    if (helper.take) helperSend({ cmd: "pause", at: epochMs(now) });
    writeSession(session, false);
    setRecUI(); updateSpeechPill();
  }

  function resumeRecording() {
    if (!recording || !paused) return;
    const now = performance.now();
    session.pauses[session.pauses.length - 1].endMs = +(now - session.t0).toFixed(1);
    for (const t of Object.values(session.tracks)) { try { if (t.mr.state === "paused") t.mr.resume(); } catch { /* track ended */ } }
    paused = false;
    ({ playing, voiceHold } = session.hold);
    heardReset();
    mark("resume");
    if (helper.take) helperSend({ cmd: "resume", at: epochMs(now) });
    writeSession(session, false);
    setRecUI(); updateSpeechPill();
  }

  async function stopRecording() {
    if (!recording) return;
    const s = session;
    mark("stop");
    const stopAt = performance.now();
    if (paused) { s.pauses[s.pauses.length - 1].endMs = +(stopAt - s.t0).toFixed(1); paused = false; voiceHold = s.hold.voiceHold; }
    s.durationMs = +(stopAt - s.t0).toFixed(1);
    s.durationSec = +((s.durationMs - pausedMs()) / 1000).toFixed(2);
    recording = false; saving = true; setRecUI();
    const tracks = Object.values(s.tracks);
    for (const t of tracks) { try { if (t.mr.state !== "inactive") t.mr.stop(); } catch { /* ignore */ } }
    await Promise.all(tracks.map(t => Promise.race([t.done, new Promise(r => setTimeout(r, 4000))])));
    for (const t of tracks) t.mr.stream.getAudioTracks().forEach(tr => tr.stop());   // mic and system-audio copies made for this take
    s.audioSyncInfo = s.audioSync ? s.audioSync.info() : null;
    if (s.audioSync) s.audioSync.stop();
    for (const t of tracks) {
      try {
        t.file = await t.sink.finish((i, n) => { $("statePill").textContent = `SAVING ${t.key} ${i}/${n}`; });
        t.saved = true;
      } catch (err) { warn("save" + t.key, `Saving ${t.key} failed: ${err.message || err.name}. Leftover .part files can be joined with “Repair a crashed take”.`); }
    }
    const dir = s.dir;
    await writeSession(s, true);
    try {
      await writeText(dir, "markers.json", JSON.stringify(s.markers, null, 2), "application/json");
      await writeText(dir, "markers.txt", s.markers.map(m => `${fmtTC(m.t)}  ${m.type.toUpperCase().padEnd(12)}  ${m.sentence ? "“" + m.sentence + "”" : ""}`).join("\n") + "\n");
      await writeText(dir, "transcript.json", JSON.stringify(s.transcript, null, 2), "application/json");
      await writeText(dir, "script.md", S.script);
    } catch (err) { warn("meta", `Saving the markers/transcript failed: ${err.name}`); }
    // Every file is closed now: the helper writes cursor/context and runs the finish pass (transcript, uploads, link).
    if (s.takePath && helper.take === s.takePath) {
      helperCall({ cmd: "stop", at: epochMs(stopAt) })
        .then(() => { setHelperState("ready"); if (helper.link) $("shareNote").textContent = "finishing (last upload, transcript)…"; })
        .catch(err => warn("helper", `TakesHelper: ${err.message}`));
    }
    saving = false; setRecUI();
    const total = tracks.reduce((a, t) => a + t.sink.bytes, 0);
    toast(dir ? `✓ Saved ${fmtMB(total)} to ${rootDir.name}/${s.folderName}` : `✓ Saved ${fmtMB(total)} to Downloads`, 15000);
    if (activeQueueId) {
      const q = queueItems.find(x => x.id === activeQueueId);
      if (q && q.status !== "done") setQueueStatus(q.id, "done");
    }
    fetch("/api/takes/on-saved", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: s.folderName || "", title: S.takeName || "" }),
    }).catch(() => {});
    playing = false; updateSpeechPill();
  }

  let cancelArmedAt = 0, cancelArmTimer = null;
  function resetCancelArm() {
    cancelArmedAt = 0;
    clearTimeout(cancelArmTimer);
    cancelArmTimer = null;
    if ($("cancelBtn")) $("cancelBtn").textContent = "✕ Cancel take";
  }

  async function cancelRecording() {
    if (!recording) return;
    const now = performance.now();
    if (now - cancelArmedAt > 3000) {
      cancelArmedAt = now;
      $("cancelBtn").textContent = "✕ Confirm cancel";
      toast("Click Cancel again within 3 seconds to discard this take (nothing saved).", 3500);
      clearTimeout(cancelArmTimer);
      cancelArmTimer = setTimeout(resetCancelArm, 3100);
      return;
    }
    resetCancelArm();
    const s = session;
    recording = false; paused = false; saving = true; setRecUI();
    const tracks = Object.values(s.tracks);
    for (const t of tracks) { try { if (t.mr.state !== "inactive") t.mr.stop(); } catch { /* ignore */ } }
    await Promise.all(tracks.map(t => Promise.race([t.done, new Promise(r => setTimeout(r, 3000))])));
    for (const t of tracks) t.mr.stream.getAudioTracks().forEach(tr => tr.stop());
    if (s.audioSync) s.audioSync.stop();
    if (rootDir && s.folderName) {
      try { await rootDir.removeEntry(s.folderName, { recursive: true }); } catch { /* folder may not exist */ }
    }
    if (s.takePath && helper.take === s.takePath) {
      helperCall({ cmd: "stop", cancelled: true, at: epochMs(performance.now()) })
        .catch(() => {})
        .finally(() => setHelperState("ready"));
    }
    session = null;
    saving = false; playing = false; voiceHold = false;
    curTok = 0;
    follower.setCursor(0);
    heardReset();
    paintTo(0, true);
    retarget(true);
    setRecUI();
    updateSpeechPill();
    toast("✕ Take cancelled — nothing saved. Ready to record again.", 6000);
  }

  async function repairTake() {
    if (!window.showDirectoryPicker) return;
    let dir;
    try { dir = await window.showDirectoryPicker({ id: "prompter-studio-repair", mode: "readwrite" }); } catch { return; }
    const groups = {};
    for await (const [name] of dir.entries()) {
      const m = name.match(/^(.+)\.part(\d{4})(\.\w+)$/);
      if (m) (groups[m[1] + m[3]] = groups[m[1] + m[3]] || []).push(name);
    }
    const outs = Object.keys(groups);
    if (!outs.length) { toast("No .part files in that folder — nothing to repair."); return; }
    for (const out of outs) {
      const parts = groups[out].sort();
      let outName = out;
      try { await dir.getFileHandle(out); outName = out.replace(/(\.\w+)$/, "-repaired$1"); } catch { /* doesn't exist: fine */ }
      await joinParts(dir, parts, outName);
    }
    toast(`Repaired: ${outs.join(", ")}`);
  }

  function setRecUI() {
    $("statePill").className = "pill" + (recording ? " rec" : saving ? " saving" : "");
    $("statePill").textContent = recording ? (paused ? "❚❚ PAUSED" : "● REC") : saving ? "SAVING…" : starting ? `STARTING… ${startStep}` : "READY";
    $("recBtn").disabled = recording || saving || starting;
    $("pauseBtn").disabled = !recording;
    $("pauseBtn").textContent = paused ? "▶ Resume" : "❚❚ Pause";
    $("stopBtn").disabled = !recording;
    if ($("cancelBtn")) {
      $("cancelBtn").disabled = !recording;
      if (!recording) resetCancelArm();
    }
    const d = pd(); if (d) d.getElementById("hud").classList.toggle("recording", recording && !paused);
  }

  // ---------------- markers ----------------
  function mark(type, extra) {
    const t = recording ? +nowSec().toFixed(2) : null;
    const m = Object.assign({ t, type, sentence: sentenceText(curTok), wordIndex: curTok }, extra || {});
    if (recording && session) {
      m.tTakeMs = +takeMs().toFixed(1);
      session.markers.push(m);
      if (helper.take && !/^(start|stop|pause|resume)$/.test(type)) {
        helperSend({ cmd: "marker", type, note: String(m.section || m.sentence || "").slice(0, 300), at: epochMs(session.t0 + m.tTakeMs) });
      }
    }
    const row = document.createElement("div");
    row.innerHTML = `${fmtTC(t)} <b>${type.toUpperCase()}</b> ${m.sentence ? "“" + m.sentence.slice(0, 70).replace(/</g, "&lt;") + (m.sentence.length > 70 ? "…" : "") + "”" : ""}`;
    const log = $("markerLog");
    if (log.firstChild && !recording && log.children.length === 1 && !log.firstChild.querySelector("b")) log.textContent = "";
    log.prepend(row);
  }

  // ---------------- actions ----------------
  let lastRetake = 0, lastRetakeTarget = 0;
  function retake() {
    if (!M.tokens.length) return;
    let s;
    const now = performance.now();
    if (now - lastRetake < 1500) s = sentStartAtOrBefore(Math.max(0, lastRetakeTarget - 1));
    else {
      s = sentStartAtOrBefore(Math.min(curTok, M.tokens.length - 1));
      if (s === curTok || curTok >= M.tokens.length) s = sentStartAtOrBefore(Math.max(0, Math.min(curTok, M.tokens.length) - 1));
    }
    lastRetake = now; lastRetakeTarget = s;
    gotoTok(s);
    mark("retake");
  }

  function setMode(m) {
    S.mode = m; save();
    document.querySelectorAll("#modeSeg button").forEach(b => b.classList.toggle("on", b.dataset.mode === m));
    $("modePill").textContent = m === "voice" ? "VOICE FOLLOW" : "MANUAL";
    playing = false; voiceHold = false;
    if (m === "voice") {
      follower.setCursor(M.tokens[curTok] ? M.tokens[curTok].normStart : M.norm.length);
      heardReset();
      if (pw && !pw.closed) startSpeech();
    } else {
      stopSpeech();
    }
    paintTo(curTok, true);
    retarget(true);
    updateSpeechPill();
  }

  function setFont(px) { S.fontSize = Math.max(28, Math.min(120, px)); $("fontSize").value = S.fontSize; $("fontVal").textContent = S.fontSize + "px"; save(); applyPrompterStyle(); retarget(true); }

  function onKey(e) {
    const tag = (e.target && e.target.tagName) || "";
    if (/^(TEXTAREA|INPUT|SELECT)$/.test(tag) && e.target.type !== "range" && e.target.type !== "checkbox") return;
    const k = e.key;
    if (mirrorCheckResolve) {
      if (k === " " || k === "Enter") { finishMirrorCheck(true); e.preventDefault(); e.stopPropagation(); return; }
      if (k === "Escape" || k === "c" || k === "C") { finishMirrorCheck(false); e.preventDefault(); e.stopPropagation(); return; }
    } else if (mirrorCheckActive && (k === "Escape" || k === "c" || k === "C")) {
      showMirrorCheck(false); e.preventDefault(); e.stopPropagation(); return;
    }
    let handled = true;
    if (k === "Enter" && e.shiftKey) {
      if (!recording) startRecording();
      else if (performance.now() - stopArmedAt < 2000) { stopArmedAt = 0; stopRecording(); }
      else { stopArmedAt = performance.now(); toast("Press Shift+Enter again within 2 seconds to stop recording."); }
    } else if (k === " ") {
      if (S.mode === "manual") playing = !playing;
      else { voiceHold = !voiceHold; if (!voiceHold) heardReset(); }
      updateSpeechPill();
    } else if (k === "r" || k === "R") retake();
    else if (k === "k" || k === "K") mark("keep");
    else if ((k === "p" || k === "P") && recording) paused ? resumeRecording() : pauseRecording();
    else if (k === "ArrowUp") gotoTok(e.shiftKey ? (curTok > 0 && M.tokens[curTok - 1] && startOf(curTok, "para") === curTok ? prevFlag(curTok, "para") : startOf(curTok, "para")) : (startOf(curTok, "sent") === curTok ? prevFlag(curTok, "sent") : startOf(curTok, "sent")), { fromScrollBack: true });
    else if (k === "ArrowDown") gotoTok(nextFlag(curTok, e.shiftKey ? "para" : "sent"));
    else if (k === "PageUp") gotoTok(tops.length ? tokAtY(Math.max(0, centerY(curTok) - S.fontSize * 1.3 * 5)) : prevFlag(curTok, "para"), { fromScrollBack: true });
    else if (k === "PageDown") gotoTok(tops.length ? tokAtY(Math.min(centerY(M.tokens.length), centerY(curTok) + S.fontSize * 1.3 * 5)) : nextFlag(curTok, "para"));
    else if (k === "ArrowLeft") { S.speed = Math.max(10, S.speed - 10); syncSpeed(); }
    else if (k === "ArrowRight") { S.speed = Math.min(300, S.speed + 10); syncSpeed(); }
    else if (/^[1-9]$/.test(k) && !e.metaKey && !e.ctrlKey) {
      const sec = M.sections[+k - 1];
      if (sec) { gotoTok(sec.tok); mark("section", { section: sec.title }); }
    } else if (k === "v" || k === "V") setMode(S.mode === "voice" ? "manual" : "voice");
    else if (k === "[") setFont(S.fontSize - 4);
    else if (k === "]") setFont(S.fontSize + 4);
    else if (k === "m" || k === "M") { S.mirror = !S.mirror; $("mirror").checked = S.mirror; save(); applyPrompterStyle(); }
    else if ((k === "c" || k === "C") && !recording) { showMirrorCheck(!mirrorCheckActive ? "preview" : false); }
    else if (k === "f" || k === "F") {
      const doc = e.view ? e.view.document : document;
      if (doc !== document) { if (!doc.fullscreenElement) doc.documentElement.requestFullscreen().catch(() => {}); else doc.exitFullscreen(); }
      else handled = false;
    } else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }

  function syncSpeed() { $("speed").value = S.speed; $("speedVal").textContent = S.speed; save(); }

  // ---------------- control-window status ----------------
  function statusTick() {
    const el = recording ? nowSec() : 0;
    $("clock").textContent = fmtClock(el);
    const bytes = session ? Object.values(session.tracks).reduce((a, t) => a + t.sink.bytes, 0) : 0;
    $("sizePill").textContent = fmtMB(recording || saving ? bytes : 0);
    const d = pd(); if (d) d.getElementById("recTime").textContent = fmtClock(el);
    const total = M.tokens.length;
    $("progress").textContent = total ? `${Math.round(curTok / total * 100)}% through` : "";
    const left = M.norm.length - (M.tokens[curTok] ? M.tokens[curTok].normStart : M.norm.length);
    $("timeLeft").textContent = total ? `~${fmtClock(left / (S.wpm || 150) * 60)} of script left` : "";
    const t = M.tokens[Math.min(curTok, total - 1)];
    $("sectionNow").textContent = t && t.sec >= 0 ? `Section: ${M.sections[t.sec].title}` : "";
    const activeSec = t ? t.sec : -1;
    const secBar = $("sectionBar");
    if (secBar) {
      for (const b of secBar.children) b.classList.toggle("on", +b.dataset.sec === activeSec);
    }
    // live sentence
    if (total) {
      const s = startOf(Math.min(curTok, total - 1), "sent"), e = Math.min(nextFlag(s, "sent"), total);
      const esc = x => x.replace(/</g, "&lt;");
      const said = M.tokens.slice(s, Math.min(curTok, e)).map(t => t.raw).join(" ");
      const next = curTok < e ? M.tokens[curTok].raw : "";
      const rest = M.tokens.slice(Math.min(curTok + 1, e), e).map(t => t.raw).join(" ");
      $("nowLine").innerHTML = `<span class="said">${esc(said)}</span> <span class="next">${esc(next)}</span> ${esc(rest)}`;
    }
    // frame watchdog while recording
    if (recording) {
      for (const key of ["A", "B"]) {
        const stream = key === "A" ? camStreamA : camStreamB;
        if (!stream) continue;
        const stale = performance.now() - lastFrame[key] > 2500 && !document.hidden;
        $("box" + key).classList.toggle("bad", stale);
        if (stale && !warnMap.has("frozen" + key)) { warn("frozen" + key, `Camera ${key} stopped sending frames. Check its cable.`); mark(`camera-${key}-frozen`); }
        if (!stale) warn("frozen" + key);
      }
    }
    updateSpeechPill();
  }

  // ---------------- wire up ----------------
  function bind() {
    const ta = $("script");
    ta.value = S.script;
    ta.addEventListener("input", () => { S.script = ta.value; save(); onScriptEdited(); });
    $("formatBtn").onclick = formatNow;
    $("formatAiBtn").onclick = formatWithClaude;
    $("undoFormat").onclick = undoFormat;
    $("queueRefresh").onclick = () => loadQueue(true);
    $("queueShowDone").onchange = e => { queueShowDone = e.target.checked; renderQueue(); };
    $("briefDoneBtn").onclick = () => {
      const item = queueItems.find(x => x.id === activeQueueId);
      if (item) setQueueStatus(item.id, item.status === "done" ? "pending" : "done");
    };
    $("briefCloseBtn").onclick = () => { activeQueueId = null; renderBrief(); renderQueue(); };
    window.addEventListener("focus", loadQueue);
    $("spell").checked = S.spell; $("spell").onchange = e => { S.spell = e.target.checked; save(); };
    $("loadFile").onclick = () => $("fileInput").click();
    $("fileInput").onchange = async e => {
      const f = e.target.files[0]; if (!f) return;
      ta.value = S.script = await f.text(); save(); onScriptEdited();
      if (!S.takeName) { S.takeName = f.name.replace(/\.\w+$/, ""); $("takeName").value = S.takeName; save(); }
    };
    $("wpm").value = S.wpm; $("wpm").oninput = e => { S.wpm = +e.target.value || 150; save(); updateScriptStats(); };
    $("enableDevices").onclick = enableDevices;
    for (const id of ["camA", "camB", "mic"]) $(id).onchange = e => { S[id] = e.target.value; save(); openStreams(); };
    for (const id of ["res", "fps"]) { $(id).value = S[id]; $(id).onchange = e => { S[id] = e.target.value; save(); openStreams(); }; }
    $("bitrate").value = S.bitrate; $("bitrate").oninput = e => { S.bitrate = Math.max(4, Math.min(80, +e.target.value || 16)); save(); };
    const slider = (id, key, out, fmt, after) => { $(id).value = S[key]; $(out).textContent = fmt(S[key]); $(id).oninput = e => { S[key] = +e.target.value; $(out).textContent = fmt(S[key]); save(); after && after(); }; };
    slider("fontSize", "fontSize", "fontVal", v => v + "px", () => { applyPrompterStyle(); retarget(true); });
    slider("textWidth", "textWidth", "widthVal", v => v + "%", () => { applyPrompterStyle(); retarget(true); });
    slider("readLine", "readLine", "lineVal", v => v + "%", () => applyPrompterStyle());
    slider("speed", "speed", "speedVal", v => String(v));
    $("mirror").checked = S.mirror; $("mirror").onchange = e => { S.mirror = e.target.checked; save(); applyPrompterStyle(); };
    $("mirrorCheckOn").checked = S.mirrorCheck; $("mirrorCheckOn").onchange = e => { S.mirrorCheck = e.target.checked; save(); };
    $("mirrorCheckBtn").onclick = () => { if (!recording) showMirrorCheck(mirrorCheckActive ? false : "preview"); };
    $("lang").value = S.lang; $("lang").onchange = e => { S.lang = e.target.value; save(); onScriptEdited(); if (rec) { stopSpeech(); if (S.mode === "voice" && pw && !pw.closed) startSpeech(); } };
    $("onDevice").checked = S.onDevice; $("onDevice").onchange = e => { S.onDevice = e.target.checked; localFailed = false; save(); if (rec) { stopSpeech(); startSpeech(); } };
    document.querySelectorAll("#modeSeg button").forEach(b => (b.onclick = () => setMode(b.dataset.mode)));
    $("openPrompter").onclick = () => openPrompter();
    $("placePrompter").onclick = placePrompter;
    $("pickFolder").onclick = pickFolder;
    $("takeName").value = S.takeName; $("takeName").oninput = e => { S.takeName = e.target.value; save(); };
    $("recBtn").onclick = startRecording;
    $("stopBtn").onclick = stopRecording;
    $("cancelBtn").onclick = cancelRecording;
    $("speechPill").onclick = () => restartSpeech("Restarted voice follow.");
    $("pauseBtn").onclick = () => (paused ? resumeRecording() : pauseRecording());
    $("screenOn").checked = S.screen; $("screenOn").onchange = e => { S.screen = e.target.checked; save(); showScreen(); };
    $("pickScreen").onclick = async () => { if (recording) { toast("Stop recording before changing the screen."); return; } if (await pickScreen()) { S.screen = $("screenOn").checked = true; save(); showScreen(); } };
    $("helperOn").checked = S.helper; $("helperOn").onchange = e => { S.helper = e.target.checked; save(); setHelperState(S.helper ? "ready" : "off"); showFolder(); };
    $("copyLink").onclick = () => navigator.clipboard.writeText(helper.link).then(() => toast("Share link copied."), () => toast("Couldn't copy: select the link and copy it."));
    $("repairBtn").onclick = repairTake;
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", () => { if (audioCtx && audioCtx.state === "suspended") audioCtx.resume(); });
    window.addEventListener("beforeunload", e => { if (recording || saving) { e.preventDefault(); e.returnValue = ""; } });
    window.addEventListener("pagehide", () => { if (pw && !pw.closed) pw.close(); });
    navigator.mediaDevices && navigator.mediaDevices.addEventListener && navigator.mediaDevices.addEventListener("devicechange", () => { if (!recording && (camStreamA || micStream)) listDevices(); });
  }

  async function init() {
    bind();
    updateScriptStats();
    setMode(S.mode);
    loadQueue();
    setHelperState(S.helper ? "ready" : "off"); showScreen();
    rootDir = (await idbGet("rootDir")) || null; showFolder();
    if (!window.MediaRecorder || !window.showDirectoryPicker || !(window.SpeechRecognition || window.webkitSpeechRecognition)) {
      warn("browser", "Open this in Google Chrome on the Mac. Some features (folder saving, voice follow) are missing in this browser.");
    }
    // already granted? open devices straight away
    try {
      const st = await navigator.permissions.query({ name: "camera" });
      if (st.state === "granted") enableDevices();
    } catch { /* permissions API missing */ }
    setInterval(statusTick, 250);
    requestAnimationFrame(meterTick);
  }

  // test hooks (only with ?test in the URL)
  if (TEST) {
    window.__ps = {
      S, get M() { return M; }, get curTok() { return curTok; }, get recording() { return recording; }, get saving() { return saving; },
      get session() { return session; }, get follower() { return follower; }, get pw() { return pw; },
      get paused() { return paused; }, helper, pauseRecording, resumeRecording, pickScreen,
      enableDevices, openPrompter, startRecording, formatNow, undoFormat, charsPerLine, stopRecording, setMode, retake, gotoTok, onKey, onSpeech, onWheel,
      useOPFS: async () => { rootDir = await navigator.storage.getDirectory(); showFolder(); },
      hear: text => { finalWords.push(...F.normalizePhrase(text)); feedHeard(); },
      warnings: () => [...warnMap.values()],
    };
  }

  init();
})();

// Framing grid over the camera previews (preview only; the recorded files are untouched). On by default.
(() => {
  const box = document.getElementById("guides"); if (!box) return;
  const on = localStorage.getItem("ps.guides") !== "0";
  box.checked = on; document.body.classList.toggle("guides", on);
  box.addEventListener("change", () => { document.body.classList.toggle("guides", box.checked); localStorage.setItem("ps.guides", box.checked ? "1" : "0"); });
})();
