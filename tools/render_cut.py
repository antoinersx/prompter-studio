#!/usr/bin/env python3
"""Render a Prompter Studio cut plan to a portrait (1080x1920) video.
Usage: render_cut.py <takes_dir> <take_prefix> <plan.json> <out_dir>
take_prefix = e.g. 2026-10-16_1648_telepromter-of-the-future (files <prefix>_camA.mp4 etc.)
"""
import json, os, subprocess, sys, time, numpy as np
T0 = time.time(); BUDGET = float(os.environ.get("RENDER_BUDGET", "1e9"))   # seconds per call; exit 3 = resume later

takes, prefix, plan_path, out_dir = sys.argv[1:5]
P = json.load(open(plan_path))
FPS = P["fps"]
os.makedirs(out_dir, exist_ok=True)
tmp = os.path.join(out_dir, os.environ.get("TMP_NAME", ".tmp")); os.makedirs(tmp, exist_ok=True)
f = lambda k: os.path.join(takes, f"{prefix}_{k}")
CAM_A, CAM_B, MIC = f("camA.mp4"), f("camB.mp4"), f("mic.m4a")
FONTDIR = "/usr/share/fonts/truetype/google-fonts"
log = lambda *a: print(*a, flush=True)

def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode: log("FAILED:", " ".join(cmd)[:400], r.stderr[-1500:]); sys.exit(1)
    return r

def pcm(path, start=0, dur=45, sr=8000):
    r = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(start), "-t", str(dur), "-i", path, "-vn", "-ac", "1",
                        "-ar", str(sr), "-f", "f32le", "-"], capture_output=True)
    return np.frombuffer(r.stdout, dtype=np.float32)

