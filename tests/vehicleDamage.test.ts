import { describe, expect, it, beforeEach, vi } from 'vitest';
import * as THREE from 'three';
import { CarSoftBody, SOFT_BODY_NODE_COUNT } from '../src/vehicle/carSoftBody';
import {
  VEHICLE_PART_IDS,
  VehicleDamageSystem,
  VehiclePartRuntime,
  createProceduralParkedParts,
  createVehiclePartTemplate,
} from '../src/vehicle/vehicleParts';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';
import { VehicleGlassSystem, createProceduralGlassTemplates } from '../src/vehicle/vehicleGlass';
import { createSportCoupeGeometry } from '../src/world/sportCoupe';
import type { ImpactEvent } from '../src/physics/joltWorld';

function makeImpact(speedKmh: number, x: number, y: number, z: number): ImpactEvent {
  return {
    kind: 'parkedCar',
    intensity: 0.5,
    localX: x,
    localY: y,
    localZ: z,
    inwardX: 0,
    inwardY: 0,
    inwardZ: -1,
    closingSpeedKmh: speedKmh,
  };
}

function buildSinglePartVehicle(partId: (typeof VEHICLE_PART_IDS)[number] = 'bumper_front') {
  const chassis = new THREE.BoxGeometry(2, 1.2, 4.2, 2, 2, 4);
  const partGeom = new THREE.BoxGeometry(1.2, 0.45, 0.6);
  partGeom.translate(0, 0.3, 1.9);
  const template = createVehiclePartTemplate(partId, partGeom);
  const root = new THREE.Group();
  const mesh = new THREE.Mesh(partGeom);
  const runtime = new VehiclePartRuntime({ template, root, opaqueMesh: mesh });
  const softBody = new CarSoftBody([chassis, partGeom]);
  const onDetach = vi.fn();
  const onReattach = vi.fn();
  const damage = new VehicleDamageSystem(softBody, [runtime], { onDetach, onReattach });
  return { chassis, partGeom, template, runtime, softBody, damage, onDetach, onReattach };
}

