// Trill engine (module worker): resampling, Perch scoring, detection rule, saving.
// Mirrors trill/model/trimmed.py, trill/detect/rule.py and trill/live/session.py.
import {loadLiteRt, loadAndCompile, Tensor} from "./vendor/litert-core.mjs";

const PERCH_RATE = 32000, PERCH_SAMPLES = 160000, POSITIONS = 64, CH = 1536;
const RING_S = 30, MAX_BACKLOG = 4;

let det, model, protos;               // detector.json, compiled model, Float32Array (k,4,1536)
let session = null;                   // the recording in progress
const post = (type, body = {}) => postMessage({type, ...body});

// ------------------------------------------------------------------ resampling
// Streaming rational resampler, same filter as scipy.signal.resample_poly
// (Kaiser beta 5, half length 10 * max(up, down), output sample m at input time m*down/up).
function gcd(a, b) { return b ? gcd(b, a % b) : a; }
function i0(x) { let s = 1, t = 1; for (let k = 1; k < 50; k++) { t *= (x / (2 * k)) ** 2; s += t; if (t < 1e-12 * s) break; } return s; }
export class Resampler {
  constructor(from, to) {
    const g = gcd(from, to); this.up = to / g; this.down = from / g;
    const m = Math.max(this.up, this.down), half = 10 * m, n = 2 * half + 1, fc = 1 / m;
    const h = new Float64Array(n); let sum = 0;
    for (let i = 0; i < n; i++) {
      const x = i - half, sinc = x === 0 ? 1 : Math.sin(Math.PI * fc * x) / (Math.PI * fc * x);
      const w = i0(5 * Math.sqrt(1 - (2 * i / (n - 1) - 1) ** 2)) / i0(5);
      h[i] = fc * sinc * w; sum += h[i];
    }
    for (let i = 0; i < n; i++) h[i] *= this.up / sum;
    this.h = h; this.half = half;
    this.buf = new Float32Array(0); this.bufStart = 0;   // input samples kept, index of buf[0]
    this.nextOut = 0;
  }
  // Returns the output samples that can be computed now.
  push(x) {
    const b = new Float32Array(this.buf.length + x.length); b.set(this.buf); b.set(x, this.buf.length);
    this.buf = b;
    const out = [], up = this.up, down = this.down, h = this.h, half = this.half, L = h.length;
    const lastIn = this.bufStart + this.buf.length - 1;
    for (;;) {
      const t = this.nextOut * down;                 // position in the upsampled stream
      const hiIn = Math.floor((t + half) / up);       // newest input sample used
      if (hiIn > lastIn) break;
      const loIn = Math.max(0, Math.ceil((t + half - (L - 1)) / up));
      let acc = 0;
      for (let i = loIn; i <= hiIn; i++) {
        const k = t + half - i * up;
        if (i >= this.bufStart) acc += this.buf[i - this.bufStart] * h[k];
      }
      out.push(acc); this.nextOut++;
    }
    const keepFrom = Math.max(0, Math.ceil((this.nextOut * down + half - (L - 1)) / up));
    if (keepFrom > this.bufStart) { this.buf = this.buf.slice(keepFrom - this.bufStart); this.bufStart = keepFrom; }
    return Float32Array.from(out);
  }
}

// ------------------------------------------------------------------ scoring
async function init() {
  det = await (await fetch("data/detector.json")).json();
  protos = new Float32Array(await (await fetch("data/prototypes.bin")).arrayBuffer());
  await loadLiteRt(new URL("vendor/wasm/", self.location.href).href);
  model = await loadAndCompile(new URL("data/features.tflite", self.location.href).href, {accelerator: "wasm"});
  const check = selfTest();
  post("ready", {targets: det.targets, names: det.names, version: det.version, check});
}

async function features(win32k) {
  const input = new Tensor(win32k, [1, PERCH_SAMPLES]);
  const res = await model.run(input);
  const r = await res[0].moveTo("wasm");
  const out = r.toTypedArray().slice();
  input.delete(); r.delete();
  return out;
}

