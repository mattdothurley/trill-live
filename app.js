// Trill live: page logic. The engine (engine.js, a worker) does the scoring and saving.
const $ = id => document.getElementById(id);
const fmt = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); };
const stamp = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_` +
  `${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
const localIso = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

if ("serviceWorker" in navigator) {
  // reload once when a new version takes over, so a phone never runs half old, half new files
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadController && !audio) location.reload(); });
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

const engine = new Worker("engine.js", {type: "module"});
let info = null, audio = null, wake = null, windows = [], mode = null, onWindow = null, pendingFile = null;
const RECENT_S = 600;

engine.onmessage = ({data: m}) => {
  if (m.type === "ready") {
    info = m; $("status").textContent = "ready"; $("start").disabled = false;
    $("version").textContent = `Detector ${m.version}, ${m.targets.length} species`;
    engine.postMessage({type: "list"});
  } else if (m.type === "selftest") {
    $("selftest").innerHTML = m.ok ? `<span class="ok">detector check passed</span> (largest difference from the Mac ${m.maxDiff.toFixed(4)})`
      : `<span class="bad">detector check FAILED</span> ${m.error || "difference " + m.maxDiff}`;
    window.selftest = m;
  } else if (m.type === "window") {
    windows.push(m); if (onWindow) onWindow(m); if (mode === "live") render();
  } else if (m.type === "state" && audio && !m.state && (performance.now() - audio.startedAt) > 5000) {
    audio.engineStuck = true;
  } else if (m.type === "state" && m.state) {
    if (audio) audio.engineStuck = false;
    const s = m.state;
    $("clock").textContent = fmt(s.seconds);
    $("level").style.width = Math.max(0, Math.min(100, (s.level + 70) / 70 * 100)) + "%";
    const last = windows[windows.length - 1];
    let st = `${s.windows} windows scored` + (last ? `, ${last.delay.toFixed(1)} s behind` : "");
    if (s.skipped) st += ` <span class="warn">(${s.skipped} skipped: scoring fell behind)</span>`;
    $("liveStatus").innerHTML = st;
  } else if (m.type === "flags") {
    $("flags").textContent = "Flagged at " + m.flags.map(fmt).join(", ");
  } else if (m.type === "recordings") {
    renderRecordings(m);
  } else if (m.type === "file") {
    shareFile(m.file);
  } else if (m.type === "stopped") {
    if (mode === "test" && onWindow) onWindow({stopped: m.meta});
  } else if (m.type === "error") {
    $("status").innerHTML = `<span class="bad">${m.message}</span>`;
  }
};
engine.onerror = e => { $("status").innerHTML = `<span class="bad">engine failed: ${e.message || e}</span>`; };
engine.postMessage({type: "init"});

// ------------------------------------------------------------------ live view
function render() {
  const names = info.names, t = info.targets, last = windows[windows.length - 1];
  const now = last ? t.map((sp, i) => ({sp, i, s: last.scores[i]})).filter(x => last.d[x.i]).sort((a, b) => b.s - a.s) : [];
  $("now").innerHTML = now.length ? now.map(x => `<div class="now">${names[x.sp]} <small>${x.s.toFixed(2)}</small></div>`).join("")
    : `<span class="quiet">nothing detected</span>`;
  const end = last ? last.start + 3 : 0;
  const recent = windows.filter(w => w.start + 3 >= end - RECENT_S);
  const heard = t.map((sp, i) => {
    const hits = windows.filter(w => w.d[i]);
    return hits.length ? {sp, i, n: hits.length, first: hits[0].start, last: hits[hits.length - 1].start + 3,
      best: Math.max(...hits.map(w => w.scores[i]))} : null;
  }).filter(Boolean).sort((a, b) => b.last - a.last);
  $("heard").innerHTML = heard.length ? heard.map(h => `<tr><td>${names[h.sp]}
    <div class="strip">${recent.map(w => `<i class="${w.d[h.i] ? "on" : ""}"></i>`).join("")}</div></td>
    <td class="muted">${fmt(h.first)}–${fmt(h.last)}<br>${h.n} windows, best ${h.best.toFixed(2)}</td></tr>`).join("")
    : `<tr><td class="muted">nothing yet</td></tr>`;
}

