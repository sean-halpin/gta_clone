import * as THREE from 'three';
import {
  applyBuildingVertexAO,
  createBoxPart,
  createCylinderPart,
  mergeBufferGeometries,
} from './geometryUtils';
import type { StyleMaterialSet } from './materials';
import { type ArchitecturalStyle, METRIC } from './types';

export type MaterialSlot = keyof StyleMaterialSet;

/**
 * Reusable module geometry bundle grouped by material slot.
 * Every geometry has its local origin (0, 0, 0) at bottom-center with Z = 0
 * on the wall back-plane and facade relief extending outward in +Z.
 */
export type ModuleGeometrySet = Partial<Record<MaterialSlot, THREE.BufferGeometry>>;

export type WindowBayVariant = 'standard' | 'narrow' | 'double';

export interface FacadePropGeometries {
  fireEscape: ModuleGeometrySet;
  acUnit: ModuleGeometrySet;
  wallSconce: ModuleGeometrySet;
  flagpole: ModuleGeometrySet;
}

export interface RoofPropGeometries {
  waterTower: ModuleGeometrySet;
  bulkhead: ModuleGeometrySet;
  hvac: ModuleGeometrySet;
  spire: ModuleGeometrySet;
  /** Reusable unit-scaled stepped Art Deco crown tier (bottom-center origin). */
  zigguratTier: ModuleGeometrySet;
  /** Reusable unit-scaled low-pitched pyramidal crown cap (bottom-center origin). */
  zigguratCap: ModuleGeometrySet;
  /** Reusable unit-scaled octagonal lantern tier beneath landmark spires. */
  lanternTier: ModuleGeometrySet;
  /** Reusable unit-scaled tapered needle spire (height=1, base radius=1). */
  spireNeedle: ModuleGeometrySet;
}

function finalizeSlots(
  buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>>,
): ModuleGeometrySet {
  const result: ModuleGeometrySet = {};
  for (const [slot, parts] of Object.entries(buckets) as Array<
    [MaterialSlot, THREE.BufferGeometry[]]
  >) {
    if (parts && parts.length > 0) {
      result[slot] = mergeBufferGeometries(parts);
    }
  }
  return result;
}

/**
 * Utility to convert a ModuleGeometrySet into a standalone THREE.Group
 * when placing a single non-instanced module.
 */
export function instantiateModuleGroup(
  moduleSet: ModuleGeometrySet,
  materials: StyleMaterialSet,
): THREE.Group {
  const group = new THREE.Group();
  for (const [slot, geometry] of Object.entries(moduleSet) as Array<
    [MaterialSlot, THREE.BufferGeometry]
  >) {
    if (geometry) {
      group.add(new THREE.Mesh(geometry, materials[slot]));
    }
  }
  return group;
}

export function disposeModuleSet(moduleSet: ModuleGeometrySet): void {
  for (const geometry of Object.values(moduleSet)) {
    geometry?.dispose();
  }
}

// ---------------------------------------------------------------------------
// 1. Structural & Wall Bays
// ---------------------------------------------------------------------------

/**
 * Recessed glass window bay with mullions, opaque spandrel panel, sill, and lintel.
 * Origin: bottom-center (0, 0, 0), Z = 0 back plane, relief in +Z.
 */
