/* Lines the mic up with the camera while recording.
   Video is stamped on the Mac's clock, but audio is laid down sample by sample on the mic's own clock,
   so the voice slides ahead of the picture as a take goes on. Camera paths like the Cam Link also deliver
   the picture late from the first frame. A delay on the mic track cancels both. */
(() => {
  "use strict";
  const MAX_DELAY_S = 5, SETTLE_S = 30, RAMP_S = 5, MAX_DRIFT = 1e-3;

  // The context has to run on the mic's own clock, or its currentTime can't measure the mic.
  async function micSink(track) {
    const groupId = track.getSettings().groupId;
    const devs = await navigator.mediaDevices.enumerateDevices();
    return devs.find(d => d.kind === "audiooutput" && d.groupId === groupId && d.deviceId !== "default" && d.deviceId !== "communications");
  }

  async function start(track, lagMs) {
    const sink = await micSink(track);
    if (!sink) throw new Error("the mic has no output on the same clock");
    const ctx = new AudioContext({ sampleRate: 48000, sinkId: sink.deviceId });
    if (ctx.state !== "running") await ctx.resume();
    const stream = new MediaStream([track.clone()]);
    const src = ctx.createMediaStreamSource(stream);
    const delay = ctx.createDelay(MAX_DELAY_S);
    const dst = ctx.createMediaStreamDestination();
    const lag = lagMs / 1000;
    delay.delayTime.value = lag;
    src.connect(delay).connect(dst);

    const t0 = performance.now();
    let drift = 0, refWall = null, refCtx = 0;
    const iv = setInterval(() => {
      const wall = (performance.now() - t0) / 1000;
      if (wall < SETTLE_S) return;
      // The context clock stalls briefly on startup, so measure the rate from a point after that.
      if (refWall === null) { refWall = wall; refCtx = ctx.currentTime; return; }
      const span = wall - refWall;
      if (span < SETTLE_S) return;
      const raw = (span - (ctx.currentTime - refCtx)) / span;   // averaged over the whole span, so jitter fades
      drift = Math.max(-MAX_DRIFT, Math.min(MAX_DRIFT, raw));
      const now = ctx.currentTime;
      delay.delayTime.cancelScheduledValues(now);
      delay.delayTime.setValueAtTime(delay.delayTime.value, now);
      delay.delayTime.linearRampToValueAtTime(Math.max(0, lag + drift * (wall + RAMP_S)), now + RAMP_S);
    }, RAMP_S * 1000);

    return {
      track: dst.stream.getAudioTracks()[0],
      info: () => ({ cameraLagMs: lagMs, driftPpm: Math.round(drift * 1e6), endDelayMs: +(delay.delayTime.value * 1000).toFixed(1), sink: sink.label }),
      stop() {
        clearInterval(iv);
        stream.getTracks().forEach(t => t.stop());
        dst.stream.getTracks().forEach(t => t.stop());
        ctx.close();
      },
    };
  }

  window.AudioSync = { start };
})();
