// SonicDrop Lab: drives the modem on real speakers and mics (or the simulator).

import { packEnvelope, unpackEnvelope } from '../src/fountain/envelope.ts';
import { encodeWav } from '../src/io/wav.ts';
import { NUM_GROUPS, PROFILES, SAMPLE_RATE } from '../src/modem/params.ts';
import type { LinkReport } from '../src/modem/frame.ts';
import { Receiver } from '../src/modem/rx.ts';
import type { ReceiverEvent } from '../src/modem/rx.ts';
import { Transmitter } from '../src/modem/tx.ts';
import { Prng } from '../src/dsp/prng.ts';
import { SCENARIOS, simulate } from '../src/sim/channel.ts';
import { FRAME_SECONDS } from '../src/modem/frame.ts';
import { PACKET_HEADER } from '../src/fountain/fountain.ts';
import { compressImage } from './compress.ts';
import type { Compressed } from './compress.ts';
import { startHero, startReveals, Waterfall } from './visuals.ts';

type Mode = 'loopback' | 'send' | 'receive' | 'sim';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const modeSel = $<HTMLSelectElement>('mode');
const profileSel = $<HTMLSelectElement>('profile');
const sizeSel = $<HTMLSelectElement>('size');
const fileInput = $<HTMLInputElement>('file');
const whatSel = $<HTMLSelectElement>('what');
const textInput = $<HTMLTextAreaElement>('text');
const pxInput = $<HTMLInputElement>('px');
const originalBox = $<HTMLInputElement>('original');
let photoBitmap: ImageBitmap | null = null;
let compressed: Compressed | null = null;
let estimateSeq = 0;
let running = false;

const scenarioSel = $<HTMLSelectElement>('scenario');
const volume = $<HTMLInputElement>('volume');
const startBtn = $<HTMLButtonElement>('start');
const stopBtn = $<HTMLButtonElement>('stop');
const saveWavBtn = $<HTMLButtonElement>('saveWav');
const logEl = $('log');

SCENARIOS.forEach((s, i) => scenarioSel.add(new Option(s.name, String(i))));
const bandEls: HTMLDivElement[] = [];
for (let g = 0; g < NUM_GROUPS; g++) {
  const d = document.createElement('div');
  $('bands').appendChild(d);
  bandEls.push(d);
}

function log(msg: string) {
  const t = new Date().toLocaleTimeString();
  logEl.textContent = `${t}  ${msg}\n${logEl.textContent}`.slice(0, 8000);
}