export function createWindowBay(
  style: ArchitecturalStyle,
  variant: WindowBayVariant = 'standard',
): ModuleGeometrySet {
  const w = variant === 'narrow' ? METRIC.narrowBayWidth : METRIC.bayWidth;
  const h = METRIC.shaftFloorHeight; // 3.5m
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    wall: [],
    spandrel: [],
    glass: [],
    mullion: [],
    trim: [],
    accent: [],
  };

  if (style === 'international') {
    // International Style curtain wall: continuous spandrel backing lives permanently in
    // createSpandrelColumn; retain only close-up vertical I-beam ribs here.
    buckets.trim!.push(createBoxPart(0.08, h, 0.18, -w / 2 + 0.04, h / 2, 0.17));
    buckets.trim!.push(createBoxPart(0.08, h, 0.18, w / 2 - 0.04, h / 2, 0.17));
    return finalizeSlots(buckets);
  }

  // Masonry-framed bays (Art Deco & Beaux-Arts) with recessed window opening.
  // Continuous spandrel backing lives permanently in createSpandrelColumn (zero LOD color shift).
  const isArtDeco = style === 'art-deco';
  const wallDepth = isArtDeco ? 0.36 : 0.32;
  const sidePierW = variant === 'narrow' ? 0.32 : isArtDeco ? 0.58 : 0.62;
  const openW = w - sidePierW * 2;
  const spandrelH = 0.85;
  const lintelH = isArtDeco ? 0.36 : 0.45;

  // Continuous left & right masonry piers (projecting uninterrupted base-to-crown)
  buckets.wall!.push(createBoxPart(sidePierW, h, wallDepth, -w / 2 + sidePierW / 2, h / 2, wallDepth / 2));
  buckets.wall!.push(createBoxPart(sidePierW, h, wallDepth, w / 2 - sidePierW / 2, h / 2, wallDepth / 2));

  if (!isArtDeco) {
    // Beaux-Arts: classic masonry lintel flush with jambs.
    buckets.wall!.push(createBoxPart(openW, lintelH, wallDepth, 0, h - lintelH / 2, wallDepth / 2));
  }

  // Per-window sash bars & muntins are now rendered procedurally with fwidth() anti-aliasing
  // inside createInteriorWindowMaterial (zero 3D mullion sub-mesh pop-in or triangle bloat).
  // Retain silhouette-defining sill/lintel/pilaster trim only.
  if (style === 'beaux-arts') {
    buckets.trim!.push(createBoxPart(openW + 0.28, 0.16, 0.4, 0, spandrelH + 0.02, 0.28));
    buckets.trim!.push(createBoxPart(openW + 0.34, 0.24, 0.34, 0, h - lintelH + 0.14, 0.35));
    // Classical keystone (proud of lintel)
    buckets.trim!.push(createBoxPart(0.28, 0.36, 0.18, 0, h - lintelH + 0.16, 0.49));
  } else {
    // Art Deco: continuous fluted pilaster ribs projecting cleanly in front of the stone piers (Z: 0.36 -> 0.50)
    buckets.trim!.push(createBoxPart(0.18, h, 0.14, -w / 2 + 0.18, h / 2, 0.43));
    buckets.trim!.push(createBoxPart(0.18, h, 0.14, w / 2 - 0.18, h / 2, 0.43));
  }

  const result = finalizeSlots(buckets);
  // Bake inner window recess crevice shading (0.7) for depth without runtime SSAO.
  if (result.wall) {
    applyBuildingVertexAO(result.wall, { recessDarken: 0.72, recessMaxZ: 0.16 });
  }
  if (result.spandrel) {
    applyBuildingVertexAO(result.spandrel, { recessDarken: 0.7, recessMaxZ: 0.16 });
  }
  return result;
}

/**
 * Permanent full-tier vertical spandrel backing strip (12 tris per bay column, scaled by sy = tier.floors).
 * Keeps Art Deco dark slate racing stripes, International tinted curtain-wall spandrels, and
 * Beaux-Arts recessed window-bay stone backings 100% invariant across all LOD distances.
 */
export function createSpandrelColumn(style: ArchitecturalStyle): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const h = METRIC.shaftFloorHeight;
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    spandrel: [],
  };

  if (style === 'international') {
    // Flush recessed dark curtain-wall spandrel backing strictly behind window plane (Z = 0.085m)
    buckets.spandrel!.push(createBoxPart(w - 0.06, h, 0.06, 0, h / 2, 0.04));
  } else if (style === 'art-deco') {
    // Dark recessed slate spandrel column strictly behind window plane (Z = 0.125m)
    buckets.spandrel!.push(createBoxPart(w - 1.16, h, 0.08, 0, h / 2, 0.06));
  } else {
    // Beaux-Arts recessed stone spandrel backing behind window plane (Z = 0.125m)
    buckets.spandrel!.push(createBoxPart(w - 1.24, h, 0.08, 0, h / 2, 0.06));
  }

  const result = finalizeSlots(buckets);
  if (result.spandrel) {
    applyBuildingVertexAO(result.spandrel, { recessDarken: 0.72, recessMaxZ: 0.12 });
  }
  return result;
}

/**
 * Blank vertical structural pier/pilaster used between bays and for vertical rhythm.
 */
export function createSolidPier(style: ArchitecturalStyle): ModuleGeometrySet {
  const h = METRIC.shaftFloorHeight;
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    wall: [],
    trim: [],
  };

  if (style === 'international') {
    buckets.trim!.push(createBoxPart(0.12, h, 0.24, 0, h / 2, 0.12));
  } else if (style === 'art-deco') {
    buckets.wall!.push(createBoxPart(0.62, h, 0.48, 0, h / 2, 0.24));
    buckets.trim!.push(createBoxPart(0.28, h, 0.14, 0, h / 2, 0.55));
  } else {
    buckets.wall!.push(createBoxPart(0.68, h, 0.42, 0, h / 2, 0.21));
    buckets.trim!.push(createBoxPart(0.42, h, 0.12, 0, h / 2, 0.48));
  }

  return finalizeSlots(buckets);
}

