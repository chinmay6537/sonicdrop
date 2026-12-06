// Visuals: animated hero (a living spectrum of 176 tones swept by a chirp),
// a live spectrum waterfall for the console, scroll reveals and counters.

import { fft } from '../src/dsp/fft.ts';
import { SAMPLE_RATE } from '../src/modem/params.ts';

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const CYAN = [54, 228, 255];

/** Hero: the data band as a field of animated tones, swept by a chirp. */
export function startHero(canvas: HTMLCanvasElement) {
  const g = canvas.getContext('2d')!;
  let w = 0, h = 0, dpr = 1, visible = true, raf = 0;
  let mx = -1, my = -1;
  const N = 176;
  const seeds = Array.from({ length: N }, (_, i) => [Math.sin(i * 12.9898) * 43758.5 % 1, Math.cos(i * 78.233) * 12345.6 % 1]);

  const resize = () => {
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  addEventListener('resize', resize);
  addEventListener('pointermove', (e) => { const r = canvas.getBoundingClientRect(); mx = e.clientX - r.left; my = e.clientY - r.top; });
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    if (visible && !raf && !reduced) raf = requestAnimationFrame(frame);
  }).observe(canvas);

  function draw(t: number) {
    g.clearRect(0, 0, w, h);
    const base = h * (w < 720 ? 0.9 : 0.78);
    const left = w * 0.04, span = w * 0.92, step = span / N;
    const sweep = ((t / 4200) % 1.35) * span + left; // chirp position
    // flowing carrier waves
    for (let k = 0; k < 3; k++) {
      g.beginPath();
      for (let x = 0; x <= w; x += 6) {
        const y = h * (0.42 + k * 0.08) + Math.sin(x / (90 + k * 40) + t / (900 + k * 300)) * (18 + k * 10) * Math.sin(t / 3000 + k);
        x === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.strokeStyle = `rgba(${CYAN}, ${0.07 + k * 0.03})`;
      g.lineWidth = 1;
      g.stroke();
    }
    // the 176 tones
    const stride = Math.max(1, Math.ceil(4 / step));
    for (let i = 0; i < N; i += stride) {
      const x = left + i * step;
      const [a, b] = seeds[i];
      let amp = 0.25 + 0.35 * (0.5 + 0.5 * Math.sin(t / (700 + a * 900) + b * 20)) * (0.6 + 0.4 * Math.sin(t / 2300 + i / 9));
      const near = Math.abs(x - sweep);
      if (near < 60) amp += (1 - near / 60) * 0.5;
      if (mx >= 0) { const d = Math.hypot(x - mx, base - my); if (d < 160) amp += (1 - d / 160) * 0.35; }
      const bh = amp * h * 0.36;
      const alpha = 0.18 + amp * 0.5;
      const grad = g.createLinearGradient(0, base - bh, 0, base);
      grad.addColorStop(0, `rgba(${CYAN}, ${alpha})`);
      grad.addColorStop(1, `rgba(${CYAN}, 0.02)`);
      g.fillStyle = grad;
      g.fillRect(x, base - bh, Math.max(1, step * stride * 0.55), bh);
      // reflection
      g.fillStyle = `rgba(${CYAN}, ${alpha * 0.12})`;
      g.fillRect(x, base + 2, Math.max(1, step * stride * 0.55), bh * 0.25);
    }
    // chirp scan line
    if (sweep < left + span) {
      const sg = g.createLinearGradient(sweep - 80, 0, sweep, 0);
      sg.addColorStop(0, `rgba(${CYAN}, 0)`);
      sg.addColorStop(1, `rgba(${CYAN}, 0.22)`);
      g.fillStyle = sg;
      g.fillRect(sweep - 80, h * 0.2, 80, base - h * 0.2);
      g.fillStyle = `rgba(${CYAN}, 0.9)`;
      g.fillRect(sweep, h * 0.2, 1.5, base - h * 0.2);
    }
    g.fillStyle = `rgba(${CYAN}, 0.25)`;
    g.fillRect(left, base, span, 1);
  }

  function frame(t: number) {
    raf = 0;
    if (!visible || document.hidden) return;
    draw(t);
    raf = requestAnimationFrame(frame);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && visible && !raf && !reduced) raf = requestAnimationFrame(frame); });
  if (reduced) draw(1200);
  else raf = requestAnimationFrame(frame);
}

