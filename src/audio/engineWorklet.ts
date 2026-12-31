/**
 * Self-contained AudioWorkletProcessor implementing a simulation-grade
 * BMW 3.0L Twin-Turbo Inline-6 (S58/B58) + tyre + brake + horn + street-canyon DSP engine.
 *
 * Loaded via Blob URL so Vite dev/prod builds never need extra worker/asset path config.
 *
 * AAA engine-audio layering architecture:
 *  - Physics-driven RPM micro-lope at idle (slow hunt + firing unevenness), layered
 *    40–120Hz combustion chug, mid-range I6 harmonic stack, and close-mic valvetrain /
 *    injector / belt mechanical bed (separate from exhaust per idle-sound best practice).
 *  - Dual-scroll exhaust pulse banks with damped waveguide combs, growl band-pass,
 *    firing-gated rasp noise, lift-off overrun burble + sharp crackle pops.
 *  - Load-gated intake airbox low-pass + resonant roar, twin-tone turbo whistle + spool noise,
 *    and speed-sensitive tyre/road/brake layers and stereo canyon slapback.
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
    this.cylNoiseEnv = new Float32Array(6);
    this.cylTrim = new Float32Array([1.02, 0.95, 1.045, 0.965, 1.0, 0.975]);
    this.jitter = 1.0;

    // Idle lope / physical unease state (slow RPM hunt & firing unevenness)
    this.idlePhase = 0;
    this.idleRpm = 900;

    // Dual short exhaust waveguide/comb resonances (twin-scroll bank split)
    this.combLenL = Math.max(16, Math.round(this.sr * 0.0078));
    this.combLenR = Math.max(16, Math.round(this.sr * 0.0096));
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

    // Filter states
    this.rng = 0x13579bdf;
    this.intakeLpL = 0;
    this.intakeLpR = 0;
    this.exhaustLp = 0;
    this.subLpL = 0;
    this.subLpR = 0;
    this.mechLp = 0;
    this.roadLp = 0;
    this.cavityPhase = 0;
    this.beltPhase = 0;
    this.turboPhase = 0;
    this.turboPhase2 = 0;
    this.blowoffEnv = 0;
    this.burbleEnv = 0;
    this.crackleEnv = 0;
    this.bumpEnv = 0;
    this.bumpPhase = 0;
    this.limiterPhase = 0;
    this.absPhase = 0;
    this.hornPhase1 = 0;
    this.hornPhase2 = 0;
    this.hornEnv = 0;
    this.hornLp = 0;
    this.prevBump = 0;

    // Dedicated engine/filter SVF bank (separate from tyre SVFs):
    // 0 idle combustion rumble (~80Hz), 1 mechanical valvetrain band,
    // 2 exhaust growl ~220-450Hz, 3 intake roar, 4 exhaust rasp noise, 5 turbo spool noise.
    this.engSvfLow = new Float32Array(6);
    this.engSvfBand = new Float32Array(6);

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
    if (Math.abs(low) < 1e-18) low = 0;
    if (Math.abs(band) < 1e-18) band = 0;
    this.svfLow[idx] = low;
    this.svfBand[idx] = band;
    return band;
  }

  engBP(idx, input, freq, q) {
    const f = Math.min(0.82, 2 * Math.sin(Math.PI * Math.min(freq, this.sr * 0.34) * this.invSr));
    let low = this.engSvfLow[idx] + f * this.engSvfBand[idx];
    const high = input - low - q * this.engSvfBand[idx];
    let band = this.engSvfBand[idx] + f * high;
    if (Math.abs(low) < 1e-18) low = 0;
    if (Math.abs(band) < 1e-18) band = 0;
    this.engSvfLow[idx] = low;
    this.engSvfBand[idx] = band;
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
    const smSqUp = 1 - Math.exp(-this.invSr * 25);
    const smSqDown = 1 - Math.exp(-this.invSr * 5.5);

    const cylFiringAngles = [0, 120, 240, 360, 480, 600]; // 1-5-3-6-2-4
    const cylDecay = Math.exp(-this.invSr * 52);
    const cylNoiseDecay = Math.exp(-this.invSr * 155);
    const twoPi = Math.PI * 2;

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

      const rpmNorm = Math.min(1.15, Math.max(0, (this.sRpm - 700) / 6500));
      const wn = this.noise();

      // Idle blend: full at ~900 RPM with closed throttle, fades by ~1850 RPM or throttle tip-in.
      const idleFromRpm = 1 - Math.min(1, Math.max(0, (this.sRpm - 950) / 900));
      const idleBlend = Math.max(0, Math.min(1,
        idleFromRpm *
        (1 - Math.min(1, this.sThr * 3.2)) *
        (1 - Math.min(1, this.sLoad * 1.4))));

      // Physics-driven idle RPM micro-hunt (±~24 RPM slow + faster wobble) and firing unevenness.
      this.idlePhase += this.invSr;
      if (this.idlePhase > 1000) this.idlePhase -= 1000;
      const lopeSlow = Math.sin(twoPi * this.idlePhase * 0.83);
      const lopeFast = Math.sin(twoPi * this.idlePhase * 2.17 + 0.7);
      const lopeMicro = Math.sin(twoPi * this.idlePhase * 4.6 + 1.3);
      this.idleRpm += ((this.sRpm + idleBlend * (lopeSlow * 17 + lopeFast * 6 + lopeMicro * 3.5)) - this.idleRpm) * smMed;
      const effRpm = Math.max(620, this.idleRpm);
      const effRpmNorm = Math.min(1.15, Math.max(0, (effRpm - 700) / 6500));

      // Soft-cut rev limiter (~20 Hz) near 7,150 RPM
      let limGain = 1;
      if (this.sRpm > 7080) {
        this.limiterPhase += 20 * this.invSr;
        if (this.limiterPhase >= 1) this.limiterPhase -= 1;
        limGain = this.limiterPhase < 0.45 ? 0.2 : 1.0;
      } else {
        this.limiterPhase = 0;
      }

      // === 1. BMW 3.0L Inline-6 Crankshaft / Combustion Synthesis ===
      const degPerSample = effRpm * 6 * this.invSr;
      const prevDeg = this.crankDeg;
      let nextDeg = prevDeg + degPerSample;
      if (nextDeg >= 720) nextDeg -= 720;

      let bankL = 0;
      let bankR = 0;
      let bankNoiseL = 0;
      let bankNoiseR = 0;
      for (let c = 0; c < 6; c++) {
        const ang = cylFiringAngles[c];
        const crossed = nextDeg >= prevDeg
          ? (prevDeg <= ang && nextDeg > ang)
          : (prevDeg <= ang || nextDeg > ang);
        if (crossed) {
          const idleJitterAmt = 0.022 * (1 - Math.min(1, effRpmNorm * 1.8)) + 0.007 + idleBlend * 0.022;
          this.jitter = 1 + wn * idleJitterAmt;
          const bankTrim = c < 3 ? 1.0 : 0.962; // Twin-scroll 1-3 vs 4-6 offset
          const idleUneven = 1 + idleBlend * Math.sin(twoPi * this.idlePhase * 1.63 + c * 1.91) * 0.06;
          const amp = (0.58 + this.sLoad * 0.66 + effRpmNorm * 0.17) *
            this.jitter * bankTrim * this.cylTrim[c] * idleUneven * limGain;
          this.cylEnv[c] = amp;
          this.cylNoiseEnv[c] = amp * (0.55 + this.sLoad * 0.55 + rpmNorm * 0.22);
        }
        const env = this.cylEnv[c] * cylDecay;
        this.cylEnv[c] = env < 1e-12 ? 0 : env;
        const pulse = this.cylEnv[c] * Math.tanh(this.cylEnv[c] * 2.35);
        if (c < 3) bankL += pulse;
        else bankR += pulse;

        const nEnv = this.cylNoiseEnv[c] * cylNoiseDecay;
        this.cylNoiseEnv[c] = nEnv < 1e-12 ? 0 : nEnv;
        if (c < 3) bankNoiseL += nEnv;
        else bankNoiseR += nEnv;
      }
      this.crankDeg = nextDeg;

      // Continuous harmonic orders + load/RPM-dependent lobe shaping (I6 half-orders & upper harmonics)
      const crankRad = this.crankDeg * (Math.PI / 180);
      const ord15 = Math.sin(crankRad * 1.5 + 0.25);
      const ord3 = Math.sin(crankRad * 3.0);
      const ord45 = Math.sin(crankRad * 4.5 + 0.6);
      const ord6 = Math.sin(crankRad * 6.0 + 0.9);
      const ord75 = Math.sin(crankRad * 7.5);
      const ord9 = Math.sin(crankRad * 9.0 + 1.2);
      const ord12 = Math.sin(crankRad * 12.0);
      const ord18 = Math.sin(crankRad * 18.0);
      const ord24 = Math.sin(crankRad * 24.0);
      const idleThrob = 1 + idleBlend * lopeSlow * 0.075;
      let harmonicCore =
        ord3 * (0.55 + this.sLoad * 0.34 + idleBlend * 0.10) +
        ord15 * (0.17 + this.sLoad * 0.13 + idleBlend * 0.19 + rpmNorm * 0.04) +
        ord45 * (0.09 + this.sLoad * 0.14 + rpmNorm * 0.10) +
        ord6 * (0.21 + this.sLoad * 0.11 + rpmNorm * 0.24) +
        ord75 * (0.05 + this.sLoad * 0.10 + rpmNorm * 0.09) +
        ord9 * (0.07 + this.sLoad * 0.06 + rpmNorm * 0.16) +
        ord12 * (0.02 + this.sLoad * 0.04 + rpmNorm * 0.10) +
        ord18 * (0.01 + this.sLoad * 0.025 + rpmNorm * rpmNorm * 0.075) +
        ord24 * (rpmNorm * rpmNorm * 0.042 + this.sLoad * 0.022);
      harmonicCore *= idleThrob;
      const coreDrive = 1.2 + this.sLoad * 1.05 + rpmNorm * 0.55;
      const harmonicShaped = Math.tanh(harmonicCore * coreDrive) / Math.tanh(coreDrive);

      // Firing-transient emphasis + idle low-frequency chug
      const cutDip = 1 - this.sCut * 0.78;
      const barkBoost = 1 + this.sBark * 0.72;
      const pulseBlend = 0.15 + this.sLoad * 0.34 + rpmNorm * 0.16;
      const rawEng = (harmonicShaped * 0.80 + (bankL + bankR) * pulseBlend) * cutDip * barkBoost * limGain;

      // Dedicated sub/low-end weight (one-pole low-pass below ~90-140Hz, center panned)
      const subCoeff = 0.010 + rpmNorm * 0.028 + this.sLoad * 0.008;
      this.subLpL += (rawEng * 0.55 + bankL * pulseBlend * 0.5 - this.subLpL) * subCoeff;
      this.subLpR += (rawEng * 0.55 + bankR * pulseBlend * 0.5 - this.subLpR) * subCoeff;
      // Idle 40-120Hz combustion chug body (keeps the low-frequency rhythm solid and weighty)
      const idleChug = this.engBP(0, wn, 76 + idleBlend * 16, 0.55) * idleBlend * (0.11 + 0.04 * lopeSlow);

      // Mechanical / valvetrain / injector / belt bed (separate high-frequency layer for idle presence)
      const camTick = Math.pow(Math.max(0, Math.sin(crankRad * 3.0)), 8);
      const mechNoise = this.engBP(1, wn, 1950 + effRpmNorm * 1500 + this.sLoad * 500, 0.85);
      const mechGain = (idleBlend * 0.052 + this.sLoad * 0.040 + effRpmNorm * 0.030 + 0.006) * (0.52 + 0.48 * camTick);
      const mechanical = mechNoise * mechGain * 2.6 +
        camTick * (idleBlend * 0.022 + this.sLoad * 0.012) * (wn * 0.35 + 0.65);
      this.beltPhase += (520 + effRpm * 0.58) * this.invSr;
      if (this.beltPhase >= 1) this.beltPhase -= 1;
      const beltWhine = Math.sin(twoPi * this.beltPhase) * (idleBlend * 0.010 + this.sLoad * 0.0045 + effRpmNorm * 0.004) * (0.75 + 0.25 * camTick);

      // Intake/airbox: tiny idle air hiss + throttle/load-gated roar
      const intakeDrive = Math.max(this.sLoad, this.sThr * 0.85);
      const intakeGain = (idleBlend * 0.016 + intakeDrive * intakeDrive * (0.05 + rpmNorm * 0.34) + this.sLoad * 0.035) * cutDip;
      this.intakeLpL += (wn * intakeGain - this.intakeLpL) * (0.075 + rpmNorm * 0.15);
      this.intakeLpR += (wn * intakeGain * 0.94 - this.intakeLpR) * (0.070 + rpmNorm * 0.14);
      const intakeRoar = this.engBP(3, wn, 560 + rpmNorm * 1150 + intakeDrive * 420, 0.72) *
        (intakeDrive * 0.30 + idleBlend * 0.018) * (0.35 + rpmNorm * 0.95) * cutDip;

      // === 2. Twin-Scroll Dual Exhaust Waveguide + Growl + Rasp + Overrun ===
      const firingNoise = bankNoiseL + bankNoiseR;
      const combInL = rawEng + bankL * 0.15 + wn * (this.sBark * 0.19 + firingNoise * 0.030);
      const combInR = rawEng + bankR * 0.15 + wn * (this.sBark * 0.15 + firingNoise * 0.028);
      const cOutL = this.combL[this.combIdxL];
      const cOutR = this.combR[this.combIdxR];
      this.combL[this.combIdxL] = Math.tanh(combInL + cOutL * 0.27);
      this.combR[this.combIdxR] = Math.tanh(combInR + cOutR * 0.245);
      this.combIdxL = (this.combIdxL + 1) % this.combLenL;
      this.combIdxR = (this.combIdxR + 1) % this.combLenR;

      const combMid = (cOutL + cOutR) * 0.5;
      const exhGrowl = this.engBP(2, combMid, 215 + this.sLoad * 170 + rpmNorm * 230, 0.78) * (0.5 + this.sLoad * 0.85 + idleBlend * 0.2);
      const exhRasp = this.engBP(4, wn, 1150 + rpmNorm * 950 + this.sLoad * 320, 1.25) *
        (0.10 + this.sLoad * 0.45 + rpmNorm * 0.22) * Math.min(1.6, firingNoise * 0.9 + 0.18) * cutDip;

      // Stochastic overrun burble + sharper crackle pops on high-RPM lift-off
      if (this.sThr < 0.09 && effRpm > 2550 && this.sSpeed > 12) {
        if (Math.abs(wn) > 0.955) {
          this.burbleEnv = Math.min(1, this.burbleEnv + 0.45 + rpmNorm * 0.4);
        }
        if (Math.abs(wn) > 0.9925) {
          this.crackleEnv = Math.min(1, this.crackleEnv + 0.85);
        }
      }
      this.burbleEnv *= Math.exp(-this.invSr * 36);
      this.crackleEnv *= Math.exp(-this.invSr * 140);
      const burble = (this.burbleEnv * (wn * 0.62 + ord3 * 0.38) * 0.40 +
        this.crackleEnv * (wn * 0.55 + ord6 * 0.25) * 0.45) * (1 - Math.min(1, this.sLoad * 0.4));

      const exhDrive = 1.22 + this.sLoad * 0.92 + idleBlend * 0.12;
      const exhaustL = Math.tanh((cOutL * 0.76 + exhGrowl * 0.55 + exhRasp * 0.40 + burble) * exhDrive);
      const exhaustR = Math.tanh((cOutR * 0.76 + exhGrowl * 0.52 + exhRasp * 0.37 + burble * 0.9) * exhDrive);
      this.exhaustLp += ((exhaustL + exhaustR) * 0.5 - this.exhaustLp) * 0.18;

      // === 3. Twin-Turbo Spool Whistle + Spool Noise + Diverter Valve ===
      const turboFreq = 1500 + this.sBoost * 2850 + rpmNorm * 700;
      this.turboPhase += turboFreq * this.invSr;
      if (this.turboPhase >= 1) this.turboPhase -= 1;
      this.turboPhase2 += turboFreq * 1.51 * this.invSr;
      if (this.turboPhase2 >= 1) this.turboPhase2 -= 1;
      const boostShape = this.sBoost * this.sBoost;
      const whistle = (Math.sin(twoPi * this.turboPhase) * 0.76 + Math.sin(twoPi * this.turboPhase2) * 0.24) * boostShape * 0.052;
      const spoolNoise = this.engBP(5, wn, 1650 + this.sBoost * 2150, 0.85) * boostShape * 0.055;
      this.blowoffEnv *= Math.exp(-this.invSr * 6.5);
      const diverter = this.blowoffEnv * this.svfBP(0, wn, 2200, 0.35) * 0.16;
      const turboSig = (whistle + spoolNoise + diverter) * gTurbo;

      // === 4. Non-Jarring 3-Layer Tyre & Road ===
      const spdNorm = Math.min(1, this.sSpeed / 160);
      this.roadLp += (wn * spdNorm * 0.42 - this.roadLp) * (0.04 + spdNorm * 0.09);
      this.cavityPhase += (195 + spdNorm * 55) * this.invSr;
      if (this.cavityPhase >= 1) this.cavityPhase -= 1;
      const cavity = Math.sin(twoPi * this.cavityPhase) * spdNorm * 0.032 * Math.min(1.2, this.sWLoad);

      this.bumpEnv *= Math.exp(-this.invSr * 16);
      this.bumpPhase += (72 + this.bumpEnv * 28) * this.invSr;
      if (this.bumpPhase >= 1) this.bumpPhase -= 1;
      const thump = Math.sin(twoPi * this.bumpPhase) * this.bumpEnv * 0.48;

      const loadMul = Math.min(1.3, Math.max(0.45, this.sWLoad));
      const slipVelMul = Math.min(1.0, this.sSlipSpd / 5.0);
      const scrubNorm = Math.max(0, Math.min(1, (this.sSkid - 0.14) / 0.45));
      const scrub = this.svfBP(0, wn, 460 + scrubNorm * 360, 0.52) * scrubNorm * slipVelMul * loadMul * 0.24;

      const sqNorm = Math.max(0, Math.min(1, (this.sSkid - 0.38) / 0.62));
      const squealAmt = Math.pow(sqNorm, 1.6) * slipVelMul * loadMul;
      let squeal = 0;
      if (squealAmt > 0.004) {
        const b1 = this.svfBP(1, wn, 960 + sqNorm * 140, 0.18);
        const b2 = this.svfBP(2, wn, 1280 + sqNorm * 190, 0.16);
        const b3 = this.svfBP(3, wn, 1590 + sqNorm * 120, 0.20);
        const rawSq = Math.tanh((b1 * 0.42 + b2 * 0.4 + b3 * 0.24) * squealAmt * 2.1) * 0.17;
        this.squealLp += (rawSq - this.squealLp) * 0.22;
        squeal = this.squealLp;
      } else {
        this.squealLp *= 0.96;
      }
      const tyreSig = (this.roadLp * 0.55 + cavity + thump + scrub + squeal) * gTyre;

      // === 5. Brakes & ABS ===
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
        groan = Math.sin(twoPi * this.brakeGroanPhase) * this.sBrake * 0.04;
      }
      const brakeSig = (this.brakeLp * absPulse + groan) * gBrake;

      // === 6. Dual-Tone BMW Horn (400 Hz + 500 Hz brassy filtered) ===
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

      // === 7. Mix & Stereo Street Canyon Early-Reflection Slapback ===
      const engGain = 0.245 * gEng;
      const exhGain = 0.255 * gExh;
      // Idle/twin-scroll bank pulses widen slightly L/R while sub stays centered.
      const engL = rawEng * 0.55 + bankL * pulseBlend * 0.14 + this.subLpL * 0.44 +
        idleChug + bankNoiseL * 0.012 + this.intakeLpL + intakeRoar * 0.50 +
        mechanical * 0.70 + beltWhine * 0.65;
      const engR = rawEng * 0.55 + bankR * pulseBlend * 0.14 + this.subLpR * 0.44 +
        idleChug + bankNoiseR * 0.012 + this.intakeLpR + intakeRoar * 0.46 +
        mechanical * 0.62 + beltWhine * 0.60;
      const dryL = engL * engGain + exhaustL * exhGain + turboSig + tyreSig + brakeSig + hornSig;
      const dryR = engR * engGain + exhaustR * exhGain + turboSig * 0.96 + tyreSig + brakeSig + hornSig;

      const revSend = (exhaustL * 0.55 + exhaustR * 0.35 + rawEng * 0.12 + hornSig * 0.5 + squeal * 0.4) * (0.28 * this.sCanyon * gCanyon);
      const rL = this.revBufL[this.revIdxL];
      const rR = this.revBufR[this.revIdxR];
      this.revLpL += (rL - this.revLpL) * 0.22;
      this.revLpR += (rR - this.revLpR) * 0.19;
      this.revBufL[this.revIdxL] = revSend + this.revLpR * 0.24;
      this.revBufR[this.revIdxR] = revSend + this.revLpL * 0.21;
      this.revIdxL = (this.revIdxL + 1) % this.revLenL;
      this.revIdxR = (this.revIdxR + 1) % this.revLenR;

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