/**
 * Dedicated 90-degree outer/inner corner module with heavier visual massing.
 * Origin sits at the corner base (0, 0, 0), height = 3.5m.
 */
export function createCornerModule(
  style: ArchitecturalStyle,
  isInner = false,
): ModuleGeometrySet {
  const h = METRIC.shaftFloorHeight;
  const mass = isInner ? 0.45 : style === 'beaux-arts' ? 0.78 : style === 'art-deco' ? 0.7 : 0.42;
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    wall: [],
    trim: [],
  };

  buckets.wall!.push(createBoxPart(mass, h, mass, 0, h / 2, 0));

  if (!isInner && style === 'beaux-arts') {
    // Silhouette-matched single continuous corner column (replaces 5 stacked 3D quoin cubes)
    // relying on shared ashlar normalMap + mortar grooves so corners never shift across LODs.
    buckets.trim!.push(createBoxPart(mass + 0.16, h, mass + 0.16, 0, h / 2, 0));
  } else if (!isInner && style === 'art-deco') {
    // Stepped vertical corner buttress.
    buckets.trim!.push(createBoxPart(mass * 0.68, h, mass + 0.22, 0, h / 2, 0));
    buckets.trim!.push(createBoxPart(mass + 0.22, h, mass * 0.68, 0, h / 2, 0));
  } else if (!isInner) {
    buckets.trim!.push(createBoxPart(mass + 0.08, h, mass + 0.08, 0, h / 2, 0));
  }

  return finalizeSlots(buckets);
}

// ---------------------------------------------------------------------------
// 2. Base & Entryway Modules (5.0m double-height ground floor)
// ---------------------------------------------------------------------------

/**
 * Double-height recessed entrance portal with double/revolving doors, transom, and surround.
 */
export function createEntranceBay(
  style: ArchitecturalStyle,
  grimeHeight = 3.5,
  grimeMin = 0.55,
): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const h = METRIC.baseFloorHeight; // 5.0m
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    baseWall: [],
    trim: [],
    accent: [],
    glass: [],
    mullion: [],
    metal: [],
  };

  // Heavy flanking piers
  const pierW = 0.72;
  buckets.baseWall!.push(createBoxPart(pierW, h, 0.48, -w / 2 + pierW / 2, h / 2, 0.24));
  buckets.baseWall!.push(createBoxPart(pierW, h, 0.48, w / 2 - pierW / 2, h / 2, 0.24));
  // Header above portal
  buckets.baseWall!.push(createBoxPart(w - pierW * 2, 1.0, 0.48, 0, h - 0.5, 0.24));

  // Recessed glazed transom + double door frame
  const portalW = w - pierW * 2;
  buckets.glass!.push(createBoxPart(portalW, h - 1.05, 0.08, 0, (h - 1.05) / 2, 0.08));
  buckets.mullion!.push(createBoxPart(portalW, 0.14, 0.22, 0, 2.55, 0.14)); // Transom bar
  buckets.mullion!.push(createBoxPart(0.12, 2.55, 0.22, 0, 1.275, 0.14)); // Center door stile
  buckets.metal!.push(createBoxPart(0.06, 0.5, 0.18, -0.22, 1.15, 0.2)); // Door pulls
  buckets.metal!.push(createBoxPart(0.06, 0.5, 0.18, 0.22, 1.15, 0.2));

  if (style === 'art-deco') {
    // Stepped bronze architrave surround with >= 0.02m clearance from pier reveal (x = ±1.28m)
    // and front face (z = 0.48m) so zero coplanar Z-fighting occurs inside the doorway reveal.
    buckets.accent!.push(createBoxPart(0.26, h - 0.85, 0.56, -1.38, (h - 0.85) / 2, 0.32));
    buckets.accent!.push(createBoxPart(0.26, h - 0.85, 0.56, 1.38, (h - 0.85) / 2, 0.32));
    buckets.accent!.push(createBoxPart(portalW + 0.48, 0.26, 0.13, 0, h - 0.92, 0.555));
    buckets.accent!.push(createBoxPart(portalW + 0.2, 0.22, 0.15, 0, h - 0.66, 0.575));
  } else if (style === 'beaux-arts') {
    // Classical projecting entablature + flanking pilasters with >= 0.02m reveal/front clearance.
    buckets.trim!.push(createBoxPart(0.4, h - 0.8, 0.56, -1.45, (h - 0.8) / 2, 0.32));
    buckets.trim!.push(createBoxPart(0.4, h - 0.8, 0.56, 1.45, (h - 0.8) / 2, 0.32));
    buckets.trim!.push(createBoxPart(w + 0.1, 0.36, 0.19, 0, h - 0.8, 0.585));
  } else {
    // Modernist cantilevered steel & glass canopy (strictly proud of z = 0.48m)
    buckets.metal!.push(createBoxPart(w + 0.2, 0.18, 1.65, 0, 3.0, 1.315));
  }

  const result = finalizeSlots(buckets);
  // Bake street-level grime gradient (0.0m–grimeHeight) on ground-floor entrance modules.
  for (const geom of Object.values(result)) {
    if (geom) applyBuildingVertexAO(geom, { groundGrime: true, grimeHeight, grimeMin });
  }
  return result;
}