function scoresFrom(spatial) {
  const k = det.targets.length, x = new Float32Array(spatial.length);
  for (let p = 0; p < POSITIONS; p++) {
    let n = 0; for (let c = 0; c < CH; c++) n += spatial[p * CH + c] ** 2;
    n = Math.sqrt(n) + 1e-9; for (let c = 0; c < CH; c++) x[p * CH + c] = spatial[p * CH + c] / n;
  }
  const out = new Float32Array(k);
  for (let s = 0; s < k; s++) {
    let raw = det.bias[s];
    for (let j = 0; j < 4; j++) {
      const off = (s * 4 + j) * CH; let best = -Infinity;
      for (let p = 0; p < POSITIONS; p++) {
        let d = 0; const po = p * CH;
        for (let c = 0; c < CH; c++) d += x[po + c] * protos[off + c];
        if (d > best) best = d;
      }
      raw += det.weights[s][j] * best;
    }
    const cal = det.calibration[det.targets[s]];
    out[s] = 1 / (1 + Math.exp(-(cal.a * raw + cal.b)));
  }
  return out;
}

let modelLock = Promise.resolve();   // one model run at a time (self-test vs live windows)
function score(win32k) {
  const run = modelLock.then(() => features(win32k));
  modelLock = run.catch(() => {});
  return run.then(scoresFrom);
}

function synthWindow(i, seed) {     // same as trill/web_export.py synth_window
  const x = new Float32Array(PERCH_SAMPLES), f = 2000 + 1500 * i + 300 * seed;
  for (let n = 0; n < PERCH_SAMPLES; n++) {
    const t = n / 32000, pulse = Math.sin(2 * Math.PI * (8 + 4 * i) * t) > 0 ? 1 : 0;
    x[n] = 0.2 * Math.sin(2 * Math.PI * f * t) * pulse + 0.05 * Math.sin(2 * Math.PI * 6000 * t);
  }
  return x;
}

let selfTestResult = null;
function selfTest() {
  // run asynchronously after ready; result is sent as its own message
  (async () => {
    let maxDiff = 0;
    for (const w of det.check.windows || []) {
      const s = await score(synthWindow(w.index, det.check.seed));
      for (let i = 0; i < s.length; i++) maxDiff = Math.max(maxDiff, Math.abs(s[i] - w.scores[i]));
    }
    selfTestResult = {maxDiff, ok: maxDiff < 0.01};
    post("selftest", selfTestResult);
  })().catch(e => post("selftest", {ok: false, error: String(e)}));
  return "running";
}

// ------------------------------------------------------------------ detection rule
function detectLatest(history, scores) {
  const k = det.targets.length, thr = det.targets.map(t => det.thresholds[t]);
  const recent = history.slice(-(det.window_count - 1)).concat([scores]);
  const d = new Array(k).fill(false);
  for (let s = 0; s < k; s++) {
    let hits = 0; for (const r of recent) if (r && r[s] >= thr[s]) hits++;
    d[s] = hits >= det.min_hits;
  }
  let note = "";
  const groups = {};
  det.targets.forEach((t, i) => { const g = det.lookalike_group[t]; if (g) (groups[g] ||= []).push(i); });
  for (const members of Object.values(groups)) {
    const hit = members.filter(i => d[i]);
    if (hit.length < 2) continue;
    const best = hit.reduce((a, b) => scores[b] > scores[a] ? b : a);
    const dropped = hit.filter(i => i !== best && scores[i] < det.keep_score);
    if (!dropped.length) continue;
    dropped.forEach(i => d[i] = false);
    const n = `${det.targets[best]} ${scores[best].toFixed(2)} > ` + dropped.map(i => `${det.targets[i]} ${scores[i].toFixed(2)}`).join(", ");
    note = note ? note + "; " + n : n;
  }
  return {d, note};
}

// ------------------------------------------------------------------ storage (OPFS)
async function recordingsDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("recordings", {create: true});
}

function wavHeader(dataBytes, rate) {
  const b = new ArrayBuffer(44), v = new DataView(b), s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, "RIFF"); v.setUint32(4, 36 + dataBytes, true); s(8, "WAVE"); s(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, "data"); v.setUint32(40, dataBytes, true);
  return b;
}

