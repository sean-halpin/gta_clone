/**
 * Pure offline procedural synthesis for vehicle crash & glass-smash one-shots.
 *
 * Follows game-audio layering practice:
 *  - Crash: falling low thump + band-limited crunch noise + inharmonic metal panel
 *    modes + delayed bounce panel + settling rattle tail + short outdoor early reflections.
 *  - Glass: sharp high-passed crack/snap + car-window pop thump + glass modal fracture
 *    (>2.5kHz, fast decay) + randomized stereo shard pings + scatter tail.
 * Buffers are rendered once at AudioContext startup and replayed with pitch/level
 * variation, keeping the render thread free of synthesis work.
 */

export interface StereoRender {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
}

type Rng = () => number;

function makeRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randRange(rng: Rng, min: number, max: number): number {
  return min + (max - min) * rng();
}

function panGains(pan: number): [number, number] {
  const p = Math.max(-1, Math.min(1, pan));
  const a = ((p + 1) * 0.25) * Math.PI;
  return [Math.cos(a), Math.sin(a)];
}

function addThump(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  f0: number,
  f1: number,
  amp: number,
  tau: number,
  pan: number,
): void {
  const start = Math.max(0, Math.floor(startSec * sr));
  const count = Math.min(left.length - start, Math.floor(tau * 7 * sr));
  if (count <= 0) return;
  const [gl, gr] = panGains(pan);
  let phase = 0;
  for (let i = 0; i < count; i++) {
    const t = i / sr;
    const f = f1 + (f0 - f1) * Math.exp(-t / Math.max(0.005, tau * 0.45));
    phase += (2 * Math.PI * f) / sr;
    const attack = 1 - Math.exp(-t / 0.0015);
    const env = attack * Math.exp(-t / tau);
    const s = Math.sin(phase) * amp * env;
    left[start + i] += s * gl;
    right[start + i] += s * gr;
  }
}

function addModal(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  freq: number,
  amp: number,
  tau: number,
  pan: number,
  phaseOffset: number,
): void {
  if (freq <= 20 || freq >= sr * 0.46 || amp <= 0 || tau <= 0) return;
  const start = Math.max(0, Math.floor(startSec * sr));
  const count = Math.min(left.length - start, Math.floor(tau * 6.5 * sr));
  if (count <= 0) return;
  const [gl, gr] = panGains(pan);
  const w = (2 * Math.PI * freq) / sr;
  for (let i = 0; i < count; i++) {
    const t = i / sr;
    const attack = Math.min(1, t / 0.0007);
    const s = Math.sin(w * i + phaseOffset) * amp * attack * Math.exp(-t / tau);
    left[start + i] += s * gl;
    right[start + i] += s * gr;
  }
}

type FilterKind = 'bandpass' | 'highpass' | 'lowpass';

function addNoiseBurst(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  rng: Rng,
  startSec: number,
  durSec: number,
  attackSec: number,
  decayTau: number,
  gain: number,
  pan: number,
  kind: FilterKind,
  freq: number,
  q: number,
  drive = 1,
): void {
  const start = Math.max(0, Math.floor(startSec * sr));
  const count = Math.min(left.length - start, Math.floor(durSec * sr));
  if (count <= 0 || gain <= 0) return;
  const w0 = (2 * Math.PI * Math.min(sr * 0.45, Math.max(20, freq))) / sr;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const alpha = sin / (2 * Math.max(0.1, q));
  let b0: number;
  let b1: number;
  let b2: number;
  if (kind === 'lowpass') {
    b0 = (1 - cos) * 0.5;
    b1 = 1 - cos;
    b2 = (1 - cos) * 0.5;
  } else if (kind === 'highpass') {
    b0 = (1 + cos) * 0.5;
    b1 = -(1 + cos);
    b2 = (1 + cos) * 0.5;
  } else {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
  }
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;
  const [gl, gr] = panGains(pan);
  let z1 = 0;
  let z2 = 0;
  const normDrive = drive > 1.001 ? 1 / Math.tanh(drive) : 1;
  for (let i = 0; i < count; i++) {
    const t = i / sr;
    const x = rng() * 2 - 1;
    const y = nb0 * x + z1;
    z1 = nb1 * x - na1 * y + z2;
    z2 = nb2 * x - na2 * y;
    const shaped = drive > 1.001 ? Math.tanh(y * drive) * normDrive : y;
    const env = (t < attackSec ? t / Math.max(1e-5, attackSec) : 1) * Math.exp(-t / decayTau);
    const s = shaped * env * gain;
    left[start + i] += s * gl;
    right[start + i] += s * gr;
  }
}

