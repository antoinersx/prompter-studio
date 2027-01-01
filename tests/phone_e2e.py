# Phone page end-to-end test: iPhone-sized viewport, fake camera, simulated speech.
# Run: python3 tests/phone_e2e.py [output_dir]   (CHROME_PATH optional)
import os, sys, json, threading, functools
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/ps-phone"
os.makedirs(OUT, exist_ok=True)
h = functools.partial(SimpleHTTPRequestHandler, directory=ROOT); h.log_message = lambda *a, **k: None
class _Server(ThreadingHTTPServer):
    request_queue_size = 64
srv = _Server(("127.0.0.1", 8766), h); threading.Thread(target=srv.serve_forever, daemon=True).start()

SCRIPT = """# 1. Hook
Everyone's editing their videos with Claude.
I'm one level above. I'm *recording* with Claude.

[SHOW PROMPTER]

It costs $0 and it's 100% open source."""
res, errs = [], []
def check(n, c, info=""):
    res.append(c); print(("  ok  " if c else "  FAIL ") + n + (("  -> " + str(info)) if info and not c else ""))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get("CHROME_PATH") or None,
                          args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"])
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=3, is_mobile=True, has_touch=True,
                        user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")
    ctx.grant_permissions(["camera", "microphone"], origin="http://127.0.0.1:8766")
    pg = ctx.new_page()
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto("http://127.0.0.1:8766/phone.html?test")
    pg.wait_for_function("() => window.__pp && Array.isArray(__pp.libItems) && __pp.libItems.length >= 2 && (__pp.S.script || '').trim().length > 40", timeout=8000)
    titles = pg.evaluate("() => __pp.libItems.map(x => x.title)")
    check("library lists preloaded scripts", len(titles) >= 2 and any("AI Agents" in t for t in titles) and any("HF Shorts" in t for t in titles), titles)
    check("library newest-first order", "HF Shorts" in titles[0], titles)
    # Autoload should have filled the newest script before Start.
    check("autoload filled script", pg.evaluate("(__pp.S.script || '').trim().length") > 40)
    pg.click("#bStart"); pg.wait_for_timeout(1500)
    check("camera preview live", pg.evaluate("!!document.getElementById('preview').srcObject"))
    cam = pg.evaluate("() => __pp.trackSettings()")
    # Prefer a tall/4:3 track. A wide 16:9 track cover-cropped into the phone is the zoomed look.
    cam_ar = (cam.get("width") or 1) / (cam.get("height") or 1)
    check("portrait camera uses tall or 4:3 FOV (not 16:9)", cam_ar <= 1.34, cam)
    # With a library script already loaded, setup stays closed until Script is tapped.
    check("setup stays closed when script autoloaded", not pg.evaluate("document.getElementById('setup').classList.contains('open')"))
    pg.click("#bScript"); pg.wait_for_timeout(400)
    # Load the explainer from the library list, then replace with the fixture script for the rest of the test.
    pg.evaluate("""async () => {
      const item = __pp.libItems.find(x => /AI Agents/i.test(x.title || ''));
      await __pp.loadLibItem(item);
    }""")
    pg.wait_for_timeout(500)
    expl = pg.input_value("#text")
    check("library loads explainer with blank-line cuts", "An AI agent isn't a chatbot." in expl and "\n\n" in expl, expl[:120])
    check("prompter scrolls library words", pg.evaluate("document.querySelectorAll('#script .w').length") > 20)
    pg.fill("#text", SCRIPT); pg.wait_for_timeout(600)
    pg.click("#bFormat"); pg.wait_for_timeout(500)
    t = pg.input_value("#text")
    check("format spelled numbers", "zero dollars" in t and "one hundred percent" in t, t)
    pg.click("#bDone"); pg.wait_for_timeout(500)
    check("prompter shows words", pg.evaluate("document.querySelectorAll('#script .w').length") > 15)
    check("cue rendered small", pg.evaluate("document.querySelectorAll('#script .w.cue').length") >= 2)
    wrap = pg.evaluate("""() => { let bad = 0; for (const p of document.querySelectorAll('#script .para')) { let top = null;
        for (const n of p.childNodes) { if (n.nodeName === 'BR') { top = null; continue; } if (n.nodeType !== 1 || n.classList.contains('cue')) continue;
          if (top === null) top = n.offsetTop; else if (Math.abs(n.offsetTop - top) > 4) bad++; } } return bad; }""")
    check("formatted lines fit the phone width", wrap == 0, wrap)
    pg.screenshot(path=os.path.join(OUT, "phone_top.png"))

    pg.evaluate("__pp.setMode('voice')"); pg.evaluate("__pp.gotoTok(0)")
    pg.evaluate("__pp.startRec()"); pg.wait_for_timeout(3600)
    check("recording", pg.evaluate("__pp.recording"))
    pg.evaluate("__pp.hear(\"Everyone's editing their videos with Claude\")")
    t1 = pg.evaluate("__pp.curTok"); check("voice follows", t1 >= 6, t1)
    pg.evaluate("__pp.hear('my cat thinks this whole thing is ridiculous honestly')")
    check("holds during ad-lib", pg.evaluate("__pp.curTok") == t1)
    pg.click("#bRetake"); pg.click("#bKeep")
    # tap the prompter = hold; tap again = release
    pg.mouse.click(195, 150); pg.wait_for_timeout(200)
    check("tap holds voice follow", "HOLD" in pg.inner_text("#state"), pg.inner_text("#state"))
    pg.mouse.click(195, 150); pg.wait_for_timeout(2500)
    pg.evaluate("__pp.stopRec()"); pg.wait_for_timeout(2500)
    check("save sheet opened", pg.evaluate("document.getElementById('save').classList.contains('open')"))
    info = pg.evaluate("({size: __pp.take.file.size, type: __pp.take.file.type, name: __pp.take.file.name, markers: __pp.take.markers.map(m => m.type)})")
    check("video file produced", info["size"] > 50000, info)
    for m in ["start", "retake", "keep", "stop"]: check(f"marker {m}", m in info["markers"], info["markers"])
    side = pg.evaluate("__pp.sideFiles().map(f => f.name)")
    check("markers/script/session files", len(side) == 5 and all(n.startswith(info["name"].rsplit('.', 1)[0]) for n in side), side)
    # download the video to verify it decodes
    import base64
    b64 = pg.evaluate("""async () => { const buf = new Uint8Array(await __pp.take.file.arrayBuffer()); let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000)); return btoa(s); }""")
    vp = os.path.join(OUT, info["name"]); open(vp, "wb").write(base64.b64decode(b64))
    import subprocess
    pr = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", vp], capture_output=True, text=True).stdout.split()
    check("video has audio + video", sorted(pr) == ["audio", "video"], pr)
    pwh = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=width,height", "-of", "csv=p=0", vp], capture_output=True, text=True).stdout.strip().split(",")
    check("portrait recording is tall (3:4 native FOV)", int(pwh[1]) > int(pwh[0]), pwh)
    check("recorded file MIME has no ;codecs= parameter", ";codecs=" not in (info["type"] or "") and info["type"] in ("video/mp4", "video/webm"), info["type"])
    dur_str = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", vp], capture_output=True, text=True).stdout.strip()
    dur_ok = False
    try: dur_ok = 1.0 <= float(dur_str) <= 30.0
    except Exception: dur_ok = False
    check("recorded file has valid finite ffprobe duration", dur_ok, dur_str)
    check("preview uses object-fit: contain (no preview crop zoom)", pg.evaluate("getComputedStyle(document.getElementById('preview')).objectFit") == "contain")
    check("version badge visible", "1.3.0-phone" in pg.inner_text("#setupVer"))
    meta = pg.evaluate("() => ({ out: [__pp.take.meta.files.cam.width, __pp.take.meta.files.cam.height], mime: __pp.take.meta.files.cam.mime, crop: __pp.take.meta.files.cam.recommendedCrop })")
    check("session records direct camera output size", meta["out"][1] > meta["out"][0], meta)
    # Verify Web Share API receives clean container MIME synchronously on tap.
    shared = pg.evaluate("""() => {
      let seen = null;
      navigator.canShare = d => !!(d && d.files && d.files.length === 1 && !d.files[0].type.includes(';'));
      navigator.share = d => { seen = { name: d.files[0].name, type: d.files[0].type, size: d.files[0].size }; return Promise.resolve(); };
      document.getElementById('bSaveVideo').click();
      return seen;
    }""")
    check("Web Share invoked synchronously with clean MIME", bool(shared and shared["type"] in ("video/mp4", "video/webm") and shared["size"] > 50000), shared)
    # Shift+Enter / startRec while save sheet is open must NOT overwrite the unsaved take.
    pg.evaluate("__pp.startRec()"); pg.wait_for_timeout(200)
    check("startRec blocked while save sheet has unsaved take", pg.evaluate("__pp.recording === false && document.getElementById('save').classList.contains('open')"))
    pg.screenshot(path=os.path.join(OUT, "phone_save.png"))
    pg.click("#bClose"); pg.wait_for_timeout(300)
    # text-only layout (selfie monitor)
    pg.click("#bScript"); pg.click("#layout button[data-v=textonly]"); pg.click("#bDone"); pg.wait_for_timeout(500)
    check("text-only layout", pg.evaluate("document.body.classList.contains('textonly')"))
    pg.screenshot(path=os.path.join(OUT, "phone_textonly.png"))
    # sideways: wide video, text column next to the lens, buttons on the other edge
    pg.click("#bScript"); pg.click("#layout button[data-v=top]"); pg.click("#bDone")
    pg.set_viewport_size({"width": 844, "height": 390}); pg.wait_for_timeout(2500)
    dims = pg.evaluate("(() => { const s = document.getElementById('preview').srcObject.getVideoTracks()[0].getSettings(); return [s.width, s.height]; })()")
    check("turning the phone reopens a wide camera", dims[0] > dims[1], dims)
    for side, right in (("left", False), ("right", True)):
        pg.evaluate("r => document.body.classList.toggle('lens-right', r)", right); pg.wait_for_timeout(300)
        box = pg.evaluate("""() => { const r = id => { const b = document.getElementById(id).getBoundingClientRect(); return [b.left, b.right, b.top, b.bottom]; };
            return { p: r('prompter'), c: r('controls'), keep: r('bKeep'), script: r('bScript') }; }""")
        ok = (box["p"][0] == 0 and box["c"][0] > box["p"][1]) if not right else (box["p"][1] == 844 and box["c"][1] < box["p"][0])
        check(f"lens {side}: text on the lens side, buttons opposite", ok, box)
        check(f"lens {side}: every button on screen", box["script"][2] >= 0 and box["keep"][3] <= 390, box)
        pg.screenshot(path=os.path.join(OUT, f"phone_wide_{side}.png"))
    pg.evaluate("__pp.startRec()"); pg.wait_for_timeout(5500)
    pg.set_viewport_size({"width": 390, "height": 844}); pg.wait_for_timeout(900)
    # Toast can be overwritten by the voice-follow mic warning; the take itself must keep going.
    check("turning while recording keeps the take", pg.evaluate("__pp.recording") is True)
    pg.set_viewport_size({"width": 844, "height": 390}); pg.wait_for_timeout(500)
    pg.evaluate("__pp.stopRec()"); pg.wait_for_timeout(2500)
    b64 = pg.evaluate("""async () => { const buf = new Uint8Array(await __pp.take.file.arrayBuffer()); let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000)); return btoa(s); }""")
    vp = os.path.join(OUT, "wide" + os.path.splitext(vp)[1]); open(vp, "wb").write(base64.b64decode(b64))
    wh = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "stream=width,height", "-of", "csv=p=0", vp], capture_output=True, text=True).stdout.strip().split(",")
    check("saved video is wide", int(wh[0]) > int(wh[1]), wh)
    b.close()
srv.shutdown()
check("no page errors", not errs, errs[:3])
print(f"\n{sum(res)} passed, {len(res) - sum(res)} failed"); sys.exit(0 if all(res) else 1)
