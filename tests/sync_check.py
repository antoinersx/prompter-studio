#!/usr/bin/env python3
"""Measures the sync between the tracks of a take recorded with tests/sync.html on screen (C7 test 1).

    python3 tests/sync_check.py ~/Movies/Takes/<take folder> [out dir for clap frames]

Every time below is on the take clock (file time + startOffsetMs).
- Flash vs beep: the white flash in screen.mp4 against the 1 kHz beep in system.m4a and mic.m4a.
- camA audio vs mic.m4a: cross-correlation of the two audio tracks.
- Clap: the loud broadband peaks in mic.m4a before the first beep. The camA frames around each clap are
  written to the out dir so the contact frame can be checked by eye.
"""
import json, subprocess, sys
from pathlib import Path
import numpy as np

SR = 48000


def audio(path, stream="a:0"):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-map", f"0:{stream}", "-ac", "1", "-ar", str(SR),
                          "-f", "f32le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32)


def beeps(x):
    """Onset times (s) of the 1 kHz beeps: 1 kHz energy in 2 ms steps, first step above 30 % of the beep's peak."""
    n = 96  # 2 ms
    t = np.arange(len(x)) / SR
    ref = x * np.exp(-2j * np.pi * 1000 * t)
    k = len(x) // n
    env = np.abs(ref[: k * n].reshape(k, n).sum(1)) / n
    if env.max() <= 0:
        return []
    on = env > 0.3 * np.percentile(env, 99.9)
    out, i = [], 0
    while i < k:
        if on[i] and on[i:i + 20].mean() > 0.8:  # a beep lasts 100 ms; a clap is too short
            out.append(i * n / SR)
            i += int(1.0 * SR / n)  # skip the rest of this beep
        else:
            i += 1
    return out


def flashes(path):
    """Times (s, from pts) where the mean luma of the screen jumps up."""
    r = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", "scale=96:-2,signalstats,metadata=print:file=-",
                        "-an", "-f", "null", "-"], capture_output=True, text=True, check=True).stdout
    times, ys, t = [], [], None
    for line in r.splitlines():
        if line.startswith("frame:"):
            t = float(line.split("pts_time:")[1].split()[0])
        elif "lavfi.signalstats.YAVG=" in line:
            times.append(t); ys.append(float(line.split("=")[1]))
    out = []
    for i in range(1, len(ys)):
        if ys[i] - ys[i - 1] > 40 and (not out or times[i] - out[-1] > 1):
            out.append(times[i])
    return out


def claps(x, before):
    """Sharp broadband peaks before the first beep (s)."""
    n = 96
    k = min(len(x), int(before * SR)) // n
    env = np.abs(np.diff(x[: k * n + 1])).reshape(k, n).max(1)
    thr = max(0.1, 0.4 * env.max()) if k else 1
    out, i = [], 0
    while i < k:
        if env[i] > thr:
            out.append(i * n / SR); i += int(0.25 * SR / n)
        else:
            i += 1
    return out


def xcorr_lag(a, b, max_s=0.5):
    """Lag (s) of b relative to a: positive = b's sound comes later."""
    m = min(len(a), len(b), 30 * SR)
    a, b = a[:m] - a[:m].mean(), b[:m] - b[:m].mean()
    f = np.fft.irfft(np.fft.rfft(b, 2 * m) * np.conj(np.fft.rfft(a, 2 * m)))
    lim = int(max_s * SR)
    c = np.concatenate([f[-lim:], f[: lim + 1]])
    return (np.argmax(c) - lim) / SR


def match(ref, other):
    """Pairs each ref event with the nearest other event within 0.5 s; returns the differences in ms."""
    out = []
    for r in ref:
        d = [o - r for o in other if abs(o - r) < 0.5]
        if d:
            out.append(1000 * min(d, key=abs))
    return out


def stats(name, ds):
    if not ds:
        print(f"{name:34s} no matching events")
        return
    print(f"{name:34s} median {np.median(ds):+7.1f} ms   spread {min(ds):+.1f} .. {max(ds):+.1f}   n={len(ds)}")


def main():
    take = Path(sys.argv[1]).expanduser()
    out_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else take / "sync_check"
    s = json.loads((take / "session.json").read_text())
    f = s["files"]
    off = {k: v.get("startOffsetMs", 0) / 1000 for k, v in f.items()}
    print(f"{take.name}: {s.get('durationSec')} s, offsets " + ", ".join(f"{k} {v * 1000:.1f} ms" for k, v in off.items()))

    mic = audio(take / f["mic"]["file"])
    ev = {"mic beep": [t + off["mic"] for t in beeps(mic)]}
    if "system" in f:
        ev["system beep"] = [t + off["system"] for t in beeps(audio(take / f["system"]["file"]))]
    if "screen" in f:
        ev["screen flash"] = [t + off["screen"] for t in flashes(take / f["screen"]["file"])]
    for k, v in ev.items():
        print(f"{k:34s} {len(v)} events")

    ref = ev.get("screen flash") or ev.get("system beep")
    print()
    for k in ("system beep", "mic beep"):
        if k in ev and ref is not ev[k]:
            stats(f"{k} - screen flash", match(ref, ev[k]))
    if "system beep" in ev:
        stats("mic beep - system beep (speaker+air)", match(ev["system beep"], ev["mic beep"]))

    if "camA" in f:
        cam = take / f["camA"]["file"]
        try:
            ca = audio(cam)
            lag = xcorr_lag(mic, ca) + off["camA"] - off["mic"]
            print(f"{'camA audio - mic (xcorr)':34s} {1000 * lag:+7.1f} ms")
        except subprocess.CalledProcessError:
            print("camA has no audio track")
        first = min(ev["mic beep"]) - off["mic"] if ev["mic beep"] else 20
        cl = [t + off["mic"] for t in claps(mic, first - 0.3)]
        print(f"\nclaps in mic.m4a (take clock): " + ", ".join(f"{t:.3f}" for t in cl))
        out_dir.mkdir(parents=True, exist_ok=True)
        for i, t in enumerate(cl[:3]):
            ft = t - off["camA"]
            d = out_dir / f"clap{i + 1}"
            d.mkdir(exist_ok=True)
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{max(0, ft - 0.2):.3f}", "-i", str(cam), "-t", "0.4",
                            "-vf", "scale=480:-2,drawtext=text='%{pts\\:flt}':x=10:y=10:fontsize=28:fontcolor=yellow:box=1:boxcolor=black",
                            str(d / "f%03d.jpg")], check=True)
            print(f"clap {i + 1}: camA frames {ft - 0.2:.3f}-{ft + 0.2:.3f} s in {d} (the sound is at 0.200 on the burnt-in clock)")


if __name__ == "__main__":
    main()
