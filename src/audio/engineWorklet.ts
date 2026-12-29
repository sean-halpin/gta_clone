/**
 * Self-contained AudioWorkletProcessor implementing a simulation-grade
 * BMW 3.0L Twin-Turbo Inline-6 (S58/B58) + tyre + brake + horn + street-canyon DSP engine.
 *
 * Loaded via Blob URL so Vite dev/prod builds never need extra worker/asset path config.
 */
export const ENGINE_WORKLET_NAME = 'bmw-i6-vehicle-audio';

export const ENGINE_WORKLET_CODE = /* js */ `
class BmwI6Processor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'rpm', defaultValue: 900, minValue: 0, maxValue: 9000, automationRate: 'k-rate' },
      { name: 'throttle', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'load', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'boost', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'shiftCut', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'shiftBark', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'brakePressure', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'absActive', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'speedKmh', defaultValue: 0, minValue: 0, maxValue: 350, automationRate: 'k-rate' },
      { name: 'slipLat', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'slipLong', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'skidIntensity', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'contactSlipSpeed', defaultValue: 0, minValue: 0, maxValue: 40, automationRate: 'k-rate' },
      { name: 'wheelLoad', defaultValue: 0.7, minValue: 0, maxValue: 2, automationRate: 'k-rate' },
      { name: 'bumpImpulse', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'hornActive', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'canyonFactor', defaultValue: 0.65, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'engineMix', defaultValue: 0.85, minValue: 0, maxValue: 1.5, automationRate: 'k-rate' },
      { name: 'exhaustMix', defaultValue: 0.8, minValue: 0, maxValue: 1.5, automationRate: 'k-rate' },
      { name: 'turboMix', defaultValue: 0.55, minValue: 0, maxValue: 1.5, automationRate: 'k-rate' },
      { name: 'tyreMix', defaultValue: 0.75, minValue: 0, maxValue: 1.5, automationRate: 'k-rate' },
      { name: 'brakeMix', defaultValue: 0.65, minValue: 0, maxValue: 1.5, automationRate: 'k-rate' },
      { name: 'canyonMix', defaultValue: 0.5, minValue: 0, maxValue: 1.5, automationRate: 'k-rate' },
    ];
  }

  constructor() {
    super();
    this.sr = sampleRate;
    this.invSr = 1 / this.sr;

    // Smoothed k-rate state
    this.sRpm = 900;
    this.sThr = 0;
    this.sLoad = 0;
    this.sBoost = 0;
    this.sCut = 0;
    this.sBark = 0;
    this.sBrake = 0;
    this.sSpeed = 0;
    this.sSlipLat = 0;
    this.sSlipLong = 0;
    this.sSkid = 0;
    this.sSlipSpd = 0;
    this.sWLoad = 0.7;
    this.sCanyon = 0.65;
    this.prevThr = 0;

    // Crankshaft phase 0..720 deg (I6 firing order 1-5-3-6-2-4 at 120° intervals)
    this.crankDeg = 0;
    this.cylEnv = new Float32Array(6);
    this.cylFreq = new Float32Array(6);
    this.jitter = 1.0;

    // Dual short exhaust waveguide/comb resonances
    this.combLenL = Math.max(16, Math.round(this.sr * 0.0073));
    this.combLenR = Math.max(16, Math.round(this.sr * 0.0091));
    this.combL = new Float32Array(this.combLenL);
    this.combR = new Float32Array(this.combLenR);
    this.combIdxL = 0;
    this.combIdxR = 0;

    // Stereo street canyon slapback (~24ms L, ~37ms R)
    this.revLenL = Math.max(64, Math.round(this.sr * 0.024));
    this.revLenR = Math.max(64, Math.round(this.sr * 0.037));
    this.revBufL = new Float32Array(this.revLenL);
    this.revBufR = new Float32Array(this.revLenR);
    this.revIdxL = 0;
    this.revIdxR = 0;
    this.revLpL = 0;
    this.revLpR = 0;

    // Filter states (one-pole & SVF bandpass)
    this.rng = 0x13579bdf;
    this.intakeLp = 0;
    this.exhaustLp = 0;
    this.roadLp = 0;
    this.cavityPhase = 0;
    this.turboPhase = 0;
    this.blowoffEnv = 0;
    this.burbleEnv = 0;
    this.bumpEnv = 0;
    this.bumpPhase = 0;
    this.limiterPhase = 0;
    this.absPhase = 0;
    this.hornPhase1 = 0;
    this.hornPhase2 = 0;
    this.hornEnv = 0;
    this.hornLp = 0;
    this.prevBump = 0;

    // 3 detuned tyre-squeal bandpass SVF states (never raw sine waves)
    this.svfLow = new Float32Array(4);
    this.svfBand = new Float32Array(4);
    // 0: scrub (~680Hz), 1..3: squeal (980, 1290, 1610Hz)
    this.squealLp = 0;
    this.brakeLp = 0;
    this.brakeGroanPhase = 0;
    this.brakeSqueakBand = 0;
    this.brakeSqueakLow = 0;

    this.reportCounter = 0;
  }

  noise() {
    let x = this.rng;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return (this.rng / 2147483648) - 1;
  }

  svfBP(idx, input, freq, q) {
    const f = Math.min(0.85, 2 * Math.sin(Math.PI * Math.min(freq, this.sr * 0.35) * this.invSr));
    let low = this.svfLow[idx] + f * this.svfBand[idx];
    const high = input - low - q * this.svfBand[idx];
    let band = this.svfBand[idx] + f * high;
    // Denormal guard
    if (Math.abs(low) < 1e-18) low = 0;
    if (Math.abs(band) < 1e-18) band = 0;
    this.svfLow[idx] = low;
    this.svfBand[idx] = band;
    return band;
  }

  process(inputs, outputs, parameters) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const n = outL.length;

    const pRpm = parameters.rpm[0];
    const pThr = parameters.throttle[0];
    const pLoad = parameters.load[0];
    const pBoost = parameters.boost[0];
    const pCut = parameters.shiftCut[0];
    const pBark = parameters.shiftBark[0];
    const pBrake = parameters.brakePressure[0];
    const pAbs = parameters.absActive[0];
    const pSpeed = parameters.speedKmh[0];
    const pSlipLat = parameters.slipLat[0];
    const pSlipLong = parameters.slipLong[0];
    const pSkid = parameters.skidIntensity[0];
    const pSlipSpd = parameters.contactSlipSpeed[0];
    const pWLoad = parameters.wheelLoad[0];
    const pBump = parameters.bumpImpulse[0];
    const pHorn = parameters.hornActive[0];
    const pCanyon = parameters.canyonFactor[0];

    const gEng = parameters.engineMix[0];
    const gExh = parameters.exhaustMix[0];
    const gTurbo = parameters.turboMix[0];
    const gTyre = parameters.tyreMix[0];
    const gBrake = parameters.brakeMix[0];
    const gCanyon = parameters.canyonMix[0];

    // Trigger blow-off valve release on sharp throttle lift while boosted
    if (this.prevThr > 0.55 && pThr < 0.2 && this.sBoost > 0.25) {
      this.blowoffEnv = Math.max(this.blowoffEnv, this.sBoost);
    }
    this.prevThr = pThr;

    // Trigger curb/suspension thump impulse
    if (pBump > 0.15 && pBump > this.prevBump + 0.08) {
      this.bumpEnv = Math.min(1, this.bumpEnv + pBump * 0.9);
      this.bumpPhase = 0;
    }
    this.prevBump = pBump;

    const smFast = 1 - Math.exp(-this.invSr * 90);
    const smMed = 1 - Math.exp(-this.invSr * 24);
    const smSlow = 1 - Math.exp(-this.invSr * 12);
    const smSqUp = 1 - Math.exp(-this.invSr * 25);   // ~40ms attack
    const smSqDown = 1 - Math.exp(-this.invSr * 5.5); // ~180ms release

    const cylFiringAngles = [0, 120, 240, 360, 480, 600]; // 1-5-3-6-2-4
    const cylDecay = Math.exp(-this.invSr * 52);

    for (let i = 0; i < n; i++) {
      // Per-sample exponential smoothing (zero zipper noise / main-thread stepping)
      this.sRpm += (pRpm - this.sRpm) * smFast;
      this.sThr += (pThr - this.sThr) * smFast;
      this.sLoad += (pLoad - this.sLoad) * smMed;
      this.sBoost += (pBoost - this.sBoost) * smMed;
      this.sCut += (pCut - this.sCut) * smFast;
      this.sBark += (pBark - this.sBark) * smFast;
      this.sBrake += (pBrake - this.sBrake) * smFast;
      this.sSpeed += (pSpeed - this.sSpeed) * smSlow;
      this.sSlipLat += (pSlipLat - this.sSlipLat) * smMed;
      this.sSlipLong += (pSlipLong - this.sSlipLong) * smMed;
      this.sSkid += (pSkid - this.sSkid) * (pSkid > this.sSkid ? smSqUp : smSqDown);
      this.sSlipSpd += (pSlipSpd - this.sSlipSpd) * smMed;
      this.sWLoad += (pWLoad - this.sWLoad) * smSlow;
      this.sCanyon += (pCanyon - this.sCanyon) * smSlow;

      const rpmNorm = Math.min(1.1, Math.max(0, (this.sRpm - 700) / 6500));
      const wn = this.noise();

      // === 1. BMW 3.0L Inline-6 Crankshaft Synthesis ===
      // 1 rev = 360 deg; 4-stroke cycle = 720 deg -> deg/sec = rpm * 6
      const degPerSample = this.sRpm * 6 * this.invSr;
      const prevDeg = this.crankDeg;
      let nextDeg = prevDeg + degPerSample;
      if (nextDeg >= 720) nextDeg -= 720;

      // Soft-cut rev limiter (~20 Hz) near 7,150 RPM
      let limGain = 1;
      if (this.sRpm > 7080) {
        this.limiterPhase += 20 * this.invSr;
        if (this.limiterPhase >= 1) this.limiterPhase -= 1;
        limGain = this.limiterPhase < 0.45 ? 0.2 : 1.0;
      } else {
        this.limiterPhase = 0;
      }

      // Check sub-sample cylinder firings across 0..720 deg
      let bankL = 0;
      let bankR = 0;
      for (let c = 0; c < 6; c++) {
        const ang = cylFiringAngles[c];
        const crossed = nextDeg >= prevDeg
          ? (prevDeg <= ang && nextDeg > ang)
          : (prevDeg <= ang || nextDeg > ang);
        if (crossed) {
          const idleJitterAmt = 0.032 * (1 - Math.min(1, rpmNorm * 1.8)) + 0.008;
          this.jitter = 1 + wn * idleJitterAmt;
          const bankTrim = c < 3 ? 1.0 : 0.96; // Twin-scroll bank 1-3 vs 4-6 offset
          this.cylEnv[c] = (0.65 + this.sLoad * 0.65) * this.jitter * bankTrim * limGain;
          this.cylFreq[c] = 1;
        }
        const env = this.cylEnv[c] * cylDecay;
        this.cylEnv[c] = env < 1e-12 ? 0 : env;
        const pulse = this.cylEnv[c] * Math.tanh(this.cylEnv[c] * 2.2);
        if (c < 3) bankL += pulse;
        else bankR += pulse;
      }
      this.crankDeg = nextDeg;

      // Continuous harmonic orders (1.5, 3rd fundamental, 6th, 9th) for a warm, creamy I6 tone
      const crankRad = this.crankDeg * (Math.PI / 180);
      const ord15 = Math.sin(crankRad * 1.5);
      const ord3 = Math.sin(crankRad * 3.0);
      const ord6 = Math.sin(crankRad * 6.0);
      const ord9 = Math.sin(crankRad * 9.0);
      const ord12 = Math.sin(crankRad * 12.0);
      const harmonicCore =
        ord3 * (0.58 + this.sLoad * 0.22) +
        ord15 * (0.20 + this.sLoad * 0.14) +
        ord6 * (0.24 + rpmNorm * 0.18) +
        ord9 * (0.09 + rpmNorm * 0.12) +
        ord12 * (0.03 + rpmNorm * 0.06);

      const cutDip = 1 - this.sCut * 0.78;
      const barkBoost = 1 + this.sBark * 0.72;
      // Emphasize clean harmonic orders at idle; blend cylinder transients smoothly under load.
      const pulseBlend = 0.14 + this.sLoad * 0.28 + rpmNorm * 0.12;
      const rawEng = (harmonicCore * 0.78 + (bankL + bankR) * pulseBlend) * cutDip * barkBoost * limGain;

      // Intake airbox roar STRICTLY gated by throttle/load (ZERO white noise at idle!)
      const intakeGain = (this.sLoad * this.sLoad) * (0.04 + rpmNorm * 0.32);
      this.intakeLp += (wn * intakeGain - this.intakeLp) * (0.09 + rpmNorm * 0.14);

      // Dual short exhaust waveguide/comb resonances (gentle warm body, no noisy ringing)
      const combInL = rawEng + bankL * 0.12 + wn * this.sBark * 0.14;
      const combInR = rawEng + bankR * 0.12 + wn * this.sBark * 0.11;
      const cOutL = this.combL[this.combIdxL];
      const cOutR = this.combR[this.combIdxR];
      this.combL[this.combIdxL] = Math.tanh(combInL + cOutL * 0.24);
      this.combR[this.combIdxR] = Math.tanh(combInR + cOutR * 0.22);
      this.combIdxL = (this.combIdxL + 1) % this.combLenL;
      this.combIdxR = (this.combIdxR + 1) % this.combLenR;

      // Stochastic overrun burble/crackle on high-RPM lift-off
      if (this.sThr < 0.08 && this.sRpm > 2900 && this.sSpeed > 18) {
        if (Math.abs(wn) > 0.965) {
          this.burbleEnv = Math.min(1, this.burbleEnv + 0.55 + rpmNorm * 0.35);
        }
      }
      this.burbleEnv *= Math.exp(-this.invSr * 38);
      const burble = this.burbleEnv * (wn * 0.65 + ord3 * 0.35) * 0.38;

      const exhaustL = Math.tanh((cOutL * 0.7 + burble) * (1.25 + this.sLoad * 0.8));
      const exhaustR = Math.tanh((cOutR * 0.7 + burble * 0.9) * (1.25 + this.sLoad * 0.8));
      this.exhaustLp += ((exhaustL + exhaustR) * 0.5 - this.exhaustLp) * 0.18;

      // === 2. Twin-Turbo Spool Whistle + Diverter Valve ===
      const turboFreq = 1650 + this.sBoost * 2600 + rpmNorm * 650;
      this.turboPhase += turboFreq * this.invSr;
      if (this.turboPhase >= 1) this.turboPhase -= 1;
      const whistle = Math.sin(this.turboPhase * Math.PI * 2) * this.sBoost * this.sBoost * 0.055;
      this.blowoffEnv *= Math.exp(-this.invSr * 6.5);
      const diverter = this.blowoffEnv * this.svfBP(0, wn, 2200, 0.35) * 0.16;
      const turboSig = (whistle + diverter) * gTurbo;

      // === 3. Non-Jarring 3-Layer Tyre & Road ===
      const spdNorm = Math.min(1, this.sSpeed / 160);
      // Layer 1: Asphalt rumble + ~220Hz cavity hum + curb/bump thump
      this.roadLp += (wn * spdNorm * 0.42 - this.roadLp) * (0.04 + spdNorm * 0.09);
      this.cavityPhase += (195 + spdNorm * 55) * this.invSr;
      if (this.cavityPhase >= 1) this.cavityPhase -= 1;
      const cavity = Math.sin(this.cavityPhase * Math.PI * 2) * spdNorm * 0.032 * Math.min(1.2, this.sWLoad);

      this.bumpEnv *= Math.exp(-this.invSr * 16);
      this.bumpPhase += (72 + this.bumpEnv * 28) * this.invSr;
      if (this.bumpPhase >= 1) this.bumpPhase -= 1;
      const thump = Math.sin(this.bumpPhase * Math.PI * 2) * this.bumpEnv * 0.48;

      // Layer 2: Rubber scrub (0.15..0.40 unified skidIntensity, warm 450-850 Hz filtered noise)
      const loadMul = Math.min(1.3, Math.max(0.45, this.sWLoad));
      const slipVelMul = Math.min(1.0, this.sSlipSpd / 5.0);
      const scrubNorm = Math.max(0, Math.min(1, (this.sSkid - 0.14) / 0.45));
      const scrub = this.svfBP(0, wn, 460 + scrubNorm * 360, 0.52) * scrubNorm * slipVelMul * loadMul * 0.24;

      // Layer 3: Restrained stick-slip squeal (0.40..1.00, 950-1650 Hz, pow(norm, 1.6), HF cut >2.2kHz)
      const sqNorm = Math.max(0, Math.min(1, (this.sSkid - 0.38) / 0.62));
      const squealAmt = Math.pow(sqNorm, 1.6) * slipVelMul * loadMul;
      let squeal = 0;
      if (squealAmt > 0.004) {
        const b1 = this.svfBP(1, wn, 960 + sqNorm * 140, 0.18);
        const b2 = this.svfBP(2, wn, 1280 + sqNorm * 190, 0.16);
        const b3 = this.svfBP(3, wn, 1590 + sqNorm * 120, 0.20);
        const rawSq = Math.tanh((b1 * 0.42 + b2 * 0.4 + b3 * 0.24) * squealAmt * 2.1) * 0.17;
        // Gentle high-shelf/low-pass cut above ~2.2 kHz so drifts never sound harsh
        this.squealLp += (rawSq - this.squealLp) * 0.22;
        squeal = this.squealLp;
      } else {
        this.squealLp *= 0.96;
      }
      const tyreSig = (this.roadLp * 0.55 + cavity + thump + scrub + squeal) * gTyre;

      // === 4. Brakes & ABS ===
      const brkSpd = Math.min(1, this.sSpeed / 40);
      const brkFric = this.sBrake * brkSpd;
      let absPulse = 1;
      if (pAbs > 0.5) {
        this.absPhase += 12 * this.invSr;
        if (this.absPhase >= 1) this.absPhase -= 1;
        absPulse = this.absPhase < 0.5 ? 0.6 : 1.05;
      }
      this.brakeLp += (wn * brkFric * 0.24 - this.brakeLp) * 0.22;
      let groan = 0;
      if (this.sBrake > 0.2 && this.sSpeed > 0.3 && this.sSpeed < 4.5) {
        this.brakeGroanPhase += 88 * this.invSr;
        if (this.brakeGroanPhase >= 1) this.brakeGroanPhase -= 1;
        groan = Math.sin(this.brakeGroanPhase * Math.PI * 2) * this.sBrake * 0.04;
      }
      const brakeSig = (this.brakeLp * absPulse + groan) * gBrake;

      // === 5. Dual-Tone BMW Horn (400 Hz + 500 Hz brassy filtered) ===
      this.hornEnv += ((pHorn > 0.5 ? 1 : 0) - this.hornEnv) * (this.invSr * 45);
      let hornSig = 0;
      if (this.hornEnv > 0.002) {
        this.hornPhase1 += 400 * this.invSr;
        this.hornPhase2 += 500 * this.invSr;
        if (this.hornPhase1 >= 1) this.hornPhase1 -= 1;
        if (this.hornPhase2 >= 1) this.hornPhase2 -= 1;
        const h1 = this.hornPhase1 < 0.5 ? 1 : -1;
        const h2 = this.hornPhase2 < 0.5 ? 1 : -1;
        const rawH = Math.tanh((h1 * 0.52 + h2 * 0.48) * 1.1) * this.hornEnv * 0.24;
        this.hornLp += (rawH - this.hornLp) * 0.14;
        hornSig = this.hornLp;
      }

      // === 6. Mix & Stereo Street Canyon Early-Reflection Slapback ===
      const engGain = 0.24 * gEng;
      const exhGain = 0.26 * gExh;
      const dryL = (rawEng * 0.55 + this.intakeLp) * engGain + exhaustL * exhGain + turboSig + tyreSig + brakeSig + hornSig;
      const dryR = (rawEng * 0.55 + this.intakeLp) * engGain + exhaustR * exhGain + turboSig * 0.96 + tyreSig + brakeSig + hornSig;

      const revSend = (exhaustL * 0.6 + exhaustR * 0.4 + hornSig * 0.5 + squeal * 0.4) * (0.28 * this.sCanyon * gCanyon);
      const rL = this.revBufL[this.revIdxL];
      const rR = this.revBufR[this.revIdxR];
      this.revLpL += (rL - this.revLpL) * 0.22;
      this.revLpR += (rR - this.revLpR) * 0.19;
      this.revBufL[this.revIdxL] = revSend + this.revLpR * 0.24;
      this.revBufR[this.revIdxR] = revSend + this.revLpL * 0.21;
      this.revIdxL = (this.revIdxL + 1) % this.revLenL;
      this.revIdxR = (this.revIdxR + 1) % this.revLenR;

      // Soft tanh limiter to prevent any digital clipping
      outL[i] = Math.tanh((dryL + this.revLpL) * 0.95) * 0.85;
      outR[i] = Math.tanh((dryR + this.revLpR) * 0.95) * 0.85;
    }

    // Occasional telemetry feedback to main thread (~12 Hz, zero per-frame spam)
    this.reportCounter += n;
    if (this.reportCounter >= Math.round(this.sr / 12)) {
      this.reportCounter = 0;
      const sq = Math.max(0, Math.min(1, (this.sSkid - 0.38) / 0.62));
      this.port.postMessage({ squeal: sq, boost: this.sBoost });
    }
    return true;
  }
}

registerProcessor('${ENGINE_WORKLET_NAME}', BmwI6Processor);
`;
