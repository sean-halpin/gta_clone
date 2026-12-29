import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

export type AnisotropyTier = 'hero' | 'minor';

let hardwareMaxAnisotropy = 16;
const registry = new Map<THREE.Texture, AnisotropyTier>();

/** Records the current GPU max anisotropy (typically <= 16) for `max` selector support. */
export function setAnisotropyHardwareMax(maxAnisotropy: number): void {
  hardwareMaxAnisotropy = Math.max(1, Math.min(16, Math.floor(maxAnisotropy || 1)));
}

function desiredAnisotropy(tier: AnisotropyTier): number {
  const cap = CITY_CONFIG.materials.anisotropyCap;
  if (cap === 'max') {
    return tier === 'minor' ? Math.min(2, hardwareMaxAnisotropy) : hardwareMaxAnisotropy;
  }
  const numeric = Math.max(1, Math.min(4, Number(cap) || 1));
  return tier === 'minor' ? Math.min(numeric, 2) : numeric;
}

/** Applies the configured anisotropy cap and registers the texture for live selector updates. */
export function registerAnisotropyTexture<T extends THREE.Texture>(
  texture: T,
  tier: AnisotropyTier = 'hero',
): T {
  const value = desiredAnisotropy(tier);
  if (texture.anisotropy !== value) texture.anisotropy = value;
  registry.set(texture, tier);
  return texture;
}

/** Live-updates every registered texture when the anisotropy selector changes. */
export function refreshTextureAnisotropy(): void {
  for (const [texture, tier] of registry) {
    const value = desiredAnisotropy(tier);
    if (texture.anisotropy !== value) {
      texture.anisotropy = value;
      texture.needsUpdate = true;
    }
  }
}

export function unregisterAnisotropyTexture(texture: THREE.Texture): void {
  registry.delete(texture);
}
