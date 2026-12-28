import {
  CITY_CONFIG,
  type CityConfigSection,
  notifyCityConfigChange,
  resetCityConfig,
  serializeCityConfig,
} from '../config/cityConfig';
import type { OverlapReport } from './overlapDetector';

export interface DebugMenuCallbacks {
  onLiveUpdate: (section: CityConfigSection, key: string) => void;
  onRebuildCity: () => void;
  onRunOverlapCheck: () => OverlapReport;
}

interface RangeControlDef {
  kind: 'range';
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  requiresRebuild?: boolean;
}

interface BoolControlDef {
  kind: 'bool';
  key: string;
  label: string;
  requiresRebuild?: boolean;
}

interface ColorControlDef {
  kind: 'color';
  key: string;
  label: string;
  requiresRebuild?: boolean;
}

type ControlDef = RangeControlDef | BoolControlDef | ColorControlDef;

interface SectionDef {
  id: CityConfigSection;
  title: string;
  toggleKey: string;
  toggleRequiresRebuild?: boolean;
  controls: ControlDef[];
  hasOverlapButton?: boolean;
}

const SECTIONS: SectionDef[] = [
  {
    id: 'crowns',
    title: 'Skyline & Art Deco Crowns',
    toggleKey: 'enabled',
    toggleRequiresRebuild: true,
    controls: [
      { kind: 'range', key: 'spireMinFloors', label: 'Spire Min Floors', min: 15, max: 50, step: 1, requiresRebuild: true },
      { kind: 'range', key: 'spireProbability', label: 'Spire Probability', min: 0, max: 1, step: 0.01, requiresRebuild: true },
      { kind: 'range', key: 'spireMinHeight', label: 'Spire Min Height (m)', min: 4, max: 20, step: 0.5, requiresRebuild: true },
      { kind: 'range', key: 'spireMaxHeight', label: 'Spire Max Height (m)', min: 10, max: 40, step: 0.5, requiresRebuild: true },
      { kind: 'range', key: 'zigguratProbability', label: 'Ziggurat Probability', min: 0, max: 1, step: 0.01, requiresRebuild: true },
    ],
  },
  {
    id: 'interiors',
    title: 'Interior Mapping & Windows',
    toggleKey: 'enabled',
    toggleRequiresRebuild: false,
    controls: [
      { kind: 'range', key: 'roomDepth', label: 'Room Depth', min: 0.5, max: 4.0, step: 0.05 },
      { kind: 'range', key: 'litRatioUpper', label: 'Lit Ratio (Upper)', min: 0, max: 1, step: 0.01, requiresRebuild: true },
      { kind: 'range', key: 'litRatioStorefront', label: 'Lit Ratio (Storefront)', min: 0, max: 1, step: 0.01, requiresRebuild: true },
      { kind: 'range', key: 'blindClosedRatio', label: 'Blind Closed Ratio', min: 0, max: 1, step: 0.01, requiresRebuild: true },
      { kind: 'range', key: 'fresnelReflection', label: 'Fresnel Reflection', min: 0, max: 1, step: 0.01 },
    ],
  },
  {
    id: 'fogSync',
    title: 'Scene Fog & Visibility Sync',
    toggleKey: 'enabled',
    controls: [
      { kind: 'color', key: 'fogColor', label: 'Fog Color' },
      { kind: 'range', key: 'fogNear', label: 'Fog Near (m)', min: 10, max: 300, step: 1 },
      { kind: 'range', key: 'fogFar', label: 'Fog Far (m)', min: 100, max: 1000, step: 5 },
    ],
  },
  {
    id: 'lighting',
    title: 'Lighting, Shadows & PMREM',
    toggleKey: 'enabled',
    controls: [
      { kind: 'range', key: 'sunIntensity', label: 'Sun Intensity', min: 0, max: 5, step: 0.05 },
      { kind: 'range', key: 'sunAzimuth', label: 'Sun Azimuth (°)', min: 0, max: 360, step: 1 },
      { kind: 'range', key: 'sunElevation', label: 'Sun Elevation (°)', min: 5, max: 85, step: 1 },
      { kind: 'range', key: 'hemiIntensity', label: 'Hemi Intensity', min: 0, max: 2, step: 0.05 },
      { kind: 'range', key: 'envMapIntensity', label: 'Env Map Intensity', min: 0, max: 2, step: 0.05 },
      { kind: 'bool', key: 'shadowsEnabled', label: 'Shadows Enabled' },
      { kind: 'bool', key: 'shadowAutoUpdate', label: 'Shadow Auto-Update' },
      { kind: 'range', key: 'pixelRatioCap', label: 'Pixel Ratio Cap', min: 1, max: 3, step: 0.1 },
    ],
  },
  {
    id: 'materials',
    title: 'Masonry Textures & Vertex AO',
    toggleKey: 'proceduralTextures',
    toggleRequiresRebuild: false,
    controls: [
      { kind: 'range', key: 'bumpScale', label: 'Bump Scale', min: 0, max: 0.15, step: 0.002 },
      { kind: 'bool', key: 'bakedVertexAO', label: 'Baked Vertex AO', requiresRebuild: true },
      { kind: 'range', key: 'groundGrimeHeight', label: 'Grime Height (m)', min: 0, max: 10, step: 0.25, requiresRebuild: true },
      { kind: 'range', key: 'groundGrimeDarkness', label: 'Grime Brightness', min: 0.2, max: 1.0, step: 0.02, requiresRebuild: true },
    ],
  },
  {
    id: 'streetscape',
    title: 'Streetscape & Curb Props',
    toggleKey: 'enabled',
    toggleRequiresRebuild: true,
    controls: [
      { kind: 'range', key: 'sidewalkHeight', label: 'Sidewalk Height (m)', min: 0.05, max: 0.3, step: 0.01, requiresRebuild: true },
      { kind: 'range', key: 'streetlampSpacing', label: 'Lamp Spacing (m)', min: 10, max: 40, step: 1, requiresRebuild: true },
      { kind: 'bool', key: 'lightPoolsEnabled', label: 'Light Pools Enabled', requiresRebuild: true },
      { kind: 'range', key: 'lightPoolIntensity', label: 'Light Pool Opacity', min: 0, max: 1.5, step: 0.05 },
      { kind: 'range', key: 'awningCoverage', label: 'Awning Coverage', min: 0, max: 1, step: 0.05, requiresRebuild: true },
      { kind: 'bool', key: 'treesEnabled', label: 'Street Trees', requiresRebuild: true },
      { kind: 'bool', key: 'parkedCarsEnabled', label: 'Parked Cars & Taxis', requiresRebuild: true },
    ],
  },
  {
    id: 'diagnostics',
    title: 'Overlap & Joinery Diagnostics',
    toggleKey: 'unifiedCorners',
    toggleRequiresRebuild: true,
    controls: [],
    hasOverlapButton: true,
  },
];