describe('Detachable vehicle bodywork (shared player/parked damage system)', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  it('bends a part on first impact, only detaches on a subsequent impact above 50 km/h, and detaches each part once', () => {
    expect(CITY_CONFIG.softBody.partDetachSpeedKmh).toBe(50);
    const { partGeom, runtime, softBody, damage, onDetach } = buildSinglePartVehicle();
    const cx = runtime.center[0];
    const cy = runtime.center[1];
    const cz = runtime.center[2];

    // 1st impact: bends, never detaches.
    const r1 = damage.processImpact(makeImpact(25, cx, cy, cz), cx, cy, cz);
    expect(r1.bent).toEqual(['bumper_front']);
    expect(r1.detached).toEqual([]);
    expect(runtime.bent).toBe(true);
    expect(runtime.detached).toBe(false);
    expect(runtime.hitCount).toBe(1);
    expect(softBody.hasGeometry(partGeom)).toBe(true);
    expect(onDetach).not.toHaveBeenCalled();

    // 2nd impact below 50 km/h: stays attached even though already bent.
    const r2 = damage.processImpact(makeImpact(35, cx, cy, cz), cx, cy, cz);
    expect(r2.detached).toEqual([]);
    expect(runtime.detached).toBe(false);
    expect(runtime.hitCount).toBe(2);

    // 2nd qualifying impact above 50 km/h: detaches once and removes geometry from cage skinning.
    const r3 = damage.processImpact(makeImpact(62, cx, cy, cz), cx, cy, cz);
    expect(r3.detached).toEqual(['bumper_front']);
    expect(runtime.detached).toBe(true);
    expect(runtime.detachCount).toBe(1);
    expect(softBody.hasGeometry(partGeom)).toBe(false);
    expect(onDetach).toHaveBeenCalledTimes(1);

    // Further impacts never re-trigger detachment for the same part.
    const r4 = damage.processImpact(makeImpact(120, cx, cy, cz), cx, cy, cz);
    expect(r4.detached).toEqual([]);
    expect(r4.hit).toEqual([]);
    expect(runtime.detachCount).toBe(1);
    expect(onDetach).toHaveBeenCalledTimes(1);
  });

  it('repairAll re-attaches detached geometry, restores pristine vertices, and allows bending again', () => {
    const { partGeom, runtime, softBody, damage, onReattach } = buildSinglePartVehicle('hood');
    const pos = partGeom.getAttribute('position') as THREE.BufferAttribute;
    const rest = new Float32Array(pos.array as Float32Array);
    const cx = runtime.center[0];
    const cy = runtime.center[1];
    const cz = runtime.center[2];

    damage.processImpact(makeImpact(30, cx, cy, cz), cx, cy, cz);
    // Deform a cage node directly to simulate visible damage before detachment.
    softBody.applyManualNodeOffset(0, 0.2, 0.1, 0.1);
    damage.processImpact(makeImpact(70, cx, cy, cz), cx, cy, cz);
    expect(runtime.detached).toBe(true);
    expect(softBody.hasGeometry(partGeom)).toBe(false);

    damage.repairAll();
    expect(runtime.detached).toBe(false);
    expect(runtime.bent).toBe(false);
    expect(runtime.detachCount).toBe(0);
    expect(runtime.hitCount).toBe(0);
    expect(softBody.hasGeometry(partGeom)).toBe(true);
    expect(onReattach).toHaveBeenCalledTimes(1);
    const restored = pos.array as Float32Array;
    for (let i = 0; i < rest.length; i++) expect(restored[i]).toBeCloseTo(rest[i], 5);
    expect(softBody.telemetry.damagePct).toBe(0);

    // Part can bend again after repair.
    const after = damage.processImpact(makeImpact(20, cx, cy, cz), cx, cy, cz);
    expect(after.bent).toEqual(['hood']);
  });

  it('splits the procedural parked coupe into core + all 10 detachable parts with parity behavior', () => {
    const { core, parts } = createProceduralParkedParts();
    expect(core.getAttribute('position').count).toBeGreaterThan(0);
    expect(parts.map((p) => p.id).sort()).toEqual([...VEHICLE_PART_IDS].sort());
    expect(core.index).toBeTruthy();
    for (const p of parts) {
      expect(p.geometry.getAttribute('position').count).toBeGreaterThan(0);
      expect(p.halfExtents.every((v) => v > 0)).toBe(true);
    }

    // Drive the exact same VehicleDamageSystem against a parked clone.
    const clonedParts: VehiclePartRuntime[] = [];
    const skinGeoms: THREE.BufferGeometry[] = [core.clone()];
    for (const tpl of parts) {
      const g = tpl.geometry.clone();
      skinGeoms.push(g);
      const clonedTpl = createVehiclePartTemplate(tpl.id, g, null);
      clonedParts.push(
        new VehiclePartRuntime({
          template: clonedTpl,
          root: new THREE.Group(),
          opaqueMesh: new THREE.Mesh(g),
        }),
      );
    }
    const softBody = new CarSoftBody(skinGeoms);
    const onDetach = vi.fn();
    const damage = new VehicleDamageSystem(softBody, clonedParts, {
      onDetach,
      onReattach: vi.fn(),
    });
    const hood = damage.getPart('hood')!;
    const [x, y, z] = hood.center;
    damage.processImpact(makeImpact(28, x, y, z), x, y, z);
    expect(hood.bent).toBe(true);
    const detach = damage.processImpact(makeImpact(65, x, y, z), x, y, z);
    expect(detach.detached).toEqual(['hood']);
    expect(softBody.hasGeometry(hood.geometry)).toBe(false);
    expect(onDetach).toHaveBeenCalledTimes(1);
    // Clones are independent from shared templates.
    const templateHood = parts.find((p) => p.id === 'hood')!;
    expect(templateHood.geometry.getAttribute('position').count).toBeGreaterThan(0);
    softBody.repair();
  });
});