function windowsCsv(ws) {
  const t = det.targets;
  const head = ["start_s", "end_s", ...t.map(x => "score_" + x), ...t.map(x => "detected_" + x), "lookalike_note", "delay_s"];
  const rows = ws.map(w => [w.start, w.start + det.window_s, ...Array.from(w.scores, v => v.toFixed(4)),
    ...w.d.map(v => v ? "True" : "False"), JSON.stringify(w.note), w.delay.toFixed(2)].join(","));
  return head.join(",") + "\n" + rows.join("\n") + "\n";
}

async function listRecordings() {
  const dir = await recordingsDir(), out = [];
  for await (const [name, h] of dir.entries()) {
    if (!name.endsWith(".json")) continue;
    try {
      const meta = JSON.parse(await (await h.getFile()).text());
      out.push(meta);
    } catch (e) { /* skip broken */ }
  }
  out.sort((a, b) => (b.started || "").localeCompare(a.started || ""));
  const est = navigator.storage.estimate ? await navigator.storage.estimate() : {};
  post("recordings", {items: out, usage: est.usage, quota: est.quota});
}

async function fileFor(name, kind) {
  const dir = await recordingsDir();
  if (kind === "wav") {
    const meta = JSON.parse(await (await (await dir.getFileHandle(name + ".json")).getFile()).text());
    const pcm = await (await dir.getFileHandle(name + ".pcm")).getFile();
    return new File([wavHeader(pcm.size, meta.sample_rate), pcm], name + ".wav", {type: "audio/wav"});
  }
  const ext = kind === "csv" ? ".csv" : ".json";
  const f = await (await dir.getFileHandle(name + ext)).getFile();
  return new File([f], name + (kind === "csv" ? "_live_windows.csv" : ".json"), {type: kind === "csv" ? "text/csv" : "application/json"});
}

async function deleteRecording(name) {
  const dir = await recordingsDir();
  for (const ext of [".pcm", ".json", ".csv"]) { try { await dir.removeEntry(name + ext); } catch (e) { /* missing */ } }
  await listRecordings();
}

// ------------------------------------------------------------------ session
async function start({sampleRate, name, started, location, mic, live}) {
  const dir = await recordingsDir();
  const fh = await dir.getFileHandle(name + ".pcm", {create: true});
  const access = await fh.createSyncAccessHandle();
  access.truncate(0);
  session = {
    name, started, location, mic, live, sampleRate, access, written: 0,
    resampler: new Resampler(sampleRate, PERCH_RATE),
    ring: new Float32Array(RING_S * PERCH_RATE), ringFill: 0, n32: 0,   // samples at 32 kHz so far
    nIn: 0, level: -120, windows: [], history: [], next: 0, skipped: 0, flags: [], busy: false,
  };
  saveMeta();
  post("started", {name});
}

function saveMeta(extra = {}) {
  const s = session;
  const counts = {};
  det.targets.forEach((t, i) => { const n = s.windows.filter(w => w.d[i]).length; if (n) counts[t] = n; });
  const meta = {name: s.name, started: s.started, sample_rate: s.sampleRate, duration_s: +(s.nIn / s.sampleRate).toFixed(2),
    location: s.location, mic: s.mic, detector: det.version, windows: s.windows.length, skipped: s.skipped,
    flags: s.flags, detected_windows: counts, live: s.live, ...extra};
  s.metaWrite = (s.metaWrite || Promise.resolve()).then(async () => {
    const dir = await recordingsDir();
    const h = await dir.getFileHandle(s.name + ".json", {create: true});
    const w = await h.createWritable(); await w.write(JSON.stringify(meta, null, 1)); await w.close();
  });
  return meta;
}

function pushAudio(x) {
  const s = session; if (!s) return;
  const pcm = new Int16Array(x.length);
  let sq = 0;
  for (let i = 0; i < x.length; i++) { const v = Math.max(-1, Math.min(1, x[i])); pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff; sq += v * v; }
  s.access.write(pcm, {at: s.written}); s.written += pcm.byteLength;
  s.nIn += x.length; s.level = 10 * Math.log10(sq / Math.max(1, x.length) + 1e-12);
  const y = s.resampler.push(x);
  // append to ring (keeps the last RING_S seconds at 32 kHz)
  const cap = s.ring.length;
  if (y.length >= cap) { s.ring.set(y.subarray(y.length - cap)); s.ringFill = cap; }
  else if (s.ringFill + y.length <= cap) { s.ring.set(y, s.ringFill); s.ringFill += y.length; }
  else { const keep = cap - y.length; s.ring.copyWithin(0, s.ringFill - keep, s.ringFill); s.ring.set(y, keep); s.ringFill = cap; }
  s.n32 += y.length;
  pump();
}