function addOutdoorTail(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  rng: Rng,
  amount: number,
): void {
  if (amount <= 0) return;
  const dryL = left.slice();
  const dryR = right.slice();
  const taps: Array<[number, number]> = [
    [0.011, 0.24],
    [0.019, 0.19],
    [0.031, 0.15],
    [0.047, 0.12],
    [0.071, 0.09],
    [0.103, 0.06],
  ];
  for (const [delaySec, gain] of taps) {
    const offset = Math.floor(delaySec * sr);
    if (offset <= 0 || offset >= left.length) continue;
    const g = amount * gain;
    for (let i = offset; i < left.length; i++) {
      const l = dryL[i - offset];
      const r = dryR[i - offset];
      left[i] += (l * 0.68 + r * 0.32) * g;
      right[i] += (r * 0.68 + l * 0.32) * g;
    }
  }
  // Diffuse street-canyon tail, stereo-decorrelated and high-passed to avoid mud.
  const tailDur = Math.min(0.85, left.length / sr);
  addNoiseBurst(left, right, sr, rng, 0.015, tailDur, 0.02, 0.20, amount * 0.16, -0.6, 'bandpass', 1700, 0.45, 1.0);
  addNoiseBurst(left, right, sr, rng, 0.021, tailDur, 0.02, 0.22, amount * 0.16, 0.6, 'bandpass', 2300, 0.45, 1.0);
}


function addCreakTone(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  rng: Rng,
  startSec: number,
  durSec: number,
  amp: number,
  pan: number,
  f0: number,
  f1: number,
  roughness: number,
): void {
  const start = Math.max(0, Math.floor(startSec * sr));
  const count = Math.min(left.length - start, Math.floor(durSec * sr));
  if (count <= 0 || amp <= 0) return;
  const [gl, gr] = panGains(pan);
  let phase = 0;
  for (let i = 0; i < count; i++) {
    const t = i / sr;
    const frac = t / durSec;
    const freq = f0 + (f1 - f0) * frac + Math.sin(frac * roughness * 18) * (f0 * 0.035);
    phase += (2 * Math.PI * Math.max(30, freq)) / sr;
    // Stick-slip stress envelope: rises then falls with irregular chatter.
    const env = Math.sin(Math.PI * Math.min(1, frac)) * Math.exp(-t * 1.4 / durSec) *
      (0.42 + 0.58 * Math.pow(Math.abs(Math.sin(frac * roughness * 6.2 + 0.4)), 3));
    const s = Math.sin(phase) * amp * env * (0.85 + 0.15 * (rng() * 2 - 1));
    left[start + i] += s * gl;
    right[start + i] += s * gr;
  }
}

function addCrumpleCloud(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  rng: Rng,
  startSec: number,
  spanSec: number,
  grains: number,
  baseGain: number,
): void {
  for (let g = 0; g < grains; g++) {
    const frac = Math.pow(rng(), 1.45);
    const t = startSec + frac * spanSec;
    const decay = Math.max(0.28, 1 - frac * 0.72);
    const amp = baseGain * decay * (0.45 + 0.85 * rng());
    const pan = randRange(rng, -0.78, 0.78);
    if (rng() < 0.78) {
      // Short tearing/crumpling plastic & sheet-metal grain.
      addNoiseBurst(left, right, sr, rng, t, 0.055, 0.0005, randRange(rng, 0.0035, 0.014), amp, pan, 'bandpass', randRange(rng, 430, 3400), randRange(rng, 0.9, 2.8), randRange(rng, 1.6, 2.6));
    } else {
      addModal(left, right, sr, t, randRange(rng, 520, 2300), amp * 0.7, randRange(rng, 0.004, 0.02), pan, randRange(rng, 0, Math.PI * 2));
    }
  }
}

