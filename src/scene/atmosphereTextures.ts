import * as THREE from 'three';

function hash(x: number, y: number, z: number, salt: number): number {
  let bits = Math.imul(x + 127, 374761393) ^ Math.imul(y + 83, 668265263) ^ Math.imul(z + salt, 1274126177);
  bits = Math.imul(bits ^ (bits >>> 13), 1274126177);
  return ((bits ^ (bits >>> 16)) >>> 0) / 4294967296;
}

function fade(t: number): number {
  return t * t * (3 - 2 * t);
}

function tileValue(x: number, y: number, period: number, salt: number): number {
  const lx = Math.floor(x);
  const ly = Math.floor(y);
  const a = fade(x - lx);
  const b = fade(y - ly);
  const x0 = lx % period;
  const x1 = (lx + 1) % period;
  const y0 = ly % period;
  const y1 = (ly + 1) % period;
  return THREE.MathUtils.lerp(
    THREE.MathUtils.lerp(hash(x0, y0, 0, salt), hash(x1, y0, 0, salt), a),
    THREE.MathUtils.lerp(hash(x0, y1, 0, salt), hash(x1, y1, 0, salt), a), b,
  );
}

export function createWeatherTexture(): THREE.DataTexture {
  const size = 128;
  const data = new Uint8Array(size * size * 2);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      const i = (y * size + x) * 2;
      data[i] = Math.round(255 * (tileValue(u * 5, v * 5, 5, 21) * 0.63 +
        tileValue(u * 11, v * 11, 11, 32) * 0.26 + tileValue(u * 23, v * 23, 23, 52) * 0.11));
      const ridge = tileValue(u * 7, v * 7, 7, 83);
      const filaments = tileValue(u * 19, v * 19, 19, 103);
      const fine = tileValue(u * 39, v * 39, 39, 122);
      data[i + 1] = Math.round(255 * (ridge * 0.49 + filaments * 0.34 + fine * 0.17));
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

/** Tileable volume with gradient noise in R and cellular Worley erosion in G. */
export function createCloudNoise(): THREE.Data3DTexture {
  const size = 64;
  const period = 8;
  const data = new Uint8Array(size ** 3 * 2);
  const features = new Float32Array(period ** 3 * 3);
  for (let z = 0; z < period; z++) {
    for (let y = 0; y < period; y++) {
      for (let x = 0; x < period; x++) {
        const i = ((z * period + y) * period + x) * 3;
        for (let c = 0; c < 3; c++) features[i + c] = hash(x, y, z, 41 + c);
      }
    }
  }
  const mask = period - 1;
  for (let z = 0; z < size; z++) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const px = x * period / size;
        const py = y * period / size;
        const pz = z * period / size;
        const ix = Math.floor(px);
        const iy = Math.floor(py);
        const iz = Math.floor(pz);
        const fx = px - ix;
        const fy = py - iy;
        const fz = pz - iz;
        let dist = 3;
        let gradient = 0;
        for (let dz = -1; dz <= 1; dz++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const offset = ((((iz + dz) & mask) * period + ((iy + dy) & mask)) * period + ((ix + dx) & mask)) * 3;
              const a = features[offset] + dx - fx;
              const b = features[offset + 1] + dy - fy;
              const c = features[offset + 2] + dz - fz;
              dist = Math.min(dist, a * a + b * b + c * c);
              if (dx >= 0 && dy >= 0 && dz >= 0) {
                const weight = (dx ? fade(fx) : 1 - fade(fx)) *
                  (dy ? fade(fy) : 1 - fade(fy)) * (dz ? fade(fz) : 1 - fade(fz));
                gradient += weight * ((dx - fx) * (features[offset] - 0.5) +
                  (dy - fy) * (features[offset + 1] - 0.5) + (dz - fz) * (features[offset + 2] - 0.5));
              }
            }
          }
        }
        const i = ((z * size + y) * size + x) * 2;
        data[i] = Math.round(255 * THREE.MathUtils.clamp(0.56 + gradient * 1.55, 0, 1));
        data[i + 1] = Math.round(255 * Math.min(1, Math.sqrt(dist)));
      }
    }
  }
  const texture = new THREE.Data3DTexture(data, size, size, size);
  texture.format = THREE.RGFormat;
  texture.wrapS = texture.wrapT = texture.wrapR = THREE.RepeatWrapping;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}
