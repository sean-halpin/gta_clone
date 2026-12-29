import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { injectAnalyticNightLighting } from '../lighting/analyticNightLighting';
import { ensureSequentialIndex, stripHiddenBottomFaces } from './manhattan/geometryUtils';

/** Curated sporty BMW-inspired metallic paint palette (sRGB hex, applied via instanceColor). */
export const SPORT_COUPE_PALETTE = [
  0xf2f3f5, // Alpine White
  0x14161a, // Sapphire Black
  0x4a5058, // Mineral Grey
  0x1b4d8e, // Portimao Blue
  0xadb4bc, // Frozen Silver
  0x9e1b24, // Melbourne Red
  0x153d2e, // British Racing Green
] as const;

export const SPORT_COUPE_PART = {
  PAINT: 0,
  GLASS: 1,
  TRIM_TIRE: 2,
  ALLOY: 3,
  HEADLIGHT: 4,
  TAILLIGHT: 5,
} as const;

export const SPORT_COUPE_UNIFORMS = {
  uCarMetallic: { value: CITY_CONFIG.streetscape.carMetallic },
  uCarNightLights: { value: CITY_CONFIG.streetscape.headlightIntensity },
  uCarFadeDistance: { value: CITY_CONFIG.streetscape.carFadeDistance },
};

export function updateSportCoupeUniforms(): void {
  SPORT_COUPE_UNIFORMS.uCarMetallic.value = CITY_CONFIG.streetscape.carMetallic;
  SPORT_COUPE_UNIFORMS.uCarNightLights.value = CITY_CONFIG.streetscape.headlightIntensity;
  SPORT_COUPE_UNIFORMS.uCarFadeDistance.value = CITY_CONFIG.streetscape.carFadeDistance;
}

interface TaggedPart {
  geom: THREE.BufferGeometry;
  partId: number;
  ao?: number;
}

function makeBox(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  partId: number,
  stripBottom = true,
  ao = 1.0,
): TaggedPart {
  const g = new THREE.BoxGeometry(w, h, d);
  if (stripBottom) stripHiddenBottomFaces(g);
  g.translate(x, y, z);
  return { geom: g, partId, ao };
}

function makeExtrudedSideProfile(
  points: ReadonlyArray<[number, number]>,
  width: number,
  bevelSize: number,
  partId: number,
  ao = 1.0,
): TaggedPart {
  // Profile drawn in (z, y) -> extruded along +X, then rotated to align nose with +Z.
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) {
    shape.lineTo(points[i][0], points[i][1]);
  }
  shape.closePath();

  const innerW = Math.max(0.1, width - bevelSize * 2);
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: innerW,
    bevelEnabled: bevelSize > 0,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments: 1,
    curveSegments: 1,
  });
  g.translate(0, 0, -innerW * 0.5);
  // Map shape X -> +Z, shape Y -> +Y, extrude Z -> -X.
  g.rotateY(-Math.PI / 2);
  ensureSequentialIndex(g);
  stripHiddenBottomFaces(g);
  g.computeVertexNormals();
  return { geom: g, partId, ao };
}