def offset(cam):
    """seconds the camera file starts AFTER the mic file (cam_time = mic_time - offset)."""
    sr = 8000; a = pcm(MIC, 0, 45, sr); b = pcm(cam, 0, 45, sr)
    n = min(len(a), len(b)); a, b = a[:n] - a[:n].mean(), b[:n] - b[:n].mean()
    N = 1 << (2 * n - 1).bit_length()
    c = np.fft.irfft(np.fft.rfft(a, N) * np.conj(np.fft.rfft(b, N)), N)
    lags = np.concatenate([c[:sr // 2], c[-sr // 2:]])          # +-0.5 s window
    k = int(np.argmax(lags)); lag = k if k < sr // 2 else k - sr
    return lag / sr

syncp = os.path.join(out_dir, "sync.json")
if os.path.exists(syncp):
    _s = json.load(open(syncp)); offA = _s["camA_offset_ms"] / 1000; offB = None if _s["camB_offset_ms"] is None else _s["camB_offset_ms"] / 1000
else:
    offA = offset(CAM_A); offB = offset(CAM_B) if os.path.exists(CAM_B) else None
    json.dump({"camA_offset_ms": round(offA*1000, 1), "camB_offset_ms": None if offB is None else round(offB*1000, 1)}, open(syncp, "w"))
log(f"sync: camA starts {offA*1000:+.1f} ms after mic, camB {('%+.1f ms' % (offB*1000)) if offB is not None else 'missing'}")

cr = P["crop"]
def clampx(cx, w, W): return int(max(0, min(W - w, cx - w / 2)))
def layout_filter(layout, wA, hA, wB, hB):
    # A full portrait: full height crop
    if layout == "A":
        w = int(hA * 9 / 16) // 2 * 2
        return f"[0:v]fps={FPS},crop={w}:{hA}:{clampx(cr['A_x']*wA, w, wA)}:0,scale=1080:1920:flags=lanczos,setsar=1[v]"
    if layout == "B":
        w = int(hB * 9 / 16) // 2 * 2
        return f"[1:v]fps={FPS},crop={w}:{hB}:{clampx(cr['B_face_x']*wB, w, wB)}:0,scale=1080:1920:flags=lanczos,setsar=1[v]"
    # SPLIT: top = camB (prompter / selfie), bottom = camA face; each 1080x960 (9:8)
    hb = hB; wb = int(hb * 9 / 8) // 2 * 2
    ha = int(hA * 0.84) // 2 * 2; wa = int(ha * 9 / 8) // 2 * 2
    return (f"[1:v]fps={FPS},crop={wb}:{hb}:{clampx(cr['B_screen_x']*wB, wb, wB)}:0,scale=1080:960:flags=lanczos,setsar=1[t];"
            f"[0:v]fps={FPS},crop={wa}:{ha}:{clampx(cr['A_x']*wA, wa, wA)}:0,scale=1080:960:flags=lanczos,setsar=1[b];"
            f"[t][b]vstack=2,drawbox=x=0:y=957:w=1080:h=6:color=black@1:t=fill[v]")

def dims(p):
    r = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", p])
    w, h = r.stdout.strip().split(","); return int(w), int(h)
wA, hA = dims(CAM_A); wB, hB = dims(CAM_B) if offB is not None else (0, 0)

# 1) video segments
lst = open(os.path.join(tmp, "list.txt"), "w")
for k, s in enumerate(P["segments"]):
    lay = s["layout"] if offB is not None else "A"
    out = os.path.join(tmp, f"seg{k:03d}.mp4")
    lst.write(f"file '{out}'\n")
    if os.path.exists(out + ".ok"): continue
    if time.time() - T0 > BUDGET: log("PARTIAL: budget reached, run again to resume"); sys.exit(3)
    inA = max(0, s["src_in"] - offA)
    cmd = ["ffmpeg", "-v", "error", "-y", "-ss", f"{inA:.4f}", "-i", CAM_A]
    if lay != "A":
        cmd += ["-ss", f"{max(0, s['src_in'] - offB):.4f}", "-i", CAM_B]
    cmd += ["-filter_complex", layout_filter(lay, wA, hA, wB, hB), "-map", "[v]", "-frames:v", str(s["frames"]),
            "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "15", "-pix_fmt", "yuv420p", "-r", str(FPS), out]
    run(cmd); open(out + ".ok", "w").close()
    log(f"segment {k+1}/{len(P['segments'])} {lay} {s['frames']} frames")
lst.close()
video = os.path.join(tmp, "video.mp4")
run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", os.path.join(tmp, "list.txt"), "-c", "copy", video])

# 2) audio: mic segments, 10 ms fades, HPF, loudness -14 LUFS
parts, labels = [], []
for k, s in enumerate(P["segments"]):
    d = s["frames"] / FPS
    parts.append(f"[0:a]atrim=start={s['src_in']:.4f}:duration={d:.4f},asetpts=PTS-STARTPTS,"
                 f"afade=t=in:d=0.01,afade=t=out:st={max(0, d-0.01):.4f}:d=0.01[a{k}]")
    labels.append(f"[a{k}]")
base = ";".join(parts) + ";" + "".join(labels) + f"concat=n={len(labels)}:v=0:a=1,highpass=f=70"
audio = os.path.join(tmp, "audio.wav")
# two-pass loudness: measure, then normalise linearly to -14 LUFS / -1.5 dBTP
r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", MIC, "-filter_complex",
                    base + ",loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json[a]", "-map", "[a]", "-f", "null", "-"],
                   capture_output=True, text=True)
m = json.loads(r.stderr[r.stderr.rindex("{"):r.stderr.rindex("}") + 1])
ln = (f"loudnorm=I=-14:TP=-1.5:LRA=11:measured_I={m['input_i']}:measured_TP={m['input_tp']}:measured_LRA={m['input_lra']}:"
      f"measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true")
fc = base + "," + ln + ",aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo[a]"
run(["ffmpeg", "-v", "error", "-y", "-i", MIC, "-filter_complex", fc, "-map", "[a]", "-c:a", "pcm_s16le", audio])

# 3) captions (ASS)
def ts(t):
    t = max(0, t); h = int(t // 3600); m = int(t % 3600 // 60); s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"
ass = ["[Script Info]", "ScriptType: v4.00+", "PlayResX: 1080", "PlayResY: 1920", "WrapStyle: 2", "",
       "[V4+ Styles]",
       "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
       "Style: Cap,Poppins,78,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,6,2,5,60,60,0,1", "",
       "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
for c in P["captions"]:
    y = P.get("caption_y", 1450)          # one fixed line, inside the Reels/TikTok safe zone
    ass.append(f"Dialogue: 0,{ts(c['start'])},{ts(c['end'])},Cap,,0,0,0,,{{\\pos(540,{y})}}{c['text']}")
assp = os.path.join(tmp, "captions.ass"); open(assp, "w").write("\n".join(ass) + "\n")

# 4) final
if time.time() - T0 > BUDGET * 0.6: log("PARTIAL: segments done, run again for the final pass"); sys.exit(3)
dur = P["duration"]
final = os.path.join(out_dir, "cut_portrait.mp4")
run(["ffmpeg", "-v", "error", "-y", "-i", video, "-i", audio,
     "-vf", f"ass={assp}:fontsdir={FONTDIR},fade=t=out:st={max(0, dur-0.35):.3f}:d=0.35",
     "-af", f"afade=t=out:st={max(0, dur-0.35):.3f}:d=0.35",
     "-c:v", "libx264", "-preset", "faster", "-crf", "18", "-profile:v", "high", "-pix_fmt", "yuv420p",
     "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
     "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-shortest", final])
# contact sheet for QA
run(["ffmpeg", "-v", "error", "-y", "-i", final, "-vf", "fps=1/2,scale=180:-2,tile=8x5", "-frames:v", "1", "-q:v", "5",
     os.path.join(out_dir, "contact_sheet.jpg")])
log("DONE", final)