/**
 * Large ground-floor display glazing with low stone bulkhead and projecting awning.
 */
export function createStorefrontBay(
  style: ArchitecturalStyle,
  grimeHeight = 3.5,
  grimeMin = 0.55,
): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const h = METRIC.baseFloorHeight; // 5.0m
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    baseWall: [],
    glass: [],
    mullion: [],
    awning: [],
    trim: [],
  };

  const bulkheadH = 0.68;
  const headerH = 0.85;
  const glassH = h - bulkheadH - headerH;

  buckets.baseWall!.push(createBoxPart(w, bulkheadH, 0.38, 0, bulkheadH / 2, 0.19));
  buckets.baseWall!.push(createBoxPart(w, headerH, 0.42, 0, h - headerH / 2, 0.21));
  buckets.baseWall!.push(createBoxPart(0.34, glassH, 0.42, -w / 2 + 0.17, bulkheadH + glassH / 2, 0.21));
  buckets.baseWall!.push(createBoxPart(0.34, glassH, 0.42, w / 2 - 0.17, bulkheadH + glassH / 2, 0.21));

  // Mullions remain crisp in front of the parallax retail storefront interior quad.
  // Awnings are emitted separately as randomized InstancedMesh (~55% coverage) with varied colors.
  buckets.mullion!.push(createBoxPart(0.08, glassH, 0.18, 0, bulkheadH + glassH / 2, 0.15));
  buckets.mullion!.push(createBoxPart(w - 0.68, 0.09, 0.18, 0, bulkheadH + glassH * 0.72, 0.15));

  if (style === 'international') {
    buckets.trim!.push(createBoxPart(w - 0.1, 0.14, 0.55, 0, h - headerH, 0.28));
  }

  const result = finalizeSlots(buckets);
  // Bake street-level grime gradient (0.0m–grimeHeight) on ground-floor storefronts.
  for (const geom of Object.values(result)) {
    if (geom) applyBuildingVertexAO(geom, { groundGrime: true, grimeHeight, grimeMin });
  }
  return result;
}

/**
 * Heavy horizontal-grooved rusticated stone wall for ground-level structural anchoring.
 */
export function createRusticatedWall(
  style: ArchitecturalStyle,
  grimeHeight = 3.5,
  grimeMin = 0.55,
): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const h = METRIC.baseFloorHeight; // 5.0m
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    baseWall: [],
    trim: [],
  };

  buckets.baseWall!.push(createBoxPart(w, h, 0.44, 0, h / 2, 0.22));

  if (style === 'beaux-arts') {
    // Single continuous ashlar slab (replaces 6 stacked 3D stone course boxes) using shared normalMap.
    buckets.trim!.push(createBoxPart(w, 0.24, 0.5, 0, 0.12, 0.25));
  } else if (style === 'art-deco') {
    buckets.trim!.push(createBoxPart(w, 0.22, 0.48, 0, 0.35, 0.24));
    buckets.trim!.push(createBoxPart(w, 0.18, 0.46, 0, h - 0.2, 0.23));
  } else {
    buckets.trim!.push(createBoxPart(w, 0.14, 0.42, 0, h - 0.07, 0.21));
  }

  const result = finalizeSlots(buckets);
  // Bake street-level grime gradient (0.0m–grimeHeight) on rusticated ground-floor stonework.
  for (const geom of Object.values(result)) {
    if (geom) applyBuildingVertexAO(geom, { groundGrime: true, grimeHeight, grimeMin });
  }
  return result;
}