function updateVisibility() {
  const mode = modeSel.value as Mode;
  $('scenarioRow').hidden = mode !== 'sim';
  $('volumeRow').hidden = mode === 'receive' || mode === 'sim';
  const sending = mode !== 'receive';
  const what = whatSel.value;
  $('whatRow').hidden = !sending;
  $('fileRow').hidden = !sending || what !== 'photo';
  $('textRow').hidden = !sending || what !== 'text';
  $('sizeRow').hidden = !sending || what !== 'test';
  $('photoBox').hidden = !sending || what !== 'photo' || !photoBitmap;
  $('estimate').hidden = !sending;
  void updateEstimate();
  $('hint').textContent = {
    loopback: "Turn the Mac's volume up, and keep the room fairly quiet for the first test.",
    send: 'Start the receiver first. Then hold this device 10–20 cm from it, speaker facing its mic, volume up.',
    receive: 'Press Start, then start the sender. Keep the devices 10–20 cm apart; closer is faster and safer.',
    sim: 'Runs the transmitter through the simulated room, all inside this page. No sound is played.',
  }[mode];
}
const tabs = document.querySelectorAll<HTMLButtonElement>('.modes button');
function setMode(m: Mode) {
  if (running) return;
  modeSel.value = m;
  tabs.forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === m)));
  updateVisibility();
}
tabs.forEach((b) => (b.onclick = () => setMode(b.dataset.mode as Mode)));
document.querySelectorAll<HTMLButtonElement>('[data-go]').forEach((b) => {
  b.onclick = () => {
    setMode(b.dataset.go as Mode);
    $('app').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
});
modeSel.onchange = updateVisibility;
whatSel.onchange = updateVisibility;
profileSel.onchange = () => void updateEstimate();
textInput.oninput = () => void updateEstimate();
sizeSel.onchange = () => void updateEstimate();
originalBox.onchange = () => void updateEstimate();
pxInput.oninput = () => {
  $('pxVal').textContent = `${pxInput.value} px`;
  void updateEstimate();
};
fileInput.onchange = async () => {
  photoBitmap = null;
  const f = fileInput.files?.[0];
  const box = document.querySelector('.fileBox')!;
  box.innerHTML = '';
  const b = document.createElement('b');
  const sm = document.createElement('small');
  b.textContent = f ? f.name : 'Choose a photo or file';
  sm.textContent = f ? `${(f.size / 1024).toFixed(f.size < 10240 ? 1 : 0)} KB · tap to change` : 'Photos are shrunk before sending';
  box.append(b, sm);
  if (f && f.type.startsWith('image/')) {
    try { photoBitmap = await createImageBitmap(f); } catch { photoBitmap = null; }
  }
  updateVisibility();
};
volume.oninput = () => {
  $('volumeVal').textContent = `${volume.value}%`;
  if (gain) gain.gain.value = Number(volume.value) / 100;
};
setMode('send');
startHero($<HTMLCanvasElement>('heroCanvas'));
startReveals();
const waterfall = new Waterfall($<HTMLCanvasElement>('waterfall'));

// ------------------------------------------------------------------ session state

let ctx: AudioContext | null = null;
let gain: GainNode | null = null;
let mic: MediaStream | null = null;
let capture: AudioWorkletNode | null = null;
let rx: Receiver | null = null;
let tx: Transmitter | null = null;
let sent: Uint8Array | null = null;
let recording: Float32Array[] = [];
let recorded = 0;
let pump: number | null = null;
let nextPlayTime = 0;
let startedAt = 0;
let firstFrameAt = -1;
let analyser: AnalyserNode | null = null;
const scope = new Float32Array(1024);
const MAX_RECORD = SAMPLE_RATE * 180;

const WORKLET = `
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(2048); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('sd-capture', Capture);
`;

/** The bytes to send for the current choices (photo shrunk, envelope added). */
async function payload(): Promise<{ bytes: Uint8Array; label: string }> {
  const what = whatSel.value;
  if (what === 'text') {
    const text = textInput.value.trim();
    if (!text) throw new Error('type a message first');
    const data = new TextEncoder().encode(text);
    return { bytes: packEnvelope({ name: 'message.txt', mime: 'text/plain;charset=utf-8', data }), label: `a ${data.length}-byte message` };
  }
  if (what === 'photo') {
    const f = fileInput.files?.[0];
    if (!f) throw new Error('choose a photo or file first');
    if (photoBitmap && !originalBox.checked) {
      const c = await compressImage(photoBitmap, Number(pxInput.value));
      compressed = c;
      const ext = c.mime === 'image/webp' ? 'webp' : 'jpg';
      const name = f.name.replace(/\.[^.]*$/, '') + '.' + ext;
      return { bytes: packEnvelope({ name, mime: c.mime, data: c.bytes }), label: `${name} (${c.width}×${c.height}, ${c.bytes.length} bytes)` };
    }
    const data = new Uint8Array(await f.arrayBuffer());
    return { bytes: packEnvelope({ name: f.name, mime: f.type || 'application/octet-stream', data }), label: `${f.name} (${f.size} bytes)` };
  }
  const size = Number(sizeSel.value);
  const r = new Prng(Date.now() & 0xffff);
  const data = Uint8Array.from({ length: size }, () => r.nextU32() & 0xff);
  return { bytes: packEnvelope({ name: `test-${size}.bin`, mime: 'application/octet-stream', data }), label: `${size} bytes of random test data` };
}

/** Airtime for `bytes` with the chosen profile: frames needed × frame length. */
function airtime(bytes: number): number {
  const profile = PROFILES[profileSel.value as keyof typeof PROFILES];
  const t = new Transmitter(new Uint8Array(bytes), { profile, fileId: 1 });
  const frame = FRAME_SECONDS({ rate: profile.rate, length: t.encoder.blockSize + PACKET_HEADER, toneMap: profile.toneMap });
  return (t.blocks + 1) * frame; // +1: typical fountain overhead / one lost frame
}

async function updateEstimate() {
  const seq = ++estimateSeq;
  const el = $('estimate');
  if (modeSel.value === 'receive') { el.textContent = ''; return; }
  try {
    const p = await payload();
    if (seq !== estimateSeq) return;
    if (whatSel.value === 'photo' && compressed && photoBitmap && !originalBox.checked) {
      $<HTMLImageElement>('thumb').src = compressed.url;
    }
    const secs = airtime(p.bytes.length);
    const kb = p.bytes.length / 1024;
    el.textContent = `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB → about ${secs < 90 ? Math.round(secs) + ' s' : (secs / 60).toFixed(1) + ' min'} of sound` +
      (secs > 120 ? '. That is long: shrink the photo or pick a faster profile.' : '');
  } catch (e) {
    if (seq === estimateSeq) el.textContent = '';
  }
}

// ------------------------------------------------------------------ receive progress

type Phase = 'waiting' | 'locking' | 'receiving' | 'done';
const rxs = {
  phase: 'waiting' as Phase, fileId: -1, needed: 0, received: 0, fileLen: 0,
  firstAt: -1, lastAt: -1, ok: 0, bad: 0, levelDb: -120, loudFor: 0,
};
const PHASE_TEXT: Record<Phase, string> = {
  waiting: 'Waiting for sound',
  locking: 'Signal heard · locking on',
  receiving: 'Receiving',
  done: 'Received',
};
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`);

function resetRx() {
  Object.assign(rxs, { phase: 'waiting', fileId: -1, needed: 0, received: 0, fileLen: 0, firstAt: -1, lastAt: -1, ok: 0, bad: 0, loudFor: 0 });
  $('rxSegs').innerHTML = '';
  renderRx();
}

function renderRx() {
  const card = $('rxCard');
  card.dataset.phase = rxs.phase;
  $('rxPhase').textContent = PHASE_TEXT[rxs.phase];
  const pct = rxs.phase === 'done' ? 100 : rxs.needed ? Math.floor((100 * rxs.received) / rxs.needed) : 0;
  $('rxPct').textContent = `${pct}%`;
  $('rxFill').style.width = `${pct}%`;
  $('rxBlocks').textContent = rxs.needed ? `${rxs.received} / ${rxs.needed} blocks` : '– blocks';
  $('rxSize').textContent = rxs.fileLen ? `${fmtBytes(Math.round((rxs.fileLen * pct) / 100))} of ${fmtBytes(rxs.fileLen)}` : '–';
  let eta = '–';
  if (rxs.phase === 'done') eta = 'complete';
  else if (rxs.received >= 2 && rxs.lastAt > rxs.firstAt) {
    // Blocks arrive at a steady rate once frames are flowing.
    const perBlock = (rxs.lastAt - rxs.firstAt) / SAMPLE_RATE / (rxs.received - 1);
    const left = Math.max(0, rxs.needed - rxs.received) * perBlock;
    eta = `~${left < 90 ? Math.ceil(left) + ' s' : (left / 60).toFixed(1) + ' min'} left`;
  }
  $('rxEta').textContent = eta;

  // Segments: one per block, so the bar reads as pieces filling in.
  const segs = $('rxSegs');
  const want = rxs.needed > 0 && rxs.needed <= 80 ? rxs.needed : 0;
  if (segs.childElementCount !== want) segs.innerHTML = '<i></i>'.repeat(want);

  let tip = '';
  if (rxs.phase === 'waiting' && rxs.loudFor > 6) tip = 'Hearing sound, but no SonicDrop signal yet. Is the sender playing?';
  else if (rxs.phase === 'waiting' && running && rxs.levelDb < -60 && recorded > SAMPLE_RATE * 5) tip = 'Very quiet. Turn the sender’s volume up and bring the devices closer.';
  else if (rxs.phase !== 'done' && rxs.bad >= 3 && rxs.bad > rxs.ok) tip = 'Many frames are damaged. Move the devices closer (10–20 cm) or pick a more robust profile on the sender.';
  $('rxTip').textContent = tip;

  if (running && modeSel.value !== 'send') document.title = rxs.phase === 'done' ? '✓ Received · SonicDrop' : rxs.phase === 'receiving' ? `${pct}% · SonicDrop` : 'Listening · SonicDrop';
}

function resetUi() {
  for (const id of ['sDet', 'sOk', 'sBad', 'sHdr']) $(id).textContent = '0';
  for (const id of ['sSnr', 'sDrift', 'sBlocks', 'sSpeed']) $(id).textContent = '–';
  $('progress').style.width = '0';
  $('resultCard').hidden = true;
  $<HTMLImageElement>('preview').hidden = true;
  $('download').hidden = true;
  bandEls.forEach((b) => { b.style.height = '2%'; b.className = ''; });
}

async function start() {
  if (running) return;
  running = true;
  startBtn.disabled = true;
  stopBtn.disabled = false;
  saveWavBtn.disabled = true;
  resetUi();
  resetRx();
  $('rxCard').hidden = modeSel.value === 'send';
  waterfall.clear();
  setState('running');
  recording = [];
  recorded = 0;
  firstFrameAt = -1;
  const mode = modeSel.value as Mode;
  const profile = PROFILES[profileSel.value as keyof typeof PROFILES];

  try {
    // iPhone Safari only lets audio start inside the tap itself, so the audio
    // context is created before anything awaits.
    if (mode !== 'sim') {
      const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
      // 'playback' keeps sending audible with the silent switch on; the mic needs play-and-record.
      if (session) session.type = mode === 'send' ? 'playback' : 'play-and-record';
      ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      void ctx.resume();
    }
    void keepAwake();
    rx = new Receiver();
    if (mode !== 'receive') {
      const p = await payload();
      sent = p.bytes;
      tx = new Transmitter(sent, { profile });
      $('sBlocks').textContent = `0/${tx.blocks}`;
      log(`sending ${p.label} with ${profile.name}: ${tx.blocks} frames needed`);
    } else {
      sent = null;
      tx = null;
    }

    if (mode === 'sim') return runSimulation();

    ctx = ctx!;
    if (ctx.state === 'suspended') await ctx.resume();
    log(`audio context at ${ctx.sampleRate} Hz`);
    if (ctx.sampleRate !== SAMPLE_RATE) throw new Error(`browser gave ${ctx.sampleRate} Hz audio; the modem needs ${SAMPLE_RATE} Hz`);

    if (mode !== 'send') await startMic(ctx);
    if (mode !== 'receive') {
      gain = ctx.createGain();
      gain.gain.value = Number(volume.value) / 100;
      gain.connect(ctx.destination);
      if (mode === 'send') { analyser = ctx.createAnalyser(); analyser.fftSize = 1024; gain.connect(analyser); }
      nextPlayTime = ctx.currentTime + 0.3;
      schedulePlayback();
    }
    startedAt = performance.now();
    pump = window.setInterval(tick, 100);
    setStatus(mode === 'send' ? 'Sending…' : mode === 'receive' ? 'Listening…' : 'Sending to myself…');
  } catch (e) {
    log(`error: ${(e as Error).message}`);
    setStatus(`Error: ${(e as Error).message}`);
    setState('failed');
    await stop();
  }
}

async function startMic(c: AudioContext) {
  mic = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
      sampleRate: SAMPLE_RATE,
    },
  });
  const track = mic.getAudioTracks()[0];
  const st = track.getSettings();
  log(`mic: ${track.label || 'default'}; echoCancellation=${st.echoCancellation} noiseSuppression=${st.noiseSuppression} autoGainControl=${st.autoGainControl} rate=${st.sampleRate ?? '?'}`);
  if (st.echoCancellation || st.noiseSuppression) log('warning: the browser kept voice processing on; it may cancel the signal');
  const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
  await c.audioWorklet.addModule(url);
  capture = new AudioWorkletNode(c, 'sd-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
  capture.port.onmessage = (e: MessageEvent<Float32Array>) => onMic(e.data);
  const silent = c.createGain();
  silent.gain.value = 0;
  c.createMediaStreamSource(mic).connect(capture).connect(silent).connect(c.destination);
}

/** Keep about two seconds of frames queued on the speaker. */
function schedulePlayback() {
  if (!ctx || !tx || !gain) return;
  while (nextPlayTime < ctx.currentTime + 2) {
    const frame = tx.nextFrame();
    const buf = ctx.createBuffer(1, frame.length, SAMPLE_RATE);
    buf.copyToChannel(frame as Float32Array<ArrayBuffer>, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    src.start(Math.max(nextPlayTime, ctx.currentTime + 0.05));
    nextPlayTime = Math.max(nextPlayTime, ctx.currentTime + 0.05) + buf.duration;
  }
}

function tick() {
  schedulePlayback();
  const s = (performance.now() - startedAt) / 1000;
  $('clock').textContent = `${s.toFixed(1)} s`;
  if (analyser) { analyser.getFloatTimeDomainData(scope); waterfall.push(scope); }
  if (tx && modeSel.value === 'send') $('sBlocks').textContent = `sent ${tx.framesSent} (${tx.blocks} needed)`;
}

let micChunks = 0;
function onMic(chunk: Float32Array) {
  if (!rx) return;
  if (recorded < MAX_RECORD) { recording.push(chunk); recorded += chunk.length; }
  let sq = 0;
  for (let i = 0; i < chunk.length; i++) sq += chunk[i] * chunk[i];
  const db = 10 * Math.log10(sq / chunk.length + 1e-12);
  rxs.levelDb = db;
  if (rxs.phase === 'waiting' && db > -45) rxs.loudFor += chunk.length / SAMPLE_RATE;
  $('level').style.width = `${Math.max(0, Math.min(100, ((db + 70) / 70) * 100))}%`;
  if (++micChunks % 2 === 0) waterfall.push(chunk);
  handle(rx.push(chunk));
}

function handle(events: ReceiverEvent[]) {
  if (!rx) return;
  for (const e of events) {
    if (e.type === 'frame') {
      if (firstFrameAt < 0) firstFrameAt = e.at;
      showReport(e.report);
      if (e.ok) rxs.ok++; else rxs.bad++;
      if (e.packet && e.packet.fileId !== rxs.fileId) {
        // A new transfer: start the count again.
        Object.assign(rxs, { fileId: e.packet.fileId, fileLen: e.packet.fileLen, received: 0, needed: 0, firstAt: -1, lastAt: -1, ok: 1, bad: 0 });
        if (rxs.phase === 'done') rxs.phase = 'locking';
      }
      if (rxs.phase === 'waiting') rxs.phase = 'locking';
      if (!e.ok) log(`frame at ${(e.at / SAMPLE_RATE).toFixed(2)} s failed CRC (SNR ${e.report.snrDb} dB)`);
    } else if (e.type === 'progress') {
      $('progress').style.width = `${(100 * e.received) / e.needed}%`;
      if (rxs.phase !== 'done') {
        rxs.phase = 'receiving';
        rxs.received = e.received;
        rxs.needed = e.needed;
        const at = rx.position;
        if (rxs.firstAt < 0) rxs.firstAt = at;
        rxs.lastAt = at;
      }
      $('sBlocks').textContent = `${e.received}/${e.needed}`;
    } else if (e.type === 'file') {
      const secs = (e.at - firstFrameAt) / SAMPLE_RATE;
      $('sSpeed').textContent = `${((e.data.length * 8) / secs / 1000).toFixed(2)} kbps`;
      rxs.phase = 'done';
      rxs.received = rxs.needed;
      navigator.vibrate?.(120);
      showFile(e.data, secs);
      if (modeSel.value !== 'receive') void stop();
    }
  }
  const st = rx.stats;
  if (rxs.phase === 'waiting' && st.detections > 0) rxs.phase = 'locking';
  renderRx();
  $('sDet').textContent = String(st.detections);
  $('sOk').textContent = String(st.framesOk);
  $('sBad').textContent = String(st.framesBad);
  $('sHdr').textContent = String(st.badHeaders);
}

function showReport(r: LinkReport) {
  $('sSnr').textContent = `${r.snrDb} dB`;
  $('sDrift').textContent = `${r.driftPpm} ppm`;
  r.groupSnrDb.forEach((v, g) => {
    bandEls[g].style.height = `${Math.max(2, Math.min(100, (v / 25) * 100))}%`;
    bandEls[g].className = v >= 12 ? 'good' : v >= 6 ? 'ok' : 'poor';
    bandEls[g].title = `${(4.03 + g * 0.516).toFixed(1)}–${(4.03 + (g + 1) * 0.516).toFixed(1)} kHz: ${v} dB`;
  });
}

function showFile(bytes: Uint8Array, secs: number) {
  const env = unpackEnvelope(bytes);
  $('resultCard').hidden = false;
  const result = $('result');
  const match = sent ? sent.length === bytes.length && sent.every((v, i) => v === bytes[i]) : null;
  const name = env?.name ?? 'file.bin';
  const size = env?.data.length ?? bytes.length;
  result.textContent = `${name}: ${size} bytes in ${secs.toFixed(1)} s` + (match === null ? '' : match ? '. Identical to what was sent ✓' : '. DIFFERENT from what was sent ✗');
  result.className = match === false ? 'bad' : 'ok';
  log(result.textContent);
  setStatus(match === false ? 'Received, but corrupted' : 'Received ✓');
  setState(match === false ? 'failed' : 'done');
  if (env) {
    const blob = new Blob([env.data as Uint8Array<ArrayBuffer>], { type: env.mime });
    const url = URL.createObjectURL(blob);
    const a = $<HTMLAnchorElement>('download');
    a.href = url;
    a.download = env.name;
    a.hidden = false;
    if (env.mime.startsWith('text/')) {
      result.textContent = `Message (${secs.toFixed(1)} s): ${new TextDecoder().decode(env.data)}`;
    }
    if (env.mime.startsWith('image/')) {
      const img = $<HTMLImageElement>('preview');
      img.src = url;
      img.hidden = false;
    }
  }
}

function runSimulation() {
  const sc = SCENARIOS[Number(scenarioSel.value)];
  setStatus(`Simulating “${sc.name}”…`);
  const frames = Array.from({ length: Math.ceil(tx!.blocks * 1.6) + 6 }, () => tx!.nextFrame());
  const stream = new Float32Array(frames.reduce((s, f) => s + f.length, 0));
  let o = 0;
  for (const f of frames) { stream.set(f, o); o += f.length; }
  const micSig = simulate(stream, sc, { seed: Date.now() & 0xffff });
  log(`simulated ${(micSig.length / SAMPLE_RATE).toFixed(1)} s of audio through “${sc.name}”`);
  startedAt = performance.now();
  let pos = 0;
  // Feed at 10× real time so progress is visible.
  pump = window.setInterval(() => {
    const n = Math.floor((SAMPLE_RATE / 10) * 10);
    for (let k = 0; k < n && pos < micSig.length && running; k += 2048) {
      onMic(micSig.slice(pos, pos + 2048));
      pos += 2048;
    }
    $('clock').textContent = `${(pos / SAMPLE_RATE).toFixed(1)} s of audio`;
    if (pos >= micSig.length && running) {
      if ($('resultCard').hidden) { setStatus('Simulation ended: file not received'); setState('failed'); }
      void stop();
    }
  }, 100);
}

let wakeLock: { release(): Promise<void> } | null = null;
async function keepAwake() {
  try {
    wakeLock = await (navigator as Navigator & { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen') ?? null;
  } catch { wakeLock = null; }
}

function setState(s: 'running' | 'done' | 'failed' | 'idle') {
  document.body.classList.remove('running', 'done', 'failed');
  if (s !== 'idle') document.body.classList.add(s);
  tabs.forEach((b) => (b.disabled = s === 'running'));
}

function setStatus(s: string) {
  $('status').textContent = s;
}

async function stop() {
  if (!running) return;
  running = false;
  if (pump !== null) clearInterval(pump);
  pump = null;
  mic?.getTracks().forEach((t) => t.stop());
  mic = null;
  capture?.disconnect();
  capture = null;
  void wakeLock?.release().catch(() => {});
  wakeLock = null;
  if (ctx) await ctx.close().catch(() => {});
  ctx = null;
  gain = null;
  analyser = null;
  document.title = 'SonicDrop';
  if (document.body.classList.contains('running')) setState('idle');
  startBtn.disabled = false;
  stopBtn.disabled = true;
  saveWavBtn.disabled = recorded === 0;
  if ($('status').textContent?.endsWith('…')) setStatus('Stopped');
  if (rx) log(`stats: ${JSON.stringify(rx.stats)}`);
}

function saveWav() {
  const all = new Float32Array(recorded);
  let o = 0;
  for (const c of recording) { all.set(c.subarray(0, Math.min(c.length, recorded - o)), o); o += c.length; if (o >= recorded) break; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([encodeWav(all, SAMPLE_RATE) as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }));
  a.download = `sonicdrop-mic-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`;
  a.click();
}

startBtn.onclick = () => void start();
stopBtn.onclick = () => void stop();
saveWavBtn.onclick = saveWav;

// Offline: after the first visit everything is cached, so the page works with
// no network at all (which is the point of a sound-only link).
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('/sw.js').then(
    () => navigator.serviceWorker.ready.then(() => { $('offline').textContent = 'cached · works offline'; }),
    () => {},
  );
}