describe('Manual crash-cage node editing', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  it('picks a visible cage node via raycast and selects/highlights it', () => {
    const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const soft = new CarSoftBody(geom, 0);
    const parent = new THREE.Group();
    soft.syncDebugCage(parent, true);
    parent.updateMatrixWorld(true);

    const node = 0;
    const nodePos = new THREE.Vector3(
      soft.restPos[node * 3],
      soft.restPos[node * 3 + 1],
      soft.restPos[node * 3 + 2],
    );
    const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
    cam.position.set(nodePos.x, nodePos.y, nodePos.z - 1.2);
    cam.lookAt(nodePos);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const picked = soft.pickDebugNode(cam, 0, 0);
    expect(picked).toBe(node);
    expect(soft.getSelectedDebugNode()).toBe(node);
    expect(soft.telemetry.selectedNode).toBe(node);

    // Clicking empty sky deselects nothing; explicit deselect works.
    soft.setSelectedDebugNode(-1);
    expect(soft.getSelectedDebugNode()).toBe(-1);
    // Hiding the cage clears selection and stops picking.
    soft.syncDebugCage(parent, false);
    expect(soft.pickDebugNode(cam, 0, 0)).toBe(-1);
    soft.dispose();
    geom.dispose();
  });

  it('moves the selected node immediately through skinning and bypasses displacement limits', () => {
    const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const pos = geom.getAttribute('position') as THREE.BufferAttribute;
    const rest = new Float32Array(pos.array as Float32Array);
    const soft = new CarSoftBody(geom, 0);
    soft.setSelectedDebugNode(0);

    expect(soft.moveSelectedDebugNode(2.0, 1.0, -0.5)).toBe(true);
    expect(soft.plasticOffset[0]).toBeCloseTo(2.0, 5);
    expect(soft.plasticOffset[1]).toBeCloseTo(1.0, 5);
    expect(soft.plasticOffset[2]).toBeCloseTo(-0.5, 5);

    // Immediate skinning: vertices move well past the normal maxDent (~0.35m * scale).
    let maxMove = 0;
    const arr = pos.array as Float32Array;
    for (let v = 0; v < pos.count; v++) {
      const d = Math.hypot(
        arr[v * 3] - rest[v * 3],
        arr[v * 3 + 1] - rest[v * 3 + 1],
        arr[v * 3 + 2] - rest[v * 3 + 2],
      );
      if (d > maxMove) maxMove = d;
    }
    expect(maxMove).toBeGreaterThan(0.35 * CITY_CONFIG.softBody.maxDentScale + 0.1);

    // Even while the cage is active from another impact, lattice/dent clamps leave the manual node untouched.
    soft.injectImpact(0.6, 0.6, 2.2, 0, 0, -1, 45);
    for (let i = 0; i < 20; i++) soft.step(1 / 60);
    expect(soft.plasticOffset[0]).toBeGreaterThan(1.8);
    expect(soft.plasticOffset[1]).toBeGreaterThan(0.8);

    // Invalid node indices are rejected; repair clears manual state and restores rest vertices.
    expect(soft.applyManualNodeOffset(-1, 1, 0, 0)).toBe(false);
    expect(soft.applyManualNodeOffset(SOFT_BODY_NODE_COUNT, 1, 0, 0)).toBe(false);
    soft.repair();
    expect(soft.getSelectedDebugNode()).toBe(-1);
    const restored = pos.array as Float32Array;
    for (let i = 0; i < rest.length; i++) expect(restored[i]).toBeCloseTo(rest[i], 4);
    expect(soft.applyManualNodeOffset(0, 5, 5, 5)).toBe(true);
    expect(soft.plasticOffset[0]).toBeCloseTo(5, 5);
    geom.dispose();
  });

  it('supports add/remove geometry bindings for detachable parts', () => {
    const chassis = new THREE.BoxGeometry(1.8, 1.2, 4.2, 2, 2, 4);
    const panel = new THREE.BoxGeometry(1.0, 0.2, 0.5, 2, 1, 1);
    panel.translate(0, 0.4, 2.0);
    const soft = new CarSoftBody(chassis);
    expect(soft.hasGeometry(panel)).toBe(false);
    expect(soft.addGeometry(panel)).toBe(true);
    expect(soft.addGeometry(panel)).toBe(false);
    expect(soft.hasGeometry(panel)).toBe(true);
    const before = new Float32Array(panel.getAttribute('position').array as Float32Array);
    soft.applyManualNodeOffset(30, 0.3, 0, 0);
    const after = panel.getAttribute('position').array as Float32Array;
    let moved = 0;
    for (let i = 0; i < before.length; i++) if (Math.abs(after[i] - before[i]) > 1e-4) moved++;
    expect(moved).toBeGreaterThan(0);
    expect(soft.removeGeometry(panel)).toBe(true);
    expect(soft.removeGeometry(panel)).toBe(false);
    expect(soft.hasGeometry(panel)).toBe(false);
    chassis.dispose();
    panel.dispose();
  });
});