// ---------------------------------------------------------------------------
// 3. Transitions, Setbacks & Roofline
// ---------------------------------------------------------------------------

/**
 * Horizontal decorative trim ledge separating the Base from the Shaft or marking intervals.
 */
export function createBeltCourse(style: ArchitecturalStyle): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    trim: [],
    accent: [],
  };

  if (style === 'beaux-arts') {
    buckets.trim!.push(createBoxPart(w, 0.36, 0.56, 0, 0.18, 0.28));
    buckets.trim!.push(createBoxPart(w, 0.22, 0.38, 0, -0.11, 0.19));
  } else if (style === 'art-deco') {
    buckets.trim!.push(createBoxPart(w, 0.34, 0.46, 0, 0.17, 0.23));
    buckets.accent!.push(createBoxPart(w, 0.12, 0.08, 0, 0.17, 0.5));
  } else {
    buckets.trim!.push(createBoxPart(w, 0.2, 0.32, 0, 0.1, 0.16));
  }

  const result = finalizeSlots(buckets);
  // Darken underside of belt courses for crisp overhang contact shadow.
  for (const geom of Object.values(result)) {
    if (geom) applyBuildingVertexAO(geom, { overhangDarken: 0.68 });
  }
  return result;
}

/**
 * Low parapet/balustrade coping ledge placed flush along the outer edge of a setback terrace.
 * Origin: bottom-center (0, 0, 0), Z = 0 inner wall plane, relief strictly within +Z.
 */
export function createSetbackCap(style: ArchitecturalStyle): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    trim: [],
    accent: [],
    metal: [],
  };

  const parapetH = style === 'international' ? 0.9 : 1.05;
  buckets.trim!.push(createBoxPart(w, parapetH, 0.34, 0, parapetH / 2, 0.17));

  if (style === 'beaux-arts') {
    // Projecting balustrade coping cap above the parapet wall (no coplanar side/back faces).
    buckets.trim!.push(createBoxPart(w, 0.2, 0.52, 0, parapetH + 0.1, 0.2));
  } else if (style === 'art-deco') {
    buckets.accent!.push(createBoxPart(w, 0.18, 0.46, 0, parapetH + 0.09, 0.19));
  } else {
    buckets.metal!.push(createBoxPart(w, 0.12, 0.42, 0, parapetH + 0.06, 0.18));
  }

  return finalizeSlots(buckets);
}

/**
 * Roofline crown module per architectural style:
 * - Beaux-Arts: deep overhanging cornice with dentil blocks
 * - Art Deco: stepped terracotta fins & brass crest
 * - International: crisp flat coping parapet
 * All relief parts avoid coplanar Z = 0 faces to prevent rooftop Z-fighting.
 */
export function createCrownModule(style: ArchitecturalStyle): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    trim: [],
    dentil: [],
    accent: [],
    wall: [],
  };

  if (style === 'beaux-arts') {
    // Solid continuous frieze backing + parapet wall (prevents floating cornice sky gaps at all LODs)
    buckets.wall!.push(createBoxPart(w, 1.95, 0.44, 0, 1.125, 0.22));
    // Lower bed molding (Z: -0.02 -> 0.56)
    buckets.trim!.push(createBoxPart(w, 0.42, 0.58, 0, 0.21, 0.27));
    // Single continuous normal-mapped dentil moulding strip (12 tris, replaces 8 individual 3D dentil cubes!)
    buckets.dentil!.push(createBoxPart(w, 0.38, 0.44, 0, 0.62, 0.58));
    // Heavy overhanging classical cornice slab (Z: -0.04 -> 1.32, ~1.0m projection)
    buckets.trim!.push(createBoxPart(w, 0.4, 1.36, 0, 1.02, 0.64));
  } else if (style === 'art-deco') {
    // Parapet wall (Z: 0.0 -> 0.40)
    buckets.wall!.push(createBoxPart(w, 1.35, 0.4, 0, 0.675, 0.2));
    // Gold trim band wrapping cleanly proud of parapet (Z: -0.04 -> 0.52)
    buckets.accent!.push(createBoxPart(w, 0.22, 0.56, 0, 0.42, 0.24));
    // Stepped vertical fins thicker than the parapet (Z: -0.08 -> 0.58) so zero Z-fighting on either side
    buckets.trim!.push(createBoxPart(0.46, 2.3, 0.66, 0, 1.15, 0.25));
    buckets.trim!.push(createBoxPart(0.32, 1.8, 0.58, -w * 0.32, 0.9, 0.23));
    buckets.trim!.push(createBoxPart(0.32, 1.8, 0.58, w * 0.32, 0.9, 0.23));
    // Brass finial crest on top of the central fin
    buckets.accent!.push(createBoxPart(0.26, 0.55, 0.72, 0, 2.575, 0.25));
  } else {
    // Clean modernist flat coping parapet (coping sits strictly above parapet wall)
    buckets.wall!.push(createBoxPart(w, 1.1, 0.3, 0, 0.55, 0.15));
    buckets.trim!.push(createBoxPart(w, 0.16, 0.44, 0, 1.18, 0.17));
  }

  const result = finalizeSlots(buckets);
  // Darken underside of overhanging cornices and setback ledges for contact AO.
  if (result.trim) {
    applyBuildingVertexAO(result.trim, { overhangDarken: 0.65 });
  }
  return result;
}

