import * as THREE from 'three';
import { createBoxPart, createCylinderPart, mergeBufferGeometries } from './geometryUtils';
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
    // Curtain wall: full-width tinted glass over a dark spandrel with proud aluminum mullions.
    const spandrelH = 1.05;
    const glassH = h - spandrelH;
    buckets.spandrel!.push(createBoxPart(w, spandrelH, 0.16, 0, spandrelH / 2, 0.08));
    buckets.glass!.push(createBoxPart(w - 0.12, glassH - 0.08, 0.08, 0, spandrelH + glassH / 2, 0.06));

    // Horizontal transoms & vertical mullions.
    buckets.mullion!.push(createBoxPart(w, 0.1, 0.28, 0, spandrelH, 0.14));
    buckets.mullion!.push(createBoxPart(w, 0.1, 0.28, 0, h - 0.05, 0.14));
    buckets.mullion!.push(createBoxPart(0.11, h, 0.34, -w / 2 + 0.055, h / 2, 0.17));
    buckets.mullion!.push(createBoxPart(0.11, h, 0.34, w / 2 - 0.055, h / 2, 0.17));
    if (variant !== 'narrow') {
      buckets.mullion!.push(createBoxPart(0.08, glassH, 0.22, 0, spandrelH + glassH / 2, 0.11));
    }
    return finalizeSlots(buckets);
  }

  // Masonry-framed bays (Art Deco & Beaux-Arts) with recessed window opening.
  const wallDepth = 0.32;
  const sidePierW = variant === 'narrow' ? 0.32 : style === 'art-deco' ? 0.56 : 0.62;
  const openW = w - sidePierW * 2;
  const spandrelH = 0.85;
  const lintelH = style === 'beaux-arts' ? 0.45 : 0.38;
  const openH = h - spandrelH - lintelH;

  // Left & right masonry jambs (Z: 0 -> 0.32)
  buckets.wall!.push(createBoxPart(sidePierW, h, wallDepth, -w / 2 + sidePierW / 2, h / 2, wallDepth / 2));
  buckets.wall!.push(createBoxPart(sidePierW, h, wallDepth, w / 2 - sidePierW / 2, h / 2, wallDepth / 2));

  // Upper lintel band & lower spandrel panel (inset from Z=0 back plane to avoid coplanar overlap)
  buckets.wall!.push(createBoxPart(openW, lintelH, wallDepth, 0, h - lintelH / 2, wallDepth / 2));
  buckets.spandrel!.push(createBoxPart(openW, spandrelH, 0.22, 0, spandrelH / 2, 0.14));

  // Recessed glass plane (sits behind the stone face at Z = 0.10m for crisp shadow relief).
  buckets.glass!.push(createBoxPart(openW, openH, 0.06, 0, spandrelH + openH / 2, 0.1));

  // Mullions / window sash
  buckets.mullion!.push(createBoxPart(openW, 0.08, 0.14, 0, spandrelH + openH * 0.5, 0.16));
  buckets.mullion!.push(createBoxPart(0.08, openH, 0.14, 0, spandrelH + openH / 2, 0.16));
  if (variant === 'double') {
    buckets.mullion!.push(createBoxPart(0.07, openH, 0.14, -openW * 0.25, spandrelH + openH / 2, 0.16));
    buckets.mullion!.push(createBoxPart(0.07, openH, 0.14, openW * 0.25, spandrelH + openH / 2, 0.16));
  }

  // Sill & lintel trim (strictly proud of the masonry wall plane so no back-face Z-fighting occurs)
  if (style === 'beaux-arts') {
    buckets.trim!.push(createBoxPart(openW + 0.28, 0.16, 0.4, 0, spandrelH + 0.02, 0.28));
    buckets.trim!.push(createBoxPart(openW + 0.34, 0.24, 0.34, 0, h - lintelH + 0.14, 0.35));
    // Classical keystone (proud of lintel)
    buckets.trim!.push(createBoxPart(0.28, 0.36, 0.18, 0, h - lintelH + 0.16, 0.49));
  } else {
    // Art Deco fluted vertical accents & brass spandrel bar (proud of spandrel front at Z=0.25)
    buckets.trim!.push(createBoxPart(openW + 0.14, 0.12, 0.26, 0, spandrelH + 0.02, 0.27));
    buckets.accent!.push(createBoxPart(0.12, spandrelH - 0.18, 0.08, -openW * 0.24, spandrelH / 2, 0.28));
    buckets.accent!.push(createBoxPart(0.12, spandrelH - 0.18, 0.08, openW * 0.24, spandrelH / 2, 0.28));
    // Fluted pilaster ribs projecting cleanly in front of the masonry jambs (Z: 0.32 -> 0.46)
    buckets.trim!.push(createBoxPart(0.14, h, 0.14, -w / 2 + 0.14, h / 2, 0.39));
    buckets.trim!.push(createBoxPart(0.14, h, 0.14, w / 2 - 0.14, h / 2, 0.39));
  }

  return finalizeSlots(buckets);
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
    buckets.trim!.push(createBoxPart(0.28, h, 0.42, 0, h / 2, 0.21));
  } else if (style === 'art-deco') {
    buckets.wall!.push(createBoxPart(0.6, h, 0.44, 0, h / 2, 0.22));
    buckets.trim!.push(createBoxPart(0.26, h, 0.56, 0, h / 2, 0.28));
  } else {
    buckets.wall!.push(createBoxPart(0.68, h, 0.42, 0, h / 2, 0.21));
    buckets.trim!.push(createBoxPart(0.42, h, 0.52, 0, h / 2, 0.26));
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
    // Alternating stone quoins for classical corner weight.
    const quoinCount = 5;
    const stepH = h / quoinCount;
    for (let i = 0; i < quoinCount; i++) {
      const qSize = i % 2 === 0 ? mass + 0.24 : mass + 0.1;
      buckets.trim!.push(createBoxPart(qSize, stepH * 0.78, qSize, 0, (i + 0.5) * stepH, 0));
    }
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
export function createEntranceBay(style: ArchitecturalStyle): ModuleGeometrySet {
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
    // Stepped bronze architrave surround
    buckets.accent!.push(createBoxPart(portalW + 0.55, 0.26, 0.58, 0, h - 0.92, 0.29));
    buckets.accent!.push(createBoxPart(portalW + 0.3, 0.22, 0.62, 0, h - 0.66, 0.31));
    buckets.accent!.push(createBoxPart(0.24, h - 0.85, 0.58, -portalW / 2 - 0.12, (h - 0.85) / 2, 0.29));
    buckets.accent!.push(createBoxPart(0.24, h - 0.85, 0.58, portalW / 2 + 0.12, (h - 0.85) / 2, 0.29));
  } else if (style === 'beaux-arts') {
    // Classical projecting entablature + flanking pilasters
    buckets.trim!.push(createBoxPart(w + 0.1, 0.36, 0.64, 0, h - 0.82, 0.32));
    buckets.trim!.push(createBoxPart(0.38, h - 0.8, 0.6, -portalW / 2 - 0.19, (h - 0.8) / 2, 0.3));
    buckets.trim!.push(createBoxPart(0.38, h - 0.8, 0.6, portalW / 2 + 0.19, (h - 0.8) / 2, 0.3));
  } else {
    // Modernist cantilevered steel & glass canopy
    buckets.metal!.push(createBoxPart(w + 0.2, 0.18, 1.65, 0, 3.0, 0.82));
  }

  return finalizeSlots(buckets);
}

