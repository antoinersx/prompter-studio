/* Unit & ffprobe verification tests for mp4-remux.js */
"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { remuxFragmentedMp4, fixWebmDuration } = require("../mp4-remux.js");

let passed = 0, failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  ok  " + name);
  } catch (err) {
    failed++;
    console.error("  FAIL " + name + " -> " + (err && err.stack ? err.stack : err));
  }
}

function hasTool(cmd) {
  try { execFileSync(cmd, ["-version"], { stdio: "ignore" }); return true; }
  catch { return false; }
}

function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function w32(b, o, v) { v >>>= 0; b[o] = (v >>> 24) & 255; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; }
function fourcc(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

// Inject a WebKit-style 0xFFFFFFFF (-1) sample_duration into the last sample of the first video trun
// of a fragmented MP4 buffer to reproduce the exact 1,988h duration bug.
function injectCorruptTrunDuration(buf) {
  const out = Uint8Array.from(buf);
  let pos = 0;
  let injected = 0;
  while (pos + 8 <= out.length) {
    const sz = u32(out, pos);
    const type = fourcc(out, pos + 4);
    if (type === "moof") {
      let p = pos + 8;
      const end = pos + sz;
      while (p + 8 <= end) {
        const bs = u32(out, p), bt = fourcc(out, p + 4);
        if (bt === "traf") {
          let tp = p + 8, te = p + bs;
          let trackId = 0;
          while (tp + 8 <= te) {
            const ts = u32(out, tp), tt = fourcc(out, tp + 4);
            if (tt === "tfhd") trackId = u32(out, tp + 12);
            if (tt === "trun" && trackId === 1 && !injected) {
              const flags = (out[tp + 9] << 16) | (out[tp + 10] << 8) | out[tp + 11];
              const count = u32(out, tp + 12);
              if ((flags & 0x100) && count > 0) {
                let off = tp + 16;
                if (flags & 0x1) off += 4;
                if (flags & 0x4) off += 4;
                const stride = ((flags & 0x100) ? 4 : 0) + ((flags & 0x200) ? 4 : 0) +
                  ((flags & 0x400) ? 4 : 0) + ((flags & 0x800) ? 4 : 0);
                // Corrupt the last sample's duration to 0xFFFFFFFF (-1)
                w32(out, off + (count - 1) * stride, 0xffffffff);
                injected++;
              }
            }
            tp += ts;
          }
        }
        p += bs;
      }
    }
    if (!sz) break;
    pos += sz;
  }
  assert.strictEqual(injected, 1, "expected to inject 1 corrupt trun duration");
  return out;
}

(async () => {
  await test("ignores non-MP4 and tiny blobs safely", async () => {
    const r1 = await remuxFragmentedMp4(new Blob([new Uint8Array([1, 2, 3])]));
    assert.strictEqual(r1.remuxed, false);
    const r2 = await remuxFragmentedMp4(new Blob([new Uint8Array(128)]));
    assert.strictEqual(r2.remuxed, false);
  });

  await test("WebM duration patcher updates existing Duration element", async () => {
    // Minimal EBML + Segment (unknown size) + Info (TimecodeScale=1000000, Duration=0.0) + Cluster
    const infoBody = new Uint8Array([
      0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40, // TimecodeScale = 1,000,000
      0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0, // Duration float64 = 0
    ]);
    const ebml = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01,
      0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0x15, 0x49, 0xa9, 0x66, 0x80 | infoBody.length, ...infoBody,
      0x1f, 0x43, 0xb6, 0x75, 0x81, 0x00,
    ]);
    const res = await fixWebmDuration(new Blob([ebml], { type: "video/webm" }), 12345);
    assert.strictEqual(res.fixed, true);
    const out = new Uint8Array(await res.blob.arrayBuffer());
    const durOff = out.length - 6 - 8;
    const val = new DataView(out.buffer, out.byteOffset, out.byteLength).getFloat64(durOff, false);
    assert.strictEqual(Math.round(val), 12345);
  });

  await test("WebM duration patcher inserts missing Duration element when Segment is unknown size", async () => {
    const infoBody = new Uint8Array([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]);
    const ebml = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01,
      0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0x15, 0x49, 0xa9, 0x66, 0x80 | infoBody.length, ...infoBody,
      0x1f, 0x43, 0xb6, 0x75, 0x81, 0x00,
    ]);
    const res = await fixWebmDuration(new Blob([ebml], { type: "video/webm" }), 8765);
    assert.strictEqual(res.fixed, true);
    const out = new Uint8Array(await res.blob.arrayBuffer());
    assert.strictEqual(out.length, ebml.length + 11);
    const durOff = out.length - 6 - 8;
    const val = new DataView(out.buffer, out.byteOffset, out.byteLength).getFloat64(durOff, false);
    assert.strictEqual(Math.round(val), 8765);
  });

  await test("WebM duration patcher skips insertion when SeekHead is present", async () => {
    const infoBody = new Uint8Array([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]);
    const ebml = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01,
      0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0x11, 0x4d, 0x9b, 0x74, 0x81, 0x00, // SeekHead
      0x15, 0x49, 0xa9, 0x66, 0x80 | infoBody.length, ...infoBody,
      0x1f, 0x43, 0xb6, 0x75, 0x81, 0x00,
    ]);
    const res = await fixWebmDuration(new Blob([ebml], { type: "video/webm" }), 8765);
    assert.strictEqual(res.fixed, false);
  });

  if (hasTool("ffmpeg") && hasTool("ffprobe")) {
    await test("bails out safely on hybrid MP4s with populated moov samples (no dropped opening footage)", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-hybrid-"));
      try {
        const hybridPath = path.join(tmp, "hybrid.mp4");
        execFileSync("ffmpeg", [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=3",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
          "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "128k",
          "-movflags", "frag_keyframe+default_base_moof",
          "-frag_duration", "1000000",
          hybridPath,
        ]);
        const res = await remuxFragmentedMp4(new Blob([fs.readFileSync(hybridPath)], { type: "video/mp4" }));
        assert.strictEqual(res.remuxed, false);
        assert.strictEqual(res.reason, "hybrid-moov-samples");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await test("bails out safely on tfdt discontinuity (>250ms gap) instead of collapsing timeline", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-gap-"));
      try {
        const fmp4Path = path.join(tmp, "frag.mp4");
        execFileSync("ffmpeg", [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=3",
          "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-video_track_timescale", "600",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          "-frag_duration", "1000000",
          fmp4Path,
        ]);
        const buf = Uint8Array.from(fs.readFileSync(fmp4Path));
        // Shift second moof's tfdt forward by +600 ticks (1.0s gap)
        let pos = 0, moofIdx = 0;
        while (pos + 8 <= buf.length) {
          const sz = u32(buf, pos), type = fourcc(buf, pos + 4);
          if (type === "moof") {
            moofIdx++;
            if (moofIdx === 2) {
              let p = pos + 8;
              while (p + 8 <= pos + sz) {
                const bs = u32(buf, p), bt = fourcc(buf, p + 4);
                if (bt === "traf") {
                  let tp = p + 8;
                  while (tp + 8 <= p + bs) {
                    const ts = u32(buf, tp), tt = fourcc(buf, tp + 4);
                    if (tt === "tfdt") {
                      const ver = buf[tp + 8];
                      if (ver === 0) w32(buf, tp + 12, u32(buf, tp + 12) + 600);
                      else w32(buf, tp + 16, u32(buf, tp + 16) + 600);
                    }
                    tp += ts;
                  }
                }
                p += bs;
              }
            }
          }
          if (!sz) break;
          pos += sz;
        }
        const res = await remuxFragmentedMp4(new Blob([buf], { type: "video/mp4" }));
        assert.strictEqual(res.remuxed, false);
        assert.strictEqual(res.reason, "tfdt-discontinuity");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await test("bails out safely on cumulative tfdt drift (>40ms across fragments)", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-drift-"));
      try {
        const fmp4Path = path.join(tmp, "frag.mp4");
        execFileSync("ffmpeg", [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=4",
          "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-video_track_timescale", "600",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          "-frag_duration", "1000000",
          fmp4Path,
        ]);
        const buf = Uint8Array.from(fs.readFileSync(fmp4Path));
        // Add +15 ticks (25ms) to moof #2, +30 ticks (50ms total) to moof #3, +45 ticks to moof #4
        let pos = 0, moofIdx = 0;
        while (pos + 8 <= buf.length) {
          const sz = u32(buf, pos), type = fourcc(buf, pos + 4);
          if (type === "moof") {
            moofIdx++;
            if (moofIdx >= 2) {
              const delta = (moofIdx - 1) * 15;
              let p = pos + 8;
              while (p + 8 <= pos + sz) {
                const bs = u32(buf, p), bt = fourcc(buf, p + 4);
                if (bt === "traf") {
                  let tp = p + 8;
                  while (tp + 8 <= p + bs) {
                    const ts = u32(buf, tp), tt = fourcc(buf, tp + 4);
                    if (tt === "tfdt") {
                      const ver = buf[tp + 8];
                      if (ver === 0) w32(buf, tp + 12, u32(buf, tp + 12) + delta);
                      else w32(buf, tp + 16, u32(buf, tp + 16) + delta);
                    }
                    tp += ts;
                  }
                }
                p += bs;
              }
            }
          }
          if (!sz) break;
          pos += sz;
        }
        const res = await remuxFragmentedMp4(new Blob([buf], { type: "video/mp4" }));
        assert.strictEqual(res.remuxed, false);
        assert.strictEqual(res.reason, "tfdt-discontinuity");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await test("bails out safely when source fragmented MP4 contains an edit list (edts)", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-edts-"));
      try {
        const fmp4Path = path.join(tmp, "edts.mp4");
        execFileSync("ffmpeg", [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=2",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
          "-c:v", "libx264", "-profile:v", "high", "-bf", "2", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "128k",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof+delay_moov",
          "-frag_duration", "1000000",
          fmp4Path,
        ]);
        const res = await remuxFragmentedMp4(new Blob([fs.readFileSync(fmp4Path)], { type: "video/mp4" }));
        assert.strictEqual(res.remuxed, false);
        assert.strictEqual(res.reason, "source-edts");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
    await test("bails out safely on truncated trailing top-level box (no silent footage drop)", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-trunc-"));
      try {
        const fmp4Path = path.join(tmp, "frag.mp4");
        execFileSync("ffmpeg", [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=2",
          "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-video_track_timescale", "600",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          "-frag_duration", "1000000",
          fmp4Path,
        ]);
        const full = fs.readFileSync(fmp4Path);
        const truncated = full.subarray(0, full.length - 50);
        const res = await remuxFragmentedMp4(new Blob([truncated], { type: "video/mp4" }));
        assert.strictEqual(res.remuxed, false);
        assert.strictEqual(res.reason, "truncated-box");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    await test("remuxes real H.264+AAC fragmented MP4 with 0xFFFFFFFF bug to faststart MP4", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-mp4-"));
      try {
        const fmp4Path = path.join(tmp, "frag.mp4");
        const badPath = path.join(tmp, "bad.mp4");
        const outPath = path.join(tmp, "fixed.mp4");
        execFileSync("ffmpeg", [
          "-y", "-v", "error",
          "-f", "lavfi", "-i", "testsrc2=size=320x480:rate=30:duration=3",
          "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
          "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-video_track_timescale", "600",
          "-c:a", "aac", "-b:a", "128k",
          "-movflags", "frag_keyframe+empty_moov+default_base_moof",
          "-frag_duration", "1000000",
          fmp4Path,
        ]);
        const raw = fs.readFileSync(fmp4Path);
        const bad = injectCorruptTrunDuration(raw);
        fs.writeFileSync(badPath, bad);

        const before = JSON.parse(execFileSync("ffprobe", [
          "-v", "error", "-show_format", "-show_streams", "-of", "json", badPath
        ], { encoding: "utf8" }));
        assert(parseFloat(before.format.duration) > 1000000, "corrupted fMP4 should report huge duration");

        const res = await remuxFragmentedMp4(new Blob([bad], { type: "video/mp4" }));
        assert.strictEqual(res.remuxed, true);
        assert.strictEqual(res.stats.fixedDurations, 1);
        assert(res.stats.durationSec >= 2.8 && res.stats.durationSec <= 3.3, `unexpected duration ${res.stats.durationSec}`);

        const fixedBytes = new Uint8Array(await res.blob.arrayBuffer());
        fs.writeFileSync(outPath, fixedBytes);

        // Verify faststart box order: ftyp -> moov -> mdat
        const ftypSz = u32(fixedBytes, 0);
        assert.strictEqual(fourcc(fixedBytes, 4), "ftyp");
        const moovSz = u32(fixedBytes, ftypSz);
        assert.strictEqual(fourcc(fixedBytes, ftypSz + 4), "moov");
        assert.strictEqual(fourcc(fixedBytes, ftypSz + moovSz + 4), "mdat");

        const after = JSON.parse(execFileSync("ffprobe", [
          "-v", "error", "-show_format", "-show_streams", "-of", "json", outPath
        ], { encoding: "utf8" }));
        assert.strictEqual(after.format.tags.major_brand, "isom");
        assert(!after.format.tags.compatible_brands.includes("hlsf"));
        const dur = parseFloat(after.format.duration);
        assert(dur >= 2.8 && dur <= 3.3, `ffprobe duration should be ~3s, got ${dur}`);
        assert.strictEqual(after.streams.length, 2);

        // Full frame-by-frame decode must exit cleanly with zero errors.
        execFileSync("ffmpeg", ["-v", "error", "-i", outPath, "-fps_mode", "vfr", "-f", "null", "-"]);

        // Passing the already-monolithic output again must be a no-op.
        const again = await remuxFragmentedMp4(new Blob([fixedBytes], { type: "video/mp4" }));
        assert.strictEqual(again.remuxed, false);
        assert.strictEqual(again.reason, "already-monolithic");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