/**
 * Closed 90-degree corner cap block for horizontal belt courses.
 * Origin sits at the building corner (0, 0, 0) so all 4 corners close without hollow notches.
 */
export function createBeltCornerCap(style: ArchitecturalStyle): ModuleGeometrySet {
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    trim: [],
    accent: [],
  };

  if (style === 'beaux-arts') {
    buckets.trim!.push(createBoxPart(1.16, 0.38, 1.16, 0, 0.19, 0));
    buckets.trim!.push(createBoxPart(0.8, 0.24, 0.8, 0, -0.12, 0));
  } else if (style === 'art-deco') {
    buckets.trim!.push(createBoxPart(0.96, 0.36, 0.96, 0, 0.18, 0));
    buckets.accent!.push(createBoxPart(1.12, 0.14, 1.12, 0, 0.18, 0));
  } else {
    buckets.trim!.push(createBoxPart(0.68, 0.22, 0.68, 0, 0.11, 0));
  }

  const result = finalizeSlots(buckets);
  for (const geom of Object.values(result)) {
    if (geom) applyBuildingVertexAO(geom, { overhangDarken: 0.68 });
  }
  return result;
}

/**
 * Closed 90-degree corner cap block for setback terrace parapets.
 */
export function createSetbackCornerCap(style: ArchitecturalStyle): ModuleGeometrySet {
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    trim: [],
    accent: [],
    metal: [],
  };

  const parapetH = style === 'international' ? 0.9 : 1.05;
  buckets.trim!.push(createBoxPart(0.76, parapetH, 0.76, 0, parapetH / 2, 0));

  if (style === 'beaux-arts') {
    buckets.trim!.push(createBoxPart(0.96, 0.22, 0.96, 0, parapetH + 0.11, 0));
  } else if (style === 'art-deco') {
    buckets.accent!.push(createBoxPart(0.88, 0.18, 0.88, 0, parapetH + 0.09, 0));
    buckets.trim!.push(createBoxPart(0.48, 0.62, 0.48, 0, parapetH + 0.49, 0));
  } else {
    buckets.metal!.push(createBoxPart(0.84, 0.14, 0.84, 0, parapetH + 0.07, 0));
  }

  return finalizeSlots(buckets);
}

/**
 * Closed 90-degree corner miter block for overhanging cornices and roofline crowns.
 * Extends cleanly out to the corner projection bounds with a solid underside.
 */
export function createCrownCornerCap(style: ArchitecturalStyle): ModuleGeometrySet {
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    trim: [],
    accent: [],
    wall: [],
  };

  if (style === 'beaux-arts') {
    // Corner parapet post
    buckets.wall!.push(createBoxPart(0.78, 0.97, 0.78, 0, 1.635, 0));
    // Lower bed molding miter
    buckets.trim!.push(createBoxPart(1.18, 0.48, 1.18, 0, 0.24, 0));
    // Corner dentil block
    buckets.trim!.push(createBoxPart(1.52, 0.36, 1.52, 0, 0.66, 0));
    // Solid overhanging classical cornice corner cap (closes full ~1.32m projection)
    buckets.trim!.push(createBoxPart(2.68, 0.42, 2.68, 0, 1.03, 0));
  } else if (style === 'art-deco') {
    buckets.wall!.push(createBoxPart(0.84, 1.37, 0.84, 0, 0.685, 0));
    buckets.accent!.push(createBoxPart(1.08, 0.24, 1.08, 0, 0.43, 0));
    buckets.trim!.push(createBoxPart(1.16, 2.38, 1.16, 0, 1.19, 0));
    buckets.accent!.push(createBoxPart(1.22, 0.56, 1.22, 0, 2.66, 0));
  } else {
    buckets.wall!.push(createBoxPart(0.64, 1.12, 0.64, 0, 0.56, 0));
    buckets.trim!.push(createBoxPart(0.9, 0.18, 0.9, 0, 1.19, 0));
  }

  const result = finalizeSlots(buckets);
  if (result.trim) {
    applyBuildingVertexAO(result.trim, { overhangDarken: 0.65 });
  }
  return result;
}