function finalizeStereo(left: Float32Array, right: Float32Array, sr: number, targetPeak: number, fadeOutSec: number, saturate = 0): void {
  const n = left.length;
  let sumL = 0;
  let sumR = 0;
  for (let i = 0; i < n; i++) {
    sumL += left[i];
    sumR += right[i];
  }
  const meanL = sumL / Math.max(1, n);
  const meanR = sumR / Math.max(1, n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let l = left[i] - meanL;
    let r = right[i] - meanR;
    if (saturate > 0) {
      l = Math.tanh(l * saturate);
      r = Math.tanh(r * saturate);
    }
    left[i] = l;
    right[i] = r;
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }
  const scale = peak > 1e-6 ? targetPeak / peak : 1;
  const fadeIn = Math.max(1, Math.floor(0.001 * sr));
  const fadeOut = Math.max(1, Math.floor(fadeOutSec * sr));
  for (let i = 0; i < n; i++) {
    let g = scale;
    if (i < fadeIn) g *= i / fadeIn;
    const rem = n - 1 - i;
    if (rem < fadeOut) g *= rem / fadeOut;
    left[i] *= g;
    right[i] *= g;
  }
}

/** Renders one stereo car-crash variant (severity ~0.4 light body hit → ~1.4 severe structural crash). */
export function renderCarCrash(seed: number, sampleRate = 48000, weight = 1, severity = 1): StereoRender {
  const rng = makeRng((Math.imul(seed | 0, 2654435761) ^ 0x51f15e) >>> 0);
  const sev = Math.max(0.3, Math.min(1.5, severity));
  const sevHeavy = Math.max(0, Math.min(1, (sev - 0.35) / 0.75));
  const dur = 0.42 + sev * 1.22 + randRange(rng, 0, 0.2);
  const n = Math.max(1, Math.floor(dur * sampleRate));
  const left = new Float32Array(n);
  const right = new Float32Array(n);

  // 1. Sync-critical initial contact transient: broadband crack + sharp bracket/metal clicks.
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.045, 0.00035, randRange(rng, 0.0035, 0.006), 0.62 * weight, -0.18, 'highpass', randRange(rng, 2500, 3700), 0.72, 1.8);
  addNoiseBurst(left, right, sampleRate, rng, 0.0004, 0.045, 0.00035, randRange(rng, 0.003, 0.0055), 0.55 * weight, 0.22, 'highpass', randRange(rng, 3100, 4400), 0.72, 1.8);
  const clickCount = 2 + Math.round(sevHeavy * 4);
  for (let k = 0; k < clickCount; k++) {
    addModal(left, right, sampleRate, randRange(rng, 0, 0.004), randRange(rng, 1350, 4300), randRange(rng, 0.10, 0.22), randRange(rng, 0.004, 0.014), randRange(rng, -0.65, 0.65), randRange(rng, 0, Math.PI * 2));
  }

  // 2. Chassis/sub weight: dual-stage falling thump + sub rumble + low body noise.
  const f0 = randRange(rng, 82, 112) * (1.04 - 0.045 * Math.min(1.4, weight)) * (1.08 - 0.10 * sevHeavy);
  const f1 = randRange(rng, 32, 44);
  addThump(left, right, sampleRate, 0.0, f0, f1, 0.96 * weight * (0.78 + 0.22 * sevHeavy), randRange(rng, 0.085, 0.12), 0);
  addThump(left, right, sampleRate, 0.004, f0 * 0.5, f1 * 0.54, 0.58 * weight * (0.62 + 0.38 * sevHeavy), randRange(rng, 0.16, 0.26), 0);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.28, 0.004, randRange(rng, 0.055, 0.08), 0.46 * weight, 0, 'lowpass', randRange(rng, 95, 150), 0.72, 1.9);

  // 3. Broadband crunch / panel boom / high crack (decorrelated stereo layers).
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.32, 0.0015, randRange(rng, 0.058, 0.095), 0.42 * weight, 0, 'bandpass', randRange(rng, 260, 470), 0.68, 2.4);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.28, 0.0015, randRange(rng, 0.065, 0.11), 0.52 * weight, -0.38, 'bandpass', randRange(rng, 650, 1020), 0.78, 2.5);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.28, 0.0015, randRange(rng, 0.06, 0.10), 0.47 * weight, 0.38, 'bandpass', randRange(rng, 850, 1380), 0.82, 2.5);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.12, 0.0008, randRange(rng, 0.018, 0.032), 0.34 * weight, -0.2, 'bandpass', randRange(rng, 1700, 2900), 0.95, 2.0);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.12, 0.0008, randRange(rng, 0.018, 0.032), 0.31 * weight, 0.25, 'bandpass', randRange(rng, 2000, 3200), 0.95, 2.0);

  // 4. Granular crumple cloud (sheet metal/plastic tearing) — dense early, thinning out.
  const grainCount = Math.max(6, Math.round((14 + sevHeavy * 22) * (0.55 + 0.45 * weight)));
  addCrumpleCloud(left, right, sampleRate, rng, 0.012, 0.28 + sevHeavy * 0.18, grainCount, 0.25 * weight * (0.55 + 0.45 * sevHeavy));
  if (sevHeavy > 0.45) {
    addCrumpleCloud(left, right, sampleRate, rng, 0.22, 0.42, Math.round(6 + sevHeavy * 8), 0.12 * weight);
  }

  // 5. Inharmonic metal panel modes (10 modes low-mid + 6 trim/bracket modes upper-mid).
  const base = randRange(rng, 132, 212) * (1.05 - 0.08 * sevHeavy);
  const ratios = [1, 2.22, 3.53, 4.98, 6.61, 8.42, 10.33, 12.4, 14.6, 17.1];
  const modeCount = sevHeavy < 0.5 ? 6 : 10;
  for (let k = 0; k < modeCount; k++) {
    const freq = base * ratios[k] * (1 + randRange(rng, -0.028, 0.028));
    if (freq > sampleRate * 0.42) continue;
    const amp = (0.30 * weight) / Math.pow(k + 1, 0.5) * randRange(rng, 0.8, 1.2) * (0.6 + 0.4 * sevHeavy);
    const tau = randRange(rng, 0.11, 0.32) / (1 + k * 0.2);
    addModal(left, right, sampleRate, randRange(rng, 0, 0.007), freq, amp, tau, randRange(rng, -0.64, 0.64), randRange(rng, 0, Math.PI * 2));
  }
  const trimBase = randRange(rng, 430, 690);
  const trimRatios = [1, 1.71, 2.63, 3.82, 5.21, 6.9];
  for (let k = 0; k < trimRatios.length; k++) {
    const freq = trimBase * trimRatios[k] * (1 + randRange(rng, -0.03, 0.03));
    if (freq > sampleRate * 0.42) continue;
    const amp = (0.11 * weight) / Math.pow(k + 1, 0.55) * randRange(rng, 0.75, 1.2) * (0.55 + 0.45 * sevHeavy);
    const tau = randRange(rng, 0.045, 0.15) / (1 + k * 0.22);
    addModal(left, right, sampleRate, randRange(rng, 0.002, 0.012), freq, amp, tau, randRange(rng, -0.82, 0.82), randRange(rng, 0, Math.PI * 2));
  }

  // 6. Metal stress creaks (stick-slip groans as the structure flexes).
  if (sevHeavy > 0.35) {
    const creaks = 1 + Math.round(sevHeavy * 2);
    for (let c = 0; c < creaks; c++) {
      const start = randRange(rng, 0.035, 0.24);
      const cf0 = randRange(rng, 260, 560);
      addCreakTone(left, right, sampleRate, rng, start, randRange(rng, 0.22, 0.52), 0.085 * weight * (0.6 + 0.4 * sevHeavy), randRange(rng, -0.62, 0.62), cf0, cf0 * randRange(rng, 0.42, 0.66), randRange(rng, 1.5, 3.2));
    }
    addCreakTone(left, right, sampleRate, rng, randRange(rng, 0.08, 0.3), randRange(rng, 0.3, 0.6), 0.07 * weight, randRange(rng, -0.4, 0.4), randRange(rng, 105, 155), randRange(rng, 58, 82), 2.2);
  }

  // 7. Secondary bounces/settling impacts (body rocking back + loose panels catching).
  const bounceCount = sevHeavy < 0.42 ? 1 : sevHeavy < 0.78 ? 2 : 3;
  let bounceTime = randRange(rng, 0.085, 0.155);
  for (let b = 0; b < bounceCount; b++) {
    const scale = 0.50 / (b + 1.15);
    const bBase = base * randRange(rng, 0.84, 1.08);
    addThump(left, right, sampleRate, bounceTime, bBase * 0.58, bBase * 0.33, 0.34 * weight * scale, randRange(rng, 0.055, 0.085), 0);
    addNoiseBurst(left, right, sampleRate, rng, bounceTime, 0.12, 0.0015, randRange(rng, 0.03, 0.055), 0.34 * weight * scale, randRange(rng, -0.3, 0.3), 'bandpass', randRange(rng, 520, 980), 0.8, 2.1);
    for (let k = 0; k < 5; k++) {
      const freq = bBase * ratios[k] * (1 + randRange(rng, -0.035, 0.035));
      if (freq > sampleRate * 0.42) continue;
      const amp = (0.16 * weight * scale) / Math.pow(k + 1, 0.58) * randRange(rng, 0.75, 1.2);
      const tau = randRange(rng, 0.06, 0.16) / (1 + k * 0.25);
      addModal(left, right, sampleRate, bounceTime + randRange(rng, 0, 0.01), freq, amp, tau, randRange(rng, -0.72, 0.72), randRange(rng, 0, Math.PI * 2));
    }
    bounceTime += randRange(rng, 0.13, 0.27);
  }

  // 8. Settling metallic/plastic rattles, debris ticks & loose-part flutter.
  const rattleCount = Math.max(4, Math.round(6 + sevHeavy * 10));
  const rattleSpan = Math.min(dur * 0.78, 0.55 + sevHeavy * 0.85);
  for (let i = 0; i < rattleCount; i++) {
    const frac = Math.pow(rng(), 1.55);
    const t = 0.10 + frac * rattleSpan;
    const amp = (0.17 / (1 + i * 0.42)) * randRange(rng, 0.55, 1.15) * Math.max(0.3, 1 - frac * 0.55) * (0.72 + 0.42 * sevHeavy);
    const pan = randRange(rng, -0.86, 0.86);
    if (rng() < 0.55) {
      addNoiseBurst(left, right, sampleRate, rng, t, 0.075, 0.0008, randRange(rng, 0.007, 0.022), amp, pan, 'bandpass', randRange(rng, 900, 3800), randRange(rng, 1.2, 3.6), 1.4);
    } else {
      addModal(left, right, sampleRate, t, randRange(rng, 1200, 4600), amp * 0.85, randRange(rng, 0.012, 0.052), pan, randRange(rng, 0, Math.PI * 2));
    }
    // Occasional double-click flutter from a loose bracket.
    if (rng() < 0.22) {
      addNoiseBurst(left, right, sampleRate, rng, t + randRange(rng, 0.02, 0.055), 0.055, 0.0008, randRange(rng, 0.005, 0.015), amp * 0.55, randRange(rng, -0.7, 0.7), 'bandpass', randRange(rng, 1100, 4200), randRange(rng, 1.4, 4.0), 1.35);
    }
  }
  // Faint high tink/plastic ticks (separate from full glass-pane smash audio).
  const tinkleCount = 3 + Math.round(sevHeavy * 4);
  for (let i = 0; i < tinkleCount; i++) {
    addModal(left, right, sampleRate, 0.025 + rng() * (0.25 + sevHeavy * 0.35), randRange(rng, 2600, 5800), randRange(rng, 0.02, 0.05) * (0.6 + 0.4 * sevHeavy), randRange(rng, 0.006, 0.02), randRange(rng, -0.78, 0.78), randRange(rng, 0, Math.PI * 2));
  }

  addOutdoorTail(left, right, sampleRate, rng, 0.16 + sevHeavy * 0.05);
  finalizeStereo(left, right, sampleRate, 0.94, 0.11, 1.08);
  return { left, right, sampleRate };
}