const STYLES = /* css */ `
  #debug-drawer {
    position: fixed;
    top: 0;
    right: 0;
    height: 100vh;
    width: 340px;
    z-index: 9999;
    display: flex;
    flex-direction: column;
    background: rgba(15, 20, 28, 0.9);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    color: #e6edf5;
    border-left: 1px solid rgba(148, 163, 184, 0.25);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 12px;
    transform: translateX(100%);
    transition: transform 0.22s ease;
    box-shadow: -8px 0 28px rgba(0, 0, 0, 0.35);
    user-select: none;
  }
  #debug-drawer.open {
    transform: translateX(0);
  }
  #debug-drawer-tab {
    position: absolute;
    left: -38px;
    top: 50%;
    transform: translateY(-50%);
    width: 38px;
    padding: 12px 6px;
    border: 1px solid rgba(148, 163, 184, 0.3);
    border-right: none;
    border-radius: 8px 0 0 8px;
    background: rgba(15, 20, 28, 0.88);
    color: #e6edf5;
    cursor: pointer;
    writing-mode: vertical-rl;
    text-orientation: mixed;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
  }
  #debug-drawer-tab:hover {
    background: rgba(30, 41, 59, 0.96);
    color: #93c5fd;
  }
  .dd-header {
    padding: 12px 14px;
    border-bottom: 1px solid rgba(148, 163, 184, 0.2);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .dd-header-title {
    font-size: 13px;
    font-weight: 700;
    color: #f8fafc;
  }
  .dd-body {
    flex: 1;
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dd-section {
    border: 1px solid rgba(148, 163, 184, 0.16);
    border-radius: 6px;
    background: rgba(30, 41, 59, 0.42);
    overflow: hidden;
  }
  .dd-section-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    cursor: pointer;
  }
  .dd-section-header:hover {
    background: rgba(51, 65, 85, 0.45);
  }
  .dd-chevron {
    width: 12px;
    text-align: center;
    color: #94a3b8;
    font-size: 11px;
  }
  .dd-section-title {
    flex: 1;
    font-weight: 600;
    color: #e2e8f0;
  }
  .dd-controls {
    display: none;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px 10px;
    border-top: 1px solid rgba(148, 163, 184, 0.12);
    background: rgba(15, 23, 42, 0.35);
  }
  .dd-section.expanded .dd-controls {
    display: flex;
  }
  .dd-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .dd-row-inline {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .dd-label {
    color: #cbd5e1;
    font-size: 11px;
  }
  .dd-range-wrap {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .dd-range-wrap input[type="range"] {
    flex: 1;
    accent-color: #60a5fa;
  }
  .dd-num {
    width: 58px;
    background: rgba(15, 23, 42, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.3);
    border-radius: 4px;
    color: #f8fafc;
    font-size: 11px;
    padding: 2px 4px;
    text-align: right;
  }
  .dd-btn {
    background: rgba(51, 65, 85, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.3);
    color: #f8fafc;
    border-radius: 5px;
    padding: 5px 10px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .dd-btn:hover {
    background: rgba(71, 85, 105, 0.95);
  }
  .dd-btn-primary {
    background: #2563eb;
    border-color: #3b82f6;
  }
  .dd-btn-primary:hover {
    background: #1d4ed8;
  }
  .dd-footer {
    padding: 10px 12px;
    border-top: 1px solid rgba(148, 163, 184, 0.2);
    background: rgba(15, 20, 28, 0.95);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dd-footer-row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .dd-status {
    font-size: 11px;
    color: #93c5fd;
    min-height: 14px;
  }
`;