// ---------------------------------------------------------------------------
// 4. Secondary Breakup Props (Instanced Attachments)
// ---------------------------------------------------------------------------

/**
 * Builds reusable facade attachment props: fire escape landings/ladders,
 * window AC units, wall sconces, and flagpoles.
 */
export function createFacadeProps(style: ArchitecturalStyle): FacadePropGeometries {
  const metalMat = style === 'international' ? 'trim' : 'metal';

  // Fire escape landing + railing + angled ladder
  const fireEscapeBuckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    [metalMat]: [
      createBoxPart(2.8, 0.09, 1.1, 0, 0.85, 0.72), // Landing deck
      createBoxPart(2.8, 0.07, 0.07, 0, 1.75, 1.24), // Top front rail
      createBoxPart(0.07, 0.9, 0.07, -1.36, 1.3, 1.24), // Posts
      createBoxPart(0.07, 0.9, 0.07, 0, 1.3, 1.24),
      createBoxPart(0.07, 0.9, 0.07, 1.36, 1.3, 1.24),
      createBoxPart(0.07, 0.07, 1.1, -1.36, 1.75, 0.72), // Side rails
      createBoxPart(0.07, 0.07, 1.1, 1.36, 1.75, 0.72),
    ],
  };
  const ladder = new THREE.BoxGeometry(0.45, 3.65, 0.08);
  ladder.rotateZ(0.28);
  ladder.translate(0.55, 2.55, 0.95);
  fireEscapeBuckets[metalMat]!.push(ladder);

  // Window AC unit
  const acUnit = finalizeSlots({
    trim: [createBoxPart(0.72, 0.44, 0.46, 0.45, 1.08, 0.42)],
    metal: [createBoxPart(0.6, 0.32, 0.06, 0.45, 1.08, 0.65)],
  });

  // Symmetrical wall sconces mounted on the outer flanking piers (±(doorWidth / 2 + 0.35m)),
  // resting flush against the exterior pier face (z = 0.48 + 0.01m outward offset).
  const sconceX = (METRIC.bayWidth - 0.72 * 2) / 2 + 0.35; // 1.63m
  const sconceBackZ = 0.49;
  const wallSconce = finalizeSlots({
    metal: [
      createBoxPart(0.14, 0.32, 0.14, -sconceX, 2.4, sconceBackZ + 0.07),
      createBoxPart(0.14, 0.32, 0.14, sconceX, 2.4, sconceBackZ + 0.07),
    ],
    glassLit: [
      createBoxPart(0.12, 0.2, 0.12, -sconceX, 2.66, sconceBackZ + 0.08),
      createBoxPart(0.12, 0.2, 0.12, sconceX, 2.66, sconceBackZ + 0.08),
    ],
  });

  // Flagpole
  const pole = new THREE.CylinderGeometry(0.03, 0.045, 2.8, 6);
  pole.rotateX(Math.PI / 3);
  pole.translate(0, 1.8, 1.25);
  const flagpole = finalizeSlots({
    metal: [pole],
    awning: [createBoxPart(0.04, 0.95, 1.25, 0, 1.55, 1.8)],
  });

  return {
    fireEscape: finalizeSlots(fireEscapeBuckets),
    acUnit,
    wallSconce,
    flagpole,
  };
}

/**
 * Builds reusable rooftop props: NYC cedar water tower on steel legs,
 * elevator bulkhead box, HVAC units, and rooftop spire/antenna.
 */
