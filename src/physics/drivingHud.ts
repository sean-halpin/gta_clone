import type { DriveTelemetry } from './joltWorld';
import type { StabilityMode } from '../config/cityConfig';

const MAX_RPM = 7200;
const SHIFT_RPM = 6300;

const MODE_LABELS: Record<StabilityMode, string> = {
  'dsc-on': 'DSC ON',
  mdm: 'MDM',
  'dsc-off': 'DSC OFF',
};

const STYLES = `
  #driving-hud {
    position: fixed;
    left: 18px;
    bottom: 18px;
    width: 248px;
    padding: 10px 14px 12px;
    border-radius: 10px;
    background: linear-gradient(155deg, rgba(12, 16, 24, 0.94) 0%, rgba(16, 22, 34, 0.92) 100%);
    border: 1px solid rgba(148, 163, 184, 0.22);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.06);
    color: #f8fafc;
    font-family: system-ui, -apple-system, 'SF Pro Display', sans-serif;
    pointer-events: none;
    user-select: none;
    display: none;
    z-index: 40;
    isolation: isolate;
    contain: layout paint style;
    transform: translate3d(0, 0, 0);
    backface-visibility: hidden;
  }
  #driving-hud.visible {
    display: block;
  }
  .dh-m-stripe {
    display: flex;
    height: 3px;
    width: 42px;
    border-radius: 2px;
    overflow: hidden;
    transform: skewX(-22deg);
    margin-bottom: 8px;
  }
  .dh-m-stripe > span:nth-child(1) { flex: 1; background: #0066b1; }
  .dh-m-stripe > span:nth-child(2) { flex: 1; background: #1c69d4; }
  .dh-m-stripe > span:nth-child(3) { flex: 1; background: #e2231a; }
  .dh-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 6px;
  }
  .dh-mode {
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.08em;
    padding: 2px 7px;
    border-radius: 4px;
    border: 1px solid rgba(56, 189, 248, 0.4);
    background: rgba(14, 165, 233, 0.16);
    color: #bae6fd;
  }
  .dh-mode.mdm {
    border-color: rgba(245, 158, 11, 0.55);
    background: rgba(245, 158, 11, 0.18);
    color: #fde68a;
  }
  .dh-mode.dsc-off {
    border-color: rgba(239, 68, 68, 0.6);
    background: rgba(220, 38, 38, 0.22);
    color: #fecaca;
  }
  .dh-main {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 8px;
  }
  .dh-speed-wrap {
    display: flex;
    align-items: baseline;
    gap: 5px;
    font-variant-numeric: tabular-nums;
  }
  .dh-speed {
    font-size: 40px;
    font-weight: 800;
    line-height: 0.95;
    letter-spacing: -0.03em;
    color: #f8fafc;
    min-width: 78px;
  }
  .dh-unit {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: #94a3b8;
  }
  .dh-gear {
    width: 42px;
    height: 42px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 24px;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    background: rgba(30, 41, 59, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.35);
    color: #f8fafc;
    transition: background-color 80ms linear, border-color 80ms linear, color 80ms linear;
  }
  .dh-gear.reverse {
    border-color: rgba(239, 68, 68, 0.7);
    color: #fca5a5;
  }
  .dh-gear.shift {
    background: rgba(226, 35, 26, 0.9);
    border-color: #fca5a5;
    color: #fff;
  }
  .dh-rpm-track {
    position: relative;
    height: 8px;
    border-radius: 4px;
    overflow: hidden;
    background: rgba(30, 41, 59, 0.95);
    border: 1px solid rgba(148, 163, 184, 0.16);
  }
  .dh-rpm-bar {
    width: 100%;
    height: 100%;
    transform-origin: left center;
    transform: scaleX(0);
    background: linear-gradient(
      90deg,
      #1c69d4 0%,
      #38bdf8 48%,
      #f8fafc 74%,
      #f59e0b 84%,
      #ef4444 92%,
      #e2231a 100%
    );
    will-change: transform;
  }
  .dh-rpm-redline {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 87.5%;
    right: 0;
    border-left: 1px solid rgba(239, 68, 68, 0.75);
    background: rgba(239, 68, 68, 0.12);
    pointer-events: none;
  }
  .dh-rpm-meta {
    display: flex;
    justify-content: space-between;
    margin-top: 4px;
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: #94a3b8;
    font-variant-numeric: tabular-nums;
  }
  .dh-rpm-num.shift {
    color: #f87171;
  }
`;

/**
 * Lightweight, zero-allocation BMW M-Sport digital driving cluster.
 * Uses GPU-composited transform updates and only writes DOM text when rounded values change.
 */