export class DebugMenu {
  private readonly root: HTMLDivElement;
  private readonly styleEl: HTMLStyleElement;
  private readonly callbacks: DebugMenuCallbacks;
  private isOpen = false;
  private autoRebuild = false;
  private rebuildTimer: number | null = null;
  private readonly refreshers: Array<() => void> = [];

  constructor(callbacks: DebugMenuCallbacks) {
    this.callbacks = callbacks;

    this.styleEl = document.createElement('style');
    this.styleEl.textContent = STYLES;
    document.head.appendChild(this.styleEl);

    this.root = document.createElement('div');
    this.root.id = 'debug-drawer';
    this.buildDOM();
    this.isolateEvents();
    document.body.appendChild(this.root);

    window.addEventListener('keydown', this.onGlobalKeyDown);
  }

  toggle(force?: boolean): void {
    this.isOpen = force ?? !this.isOpen;
    this.root.classList.toggle('open', this.isOpen);
  }

  dispose(): void {
    if (this.rebuildTimer !== null) {
      window.clearTimeout(this.rebuildTimer);
    }
    window.removeEventListener('keydown', this.onGlobalKeyDown);
    this.root.remove();
    this.styleEl.remove();
  }

  private scheduleRebuild(): void {
    if (!this.autoRebuild) return;
    if (this.rebuildTimer !== null) {
      window.clearTimeout(this.rebuildTimer);
    }
    this.rebuildTimer = window.setTimeout(() => {
      this.rebuildTimer = null;
      this.callbacks.onRebuildCity();
    }, 180);
  }

  private applyChange(section: CityConfigSection, key: string, requiresRebuild = false): void {
    notifyCityConfigChange(section, key, requiresRebuild);
    if (requiresRebuild) {
      this.scheduleRebuild();
    } else {
      this.callbacks.onLiveUpdate(section, key);
    }
  }

  private readonly onGlobalKeyDown = (event: KeyboardEvent): void => {
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (event.code === 'KeyH') {
      event.preventDefault();
      this.toggle();
    }
  };

  private isolateEvents(): void {
    const stop = (e: Event) => e.stopPropagation();
    for (const evt of ['mousedown', 'pointerdown', 'pointermove', 'click', 'wheel', 'keydown', 'keyup']) {
      this.root.addEventListener(evt, stop);
    }
  }