export function createRoofProps(style: ArchitecturalStyle): RoofPropGeometries {
  // Classic NYC cedar water tower on 4 steel legs
  const waterTower = finalizeSlots({
    wood: [
      createCylinderPart(1.85, 1.85, 3.8, 12, 0, 5.1, 0),
      createCylinderPart(0.12, 2.1, 1.35, 12, 0, 7.68, 0),
    ],
    metal: [
      createCylinderPart(0.12, 0.16, 3.2, 6, -1.25, 1.6, -1.25),
      createCylinderPart(0.12, 0.16, 3.2, 6, 1.25, 1.6, -1.25),
      createCylinderPart(0.12, 0.16, 3.2, 6, -1.25, 1.6, 1.25),
      createCylinderPart(0.12, 0.16, 3.2, 6, 1.25, 1.6, 1.25),
      createBoxPart(3.1, 0.2, 3.1, 0, 3.2, 0),
    ],
  });

  // Elevator bulkhead / mechanical penthouse
  const bulkhead = finalizeSlots({
    wall: [createBoxPart(5.6, 3.4, 5.2, 0, 1.7, 0)],
    trim: [createBoxPart(5.9, 0.26, 5.5, 0, 3.5, 0)],
    metal: [createBoxPart(1.2, 2.1, 0.16, 0, 1.05, 2.66)],
  });

  // HVAC rooftop unit
  const hvac = finalizeSlots({
    metal: [createBoxPart(2.8, 1.35, 2.0, 0, 0.675, 0)],
    trim: [createBoxPart(1.0, 0.12, 1.0, -0.65, 1.4, 0), createBoxPart(1.0, 0.12, 1.0, 0.65, 1.4, 0)],
  });

  // Reusable unit-scaled crown components shared across all buildings of this style.
  const zigguratTier = finalizeSlots({
    trim: [createBoxPart(1.0, 1.0, 1.0, 0, 0.5, 0)],
    accent: [
      createBoxPart(1.08, 0.88, 0.1, 0, 0.44, 0),
      createBoxPart(0.1, 0.88, 1.08, 0, 0.44, 0),
    ],
  });

  const pyramid = new THREE.CylinderGeometry(0.12, 0.72, 1.0, 4);
  pyramid.rotateY(Math.PI / 4);
  pyramid.translate(0, 0.5, 0);
  const zigguratCap = finalizeSlots({
    [style === 'art-deco' ? 'accent' : 'trim']: [pyramid],
  });

  const lanternTier = finalizeSlots({
    trim: [createCylinderPart(0.92, 1.0, 1.0, 8, 0, 0.5, 0)],
    glassLit: [createCylinderPart(0.96, 0.96, 0.36, 8, 0, 0.55, 0)],
  });

  const spireNeedle = finalizeSlots({
    [style === 'art-deco' ? 'accent' : 'metal']: [
      createCylinderPart(0.12, 1.0, 1.0, 8, 0, 0.5, 0),
    ],
  });

  // Spire / ornamental crown lantern
  if (style === 'art-deco') {
    // Stepped Art Deco pyramidal cap + slender octagonal lantern + metallic fins + spire
    const spire = finalizeSlots({
      trim: [
        createBoxPart(4.8, 1.8, 4.8, 0, 0.9, 0), // Lower stepped plinth
        createBoxPart(3.4, 1.9, 3.4, 0, 2.75, 0), // Upper stepped crown
        createCylinderPart(1.15, 1.35, 3.1, 8, 0, 5.25, 0), // Octagonal lantern
      ],
      accent: [
        createBoxPart(5.15, 1.55, 0.36, 0, 0.9, 0), // Vertical fin cross
        createBoxPart(0.36, 1.55, 5.15, 0, 0.9, 0),
        createBoxPart(3.72, 1.65, 0.28, 0, 2.75, 0),
        createBoxPart(0.28, 1.65, 3.72, 0, 2.75, 0),
        createCylinderPart(0.5, 1.22, 1.8, 8, 0, 7.7, 0), // Tapered metallic crown cone
        createCylinderPart(0.05, 0.34, 13.5, 8, 0, 15.35, 0), // Telescoping mooring spire
      ],
      glassLit: [
        createCylinderPart(1.19, 1.19, 1.0, 8, 0, 5.45, 0), // Illuminated lantern band
      ],
    });
    return { waterTower, bulkhead, hvac, spire, zigguratTier, zigguratCap, lanternTier, spireNeedle };
  }

  const spireH = 9.5;
  const spire = finalizeSlots({
    metal: [
      createCylinderPart(0.05, 0.22, spireH, 8, 0, spireH / 2, 0),
      createCylinderPart(0.38, 0.38, 0.35, 8, 0, 1.8, 0),
    ],
  });

  return {
    waterTower,
    bulkhead,
    hvac,
    spire,
    zigguratTier,
    zigguratCap,
    lanternTier,
    spireNeedle,
  };
}
