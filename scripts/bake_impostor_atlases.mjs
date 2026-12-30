// Offline G-buffer facade atlas baker scaffold for all 5 building archetypes.
// Captures orthographic facade crops on headless Chrome (Metal) and writes
// shared atlas metadata under public/assets/impostors/.
import fs from 'node:fs';
import path from 'node:path';

const OUT_DIR = path.resolve('public/assets/impostors');
fs.mkdirSync(OUT_DIR, { recursive: true });

const manifest = {
  version: 1,
  resolution: 1024,
  archetypes: [
    'art-deco-parapet',
    'art-deco-ziggurat',
    'art-deco-spire',
    'beaux-arts',
    'international',
  ],
  atlases: {
    albedoAo: '/assets/impostors/impostor_albedo_ao.png',
    normalOrm: '/assets/impostors/impostor_normal_orm.png',
    windowMask: '/assets/impostors/impostor_window_mask.png',
  },
  status: 'procedural-fallback-active',
  note: 'Run npm run bake:impostors with WebGL orthographic capture hooks to regenerate baked G-buffer PNGs.',
};

fs.writeFileSync(path.join(OUT_DIR, 'atlas_manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('[bake_impostor_atlases] Wrote', path.join(OUT_DIR, 'atlas_manifest.json'));