/** Renders one stereo car-window glass-smash variant. */
export function renderGlassSmash(seed: number, sampleRate = 48000, brightness = 1): StereoRender {
  const rng = makeRng((Math.imul(seed | 0, 2246822519) ^ 0x9e3779b9) >>> 0);
  const dur = 1.15 + randRange(rng, 0, 0.28);
  const n = Math.max(1, Math.floor(dur * sampleRate));
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const bright = Math.max(0.8, Math.min(1.25, brightness));

  // 1. Sharp crack / electric snap transient (0-20ms high treble).
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.055, 0.0004, 0.0075, 0.72, -0.12, 'highpass', 3200, 0.72, 1.7);
  addNoiseBurst(left, right, sampleRate, rng, 0.0008, 0.055, 0.0004, 0.009, 0.64, 0.18, 'highpass', 4300, 0.72, 1.7);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.02, 0.0002, 0.0022, 0.42, 0, 'bandpass', 5200 * bright, 4.5, 1.4);
  for (let k = 0; k < 4; k++) {
    addModal(left, right, sampleRate, randRange(rng, 0, 0.004), randRange(rng, 2900, 6400) * bright, randRange(rng, 0.24, 0.42), randRange(rng, 0.003, 0.008), randRange(rng, -0.5, 0.5), randRange(rng, 0, Math.PI * 2));
  }

  // 2. Car-window pop/thump (small-explosion weight under the crack, no low-end mud).
  addThump(left, right, sampleRate, 0.0, randRange(rng, 150, 190), randRange(rng, 64, 84), 0.36, randRange(rng, 0.034, 0.055), 0);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.12, 0.001, 0.028, 0.26, 0, 'bandpass', 380, 0.62, 1.25);

  // 3. Glass fracture modes (>2500Hz, fast damping) + crackle bursts.
  const base = randRange(rng, 2550, 3250) * bright;
  const ratios = [1, 1.48, 2.06, 2.74];
  for (let k = 0; k < ratios.length; k++) {
    const freq = base * ratios[k] * (1 + randRange(rng, -0.035, 0.035));
    if (freq > sampleRate * 0.45) continue;
    const amp = (0.23 / (1 + k * 0.42)) * randRange(rng, 0.8, 1.15);
    const tau = randRange(rng, 0.034, 0.13) / (1 + k * 0.16);
    addModal(left, right, sampleRate, randRange(rng, 0.002, 0.018), freq, amp, tau, randRange(rng, -0.6, 0.6), randRange(rng, 0, Math.PI * 2));
  }
  const crackles = Math.floor(randRange(rng, 4, 8));
  for (let k = 0; k < crackles; k++) {
    const t = randRange(rng, 0.004, 0.058);
    addNoiseBurst(left, right, sampleRate, rng, t, 0.03, 0.0005, randRange(rng, 0.003, 0.0085), randRange(rng, 0.24, 0.5), randRange(rng, -0.75, 0.75), 'bandpass', randRange(rng, 3400, 9000) * bright, randRange(rng, 1.6, 4.2), 1.35);
  }

  // 4. Randomized stereo shard scatter tail (power-law density, high-frequency tinkles).
  const shardCount = Math.floor(randRange(rng, 36, 54));
  for (let i = 0; i < shardCount; i++) {
    const t = 0.075 + Math.pow(rng(), 1.55) * 0.84;
    const amp = (0.11 + 0.15 * rng()) * Math.max(0.28, 1 - t * 0.62);
    const pan = randRange(rng, -0.88, 0.88);
    if (rng() < 0.72) {
      addModal(left, right, sampleRate, t, randRange(rng, 2350, 9200) * bright, amp, randRange(rng, 0.0045, 0.024), pan, randRange(rng, 0, Math.PI * 2));
    } else {
      addNoiseBurst(left, right, sampleRate, rng, t, 0.032, 0.0004, randRange(rng, 0.0025, 0.007), amp * 1.25, pan, 'bandpass', randRange(rng, 3900, 11000) * bright, randRange(rng, 1.5, 4.0), 1.25);
    }
  }

  // 5. Scattered glass settling noise on seats/floor + short outdoor reflections.
  addNoiseBurst(left, right, sampleRate, rng, 0.075, 0.86, 0.04, 0.21, 0.085, -0.52, 'bandpass', 3100 * bright, 0.5, 1.05);
  addNoiseBurst(left, right, sampleRate, rng, 0.095, 0.86, 0.04, 0.23, 0.085, 0.52, 'bandpass', 4200 * bright, 0.5, 1.05);
  addOutdoorTail(left, right, sampleRate, rng, 0.11);
  finalizeStereo(left, right, sampleRate, 0.9, 0.06);
  return { left, right, sampleRate };
}

