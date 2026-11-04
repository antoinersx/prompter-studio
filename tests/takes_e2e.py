#!/usr/bin/env python3
"""Take format v2 + TakesHelper end to end, in headless Chrome with a fake camera, mic and screen.

    python3 tests/takes_e2e.py [path/to/TakesHelper]

Starts serve.py and a headless TakesHelper on spare ports with a temp config and a stub takes.py (nothing is
uploaded), records ~5 s, pauses 3 s, records ~4 s, stops, then checks session.json v2, the files' durations
(pauses removed) and the helper's take folder (same pauses, markers, finish pass ran, share link shown).
Files go to Chrome's private file system (OPFS); the page is told the take path through a ?test hook.
"""
import asyncio, base64, json, os, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path
from playwright.async_api import async_playwright

APP = Path(__file__).resolve().parent.parent
HELPER = Path(sys.argv[1] if len(sys.argv) > 1 else
              "~/VibeCode/videoeditor/pipeline/record/helper/.build/release/TakesHelper").expanduser()
WEB, WS, TOKEN = 18765, 47899, "e2e-token"
STUB = """import sys, time, pathlib
mode, take = sys.argv[1], pathlib.Path(sys.argv[2])
if mode == "live": (take / "share.txt").write_text("https://share.example.test/v/E2E\\n")
else: time.sleep(1); (take / "finished").write_text("ok")
"""


async def record(tmp):
    async with async_playwright() as p:
        b = await p.chromium.launch(channel="chrome", headless=True, args=[
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
            "--auto-select-desktop-capture-source=Entire screen"])
        page = await (await b.new_context(permissions=["camera", "microphone"])).new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        await page.goto(f"http://localhost:{WEB}/index.html?test")
        await page.evaluate(f"window.__psLocate = f => ({{ path: {json.dumps(str(tmp / 'takes'))} + '/' + f, port: {WS}, token: '{TOKEN}' }})")
        await page.evaluate("__ps.useOPFS()")
        await page.evaluate("__ps.enableDevices()")
        await page.wait_for_timeout(1500)
        if not await page.is_checked("#screenOn"):
            await page.click("#screenOn")
        await page.fill("#takeName", "e2e")
        await page.click("#recBtn")                 # a real click: the screen picker needs a user gesture
        await page.wait_for_timeout(5000)
        assert await page.evaluate("__ps.helper.state") == "live", "helper did not start the take"
        await page.keyboard.press("k")
        await page.click("#pauseBtn")
        await page.wait_for_timeout(3000)
        await page.keyboard.press("p")
        await page.wait_for_timeout(4000)
        await page.click("#stopBtn")
        for _ in range(80):
            if await page.evaluate("__ps.helper.link && !__ps.saving"):
                break
            await page.wait_for_timeout(250)
        link = await page.evaluate("__ps.helper.link")
        files = await page.evaluate("""async () => {
          const out = {};
          for await (const [name, dir] of (await navigator.storage.getDirectory()).entries()) {
            if (dir.kind !== "directory") continue;
            for await (const [n, fh] of dir.entries()) {
              const buf = new Uint8Array(await (await fh.getFile()).arrayBuffer()); let s = "";
              for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768));
              out[n] = btoa(s);
            }
          }
          return out; }""")
        await b.close()
        assert not errors, errors
        return link, {k: base64.b64decode(v) for k, v in files.items()}


def check_locate(tmp):
    """The recording uses a stubbed locate (OPFS has no path), so check the real endpoint the way the page calls it:
    probe file in the recordings folder, take folder inside it."""
    root, take = tmp / "takes", tmp / "takes" / "2026-01-01_0000_locate"
    take.mkdir()
    (root / "ps-probe-x.txt").write_text("")
    try:
        with urllib.request.urlopen(f"http://localhost:{WEB}/api/takes/locate?folder={take.name}&probe=ps-probe-x.txt") as r:
            j = json.load(r)
        assert j["path"] == str(take.resolve()) and j["token"] == TOKEN, j
        try:
            urllib.request.urlopen(f"http://localhost:{WEB}/api/takes/locate?folder=missing&probe=ps-probe-x.txt")
            raise AssertionError("locate accepted a missing take folder")
        except urllib.error.HTTPError as e:
            assert e.code == 404
    finally:
        (root / "ps-probe-x.txt").unlink()
        take.rmdir()


def duration(path):
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                                capture_output=True, text=True).stdout)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="ps-takes-e2e-"))
    (tmp / "config").mkdir()
    (tmp / "takes").mkdir()
    (tmp / "config/helper.json").write_text(json.dumps({"token": TOKEN, "port": WS, "takesRoot": str(tmp / "takes")}))
    (tmp / "stub_takes.py").write_text(STUB)
    env = dict(os.environ, TAKES_CONFIG_DIR=str(tmp / "config"), TAKES_PY=str(tmp / "stub_takes.py"))
    procs = [subprocess.Popen([str(HELPER), "--headless", "--port", str(WS)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL),
             subprocess.Popen([sys.executable, str(APP / "serve.py"), str(WEB)], env=env)]
    try:
        time.sleep(1.5)
        check_locate(tmp)
        link, files = asyncio.run(record(tmp))
    finally:
        for p in procs:
            p.terminate()
    out = tmp / "opfs"
    out.mkdir()
    for n, data in files.items():
        (out / n).write_bytes(data)
    s = json.loads(files["session.json"])
    assert s["version"] == 2 and s["source"] == "browser" and s["state"] == "stopped"
    assert set(s["files"]) >= {"camA", "mic", "screen"}, s["files"].keys()
    assert all(f["pausesRemoved"] and f["startOffsetMs"] is not None for f in s["files"].values())
    assert len(s["pauses"]) == 1
    p = s["pauses"][0]
    paused = (p["endMs"] - p["startMs"]) / 1000
    assert 2.5 < paused < 3.6, paused
    assert abs(s["durationSec"] - (s["durationMs"] / 1000 - paused)) < 0.05
    for f in s["files"].values():
        d = duration(out / f["file"])
        assert abs(d - s["durationSec"]) < 0.4, (f["file"], d, s["durationSec"])
    markers = json.loads(files["markers.json"])
    assert [m["type"] for m in markers if m["type"] in ("keep", "pause", "resume", "stop")] == ["keep", "pause", "resume", "stop"]
    take = next((tmp / "takes").iterdir())
    meta = json.loads((take / "context.meta.json").read_text())
    assert meta["state"] == "stopped" and meta["source"] == "browser"
    assert [round(x["startMs"]) for x in meta["pauses"]] == [round(p["startMs"])], (meta["pauses"], s["pauses"])
    assert (take / "finished").exists(), "takes.py finish did not run"
    assert link == "https://share.example.test/v/E2E", link
    print(f"ok: {', '.join(f'{k} {duration(out / f["file"]):.2f}s' for k, f in s['files'].items())}; paused {paused:.2f}s; {tmp}")


if __name__ == "__main__":
    main()
