/* Streaming zero-copy fragmented-MP4 -> faststart standard MP4 remuxer
 * plus lightweight WebM duration patcher. Zero dependencies; works in
 * browsers (Blob/File) and Node.js (Blob/File or sliceable handle).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.Mp4Remux = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const UINT32_MAX = 0xffffffff;
  const INT32_MAX = 0x7fffffff;

  // ---------- binary helpers ----------
  function u32(b, o) {
    return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  }
  function i32(b, o) {
    return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
  }
  function u64(b, o) {
    return u32(b, o) * 4294967296 + u32(b, o + 4);
  }
  function w32(b, o, v) {
    v = v >>> 0;
    b[o] = (v >>> 24) & 0xff;
    b[o + 1] = (v >>> 16) & 0xff;
    b[o + 2] = (v >>> 8) & 0xff;
    b[o + 3] = v & 0xff;
  }
  function wi32(b, o, v) {
    b[o] = (v >>> 24) & 0xff;
    b[o + 1] = (v >>> 16) & 0xff;
    b[o + 2] = (v >>> 8) & 0xff;
    b[o + 3] = v & 0xff;
  }
  function w64(b, o, v) {
    const hi = Math.floor(v / 4294967296);
    const lo = v - hi * 4294967296;
    w32(b, o, hi);
    w32(b, o + 4, lo);
  }
  function w64Signed(b, o, v) {
    if (v >= 0) return w64(b, o, v);
    const big = BigInt.asUintN(64, BigInt(Math.trunc(v)));
    w32(b, o, Number((big >> 32n) & 0xffffffffn));
    w32(b, o + 4, Number(big & 0xffffffffn));
  }
  function fourcc(b, o) {
    return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  }
  function wFourcc(b, o, s) {
    b[o] = s.charCodeAt(0);
    b[o + 1] = s.charCodeAt(1);
    b[o + 2] = s.charCodeAt(2);
    b[o + 3] = s.charCodeAt(3);
  }
  function concatBytes(parts) {
    let total = 0;
    for (let i = 0; i < parts.length; i++) total += parts[i].length;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < parts.length; i++) {
      out.set(parts[i], off);
      off += parts[i].length;
    }
    return out;
  }
  function makeBox(type, payload) {
    const size = 8 + payload.length;
    const out = new Uint8Array(size);
    w32(out, 0, size);
    wFourcc(out, 4, type);
    out.set(payload, 8);
    return out;
  }
  function makeContainer(type, children) {
    return makeBox(type, concatBytes(children));
  }
  function makeFullBox(type, version, flags, payload) {
    const size = 12 + payload.length;
    const out = new Uint8Array(size);
    w32(out, 0, size);
    wFourcc(out, 4, type);
    out[8] = version & 0xff;
    out[9] = (flags >>> 16) & 0xff;
    out[10] = (flags >>> 8) & 0xff;
    out[11] = flags & 0xff;
    out.set(payload, 12);
    return out;
  }

  function iterBoxes(buf, start, end) {
    const list = [];
    let p = start;
    while (p + 8 <= end) {
      let size = u32(buf, p);
      const type = fourcc(buf, p + 4);
      let hdr = 8;
      if (size === 1) {
        if (p + 16 > end) break;
        size = u64(buf, p + 8);
        hdr = 16;
      } else if (size === 0) {
        size = end - p;
      }
      if (size < hdr || p + size > end) break;
      list.push({ type, start: p, payloadStart: p + hdr, end: p + size, size, hdr });
      p += size;
    }
    return list;
  }
  function findBox(buf, start, end, type) {
    const boxes = iterBoxes(buf, start, end);
    for (let i = 0; i < boxes.length; i++) if (boxes[i].type === type) return boxes[i];
    return null;
  }

  async function readSlice(blob, start, end) {
    const ab = await blob.slice(start, end).arrayBuffer();
    return new Uint8Array(ab);
  }

  // ---------- parse moov ----------
  function parseMoov(moovBytes) {
    const top = iterBoxes(moovBytes, 8, moovBytes.length);
    let movieTimescale = 600;
    let mvhdBox = null;
    const tracks = new Map();
    const trexMap = new Map();

    for (const b of top) {
      if (b.type === "mvhd") {
        mvhdBox = moovBytes.slice(b.start, b.end);
        const ver = moovBytes[b.payloadStart];
        movieTimescale = ver === 1 ? u32(moovBytes, b.payloadStart + 20) : u32(moovBytes, b.payloadStart + 12);
        if (!movieTimescale) movieTimescale = 600;
      } else if (b.type === "mvex") {
        for (const mb of iterBoxes(moovBytes, b.payloadStart, b.end)) {
          if (mb.type === "trex" && mb.end - mb.payloadStart >= 24) {
            const p = mb.payloadStart;
            trexMap.set(u32(moovBytes, p + 4), {
              defaultSampleDescriptionIndex: u32(moovBytes, p + 8),
              defaultSampleDuration: u32(moovBytes, p + 12),
              defaultSampleSize: u32(moovBytes, p + 16),
              defaultSampleFlags: u32(moovBytes, p + 20),
            });
          }
        }
      } else if (b.type === "trak") {
        const t = parseTrak(moovBytes, b.payloadStart, b.end);
        if (t && t.id) tracks.set(t.id, t);
      }
    }

    for (const [id, t] of tracks) {
      t.trex = trexMap.get(id) || {
        defaultSampleDescriptionIndex: 1,
        defaultSampleDuration: 0,
        defaultSampleSize: 0,
        defaultSampleFlags: 0,
      };
    }
    return { movieTimescale, mvhdBox, tracks };
  }

  function parseTrak(buf, start, end) {
    const tkhd = findBox(buf, start, end, "tkhd");
    const mdia = findBox(buf, start, end, "mdia");
    if (!tkhd || !mdia) return null;

    const tkVer = buf[tkhd.payloadStart];
    const id = tkVer === 1 ? u32(buf, tkhd.payloadStart + 20) : u32(buf, tkhd.payloadStart + 12);

    const mdhd = findBox(buf, mdia.payloadStart, mdia.end, "mdhd");
    const hdlr = findBox(buf, mdia.payloadStart, mdia.end, "hdlr");
    const minf = findBox(buf, mdia.payloadStart, mdia.end, "minf");
    if (!mdhd || !hdlr || !minf) return null;

    const mdVer = buf[mdhd.payloadStart];
    const timescale = mdVer === 1 ? u32(buf, mdhd.payloadStart + 20) : u32(buf, mdhd.payloadStart + 12);
    const handler = fourcc(buf, hdlr.payloadStart + 8);

    const stbl = findBox(buf, minf.payloadStart, minf.end, "stbl");
    if (!stbl) return null;
    const stsd = findBox(buf, stbl.payloadStart, stbl.end, "stsd");
    if (!stsd) return null;

    const stsz = findBox(buf, stbl.payloadStart, stbl.end, "stsz");
    let existingSamples = 0;
    if (stsz && stsz.end - stsz.payloadStart >= 12) {
      existingSamples = u32(buf, stsz.payloadStart + 8);
    }
    const stts = findBox(buf, stbl.payloadStart, stbl.end, "stts");
    let existingSttsEntries = 0;
    if (stts && stts.end - stts.payloadStart >= 8) {
      existingSttsEntries = u32(buf, stts.payloadStart + 4);
    }
    const edts = findBox(buf, start, end, "edts");
    const sourceEdtsBytes = edts ? buf.slice(edts.start, edts.end) : null;

    const minfKeep = [];
    for (const mb of iterBoxes(buf, minf.payloadStart, minf.end)) {
      if (mb.type !== "stbl") minfKeep.push(buf.slice(mb.start, mb.end));
    }

    // Detect primary codec fourcc inside stsd (for ftyp brand choice).
    let codecFourcc = "";
    if (stsd.end - stsd.payloadStart >= 16) {
      codecFourcc = fourcc(buf, stsd.payloadStart + 12);
    }

    return {
      id,
      handler, // 'vide' | 'soun' | ...
      codecFourcc,
      timescale: timescale || 600,
      existingSamples: Math.max(existingSamples, existingSttsEntries),
      sourceEdtsBytes,
      tkhdBytes: buf.slice(tkhd.start, tkhd.end),
      mdhdBytes: buf.slice(mdhd.start, mdhd.end),
      hdlrBytes: buf.slice(hdlr.start, hdlr.end),
      minfKeep,
      stsdBytes: buf.slice(stsd.start, stsd.end),
      fragments: [], // { tfdt, hasTfdt, runs: [{ origOffset, sdi, count, durs, sizes, flags, ctos, ctoSigned }] }
    };
  }

  // ---------- parse moof ----------
  function parseMoof(moofBytes, moofOffset, moovInfo) {
    const boxes = iterBoxes(moofBytes, 8, moofBytes.length);
    let implicitDataCursor = moofOffset;
    const parsedTrafRuns = [];

    for (const b of boxes) {
      if (b.type !== "traf") continue;
      const children = iterBoxes(moofBytes, b.payloadStart, b.end);
      const tfhd = children.find(c => c.type === "tfhd");
      if (!tfhd) continue;

      const p = tfhd.payloadStart;
      const tfhdFlags = (moofBytes[p + 1] << 16) | (moofBytes[p + 2] << 8) | moofBytes[p + 3];
      const trackId = u32(moofBytes, p + 4);
      const track = moovInfo.tracks.get(trackId);
      if (!track) continue;

      let off = p + 8;
      let baseDataOffset = null;
      if (tfhdFlags & 0x000001) { baseDataOffset = u64(moofBytes, off); off += 8; }
      let sdi = track.trex.defaultSampleDescriptionIndex || 1;
      if (tfhdFlags & 0x000002) { sdi = u32(moofBytes, off) || 1; off += 4; }
      let defDur = track.trex.defaultSampleDuration;
      if (tfhdFlags & 0x000008) { defDur = u32(moofBytes, off); off += 4; }
      let defSize = track.trex.defaultSampleSize;
      if (tfhdFlags & 0x000010) { defSize = u32(moofBytes, off); off += 4; }
      let defFlags = track.trex.defaultSampleFlags;
      if (tfhdFlags & 0x000020) { defFlags = u32(moofBytes, off); off += 4; }

      const defaultBaseIsMoof = (tfhdFlags & 0x020000) !== 0;
      const runBase = baseDataOffset !== null ? baseDataOffset : (defaultBaseIsMoof ? moofOffset : implicitDataCursor);

      let tfdtVal = 0;
      let hasTfdt = false;
      const tfdt = children.find(c => c.type === "tfdt");
      if (tfdt) {
        const ver = moofBytes[tfdt.payloadStart];
        tfdtVal = ver === 1 ? u64(moofBytes, tfdt.payloadStart + 4) : u32(moofBytes, tfdt.payloadStart + 4);
        hasTfdt = true;
      }

      const runs = [];
      let localCursor = runBase;
      for (const c of children) {
        if (c.type !== "trun") continue;
        const tp = c.payloadStart;
        if (tp + 8 > c.end) throw new Error("Truncated trun header");
        const ver = moofBytes[tp];
        const tFlags = (moofBytes[tp + 1] << 16) | (moofBytes[tp + 2] << 8) | moofBytes[tp + 3];
        const count = u32(moofBytes, tp + 4);
        let to = tp + 8;
        let dataOffset = null;
        if (tFlags & 0x000001) { dataOffset = i32(moofBytes, to); to += 4; }
        let firstFlags = null;
        if (tFlags & 0x000004) { firstFlags = u32(moofBytes, to); to += 4; }

        const hasDur = (tFlags & 0x000100) !== 0;
        const hasSize = (tFlags & 0x000200) !== 0;
        const hasSFlags = (tFlags & 0x000400) !== 0;
        const hasCto = (tFlags & 0x000800) !== 0;
        const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasSFlags ? 4 : 0) + (hasCto ? 4 : 0);
        if (to > c.end || (stride > 0 && count > Math.floor((c.end - to) / stride)) || count > 2000000) {
          throw new Error(`Invalid trun sample count ${count} for remaining ${c.end - to} bytes`);
        }

        const durs = new Uint32Array(count);
        const sizes = new Uint32Array(count);
        const sflags = new Uint32Array(count);
        const ctoSigned = ver !== 0;
        const ctos = hasCto ? (ctoSigned ? new Int32Array(count) : new Uint32Array(count)) : null;
        let runBytes = 0;

        for (let i = 0; i < count; i++) {
          const d = hasDur ? u32(moofBytes, to) : defDur;
          if (hasDur) to += 4;
          const sz = hasSize ? u32(moofBytes, to) : defSize;
          if (hasSize) to += 4;
          let fl = defFlags;
          if (hasSFlags) { fl = u32(moofBytes, to); to += 4; }
          else if (i === 0 && firstFlags !== null) { fl = firstFlags; }
          if (hasCto) {
            ctos[i] = ctoSigned ? i32(moofBytes, to) : u32(moofBytes, to);
            to += 4;
          }
          durs[i] = d;
          sizes[i] = sz;
          sflags[i] = fl;
          runBytes += sz;
        }

        const origOffset = dataOffset !== null ? runBase + dataOffset : localCursor;
        localCursor = origOffset + runBytes;
        if (count > 0) {
          runs.push({ origOffset, runBytes, sdi, count, durs, sizes, flags: sflags, ctos, ctoSigned });
        }
      }
      implicitDataCursor = localCursor;
      if (runs.length) {
        const frag = { tfdt: tfdtVal, hasTfdt, runs };
        track.fragments.push(frag);
        parsedTrafRuns.push({ trackId, frag });
      }
    }
    return parsedTrafRuns;
  }

  // ---------- duration sanitization ----------
  function isCorruptDuration(d, timescale) {
    // WebKit writes -1 as uint32 (0xFFFFFFFF) when next_tfdt - pts = -1,
    // or 0 for unset samples. Also guard against any sign-wrapped uint32
    // (>= 0x80000000) or absurd > 60s single-sample duration.
    if (d === 0 || d >= 0x80000000) return true;
    const maxSane = Math.max(timescale * 60, 60000);
    return d > maxSane;
  }

  function medianValidDuration(track) {
    const sample = [];
    for (let f = 0; f < track.fragments.length && sample.length < 512; f++) {
      const runs = track.fragments[f].runs;
      for (let r = 0; r < runs.length && sample.length < 512; r++) {
        const durs = runs[r].durs;
        for (let i = 0; i < durs.length && sample.length < 512; i++) {
          const d = durs[i];
          if (!isCorruptDuration(d, track.timescale) && d > 1) sample.push(d);
        }
      }
    }
    if (!sample.length) {
      return track.handler === "soun" ? 1024 : Math.max(1, Math.round(track.timescale / 30));
    }
    sample.sort((a, b) => a - b);
    return sample[sample.length >> 1];
  }

  function sanitizeTrackDurations(track) {
    const frags = track.fragments;
    const fallbackDur = medianValidDuration(track);
    let fixedCount = 0;
    let totalDuration = 0;
    let totalSamples = 0;
    const firstTfdt = frags.length && frags[0].hasTfdt ? frags[0].tfdt : 0;
    // Allow at most 40ms cumulative tfdt drift (or 4 ticks) before bailing out to preserve exact source timeline.
    const maxCumulativeDrift = Math.max(Math.round(track.timescale * 0.04), 4);

    for (let f = 0; f < frags.length; f++) {
      const frag = frags[f];
      const nextFrag = f + 1 < frags.length ? frags[f + 1] : null;
      const flat = [];
      let validSum = 0;
      const badIdx = [];

      for (let r = 0; r < frag.runs.length; r++) {
        const durs = frag.runs[r].durs;
        for (let i = 0; i < durs.length; i++) {
          const idx = flat.length;
          const d = durs[i];
          flat.push({ r, i, d });
          if (isCorruptDuration(d, track.timescale)) {
            badIdx.push(idx);
          } else {
            validSum += d;
          }
        }
      }

      if (badIdx.length > 0) {
        fixedCount += badIdx.length;
        const hasAnchor = frag.hasTfdt && nextFrag && nextFrag.hasTfdt && nextFrag.tfdt > frag.tfdt;
        const expected = hasAnchor ? (nextFrag.tfdt - frag.tfdt) : 0;

        if (hasAnchor && expected > validSum) {
          // Distribute the exact remaining gap across corrupt samples.
          const gap = expected - validSum;
          const base = Math.max(1, Math.floor(gap / badIdx.length));
          let rem = gap - base * badIdx.length;
          for (let k = 0; k < badIdx.length; k++) {
            const add = rem > 0 ? 1 : 0;
            if (rem > 0) rem--;
            const item = flat[badIdx[k]];
            const v = base + add;
            frag.runs[item.r].durs[item.i] = v;
            item.d = v;
          }
        } else if (hasAnchor && expected > 0 && validSum >= expected) {
          // Real WebKit case (e.g. moof #38): valid samples sum to expected+1 while
          // trailing corrupt sample has 0xFFFFFFFF (-1). Give each corrupt sample
          // a positive duration (1 tick) and trim excess from the longest valid
          // sample(s) in this fragment so cumulative DTS stays locked to next_tfdt.
          for (let k = 0; k < badIdx.length; k++) {
            const item = flat[badIdx[k]];
            frag.runs[item.r].durs[item.i] = 1;
            item.d = 1;
          }
          let excess = validSum + badIdx.length - expected;
          const validOrder = flat
            .filter((_, idx) => !badIdx.includes(idx) && flat[idx].d > 2)
            .sort((a, b) => b.d - a.d);
          for (let k = 0; k < validOrder.length && excess > 0; k++) {
            const item = validOrder[k];
            const canTrim = Math.min(excess, Math.max(0, item.d - 2));
            if (canTrim > 0) {
              item.d -= canTrim;
              frag.runs[item.r].durs[item.i] = item.d;
              excess -= canTrim;
            }
          }
        } else {
          // Final fragment (no next tfdt) or non-monotonic tfdt: use neighbor median.
          for (let k = 0; k < badIdx.length; k++) {
            const item = flat[badIdx[k]];
            frag.runs[item.r].durs[item.i] = fallbackDur;
            item.d = fallbackDur;
          }
        }
      }

      let fragSum = 0;
      for (let k = 0; k < flat.length; k++) {
        fragSum += frag.runs[flat[k].r].durs[flat[k].i];
      }
      totalDuration += fragSum;
      totalSamples += flat.length;

      // Guard against both per-fragment jumps AND cumulative tfdt drift (>40ms total).
      if (frag.hasTfdt && nextFrag && nextFrag.hasTfdt) {
        const expectedDelta = nextFrag.tfdt - frag.tfdt;
        const expectedCumulative = nextFrag.tfdt - firstTfdt;
        if (expectedDelta < 0 || Math.abs(expectedCumulative - totalDuration) > maxCumulativeDrift) {
          track.hasDiscontinuity = true;
        }
      }
    }

    track.fixedDurations = fixedCount;
    track.totalDuration = totalDuration;
    track.totalSamples = totalSamples;
    track.firstTfdt = firstTfdt;
  }

  // ---------- rebuild boxes ----------
  function patchMvhd(srcBytes, movieTimescale, duration, nextTrackId) {
    // Emit version 0 if duration fits in uint32, otherwise version 1.
    const srcVer = srcBytes ? srcBytes[8] : 0;
    const useV1 = duration > UINT32_MAX;
    const now = Math.floor(Date.now() / 1000) + 2082844800; // MP4 epoch 1904
    let create = now, mod = now;
    if (srcBytes && srcBytes.length >= 28) {
      if (srcVer === 1 && srcBytes.length >= 36) {
        create = u64(srcBytes, 12);
        mod = u64(srcBytes, 20);
      } else {
        create = u32(srcBytes, 12);
        mod = u32(srcBytes, 16);
      }
    }
    const payload = new Uint8Array(useV1 ? 108 : 96);
    let o = 0;
    if (useV1) {
      w64(payload, o, create); o += 8;
      w64(payload, o, mod); o += 8;
      w32(payload, o, movieTimescale); o += 4;
      w64(payload, o, duration); o += 8;
    } else {
      w32(payload, o, create); o += 4;
      w32(payload, o, mod); o += 4;
      w32(payload, o, movieTimescale); o += 4;
      w32(payload, o, duration); o += 4;
    }
    // rate (1.0 = 0x00010000), volume (1.0 = 0x0100), reserved (10 bytes)
    w32(payload, o, 0x00010000); o += 4;
    payload[o] = 0x01; payload[o + 1] = 0x00; o += 12;
    // unity matrix (36 bytes)
    w32(payload, o, 0x00010000);
    w32(payload, o + 16, 0x00010000);
    w32(payload, o + 32, 0x40000000);
    o += 36;
    // pre_defined (24 bytes)
    o += 24;
    w32(payload, o, nextTrackId);
    return makeFullBox("mvhd", useV1 ? 1 : 0, 0, payload);
  }

  function patchTkhd(srcBytes, movieDuration) {
    // Preserve exact flags, track_id, layer, alt_group, volume, rotation matrix, width, height.
    const ver = srcBytes[8];
    const flags = (srcBytes[9] << 16) | (srcBytes[10] << 8) | srcBytes[11];
    const useV1 = movieDuration > UINT32_MAX || ver === 1;
    if (ver === 0 && !useV1) {
      const copy = srcBytes.slice();
      w32(copy, 28, movieDuration); // 8 hdr + 4 ver/flags + 4 c + 4 m + 4 tid + 4 res = 28
      return copy;
    }
    if (ver === 1 && useV1) {
      const copy = srcBytes.slice();
      w64(copy, 36, movieDuration); // 8 + 4 + 8 + 8 + 4 + 4 = 36
      return copy;
    }
    // Upgrade v0 -> v1 keeping trailing 60 bytes verbatim (reserved..height)
    const c = u32(srcBytes, 12);
    const m = u32(srcBytes, 16);
    const tid = u32(srcBytes, 20);
    const tail = srcBytes.slice(32); // 60 bytes
    const payload = new Uint8Array(32 + tail.length);
    w64(payload, 0, c);
    w64(payload, 8, m);
    w32(payload, 16, tid);
    w32(payload, 20, 0);
    w64(payload, 24, movieDuration);
    payload.set(tail, 32);
    return makeFullBox("tkhd", 1, flags, payload);
  }

  function patchMdhd(srcBytes, trackTimescale, trackDuration) {
    const ver = srcBytes[8];
    const flags = (srcBytes[9] << 16) | (srcBytes[10] << 8) | srcBytes[11];
    const useV1 = trackDuration > UINT32_MAX || ver === 1;
    if (ver === 0 && !useV1) {
      const copy = srcBytes.slice();
      w32(copy, 20, trackTimescale);
      w32(copy, 24, trackDuration);
      return copy;
    }
    if (ver === 1 && useV1) {
      const copy = srcBytes.slice();
      w32(copy, 28, trackTimescale);
      w64(copy, 32, trackDuration);
      return copy;
    }
    const c = u32(srcBytes, 12);
    const m = u32(srcBytes, 16);
    const tail = srcBytes.slice(28); // language + pre_defined (4 bytes)
    const payload = new Uint8Array(28 + tail.length);
    w64(payload, 0, c);
    w64(payload, 8, m);
    w32(payload, 16, trackTimescale);
    w64(payload, 20, trackDuration);
    payload.set(tail, 28);
    return makeFullBox("mdhd", 1, flags, payload);
  }

  function buildEdts(firstTfdt, trackTimescale, trackDuration, movieTimescale) {
    if (!firstTfdt || firstTfdt <= 0) return null;
    const delayMovie = Math.round((firstTfdt * movieTimescale) / trackTimescale);
    const durMovie = Math.round((trackDuration * movieTimescale) / trackTimescale);
    if (delayMovie <= 0 || durMovie <= 0) return null;
    const useV1 = delayMovie > UINT32_MAX || durMovie > UINT32_MAX;
    const entrySize = useV1 ? 20 : 12;
    const payload = new Uint8Array(4 + entrySize * 2);
    w32(payload, 0, 2);
    let o = 4;
    if (useV1) {
      // Entry 1: empty edit (media_time = -1)
      w64(payload, o, delayMovie); o += 8;
      w64Signed(payload, o, -1); o += 8;
      w32(payload, o, 0x00010000); o += 4;
      // Entry 2: media from t=0
      w64(payload, o, durMovie); o += 8;
      w64Signed(payload, o, 0); o += 8;
      w32(payload, o, 0x00010000);
    } else {
      w32(payload, o, delayMovie); o += 4;
      wi32(payload, o, -1); o += 4;
      w32(payload, o, 0x00010000); o += 4;
      w32(payload, o, durMovie); o += 4;
      wi32(payload, o, 0); o += 4;
      w32(payload, o, 0x00010000);
    }
    return makeContainer("edts", [makeFullBox("elst", useV1 ? 1 : 0, 0, payload)]);
  }

  function buildStts(track) {
    const entries = []; // [count, delta]
    for (let f = 0; f < track.fragments.length; f++) {
      const runs = track.fragments[f].runs;
      for (let r = 0; r < runs.length; r++) {
        const durs = runs[r].durs;
        for (let i = 0; i < durs.length; i++) {
          const d = durs[i];
          if (entries.length && entries[entries.length - 1][1] === d) {
            entries[entries.length - 1][0]++;
          } else {
            entries.push([1, d]);
          }
        }
      }
    }
    const payload = new Uint8Array(4 + entries.length * 8);
    w32(payload, 0, entries.length);
    for (let i = 0; i < entries.length; i++) {
      w32(payload, 4 + i * 8, entries[i][0]);
      w32(payload, 8 + i * 8, entries[i][1]);
    }
    return makeFullBox("stts", 0, 0, payload);
  }

  function buildCtts(track) {
    let anyNonZero = false;
    let anyNegative = false;
    let anyLargeUnsigned = false;
    const entries = [];
    for (let f = 0; f < track.fragments.length; f++) {
      const runs = track.fragments[f].runs;
      for (let r = 0; r < runs.length; r++) {
        const run = runs[r];
        for (let i = 0; i < run.count; i++) {
          const c = run.ctos ? run.ctos[i] : 0;
          if (c !== 0) anyNonZero = true;
          if (c < 0) anyNegative = true;
          if (c > INT32_MAX) anyLargeUnsigned = true;
          if (entries.length && entries[entries.length - 1][1] === c) {
            entries[entries.length - 1][0]++;
          } else {
            entries.push([1, c]);
          }
        }
      }
    }
    if (!anyNonZero) return null;
    if (anyNegative && anyLargeUnsigned) throw new Error("Mixed signed and >2^31 unsigned ctts offsets");
    const payload = new Uint8Array(4 + entries.length * 8);
    w32(payload, 0, entries.length);
    for (let i = 0; i < entries.length; i++) {
      w32(payload, 4 + i * 8, entries[i][0]);
      if (anyNegative) wi32(payload, 8 + i * 8, entries[i][1]);
      else w32(payload, 8 + i * 8, entries[i][1]);
    }
    return makeFullBox("ctts", anyNegative ? 1 : 0, 0, payload);
  }

  function buildStss(track) {
    if (track.handler !== "vide") return { box: null, valid: true };
    const syncSamples = [];
    let sampleNo = 0;
    for (let f = 0; f < track.fragments.length; f++) {
      const runs = track.fragments[f].runs;
      for (let r = 0; r < runs.length; r++) {
        const fls = runs[r].flags;
        for (let i = 0; i < fls.length; i++) {
          sampleNo++;
          const fl = fls[i];
          const nonSync = (fl & 0x00010000) !== 0;
          const dependsOn = (fl >>> 24) & 3; // 1 = depends on others, 2 = independent
          if (!nonSync && dependsOn !== 1) syncSamples.push(sampleNo);
        }
      }
    }
    if (sampleNo > 1 && syncSamples.length === 0) {
      // Do not omit stss when zero keyframes were identified (spec default would mark every P-frame as sync).
      return { box: null, valid: false };
    }
    // If every frame is genuinely sync (intra-only), omit stss per spec.
    if (!syncSamples.length || syncSamples.length === sampleNo) return { box: null, valid: true };
    const payload = new Uint8Array(4 + syncSamples.length * 4);
    w32(payload, 0, syncSamples.length);
    for (let i = 0; i < syncSamples.length; i++) w32(payload, 4 + i * 4, syncSamples[i]);
    return { box: makeFullBox("stss", 0, 0, payload), valid: true };
  }

  function buildStsz(track) {
    const payload = new Uint8Array(8 + track.totalSamples * 4);
    w32(payload, 0, 0); // variable sample size
    w32(payload, 4, track.totalSamples);
    let idx = 0;
    for (let f = 0; f < track.fragments.length; f++) {
      const runs = track.fragments[f].runs;
      for (let r = 0; r < runs.length; r++) {
        const sizes = runs[r].sizes;
        for (let i = 0; i < sizes.length; i++) {
          w32(payload, 8 + idx * 4, sizes[i]);
          idx++;
        }
      }
    }
    return makeFullBox("stsz", 0, 0, payload);
  }

  function buildStscAndChunks(track, mdatSegments) {
    // Map each run's origOffset into its containing mdat segment -> relative offset inside output mdat payload.
    const chunks = []; // { relOffset, count }
    let segIdx = 0;
    for (let f = 0; f < track.fragments.length; f++) {
      const runs = track.fragments[f].runs;
      for (let r = 0; r < runs.length; r++) {
        const run = runs[r];
        // Advance segment cursor if needed (monotonic in valid fMP4, fallback scan otherwise).
        let seg = null;
        while (segIdx < mdatSegments.length && mdatSegments[segIdx].origEnd <= run.origOffset) segIdx++;
        if (segIdx < mdatSegments.length &&
            run.origOffset >= mdatSegments[segIdx].origStart &&
            run.origOffset + run.runBytes <= mdatSegments[segIdx].origEnd) {
          seg = mdatSegments[segIdx];
        } else {
          for (let s = 0; s < mdatSegments.length; s++) {
            const cand = mdatSegments[s];
            if (run.origOffset >= cand.origStart && run.origOffset + run.runBytes <= cand.origEnd) {
              seg = cand;
              segIdx = s;
              break;
            }
          }
        }
        if (!seg) {
          throw new Error(`Sample run at offset ${run.origOffset} (${run.runBytes} bytes) falls outside mdat bounds`);
        }
        const relOffset = seg.outRelStart + (run.origOffset - seg.origStart);
        // Merge with previous chunk if byte-contiguous in output mdat and same sample_description_index!
        if (chunks.length) {
          const prev = chunks[chunks.length - 1];
          if (prev.relOffset + prev.byteLen === relOffset && prev.sdi === run.sdi) {
            prev.count += run.count;
            prev.byteLen += run.runBytes;
            continue;
          }
        }
        chunks.push({ relOffset, count: run.count, byteLen: run.runBytes, sdi: run.sdi || 1 });
      }
    }

    // Run-length compress stsc entries: [firstChunk (1-based), samplesPerChunk, sdi]
    const stscEntries = [];
    for (let i = 0; i < chunks.length; i++) {
      const spc = chunks[i].count;
      const sdi = chunks[i].sdi;
      const prev = stscEntries.length ? stscEntries[stscEntries.length - 1] : null;
      if (!prev || prev[1] !== spc || prev[2] !== sdi) {
        stscEntries.push([i + 1, spc, sdi]);
      }
    }
    const stscPayload = new Uint8Array(4 + stscEntries.length * 12);
    w32(stscPayload, 0, stscEntries.length);
    for (let i = 0; i < stscEntries.length; i++) {
      w32(stscPayload, 4 + i * 12, stscEntries[i][0]);
      w32(stscPayload, 8 + i * 12, stscEntries[i][1]);
      w32(stscPayload, 12 + i * 12, stscEntries[i][2]);
    }
    return { stsc: makeFullBox("stsc", 0, 0, stscPayload), chunks };
  }

  function buildChunkOffsetBox(chunks, mdatDataStart, useCo64) {
    if (useCo64) {
      const payload = new Uint8Array(4 + chunks.length * 8);
      w32(payload, 0, chunks.length);
      for (let i = 0; i < chunks.length; i++) {
        w64(payload, 4 + i * 8, mdatDataStart + chunks[i].relOffset);
      }
      return makeFullBox("co64", 0, 0, payload);
    }
    const payload = new Uint8Array(4 + chunks.length * 4);
    w32(payload, 0, chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      w32(payload, 4 + i * 4, mdatDataStart + chunks[i].relOffset);
    }
    return makeFullBox("stco", 0, 0, payload);
  }

  function buildFtyp(tracks) {
    let videoBrand = "avc1";
    for (const t of tracks.values()) {
      if (t.handler === "vide" && (t.codecFourcc === "hvc1" || t.codecFourcc === "hev1")) {
        videoBrand = "hvc1";
      }
    }
    const brands = ["isom", "iso2", videoBrand, "mp41"];
    const payload = new Uint8Array(8 + brands.length * 4);
    wFourcc(payload, 0, "isom");
    w32(payload, 4, 512);
    for (let i = 0; i < brands.length; i++) wFourcc(payload, 8 + i * 4, brands[i]);
    return makeBox("ftyp", payload);
  }

  // ---------- main MP4 remux entry ----------
  async function remuxFragmentedMp4(blob) {
    if (!blob || !blob.size || blob.size < 32) {
      return { blob, remuxed: false, reason: "too-small" };
    }

    const totalSize = blob.size;
    let pos = 0;
    let moovInfo = null;
    let moofCount = 0;
    const mdatSegments = []; // { origStart, origEnd, outRelStart }
    let totalMdatPayload = 0;
    let hasFtyp = false;

    try {
      while (pos < totalSize) {
        if (pos + 8 > totalSize) {
          return { blob, remuxed: false, reason: "truncated-box" };
        }
        const hdrLen = Math.min(16, totalSize - pos);
        const hdr = await readSlice(blob, pos, pos + hdrLen);
        let boxSize = u32(hdr, 0);
        const type = fourcc(hdr, 4);
        let headerSize = 8;
        if (boxSize === 1) {
          if (hdrLen < 16) return { blob, remuxed: false, reason: "truncated-box" };
          boxSize = u64(hdr, 8);
          headerSize = 16;
        } else if (boxSize === 0) {
          boxSize = totalSize - pos;
        }
        if (boxSize < headerSize || pos + boxSize > totalSize) {
          return { blob, remuxed: false, reason: "truncated-box" };
        }

        if (type === "ftyp") {
          hasFtyp = true;
        } else if (type === "moov" && !moovInfo) {
          const moovBytes = await readSlice(blob, pos, pos + boxSize);
          moovInfo = parseMoov(moovBytes);
        } else if (type === "moof") {
          if (!moovInfo) {
            return { blob, remuxed: false, reason: "moof-before-moov" };
          }
          moofCount++;
          const moofBytes = await readSlice(blob, pos, pos + boxSize);
          parseMoof(moofBytes, pos, moovInfo);
        } else if (type === "mdat") {
          const pStart = pos + headerSize;
          const pEnd = pos + boxSize;
          if (pEnd > pStart) {
            mdatSegments.push({ origStart: pStart, origEnd: pEnd, outRelStart: totalMdatPayload });
            totalMdatPayload += (pEnd - pStart);
          }
        }
        pos += boxSize;
      }

      if (!hasFtyp || !moovInfo) {
        return { blob, remuxed: false, reason: "not-mp4" };
      }
      if (moofCount === 0) {
        // Already non-fragmented MP4.
        return { blob, remuxed: false, reason: "already-monolithic" };
      }

      // Guard P0: Never silently drop opening footage in hybrid MP4s where moov already contains samples.
      for (const track of moovInfo.tracks.values()) {
        if (track.existingSamples > 0) {
          return { blob, remuxed: false, reason: "hybrid-moov-samples" };
        }
      }

      // Sanitize durations across every active track.
      const activeTracks = [];
      let totalFixedDurations = 0;
      let maxMovieDuration = 0;
      let maxTrackId = 0;
      let videoStartPtsSec = 0;
      const movieTs = moovInfo.movieTimescale || 600;

      for (const track of moovInfo.tracks.values()) {
        if (track.id > maxTrackId) maxTrackId = track.id;
        if (!track.fragments.length) continue;
        sanitizeTrackDurations(track);
        if (!track.totalSamples) continue;
        if (track.hasDiscontinuity) {
          return { blob, remuxed: false, reason: "tfdt-discontinuity" };
        }
        activeTracks.push(track);
      }

      if (!activeTracks.length || !mdatSegments.length) {
        return { blob, remuxed: false, reason: "no-samples" };
      }

      // Normalize shared initial timestamp origin across tracks so common base offsets
      // don't add leading silence/black, while preserving exact relative A/V start offsets.
      let minOriginSec = Infinity;
      for (const t of activeTracks) {
        const s = t.firstTfdt / t.timescale;
        if (s < minOriginSec) minOriginSec = s;
      }
      if (!isFinite(minOriginSec) || minOriginSec < 0) minOriginSec = 0;

      for (const track of activeTracks) {
        if (track.sourceEdtsBytes) {
          // Fragmented MP4 edit lists often use segment_duration=0 ("entire track") or shifted media_time;
          // copying them into a monolithic MP4 can yield 0.0s playback in AVFoundation, so preserve original.
          return { blob, remuxed: false, reason: "source-edts" };
        }
        const relStartTicks = Math.max(0, Math.round(track.firstTfdt - minOriginSec * track.timescale));
        track.relStartTicks = relStartTicks;
        totalFixedDurations += track.fixedDurations;
        const delayMovie = relStartTicks > 0 ? Math.round((relStartTicks * movieTs) / track.timescale) : 0;
        const durMovie = Math.round((track.totalDuration * movieTs) / track.timescale);
        track.movieDuration = delayMovie + durMovie;
        if (track.movieDuration > maxMovieDuration) maxMovieDuration = track.movieDuration;
        if (track.handler === "vide") videoStartPtsSec = relStartTicks / track.timescale;
      }

      if (maxMovieDuration <= 0) {
        return { blob, remuxed: false, reason: "no-samples" };
      }

      // Pre-build static per-track boxes (everything except stco/co64).
      const prepared = [];
      for (const track of activeTracks) {
        const stts = buildStts(track);
        const ctts = buildCtts(track);
        const stssRes = buildStss(track);
        if (!stssRes.valid) {
          return { blob, remuxed: false, reason: "no-sync-samples" };
        }
        const stsz = buildStsz(track);
        const { stsc, chunks } = buildStscAndChunks(track, mdatSegments);
        const tkhd = patchTkhd(track.tkhdBytes, track.movieDuration);
        const edts = buildEdts(track.relStartTicks, track.timescale, track.totalDuration, movieTs);
        const mdhd = patchMdhd(track.mdhdBytes, track.timescale, track.totalDuration);
        prepared.push({ track, tkhd, edts, mdhd, stts, ctts, stss: stssRes.box, stsc, stsz, chunks });
      }

      const ftyp = buildFtyp(moovInfo.tracks);
      const mvhd = patchMvhd(moovInfo.mvhdBox, movieTs, maxMovieDuration, maxTrackId + 1);
      const mdatNeed64 = (totalMdatPayload + 8) > UINT32_MAX;
      const mdatHdrLen = mdatNeed64 ? 16 : 8;

      function assembleMoov(mdatDataStart, useCo64) {
        const trakBoxes = prepared.map(p => {
          const stblParts = [p.track.stsdBytes, p.stts];
          if (p.ctts) stblParts.push(p.ctts);
          if (p.stss) stblParts.push(p.stss);
          stblParts.push(p.stsc, p.stsz, buildChunkOffsetBox(p.chunks, mdatDataStart, useCo64));
          const stbl = makeContainer("stbl", stblParts);
          const minf = makeContainer("minf", [...p.track.minfKeep, stbl]);
          const mdia = makeContainer("mdia", [p.mdhd, p.track.hdlrBytes, minf]);
          const trakParts = [p.tkhd];
          if (p.edts) trakParts.push(p.edts);
          trakParts.push(mdia);
          return makeContainer("trak", trakParts);
        });
        return makeContainer("moov", [mvhd, ...trakBoxes]);
      }

      // Pass 1: measure moov size with 32-bit stco, upgrade to co64 if any chunk offset > UINT32_MAX.
      let useCo64 = false;
      let probeMoov = assembleMoov(0, false);
      let mdatDataStart = ftyp.length + probeMoov.length + mdatHdrLen;
      if (mdatDataStart + totalMdatPayload > UINT32_MAX) {
        useCo64 = true;
        probeMoov = assembleMoov(0, true);
        mdatDataStart = ftyp.length + probeMoov.length + mdatHdrLen;
      }

      // Pass 2: emit final moov with exact chunk offsets into mdat.
      const finalMoov = assembleMoov(mdatDataStart, useCo64);
      if (finalMoov.length !== probeMoov.length) {
        throw new Error("moov size changed between passes");
      }

      const mdatHdr = new Uint8Array(mdatHdrLen);
      if (mdatNeed64) {
        w32(mdatHdr, 0, 1);
        wFourcc(mdatHdr, 4, "mdat");
        w64(mdatHdr, 8, 16 + totalMdatPayload);
      } else {
        w32(mdatHdr, 0, 8 + totalMdatPayload);
        wFourcc(mdatHdr, 4, "mdat");
      }

      // Zero-copy assembly: ftyp + faststart moov + mdat header + Blob.slice() references!
      const parts = [ftyp, finalMoov, mdatHdr];
      for (let i = 0; i < mdatSegments.length; i++) {
        parts.push(blob.slice(mdatSegments[i].origStart, mdatSegments[i].origEnd));
      }

      const outBlob = new Blob(parts, { type: "video/mp4" });
      const expectedSize = ftyp.length + finalMoov.length + mdatHdrLen + totalMdatPayload;
      if (outBlob.size !== expectedSize) {
        throw new Error(`Size mismatch: got ${outBlob.size}, expected ${expectedSize}`);
      }

      const stats = {
        moofCount,
        fixedDurations: totalFixedDurations,
        durationSec: +(maxMovieDuration / movieTs).toFixed(3),
        startPtsSec: +videoStartPtsSec.toFixed(4),
        useCo64,
        moovBytes: finalMoov.length,
        tracks: activeTracks.map(t => ({
          id: t.id,
          handler: t.handler,
          timescale: t.timescale,
          samples: t.totalSamples,
          durationSec: +(t.totalDuration / t.timescale).toFixed(3),
          fixedDurations: t.fixedDurations,
        })),
      };
      return { blob: outBlob, remuxed: true, stats };
    } catch (err) {
      return { blob, remuxed: false, reason: "error", error: String(err && err.message ? err.message : err) };
    }
  }

  // ---------- lightweight WebM duration patcher (non-MP4 fallback) ----------
  function readVint(buf, pos, keepMarker) {
    if (pos >= buf.length) return null;
    const first = buf[pos];
    if (first === 0) return null;
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && (first & mask) === 0) { mask >>= 1; len++; }
    if (len > 8 || pos + len > buf.length) return null;
    let val = keepMarker ? first : (first & (mask - 1));
    let allOnes = !keepMarker && val === mask - 1;
    for (let i = 1; i < len; i++) {
      val = val * 256 + buf[pos + i];
      if (!keepMarker && buf[pos + i] !== 0xff) allOnes = false;
    }
    return { val: allOnes ? -1 : val, len };
  }

  async function fixWebmDuration(blob, durationMs) {
    if (!blob || !blob.size || !(durationMs > 0)) return { blob, fixed: false };
    try {
      const headSize = Math.min(blob.size, 65536);
      const head = await readSlice(blob, 0, headSize);
      // EBML magic 0x1A45DFA3
      if (head.length < 16 || u32(head, 0) !== 0x1a45dfa3) return { blob, fixed: false };

      // Walk top-level to find Segment (0x18538067) -> Info (0x1549A966)
      let p = 0;
      const ebmlId = readVint(head, p, true);
      if (!ebmlId || ebmlId.val !== 0x1a45dfa3) return { blob, fixed: false };
      p += ebmlId.len;
      const ebmlSz = readVint(head, p, false);
      if (!ebmlSz || ebmlSz.val < 0) return { blob, fixed: false };
      p += ebmlSz.len + ebmlSz.val;

      const segId = readVint(head, p, true);
      if (!segId || segId.val !== 0x18538067) return { blob, fixed: false };
      p += segId.len;
      const segSz = readVint(head, p, false);
      if (!segSz) return { blob, fixed: false };
      p += segSz.len;

      // Scan Segment children for Info (0x1549A966) and detect SeekHead (0x114D9B74) / Cues (0x1C53BB6B)
      // before the first Cluster (0x1F43B675) so byte-shifting insertion never corrupts indexed files.
      let hasSeekOrCues = false;
      let infoMatch = null;
      let scan = p;
      while (scan + 4 < head.length) {
        const cid = readVint(head, scan, true);
        if (!cid) break;
        const csz = readVint(head, scan + cid.len, false);
        if (!csz || csz.val < 0) break;
        const bodyStart = scan + cid.len + csz.len;
        const bodyEnd = bodyStart + csz.val;
        if (cid.val === 0x1f43b675) break; // Cluster
        if (cid.val === 0x114d9b74 || cid.val === 0x1c53bb6b) hasSeekOrCues = true;
        if (cid.val === 0x1549a966 && bodyEnd <= head.length && !infoMatch) {
          infoMatch = { pos: scan, cidLen: cid.len, cszVal: csz.val, bodyStart, bodyEnd };
        }
        scan = bodyEnd;
      }
      if (infoMatch) {
        const { pos: infoPos, cidLen, cszVal, bodyStart, bodyEnd } = infoMatch;
        let ip = bodyStart;
        let tcScale = 1000000;
        let durPos = -1, durLen = 0;
        while (ip + 2 < bodyEnd) {
          const iid = readVint(head, ip, true);
          if (!iid) break;
          const isz = readVint(head, ip + iid.len, false);
          if (!isz || isz.val < 0) break;
          const ib = ip + iid.len + isz.len;
          if (iid.val === 0x2ad7b1 && isz.val <= 8) {
            tcScale = 0;
            for (let k = 0; k < isz.val; k++) tcScale = tcScale * 256 + head[ib + k];
          } else if (iid.val === 0x4489) {
            durPos = ib;
            durLen = isz.val;
          }
          ip = ib + isz.val;
        }
        const durVal = (durationMs * 1e6) / (tcScale || 1000000);
        if (durPos >= 0 && (durLen === 4 || durLen === 8)) {
          const patched = head.slice();
          const dv = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
          if (durLen === 8) dv.setFloat64(durPos, durVal, false);
          else dv.setFloat32(durPos, durVal, false);
          return { blob: new Blob([patched, blob.slice(headSize)], { type: "video/webm" }), fixed: true };
        }
        // Only insert when Segment has unknown size (-1) AND no SeekHead/Cues exist before Cluster.
        if (durPos < 0 && !hasSeekOrCues && segSz.val === -1 && cszVal + 11 < 16383) {
          const durElem = new Uint8Array(11);
          durElem[0] = 0x44; durElem[1] = 0x89; durElem[2] = 0x88;
          new DataView(durElem.buffer).setFloat64(3, durVal, false);
          const newInfoBodyLen = cszVal + 11;
          const newSzBytes = newInfoBodyLen < 127
            ? new Uint8Array([0x80 | newInfoBodyLen])
            : new Uint8Array([0x40 | (newInfoBodyLen >> 8), newInfoBodyLen & 0xff]);
          const out = new Blob([
            head.slice(0, infoPos + cidLen),
            newSzBytes,
            head.slice(bodyStart, bodyEnd),
            durElem,
            head.slice(bodyEnd),
            blob.slice(headSize),
          ], { type: "video/webm" });
          return { blob: out, fixed: true };
        }
      }
      return { blob, fixed: false };
    } catch {
      return { blob, fixed: false };
    }
  }

  return { remuxFragmentedMp4, fixWebmDuration };
});