// ------------------------------------------------------------------ recording
async function startRecording() {
  $("start").disabled = true;
  // iOS only lets audio start inside the tap itself, so create and resume the context before
  // anything is awaited (the microphone prompt would otherwise leave it suspended).
  const ctx = new AudioContext();
  ctx.resume();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: false, noiseSuppression: false,
      autoGainControl: false, channelCount: 1}});
  } catch (e) {
    $("status").innerHTML = `<span class="bad">microphone not available: ${e.message}</span>`; $("start").disabled = false;
    ctx.close(); return;
  }
  await ctx.audioWorklet.addModule("capture.js");
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "capture");
  const mute = ctx.createGain(); mute.gain.value = 0;
  src.connect(node); node.connect(mute); mute.connect(ctx.destination);
  if (ctx.state !== "running") await ctx.resume().catch(() => {});
  ctx.onstatechange = () => { if (audio && ctx.state !== "running" && ctx.state !== "closed") ctx.resume().catch(() => {}); };
  const started = new Date();
  let location = {place: $("place").value.trim() || null};
  if ($("useGps").checked && navigator.geolocation) {
    try {
      const p = await new Promise((ok, no) => navigator.geolocation.getCurrentPosition(ok, no, {timeout: 8000, maximumAge: 60000}));
      location = {...location, latitude: +p.coords.latitude.toFixed(5), longitude: +p.coords.longitude.toFixed(5),
        accuracy_m: Math.round(p.coords.accuracy)};
    } catch (e) { location.gps_error = e.message; }
  }
  const track = stream.getAudioTracks()[0];
  windows = []; mode = "live";
  engine.postMessage({type: "start", sampleRate: ctx.sampleRate, name: stamp(started), started: localIso(started),
    location, mic: $("mic").value.trim() || track.label || "iPhone microphone", live: true});
  audio = {ctx, stream, node, blocks: 0, startedAt: performance.now(), timer: null};
  node.port.onmessage = ({data}) => { audio.blocks++; engine.postMessage({type: "audio", data}, [data.buffer]); };
  audio.timer = setInterval(() => {
    engine.postMessage({type: "state"});
    // say so plainly if no audio is arriving, instead of a clock stuck at 0:00
    const waited = (performance.now() - audio.startedAt) / 1000;
    if (waited > 3 && audio.blocks < waited * 5) {
      $("audioWarn").innerHTML = `No sound is arriving from the microphone (audio ${ctx.state}, ` +
        `${audio.blocks} blocks in ${waited.toFixed(0)} s). Tap here to retry.`;
      $("audioWarn").onclick = () => ctx.resume();
    } else if (audio.engineStuck) {
      $("audioWarn").textContent = "Sound is arriving but the recording hasn't started saving. Stop and try again.";
    } else $("audioWarn").textContent = "";
  }, 1000);
  try { wake = await navigator.wakeLock.request("screen"); } catch (e) { wake = null; }
  $("setup").classList.add("hidden"); $("live").classList.remove("hidden");
  $("flags").textContent = ""; $("audioWarn").textContent = ""; render();
  track.onended = () => { $("liveStatus").innerHTML = `<span class="bad">the microphone stopped (screen locked or another app took it)</span>`; };
}

async function stopRecording() {
  if (!audio) return;
  clearInterval(audio.timer);
  audio.node.port.onmessage = null;
  audio.stream.getTracks().forEach(t => t.stop());
  await audio.ctx.close();
  audio = null;
  if (wake) { wake.release().catch(() => {}); wake = null; }
  engine.postMessage({type: "stop"});
  mode = null;
  $("live").classList.add("hidden"); $("setup").classList.remove("hidden"); $("start").disabled = false;
}

document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && audio && !wake) { try { wake = await navigator.wakeLock.request("screen"); } catch (e) { /* */ } }
});

$("start").onclick = startRecording;
$("stop").onclick = () => { if (confirm("Stop recording?")) stopRecording(); };
$("flag").onclick = () => engine.postMessage({type: "flag"});

