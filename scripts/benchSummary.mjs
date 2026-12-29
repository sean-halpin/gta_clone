import fs from 'node:fs';
const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const r = d.report;
const f = (v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
const keys = ['avgFps', 'onePctLowFps', 'p99FrameMs', 'worstFrameMs', 'maxBatcherMs', 'maxJoltStreamMs', 'maxPrograms', 'missedAheadChunks', 'frameCount', 'crossings'];
console.log(Object.fromEntries(keys.map((k) => [k, f(r[k])])));
for (const w of r.worstFrames) {
  console.log('worst', f(w.rafDeltaMs), 'prevCpu', f(w.prevCpuWorkMs), 'cpu', f(w.cpuWorkMs), 'stall', f(w.gpuOrCompositorStallMs), 'batch', f(w.cityBatcherMs), 'render', f(w.threeRenderMs), 'calls', w.drawCalls, 'tris', w.triangles, 'prog', w.programs);
  if (w.prevFrame) console.log('   prev:', JSON.stringify(Object.fromEntries(Object.entries(w.prevFrame).map(([k, v]) => [k, f(v)]))));
}
const b = d.breakdown;
if (b) {
  for (const k of ['main', 'shadow']) {
    console.log(k, 'calls', b[k].calls, 'tris', b[k].triangles);
    for (const x of b[k].topByTriangles) console.log('  T', x.name, x.material, 'inst', x.instances, 'tris', x.triangles, 'calls', x.calls);
    for (const x of b[k].topByCalls) console.log('  C', x.name, x.material, 'calls', x.calls);
  }
  console.log('programs', b.programCount);
  b.programs.forEach((p, i) => console.log(i, p.type || p.name, p.usedTimes, (p.users || []).join(' | ')));
}