export class DrivingHud {
  private readonly styleEl: HTMLStyleElement;
  private readonly root: HTMLDivElement;
  private readonly speedEl: HTMLSpanElement;
  private readonly gearEl: HTMLDivElement;
  private readonly modeEl: HTMLSpanElement;
  private readonly rpmBarEl: HTMLDivElement;
  private readonly rpmNumEl: HTMLSpanElement;

  private visible = false;
  private lastSpeed = -1;
  private lastGear = -99;
  private lastMode: StabilityMode | '' = '';
  private lastRpmStep = -1;
  private lastRpmRounded = -1;
  private lastShift = false;

  constructor() {
    this.styleEl = document.createElement('style');
    this.styleEl.textContent = STYLES;
    document.head.appendChild(this.styleEl);

    this.root = document.createElement('div');
    this.root.id = 'driving-hud';

    const top = document.createElement('div');
    top.className = 'dh-top';
    const stripe = document.createElement('div');
    stripe.className = 'dh-m-stripe';
    stripe.append(document.createElement('span'), document.createElement('span'), document.createElement('span'));
    this.modeEl = document.createElement('span');
    this.modeEl.className = 'dh-mode';
    top.append(stripe, this.modeEl);

    const main = document.createElement('div');
    main.className = 'dh-main';
    const speedWrap = document.createElement('div');
    speedWrap.className = 'dh-speed-wrap';
    this.speedEl = document.createElement('span');
    this.speedEl.className = 'dh-speed';
    this.speedEl.textContent = '0';
    const unit = document.createElement('span');
    unit.className = 'dh-unit';
    unit.textContent = 'KM/H';
    speedWrap.append(this.speedEl, unit);

    this.gearEl = document.createElement('div');
    this.gearEl.className = 'dh-gear';
    this.gearEl.textContent = '1';
    main.append(speedWrap, this.gearEl);

    const rpmTrack = document.createElement('div');
    rpmTrack.className = 'dh-rpm-track';
    this.rpmBarEl = document.createElement('div');
    this.rpmBarEl.className = 'dh-rpm-bar';
    const redline = document.createElement('div');
    redline.className = 'dh-rpm-redline';
    rpmTrack.append(this.rpmBarEl, redline);

    const rpmMeta = document.createElement('div');
    rpmMeta.className = 'dh-rpm-meta';
    const rpmLabel = document.createElement('span');
    rpmLabel.textContent = 'RPM';
    this.rpmNumEl = document.createElement('span');
    this.rpmNumEl.className = 'dh-rpm-num';
    this.rpmNumEl.textContent = '900';
    const redLabel = document.createElement('span');
    redLabel.textContent = '7.2K';
    rpmMeta.append(rpmLabel, this.rpmNumEl, redLabel);

    this.root.append(top, main, rpmTrack, rpmMeta);
    document.body.appendChild(this.root);
  }

  update(show: boolean, telemetry: DriveTelemetry | null, mode: StabilityMode): void {
    const shouldShow = show && telemetry !== null;
    if (shouldShow !== this.visible) {
      this.visible = shouldShow;
      this.root.classList.toggle('visible', shouldShow);
    }
    if (!shouldShow || !telemetry) return;

    const speed = Math.round(telemetry.speedKmh);
    if (speed !== this.lastSpeed) {
      this.lastSpeed = speed;
      this.speedEl.textContent = String(speed);
    }

    const gear = telemetry.gear;
    const isShift = telemetry.rpm >= SHIFT_RPM && gear > 0;
    const shiftChanged = isShift !== this.lastShift;
    if (gear !== this.lastGear || shiftChanged) {
      this.lastGear = gear;
      this.gearEl.textContent = gear < 0 ? 'R' : gear === 0 ? 'N' : String(gear);
      this.gearEl.classList.toggle('reverse', gear < 0);
      this.gearEl.classList.toggle('shift', isShift);
    }

    if (mode !== this.lastMode) {
      this.lastMode = mode;
      this.modeEl.textContent = MODE_LABELS[mode];
      this.modeEl.className = `dh-mode ${mode}`;
    }

    const rpmFrac = Math.max(0, Math.min(1, telemetry.rpm / MAX_RPM));
    const rpmStep = Math.round(rpmFrac * 200);
    if (rpmStep !== this.lastRpmStep) {
      this.lastRpmStep = rpmStep;
      this.rpmBarEl.style.transform = `scaleX(${rpmStep / 200})`;
    }

    const rpmRounded = Math.round(telemetry.rpm / 50) * 50;
    if (rpmRounded !== this.lastRpmRounded || shiftChanged) {
      this.lastRpmRounded = rpmRounded;
      this.rpmNumEl.textContent = String(rpmRounded);
      this.rpmNumEl.classList.toggle('shift', isShift);
    }
    this.lastShift = isShift;
  }

  dispose(): void {
    this.root.remove();
    this.styleEl.remove();
  }
}