/** Scrolling spectrogram: frequency across (0–16 kHz), time flowing down. */
export class Waterfall {
  private g: CanvasRenderingContext2D;
  private re = new Float64Array(1024);
  private im = new Float64Array(1024);
  private win = Float64Array.from({ length: 1024 }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 1023));
  private row: ImageData | null = null;
  private maxBin = Math.round((16000 / SAMPLE_RATE) * 1024);
  private canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d', { willReadFrequently: false })!;
    const fit = () => {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      canvas.width = Math.round(canvas.clientWidth * dpr);
      canvas.height = Math.round(canvas.clientHeight * dpr);
      this.row = null;
      this.clear();
    };
    fit();
    addEventListener('resize', fit);
  }

  clear() {
    const { g, canvas } = this;
    g.fillStyle = '#020407';
    g.fillRect(0, 0, canvas.width, canvas.height);
    this.guides();
  }

  private guides() {
    const { g, canvas } = this;
    g.fillStyle = 'rgba(54, 228, 255, 0.25)';
    for (const f of [4000, 12000]) g.fillRect(Math.round((f / 16000) * canvas.width), 0, 1, canvas.height);
  }

  /** Add one row from a block of samples (uses the last 1024). */
  push(x: Float32Array) {
    const { g, canvas, re, im, win } = this;
    const n = 1024, off = Math.max(0, x.length - n);
    for (let i = 0; i < n; i++) { re[i] = (x[off + i] ?? 0) * win[i]; im[i] = 0; }
    fft(re, im);
    const W = canvas.width, rowH = Math.max(1, Math.round(canvas.height / 120));
    if (!this.row || this.row.width !== W) this.row = g.createImageData(W, 1);
    const d = this.row.data;
    for (let px = 0; px < W; px++) {
      const bin = Math.min(this.maxBin, Math.floor((px / W) * this.maxBin));
      const amp = Math.hypot(re[bin], im[bin]) / 256; // Hann-window sine amplitude
      let v = (20 * Math.log10(amp + 1e-9) + 90) / 65; // −90…−25 dBFS → 0…1
      v = Math.max(0, Math.min(1, v));
      // black → teal → cyan → white
      d[px * 4] = v < 0.7 ? 20 * v : 54 + (v - 0.7) * 670;
      d[px * 4 + 1] = v < 0.7 ? 300 * v : 228 + (v - 0.7) * 90;
      d[px * 4 + 2] = v < 0.7 ? 360 * v : 255;
      d[px * 4 + 3] = 255;
    }
    g.drawImage(canvas, 0, rowH);
    for (let r = 0; r < rowH; r++) g.putImageData(this.row, 0, r);
    this.guides();
  }
}

/** Fade sections in as they scroll into view; count numbers up. */
export function startReveals() {
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add('in');
      io.unobserve(e.target);
    }
  }, { threshold: 0.2 });
  document.querySelectorAll('.reveal').forEach((el) => io.observe(el));

  if (reduced) return;
  document.querySelectorAll<HTMLElement>('[data-count]').forEach((el) => {
    const target = Number(el.dataset.count);
    const dec = Number(el.dataset.dec ?? 0);
    const t0 = performance.now() + 300;
    const tick = (t: number) => {
      const p = Math.min(1, Math.max(0, (t - t0) / 1400));
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = (target * eased).toFixed(dec);
      if (p < 1) requestAnimationFrame(tick);
    };
    el.textContent = (0).toFixed(dec);
    requestAnimationFrame(tick);
  });
}