  private buildDOM(): void {
    // Vertical pull-tab on left edge
    const tab = document.createElement('button');
    tab.id = 'debug-drawer-tab';
    tab.type = 'button';
    tab.textContent = '⚙ Debug [H]';
    tab.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });
    this.root.appendChild(tab);

    // Header
    const header = document.createElement('div');
    header.className = 'dd-header';
    const title = document.createElement('span');
    title.className = 'dd-header-title';
    title.textContent = 'City Debug Menu';

    const autoWrap = document.createElement('label');
    autoWrap.className = 'dd-label';
    autoWrap.style.display = 'flex';
    autoWrap.style.alignItems = 'center';
    autoWrap.style.gap = '4px';
    const autoCheck = document.createElement('input');
    autoCheck.type = 'checkbox';
    autoCheck.checked = this.autoRebuild;
    autoCheck.addEventListener('change', () => {
      this.autoRebuild = autoCheck.checked;
    });
    autoWrap.append(autoCheck, document.createTextNode('Auto-rebuild'));

    header.append(title, autoWrap);
    this.root.appendChild(header);

    // Scrollable section list
    const body = document.createElement('div');
    body.className = 'dd-body';

    for (const section of SECTIONS) {
      const card = document.createElement('div');
      card.className = 'dd-section';

      const sHeader = document.createElement('div');
      sHeader.className = 'dd-section-header';

      const chevron = document.createElement('span');
      chevron.className = 'dd-chevron';
      chevron.textContent = '▸';

      const toggleInput = document.createElement('input');
      toggleInput.type = 'checkbox';
      const sectionObj = CITY_CONFIG[section.id] as Record<string, unknown>;
      toggleInput.checked = Boolean(sectionObj[section.toggleKey]);
      toggleInput.addEventListener('click', (e) => e.stopPropagation());
      toggleInput.addEventListener('change', () => {
        sectionObj[section.toggleKey] = toggleInput.checked;
        this.applyChange(section.id, section.toggleKey, section.toggleRequiresRebuild);
      });
      this.refreshers.push(() => {
        toggleInput.checked = Boolean(sectionObj[section.toggleKey]);
      });

      const sTitle = document.createElement('span');
      sTitle.className = 'dd-section-title';
      sTitle.textContent = section.title;

      sHeader.append(chevron, toggleInput, sTitle);
      sHeader.addEventListener('click', () => {
        const expanded = card.classList.toggle('expanded');
        chevron.textContent = expanded ? '▾' : '▸';
      });
      card.appendChild(sHeader);

      const controls = document.createElement('div');
      controls.className = 'dd-controls';

      for (const ctrl of section.controls) {
        if (ctrl.kind === 'range') {
          const row = document.createElement('div');
          row.className = 'dd-row';
          const lbl = document.createElement('span');
          lbl.className = 'dd-label';
          lbl.textContent = ctrl.label;

          const wrap = document.createElement('div');
          wrap.className = 'dd-range-wrap';

          const slider = document.createElement('input');
          slider.type = 'range';
          slider.min = String(ctrl.min);
          slider.max = String(ctrl.max);
          slider.step = String(ctrl.step);
          slider.value = String(sectionObj[ctrl.key]);

          const num = document.createElement('input');
          num.type = 'number';
          num.className = 'dd-num';
          num.min = String(ctrl.min);
          num.max = String(ctrl.max);
          num.step = String(ctrl.step);
          num.value = String(sectionObj[ctrl.key]);

          const sync = (raw: string) => {
            const parsed = Number(raw);
            if (!Number.isFinite(parsed)) return;
            sectionObj[ctrl.key] = parsed;
            slider.value = String(parsed);
            num.value = String(parsed);
            this.applyChange(section.id, ctrl.key, ctrl.requiresRebuild);
          };

          slider.addEventListener('input', () => sync(slider.value));
          num.addEventListener('change', () => sync(num.value));
          this.refreshers.push(() => {
            slider.value = String(sectionObj[ctrl.key]);
            num.value = String(sectionObj[ctrl.key]);
          });

          wrap.append(slider, num);
          row.append(lbl, wrap);
          controls.appendChild(row);
        } else if (ctrl.kind === 'bool') {
          const row = document.createElement('label');
          row.className = 'dd-row-inline dd-label';
          row.textContent = ctrl.label;

          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = Boolean(sectionObj[ctrl.key]);
          chk.addEventListener('change', () => {
            sectionObj[ctrl.key] = chk.checked;
            this.applyChange(section.id, ctrl.key, ctrl.requiresRebuild);
          });
          this.refreshers.push(() => {
            chk.checked = Boolean(sectionObj[ctrl.key]);
          });

          row.appendChild(chk);
          controls.appendChild(row);
        } else if (ctrl.kind === 'color') {
          const row = document.createElement('label');
          row.className = 'dd-row-inline dd-label';
          row.textContent = ctrl.label;

          const picker = document.createElement('input');
          picker.type = 'color';
          picker.value = String(sectionObj[ctrl.key]);
          picker.addEventListener('input', () => {
            sectionObj[ctrl.key] = picker.value;
            this.applyChange(section.id, ctrl.key, ctrl.requiresRebuild);
          });
          this.refreshers.push(() => {
            picker.value = String(sectionObj[ctrl.key]);
          });

          row.appendChild(picker);
          controls.appendChild(row);
        }
      }

      if (section.hasOverlapButton) {
        const resultEl = document.createElement('div');
        resultEl.className = 'dd-status';
        resultEl.textContent = 'No check run yet.';

        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'dd-btn';
        runBtn.textContent = 'Run Overlap Check';
        runBtn.addEventListener('click', () => {
          const report = this.callbacks.onRunOverlapCheck();
          resultEl.textContent = `Coplanar: ${report.overlapCount} | Volume: ${report.volumeOverlapCount} (${report.totalTriangles} tris)`;
        });

        controls.append(runBtn, resultEl);
      }

      card.appendChild(controls);
      body.appendChild(card);
    }

    this.root.appendChild(body);

    // Sticky Footer with Dump JSON, Download, Rebuild & Reset
    const footer = document.createElement('div');
    footer.className = 'dd-footer';

    const status = document.createElement('div');
    status.className = 'dd-status';

    const row1 = document.createElement('div');
    row1.className = 'dd-footer-row';

    const dumpBtn = document.createElement('button');
    dumpBtn.type = 'button';
    dumpBtn.className = 'dd-btn dd-btn-primary';
    dumpBtn.style.flex = '1';
    dumpBtn.textContent = 'Dump JSON';
    dumpBtn.addEventListener('click', async () => {
      const json = serializeCityConfig();
      console.log('[CITY_CONFIG DUMP]', json);
      try {
        await navigator.clipboard.writeText(json);
        status.textContent = 'Copied JSON!';
      } catch {
        status.textContent = 'Logged JSON to console.';
      }
      window.setTimeout(() => {
        if (status.textContent === 'Copied JSON!' || status.textContent === 'Logged JSON to console.') {
          status.textContent = '';
        }
      }, 2000);
    });

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'dd-btn';
    downloadBtn.textContent = 'Download';
    downloadBtn.addEventListener('click', () => {
      const blob = new Blob([serializeCityConfig()], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'city-config.json';
      a.click();
      URL.revokeObjectURL(url);
    });

    row1.append(dumpBtn, downloadBtn);

    const row2 = document.createElement('div');
    row2.className = 'dd-footer-row';

    const rebuildBtn = document.createElement('button');
    rebuildBtn.type = 'button';
    rebuildBtn.className = 'dd-btn';
    rebuildBtn.style.flex = '1';
    rebuildBtn.textContent = 'Rebuild City';
    rebuildBtn.addEventListener('click', () => {
      this.callbacks.onRebuildCity();
      status.textContent = 'City rebuilt.';
    });

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'dd-btn';
    resetBtn.textContent = 'Reset';
    resetBtn.addEventListener('click', () => {
      resetCityConfig();
      for (const refresh of this.refreshers) refresh();
      this.callbacks.onLiveUpdate('crowns', '*');
      this.callbacks.onRebuildCity();
      status.textContent = 'Defaults restored.';
    });

    row2.append(rebuildBtn, resetBtn);
    footer.append(row1, row2, status);
    this.root.appendChild(footer);
  }
}