function contextWindow(s, start) {
  // 5 s around the 3 s window starting at `start` s, zero-padded before the recording began
  const out = new Float32Array(PERCH_SAMPLES);
  const first = Math.round((start + det.window_s / 2 - 2.5) * PERCH_RATE);
  const ringStart = s.n32 - s.ringFill;
  for (let i = 0; i < PERCH_SAMPLES; i++) {
    const g = first + i;
    if (g >= ringStart && g < s.n32) out[i] = s.ring[g - ringStart];
  }
  return out;
}

async function pump() {
  const s = session; if (!s || s.busy) return;
  s.busy = true;
  try {
    for (;;) {
      const seconds = s.n32 / PERCH_RATE, ready = seconds - (det.window_s / 2 + 2.5);
      if (s.next * det.hop_s > ready + 1e-9) break;
      const behind = Math.floor((ready - s.next * det.hop_s) / det.hop_s);
      if (s.live && behind > MAX_BACKLOG) {
        const skip = behind - MAX_BACKLOG;
        s.skipped += skip; for (let i = 0; i < skip; i++) s.history.push(null); s.next += skip;
      }
      const start = +(s.next * det.hop_s).toFixed(3);
      const sc = await score(contextWindow(s, start));
      const {d, note} = detectLatest(s.history, sc);
      s.history.push(sc); if (s.history.length > 8) s.history.shift();
      const delay = s.n32 / PERCH_RATE - (start + det.window_s);
      s.windows.push({start, scores: sc, d, note, delay});
      s.next++;
      post("window", {start, scores: Array.from(sc), d, delay});
      if (s.live && s.windows.length % 20 === 0) { s.access.flush(); saveMeta(); }   // ~every 30 s, in case Safari dies
    }
  } catch (e) { post("error", {message: "scoring failed: " + e}); }
  finally { s.busy = false; }
}

async function stop() {
  const s = session; if (!s) return;
  while (s.busy) await new Promise(r => setTimeout(r, 50));
  await pump();
  while (s.busy) await new Promise(r => setTimeout(r, 50));
  s.access.flush(); s.access.close();
  const dir = await recordingsDir();
  const h = await dir.getFileHandle(s.name + ".csv", {create: true});
  const w = await h.createWritable(); await w.write(windowsCsv(s.windows)); await w.close();
  const meta = saveMeta({stopped: new Date().toISOString()});
  await s.metaWrite;
  session = null;
  post("stopped", {meta});
  await listRecordings();
}

function state() {
  const s = session; if (!s) return null;
  return {seconds: s.nIn / s.sampleRate, level: s.level, windows: s.windows.length, skipped: s.skipped, flags: s.flags};
}

// Messages are handled strictly in order (audio must not arrive before the file is open).
// Scoring itself runs alongside (pump), so the queue never waits on the model.
let queue = Promise.resolve();
onmessage = ({data: m}) => {
  if (m.type === "state") { post("state", {state: state()}); return; }   // answer at once, even mid-start
  queue = queue.then(() => handle(m));
};

async function handle(m) {
  try {
    if (m.type === "init") await init();
    else if (m.type === "start") await start(m);
    else if (m.type === "audio") pushAudio(m.data);
    else if (m.type === "flag" && session) { session.flags.push(+(session.nIn / session.sampleRate).toFixed(1)); post("flags", {flags: session.flags}); }
    else if (m.type === "state") post("state", {state: state()});
    else if (m.type === "stop") await stop();
    else if (m.type === "list") await listRecordings();
    else if (m.type === "file") post("file", {file: await fileFor(m.name, m.kind), kind: m.kind, name: m.name});
    else if (m.type === "delete") await deleteRecording(m.name);
  } catch (e) { post("error", {message: String(e && e.message || e)}); }
}