/** Renders one metallic lamp-post/hydrant clang variant. */
export function renderMetalClang(seed: number, sampleRate = 48000): StereoRender {
  const rng = makeRng((Math.imul(seed | 0, 3266489917) ^ 0x7f4a7c15) >>> 0);
  const dur = 0.85 + randRange(rng, 0, 0.25);
  const n = Math.max(1, Math.floor(dur * sampleRate));
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const base = randRange(rng, 260, 380);
  const ratios = [1, 2.27, 3.62, 5.15, 6.9, 9.1];
  addThump(left, right, sampleRate, 0.0, randRange(rng, 190, 260), 78, 0.42, 0.06, 0);
  addNoiseBurst(left, right, sampleRate, rng, 0.0, 0.12, 0.0008, 0.022, 0.34, 0, 'bandpass', 1400, 1.1, 1.6);
  for (let k = 0; k < ratios.length; k++) {
    const freq = base * ratios[k] * (1 + randRange(rng, -0.02, 0.02));
    if (freq > sampleRate * 0.42) continue;
    const amp = (0.28 / Math.pow(k + 1, 0.5)) * randRange(rng, 0.8, 1.15);
    const tau = randRange(rng, 0.12, 0.32) / (1 + k * 0.18);
    addModal(left, right, sampleRate, randRange(rng, 0, 0.004), freq, amp, tau, randRange(rng, -0.5, 0.5), randRange(rng, 0, Math.PI * 2));
  }
  addOutdoorTail(left, right, sampleRate, rng, 0.14);
  finalizeStereo(left, right, sampleRate, 0.9, 0.06);
  return { left, right, sampleRate };
}

/** Builds variant banks once at AudioContext startup. */
export function buildImpactVariantBank(sampleRate: number): {
  crashes: StereoRender[];
  lightCrashes: StereoRender[];
  glass: StereoRender[];
  clangs: StereoRender[];
} {
  const crashes: StereoRender[] = [];
  for (let i = 0; i < 6; i++) {
    crashes.push(renderCarCrash(101 + i * 37, sampleRate, 0.92 + i * 0.05, 0.92 + i * 0.075));
  }
  const lightCrashes: StereoRender[] = [];
  for (let i = 0; i < 4; i++) {
    lightCrashes.push(renderCarCrash(401 + i * 43, sampleRate, 0.68 + i * 0.06, 0.42 + i * 0.055));
  }
  const glass: StereoRender[] = [];
  for (let i = 0; i < 5; i++) glass.push(renderGlassSmash(211 + i * 53, sampleRate, 0.94 + i * 0.03));
  const clangs: StereoRender[] = [];
  for (let i = 0; i < 3; i++) clangs.push(renderMetalClang(307 + i * 41, sampleRate));
  return { crashes, lightCrashes, glass, clangs };
}