// ------------------------------------------------------------------ saved recordings
function renderRecordings({items, usage, quota}) {
  $("recs").innerHTML = items.length ? items.map(r => {
    const found = Object.entries(r.detected_windows || {}).sort((a, b) => b[1] - a[1])
      .map(([t, n]) => `${(info && info.names[t]) || t} ${n}`).join(", ") || "nothing detected";
    return `<div class="rec"><b>${r.name}</b>${r.live ? "" : " (test)"}<br><span class="muted">${fmt(r.duration_s)}` +
      `${r.location && r.location.place ? ", " + r.location.place : ""}. ${found}</span>
      <div class="acts"><button class="small" data-share="wav" data-name="${r.name}">Share recording</button>
      <button class="small" data-share="csv" data-name="${r.name}">Share detections</button>
      <button class="small" data-share="json" data-name="${r.name}">Share details</button>
      <button class="small" data-delete="${r.name}">Delete</button></div></div>`;
  }).join("") : "none yet";
  $("storage").textContent = usage ? `Using ${(usage / 1e6).toFixed(0)} MB of ${(quota / 1e9).toFixed(1)} GB available to this app.` : "";
}
$("recs").onclick = e => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.share) engine.postMessage({type: "file", name: b.dataset.name, kind: b.dataset.share});
  if (b.dataset.delete && confirm(`Delete ${b.dataset.delete} from this phone? This can't be undone.`))
    engine.postMessage({type: "delete", name: b.dataset.delete});
};
async function shareFile(file) {
  if (navigator.canShare && navigator.canShare({files: [file]})) {
    try { await navigator.share({files: [file], title: file.name}); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ------------------------------------------------------------------ test with a file
$("testBtn").onclick = () => $("testFile").click();
$("testFile").onchange = async () => {
  const f = $("testFile").files[0]; if (f) window.testResult = await runFile(f);
};
async function runFile(file, rate = 48000) {
  $("testOut").textContent = "decoding...";
  const ctx = new AudioContext({sampleRate: rate});
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  await ctx.close();
  const ch = [...Array(buf.numberOfChannels)].map((_, c) => buf.getChannelData(c));
  const x = new Float32Array(buf.length);
  for (let i = 0; i < x.length; i++) { let v = 0; for (const c of ch) v += c[i]; x[i] = v / ch.length; }
  windows = []; mode = "test";
  const t0 = performance.now(), name = "test-" + stamp(new Date());
  engine.postMessage({type: "start", sampleRate: rate, name, started: localIso(new Date()), location: {place: "test: " + file.name},
    mic: "file", live: false});
  const block = rate / 2;
  let fed = 0;
  await new Promise(done => {
    const feed = () => {
      const scoredTo = windows.length ? windows[windows.length - 1].start + 3 : 0;
      while (fed < x.length && fed / rate < scoredTo + 12) {
        const chunk = x.slice(fed, fed + block); engine.postMessage({type: "audio", data: chunk}, [chunk.buffer]); fed += block;
      }
      $("testOut").textContent = `scoring: ${windows.length} windows (${fmt(scoredTo)} of ${fmt(x.length / rate)})`;
      if (fed >= x.length) { onWindow = m => { if (m.stopped) { onWindow = null; done(); } }; engine.postMessage({type: "stop"}); }
    };
    onWindow = m => { if (!m.stopped) feed(); };
    feed();
  });
  mode = null;
  const secs = (performance.now() - t0) / 1000;
  const counts = {};
  info.targets.forEach((t, i) => { const n = windows.filter(w => w.d[i]).length; if (n) counts[t] = n; });
  $("testOut").textContent = `${windows.length} windows in ${secs.toFixed(0)} s (${(secs * 1000 / windows.length).toFixed(0)} ms each): ` +
    (Object.entries(counts).map(([t, n]) => `${info.names[t]} ${n}`).join(", ") || "nothing detected");
  return {name, windows: windows.map(w => ({start: w.start, scores: w.scores, d: w.d})), counts, secs};
}
window.runFile = runFile;