/**
 * Large ground-floor display glazing with low stone bulkhead and projecting awning.
 */
export function createStorefrontBay(style: ArchitecturalStyle): ModuleGeometrySet {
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

  buckets.glass!.push(createBoxPart(w - 0.68, glassH, 0.08, 0, bulkheadH + glassH / 2, 0.12));
  buckets.mullion!.push(createBoxPart(0.08, glassH, 0.18, 0, bulkheadH + glassH / 2, 0.15));
  buckets.mullion!.push(createBoxPart(w - 0.68, 0.09, 0.18, 0, bulkheadH + glassH * 0.72, 0.15));

  // Awning (sloped box for fast low-poly silhouette)
  if (style !== 'international') {
    const awning = new THREE.BoxGeometry(w - 0.36, 0.12, 1.35);
    awning.rotateX(0.34);
    awning.translate(0, h - headerH - 0.15, 0.76);
    buckets.awning!.push(awning);
  } else {
    buckets.trim!.push(createBoxPart(w - 0.1, 0.14, 0.55, 0, h - headerH, 0.28));
  }

  return finalizeSlots(buckets);
}

/**
 * Heavy horizontal-grooved rusticated stone wall for ground-level structural anchoring.
 */
export function createRusticatedWall(style: ArchitecturalStyle): ModuleGeometrySet {
  const w = METRIC.bayWidth;
  const h = METRIC.baseFloorHeight; // 5.0m
  const buckets: Partial<Record<MaterialSlot, THREE.BufferGeometry[]>> = {
    baseWall: [],
    trim: [],
  };

  buckets.baseWall!.push(createBoxPart(w, h, 0.34, 0, h / 2, 0.17));

  if (style === 'beaux-arts') {
    const courses = 6;
    const courseH = h / courses;
    for (let i = 0; i < courses; i++) {
      buckets.baseWall!.push(
        createBoxPart(w, courseH * 0.78, 0.16, 0, (i + 0.5) * courseH, 0.42),
      );
    }
  } else if (style === 'art-deco') {
    buckets.trim!.push(createBoxPart(w, 0.22, 0.48, 0, 0.35, 0.24));
    buckets.trim!.push(createBoxPart(w, 0.18, 0.46, 0, h - 0.2, 0.23));
  } else {
    buckets.trim!.push(createBoxPart(w, 0.14, 0.42, 0, h - 0.07, 0.21));
  }

  return finalizeSlots(buckets);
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

  return finalizeSlots(buckets);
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
    buckets.accent!.push(createBoxPart(w, 0.16, 0.46, 0, parapetH + 0.08, 0.19));
    // Short stepped merlon accents standing on top of the setback parapet.
    buckets.trim!.push(createBoxPart(0.38, 0.55, 0.42, 0, parapetH + 0.435, 0.17));
    buckets.trim!.push(createBoxPart(0.24, 0.35, 0.42, -w * 0.32, parapetH + 0.335, 0.17));
    buckets.trim!.push(createBoxPart(0.24, 0.35, 0.42, w * 0.32, parapetH + 0.335, 0.17));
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
    accent: [],
    wall: [],
  };

  if (style === 'beaux-arts') {
    // Parapet wall behind cornice (Z: 0.0 -> 0.36)
    buckets.wall!.push(createBoxPart(w, 0.9, 0.36, 0, 1.55, 0.18));
    // Lower bed molding (Z: -0.02 -> 0.56 so proud on both faces)
    buckets.trim!.push(createBoxPart(w, 0.42, 0.58, 0, 0.21, 0.27));
    // Dentil blocks under the soffit (strictly in front of parapet plane: Z: 0.36 -> 0.72)
    const dentils = 8;
    const spacing = w / dentils;
    for (let i = 0; i < dentils; i++) {
      const dx = -w / 2 + (i + 0.5) * spacing;
      buckets.trim!.push(createBoxPart(0.24, 0.32, 0.36, dx, 0.58, 0.54));
    }
    // Deep overhanging classical cornice slab (Z: -0.04 -> 1.18)
    buckets.trim!.push(createBoxPart(w, 0.36, 1.22, 0, 0.92, 0.57));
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

  return finalizeSlots(buckets);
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

  // Wall sconce
  const wallSconce = finalizeSlots({
    metal: [createBoxPart(0.16, 0.34, 0.24, 0, 2.4, 0.56)],
    glassLit: [createBoxPart(0.14, 0.2, 0.14, 0, 2.58, 0.6)],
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

  // Spire / antenna
  const spireH = style === 'art-deco' ? 14.0 : 9.5;
  const spire = finalizeSlots({
    [style === 'art-deco' ? 'accent' : 'metal']: [
      createCylinderPart(0.05, style === 'art-deco' ? 0.55 : 0.22, spireH, 8, 0, spireH / 2, 0),
      createCylinderPart(0.42, 0.42, 0.45, 8, 0, 2.2, 0),
    ],
  });

  return {
    waterTower,
    bulkhead,
    hvac,
    spire,
  };
}