describe('Panel second-hit preference and smashable glass', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  it('prefers detaching a nearby already-bent panel when the second contact shifts onto an adjacent panel', () => {
    const chassis = new THREE.BoxGeometry(2, 1.2, 4.2, 2, 2, 4);
    const bumperGeom = new THREE.BoxGeometry(1.2, 0.45, 0.35);
    bumperGeom.translate(0, 0.3, 2.18); // z 2.005..2.355
    const hoodGeom = new THREE.BoxGeometry(1.3, 0.4, 1.5);
    hoodGeom.translate(0, 0.55, 1.54); // z 0.79..2.29, y 0.35..0.75
    const bumperTpl = createVehiclePartTemplate('bumper_front', bumperGeom);
    const hoodTpl = createVehiclePartTemplate('hood', hoodGeom);
    const root = new THREE.Group();
    const bumper = new VehiclePartRuntime({ template: bumperTpl, root, opaqueMesh: new THREE.Mesh(bumperGeom) });
    const hood = new VehiclePartRuntime({ template: hoodTpl, root, opaqueMesh: new THREE.Mesh(hoodGeom) });
    const softBody = new CarSoftBody([chassis, bumperGeom, hoodGeom]);
    const onDetach = vi.fn();
    const damage = new VehicleDamageSystem(softBody, [bumper, hood], { onDetach, onReattach: vi.fn() });

    // First hit at bumper center bends the bumper.
    damage.processImpact(makeImpact(22, 0, 0.3, 2.18), 0, 0.3, 2.18);
    expect(bumper.bent).toBe(true);
    expect(hood.bent).toBe(false);

    // Second hit slightly inboard (inside hood bounds, just outside bumper bounds) still detaches the bent bumper.
    const shifted = damage.processImpact(makeImpact(62, 0, 0.55, 2.0), 0, 0.55, 2.0);
    expect(shifted.detached).toEqual(['bumper_front']);
    expect(hood.bent).toBe(false);
    expect(onDetach).toHaveBeenCalledTimes(1);
    chassis.dispose();
  });

  it('smashes a glass pane on direct impact above threshold and resets intact on repair', () => {
    CITY_CONFIG.softBody.glassSmashEnabled = true;
    CITY_CONFIG.softBody.glassSmashMinSpeedKmh = 22;
    const chassis = new THREE.BoxGeometry(2, 1.2, 4.2, 2, 2, 4);
    const paneGeom = new THREE.BoxGeometry(0.7, 0.3, 0.03);
    paneGeom.translate(0, 1.15, 0.55);
    const paneMesh = new THREE.Mesh(paneGeom);
    const bounds = new THREE.Box3().setFromBufferAttribute(paneGeom.getAttribute('position') as THREE.BufferAttribute);
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const softBody = new CarSoftBody([chassis, paneGeom]);
    const onSmash = vi.fn();
    const glass = new VehicleGlassSystem(
      [
        {
          id: 'windshield',
          bounds,
          center: [center.x, center.y, center.z],
          halfExtents: [size.x * 0.5, size.y * 0.5, size.z * 0.5],
          mesh: paneMesh,
        },
      ],
      softBody,
    );

    // Below threshold: intact.
    expect(glass.applyImpact(center.x, center.y, center.z, 10, onSmash)).toEqual([]);
    expect(paneMesh.visible).toBe(true);
    expect(glass.getSmashedIds()).toEqual([]);

    // Direct impact above threshold: pane hides + callback fires once.
    expect(glass.applyImpact(center.x, center.y, center.z, 40, onSmash)).toEqual(['windshield']);
    expect(paneMesh.visible).toBe(false);
    expect(onSmash).toHaveBeenCalledTimes(1);
    expect(glass.applyImpact(center.x, center.y, center.z, 80, onSmash)).toEqual([]);
    expect(onSmash).toHaveBeenCalledTimes(1);

    glass.reset();
    expect(paneMesh.visible).toBe(true);
    expect(glass.getSmashedIds()).toEqual([]);
    chassis.dispose();
  });

  it('smashes glass when an impact deforms nearby pillars/supports past the deformation threshold', () => {
    CITY_CONFIG.softBody.glassSmashEnabled = true;
    CITY_CONFIG.softBody.glassBreakDeformation = 0.045;
    const chassis = new THREE.BoxGeometry(2, 1.2, 4.2, 2, 2, 4);
    const paneGeom = new THREE.BoxGeometry(0.6, 0.35, 0.03);
    paneGeom.translate(0, 1.15, 0.4);
    const paneMesh = new THREE.Mesh(paneGeom);
    const bounds = new THREE.Box3().setFromBufferAttribute(paneGeom.getAttribute('position') as THREE.BufferAttribute);
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const softBody = new CarSoftBody([chassis, paneGeom]);
    const onSmash = vi.fn();
    const glass = new VehicleGlassSystem(
      [
        {
          id: 'windshield',
          bounds,
          center: [center.x, center.y, center.z],
          halfExtents: [size.x * 0.5, size.y * 0.5, size.z * 0.5],
          mesh: paneMesh,
        },
      ],
      softBody,
    );

    // No deformation yet -> intact.
    expect(glass.checkDeformation(softBody, onSmash)).toEqual([]);

    // Deform a roof/pillar support node near the pane (node on top tier around z=-0.15 / y=1.35).
    let supportNode = -1;
    for (let n = 0; n < SOFT_BODY_NODE_COUNT; n++) {
      const i3 = n * 3;
      if (softBody.restPos[i3 + 1] > 1.2 && softBody.restPos[i3] === 0 && softBody.restPos[i3 + 2] > -0.5) {
        supportNode = n;
        break;
      }
    }
    expect(supportNode).toBeGreaterThanOrEqual(0);
    softBody.applyManualNodeOffset(supportNode, 0, -0.08, 0);
    expect(glass.checkDeformation(softBody, onSmash)).toEqual(['windshield']);
    expect(paneMesh.visible).toBe(false);
    expect(onSmash).toHaveBeenCalledTimes(1);
    chassis.dispose();
  });

  it('builds procedural parked glass panes and collapses smashed pane vertices', () => {
    CITY_CONFIG.softBody.glassSmashEnabled = true;
    const geom = createSportCoupeGeometry();
    const templates = createProceduralGlassTemplates([geom]);
    const ids = templates.map((t) => t.id);
    expect(ids).toContain('windshield');
    expect(ids).toContain('rear');
    expect(ids.some((id) => id === 'door_L' || id === 'door_R')).toBe(true);
    const softBody = new CarSoftBody([geom]);
    const onSmash = vi.fn();
    const glass = new VehicleGlassSystem(templates, softBody);
    const windshield = templates.find((t) => t.id === 'windshield')!;
    expect(windshield.collapseParts && windshield.collapseParts.length > 0).toBe(true);
    const [cx, cy, cz] = windshield.center;
    expect(glass.applyImpact(cx, cy, cz, 50, onSmash)).toContain('windshield');
    glass.applyCollapsed();
    const pos = geom.getAttribute('position') as THREE.BufferAttribute;
    let collapsed = 0;
    for (const part of windshield.collapseParts!) {
      const p = part.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (const idx of part.vertexIndices) {
        if (Math.abs(p.getX(idx) - cx) < 1e-5 && Math.abs(p.getY(idx) - cy) < 1e-5 && Math.abs(p.getZ(idx) - cz) < 1e-5) {
          collapsed += 1;
        }
      }
    }
    expect(collapsed).toBeGreaterThan(0);
    expect(pos.count).toBeGreaterThan(0);
    geom.dispose();
  });
});