function makeWheel(x: number, z: number, radius = 0.33, width = 0.24): TaggedPart[] {
  const segments = 10;
  const tire = new THREE.CylinderGeometry(radius, radius, width, segments);
  // Rotate so a vertex touches the road cleanly at y = 0.000m (exact radius contact).
  tire.rotateY(Math.PI / segments);
  tire.rotateZ(Math.PI / 2);
  const groundedY = radius;
  // Strip inner hub cap facing undercarriage (x = 0) so hidden inner faces cost 0 tris.
  const idx = tire.getIndex();
  const norm = tire.getAttribute('normal');
  if (idx && norm) {
    const innerSign = x < 0 ? 1 : -1;
    const kept: number[] = [];
    for (let i = 0; i < idx.count; i += 3) {
      const a = idx.getX(i);
      const b = idx.getX(i + 1);
      const c = idx.getX(i + 2);
      const nx = (norm.getX(a) + norm.getX(b) + norm.getX(c)) / 3;
      if (nx * innerSign > 0.75) continue;
      kept.push(a, b, c);
    }
    tire.setIndex(kept);
  }
  tire.translate(x, groundedY, z);

  // Outer alloy rim disc sitting 0.01m proud of tire outer sidewall.
  const outerSign = x < 0 ? -1 : 1;
  const rim = new THREE.CircleGeometry(radius * 0.62, 8);
  rim.rotateY(outerSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  rim.translate(x + outerSign * (width * 0.5 + 0.008), groundedY, z);

  return [
    { geom: tire, partId: SPORT_COUPE_PART.TRIM_TIRE, ao: 0.78 },
    { geom: rim, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 },
  ];
}

function mergeTaggedParts(parts: TaggedPart[]): THREE.BufferGeometry {
  let totalVertices = 0;
  let totalIndices = 0;
  for (const p of parts) {
    const count = p.geom.attributes.position.count;
    totalVertices += count;
    totalIndices += p.geom.index ? p.geom.index.count : count;
  }

  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);
  const colors = new Float32Array(totalVertices * 3);
  const partIds = new Float32Array(totalVertices);
  const indices =
    totalVertices <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const p of parts) {
    const g = p.geom;
    const posAttr = g.attributes.position;
    const normAttr = g.attributes.normal;
    const uvAttr = g.attributes.uv;
    const count = posAttr.count;
    const ao = p.ao ?? 1.0;

    positions.set(posAttr.array as Float32Array, vOffset * 3);
    if (normAttr) normals.set(normAttr.array as Float32Array, vOffset * 3);
    if (uvAttr) uvs.set(uvAttr.array as Float32Array, vOffset * 2);

    for (let i = 0; i < count; i++) {
      const c3 = (vOffset + i) * 3;
      const y = posAttr.getY(i);
      // Subtle grounded AO darkening near bottom rocker/bumper (y = 0.0 -> 0.5m).
      const yAo = 0.76 + 0.24 * Math.max(0, Math.min(1, y / 0.55));
      const vAo = ao * yAo;
      colors[c3] = vAo;
      colors[c3 + 1] = vAo;
      colors[c3 + 2] = vAo;
      partIds[vOffset + i] = p.partId;
    }

    if (g.index) {
      const idxArr = g.index.array;
      for (let i = 0; i < idxArr.length; i++) {
        indices[iOffset + i] = idxArr[i] + vOffset;
      }
      iOffset += idxArr.length;
    } else {
      for (let i = 0; i < count; i++) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += count;
    }

    vOffset += count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.setAttribute('aCarPart', new THREE.BufferAttribute(partIds, 1));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Builds one shared, mobile-friendly, 100% indexed BMW-inspired sporty coupe geometry
 * (~4.6m L × 1.85m W × 1.35m H, nose facing +Z, bottom faces stripped, wheels grounded at y = 0).
 */
export function createSportCoupeGeometry(): THREE.BufferGeometry {
  const parts: TaggedPart[] = [];

  // 1. Main sculpted coupe body (long hood, low nose, fastback deck, subtle rear lip).
  parts.push(
    makeExtrudedSideProfile(
      [
        [-2.28, 0.28], // rear lower bumper
        [-2.30, 0.88], // rear fascia top
        [-2.18, 0.94], // rear lip spoiler
        [-1.65, 0.92], // trunk deck
        [-0.78, 1.34], // fastback roof peak rear
        [0.18, 1.35],  // roofline peak front
        [0.86, 0.90],  // windshield base / cowl
        [1.92, 0.78],  // long sculpted hood slope
        [2.30, 0.56],  // aggressive low nose
        [2.26, 0.24],  // front splitter bottom
      ],
      1.82,
      0.03,
      SPORT_COUPE_PART.PAINT,
      1.0,
    ),
  );

  // 2. Dark reflective fastback greenhouse glass (slightly proud of sides/slope to prevent Z-fighting).
  parts.push(
    makeExtrudedSideProfile(
      [
        [-1.48, 0.95], // rear glass bottom
        [-0.76, 1.32], // roof rear
        [0.15, 1.33],  // roof front
        [0.82, 0.92],  // windshield bottom
      ],
      1.845,
      0.01,
      SPORT_COUPE_PART.GLASS,
      1.0,
    ),
  );

  // 3. Rear lip spoiler blade (subtle sporty dark accent).
  parts.push(makeBox(1.42, 0.045, 0.16, 0, 0.96, -2.18, SPORT_COUPE_PART.TRIM_TIRE, false, 0.85));

  // 4. Twin kidney-style grille recess + matte lower front splitter intake.
  parts.push(makeBox(0.32, 0.22, 0.06, -0.22, 0.50, 2.29, SPORT_COUPE_PART.TRIM_TIRE, false, 0.7));
  parts.push(makeBox(0.32, 0.22, 0.06, 0.22, 0.50, 2.29, SPORT_COUPE_PART.TRIM_TIRE, false, 0.7));
  parts.push(makeBox(1.52, 0.11, 0.08, 0, 0.30, 2.27, SPORT_COUPE_PART.TRIM_TIRE, true, 0.65));

  // 5. Rear diffuser + dual chrome exhaust tips.
  parts.push(makeBox(1.46, 0.14, 0.08, 0, 0.32, -2.28, SPORT_COUPE_PART.TRIM_TIRE, true, 0.7));
  parts.push(makeBox(0.11, 0.09, 0.10, -0.46, 0.30, -2.31, SPORT_COUPE_PART.ALLOY, false, 1.0));
  parts.push(makeBox(0.11, 0.09, 0.10, 0.46, 0.30, -2.31, SPORT_COUPE_PART.ALLOY, false, 1.0));

  // 6. Low-profile side mirrors.
  parts.push(makeBox(0.20, 0.09, 0.14, -0.96, 0.90, 0.56, SPORT_COUPE_PART.PAINT, false, 0.95));
  parts.push(makeBox(0.20, 0.09, 0.14, 0.96, 0.90, 0.56, SPORT_COUPE_PART.PAINT, false, 0.95));

  // 7. Swept-back LED headlights (+Z) & slim L-shaped taillights (-Z).
  parts.push(makeBox(0.30, 0.08, 0.06, -0.66, 0.60, 2.27, SPORT_COUPE_PART.HEADLIGHT, false, 1.0));
  parts.push(makeBox(0.30, 0.08, 0.06, 0.66, 0.60, 2.27, SPORT_COUPE_PART.HEADLIGHT, false, 1.0));
  parts.push(makeBox(0.36, 0.08, 0.06, -0.64, 0.69, -2.28, SPORT_COUPE_PART.TAILLIGHT, false, 1.0));
  parts.push(makeBox(0.36, 0.08, 0.06, 0.64, 0.69, -2.28, SPORT_COUPE_PART.TAILLIGHT, false, 1.0));

  // 8. Four low-poly 10-segment wheels with alloy rims (inner caps stripped, grounded at y = 0).
  parts.push(...makeWheel(-0.88, 1.38));
  parts.push(...makeWheel(0.88, 1.38));
  parts.push(...makeWheel(-0.88, -1.38));
  parts.push(...makeWheel(0.88, -1.38));

  return mergeTaggedParts(parts);
}

/**
 * Creates the single shared multi-part PBR material for the sporty coupe.
 * Uses `aCarPart` + `instanceColor` so body paint, glass, matte trim/tires, alloy rims,
 * headlights, and taillights all render in ONE draw call with vertex-scale distance shrink
 * (zero fragment `discard`).
 */
export function createSportCoupeMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.28,
    metalness: 0.72,
    vertexColors: true,
    envMapIntensity: 1.35,
  });

  injectAnalyticNightLighting(mat, {
    streetScale: 1.05,
    storefrontScale: 1.0,
    distanceFade: false,
    distanceShrink: false,
  });

  const baseOnBeforeCompile = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    baseOnBeforeCompile(shader, renderer);
    shader.uniforms.uCarMetallic = SPORT_COUPE_UNIFORMS.uCarMetallic;
    shader.uniforms.uCarNightLights = SPORT_COUPE_UNIFORMS.uCarNightLights;
    shader.uniforms.uCarFadeDistance = SPORT_COUPE_UNIFORMS.uCarFadeDistance;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aCarPart;
        uniform float uCarFadeDistance;
        varying float vCarPart;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vCarPart = aCarPart;
        {
          vec3 carOrigin;
          #ifdef USE_INSTANCING
            carOrigin = ( modelMatrix * vec4( instanceMatrix[3].xyz, 1.0 ) ).xyz;
          #else
            carOrigin = ( modelMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
          #endif
          float carDist = length( carOrigin - cameraPosition );
          float carScale = 1.0 - smoothstep( max( 20.0, uCarFadeDistance - 35.0 ), uCarFadeDistance, carDist );
          transformed *= carScale;
        }`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uCarMetallic;
        uniform float uCarNightLights;
        varying float vCarPart;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if ( vCarPart > 0.5 && vCarPart < 1.5 ) {
          diffuseColor.rgb = vec3( 0.015, 0.022, 0.032 );
        } else if ( vCarPart > 1.5 && vCarPart < 2.5 ) {
          diffuseColor.rgb = vec3( 0.018, 0.020, 0.022 ) * vColor.rgb;
        } else if ( vCarPart > 2.5 && vCarPart < 3.5 ) {
          diffuseColor.rgb = vec3( 0.62, 0.65, 0.68 );
        } else if ( vCarPart > 3.5 && vCarPart < 4.5 ) {
          diffuseColor.rgb = vec3( 0.85, 0.93, 1.0 );
        } else if ( vCarPart > 4.5 ) {
          diffuseColor.rgb = vec3( 0.72, 0.03, 0.03 );
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        if ( vCarPart < 0.5 ) {
          roughnessFactor = mix( 0.42, 0.22, clamp( uCarMetallic, 0.0, 1.0 ) );
        } else if ( vCarPart < 1.5 ) {
          roughnessFactor = 0.09;
        } else if ( vCarPart < 2.5 ) {
          roughnessFactor = 0.88;
        } else if ( vCarPart < 3.5 ) {
          roughnessFactor = 0.22;
        } else {
          roughnessFactor = 0.18;
        }`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        if ( vCarPart < 0.5 ) {
          metalnessFactor = clamp( uCarMetallic, 0.0, 1.0 );
        } else if ( vCarPart < 1.5 ) {
          metalnessFactor = 0.88;
        } else if ( vCarPart < 2.5 ) {
          metalnessFactor = 0.05;
        } else if ( vCarPart < 3.5 ) {
          metalnessFactor = 0.92;
        } else {
          metalnessFactor = 0.1;
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          float carGlowGate = clamp( uNightFactor * 1.15 + smoothstep( 0.15, 0.8, uCanyonBounceColor.r - uCanyonBounceColor.b * 0.5 ) * 0.45, 0.0, 1.0 );
          if ( vCarPart > 3.5 && vCarPart < 4.5 ) {
            totalEmissiveRadiance += vec3( 0.92, 0.96, 1.0 ) * ( uCarNightLights * 1.4 * carGlowGate );
          } else if ( vCarPart > 4.5 ) {
            totalEmissiveRadiance += vec3( 1.0, 0.06, 0.04 ) * ( uCarNightLights * 1.2 * carGlowGate );
          }
        }`,
      );
  };

  mat.customProgramCacheKey = () => 'sport-coupe-v1';
  mat.userData.analyticNightOptions = {
    streetScale: 1.05,
    storefrontScale: 1.0,
    distanceFade: false,
    distanceShrink: false,
  };
  return mat;
}
