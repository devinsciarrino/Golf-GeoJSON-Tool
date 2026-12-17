#!/usr/bin/env node
// Add traced shapes (trace.py export) to the live map, re-derive markers for the touched
// holes, and save data/<course_id>.geojson. Dry-run unless --push.
//
//   node merge.mjs <traced.json> <course_id> [--replace fairway,tee_box] [--push]
//
// Untouched features are kept as they are in the LIVE map, so viewer edits survive.
// --replace drops earlier *traced* shapes of those types on the traced holes first;
// OSM and hand-drawn shapes are never removed.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID as uuid } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const VIEWER_URL = process.env.VIEWER_URL || 'http://localhost:3000';
const SOURCE = 'ai_traced_usgs_imagery';
const MARKERS = new Set(['tee_center', 'green_front', 'green_center', 'green_back']);
const die = m => { console.error(m); process.exit(1); };

const argv = process.argv.slice(2), pos = [];
let push = false, replace = new Set();
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--push') push = true;
  else if (argv[i] === '--replace') replace = new Set((argv[++i] || '').split(','));
  else pos.push(argv[i]);
}
const [tracedPath, courseId] = pos;
if (!tracedPath || !/^[a-z0-9_]+$/.test(courseId || '')) die('Usage: merge.mjs <traced.json> <course_id> [--replace types] [--push]');

const traced = JSON.parse(readFileSync(tracedPath, 'utf8'));
const live = await fetch(`${VIEWER_URL}/geojson`).then(r => r.json());
if (!live.features?.length) die('The live map is empty. Import the course (or load its file) first.');
const other = live.features.find(f => f.properties.course_id && f.properties.course_id !== courseId);
if (other) die(`The live map holds "${other.properties.course_id}", not "${courseId}".`);
const courseName = live.features.find(f => f.properties.course_name)?.properties.course_name;

const holes = new Set(traced.map(t => t.hole));
const onHole = f => holes.has(f.properties.hole_number);
const isTraced = f => f.properties.source === SOURCE;
let kept = live.features.filter(f => !(onHole(f) && isTraced(f) && replace.has(f.properties.feature_type)));
const clash = traced.find(t => kept.some(f => isTraced(f) && f.properties.hole_number === t.hole && f.properties.feature_type === t.type));
if (clash) die(`Hole ${clash.hole} already has a traced ${clash.type}. Use --replace ${clash.type} to redraw it (this drops viewer edits to it).`);
const moved = kept.filter(f => onHole(f) && MARKERS.has(f.properties.feature_type) && f.properties.source !== 'derived');
if (moved.length) die(`Hand-placed markers on traced holes, resolve by hand: ${moved.map(f => f.properties.name)}`);
kept = kept.filter(f => !(onHole(f) && MARKERS.has(f.properties.feature_type)));

const COLORS = { green: '#2d6e2d', fairway: '#4a7c3f', bunker: '#d4b483', tee_box: '#8b7355', water: '#2255cc' };
const n = {};
const added = traced.map(({ hole, type, ring, note }) => {
  const i = n[hole + type] = (n[hole + type] || 0) + 1;
  const xs = ring.map(p => p[0]), ys = ring.map(p => p[1]);
  return {
    type: 'Feature', bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
    geometry: { type: 'Polygon', coordinates: [ring] },
    properties: { course_id: courseId, course_name: courseName, hole_number: hole, feature_type: type,
      name: `hole_${hole}_${type}_traced_${i}`, 'feature-color': COLORS[type], is_approximate: true,
      source: SOURCE, ...(note ? { review_note: note } : {}), '@id': uuid() },
  };
});

// Run the importer's own marker derivation so the two can't drift apart.
const src = readFileSync(join(ROOT, 'scripts/import-course.mjs'), 'utf8');
const a = src.indexOf('// ---- derive tee_center'), b = src.indexOf('// ---- save + push + report');
if (a < 0 || b < a) die('import-course.mjs changed: marker-derivation section not found.');
const base = [...kept, ...added];
const markers = new Function('features', 'uuid', src.slice(a, b) + ';return markers;')(base.filter(onHole), uuid);

const out = { ...live, features: [...base, ...markers] };
for (const h of [...holes].sort((x, y) => x - y)) {
  const c = {}; for (const f of out.features) if (f.properties.hole_number === h) c[f.properties.feature_type] = (c[f.properties.feature_type] || 0) + 1;
  const bad = ['green', 'tee_center', 'green_front', 'green_center', 'green_back'].filter(t => c[t] !== 1);
  console.log(`hole ${h}: ${JSON.stringify(c)}${bad.length ? `  <-- CHECK: expected exactly one ${bad.join(', ')}` : ''}`);
}
console.log(`${live.features.length} live -> ${out.features.length} (${added.length} traced, ${markers.length} markers on traced holes)`);
if (!push) { console.log('Dry run. Add --push to update the viewer and the data file.'); process.exit(0); }

const now = await fetch(`${VIEWER_URL}/geojson`).then(r => r.json());
if (JSON.stringify(now) !== JSON.stringify(live)) die('The map was edited just now. Run again.');
const res = await fetch(`${VIEWER_URL}/geojson`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(out) });
if (!res.ok) die(`Viewer rejected the map: ${res.status}`);
const file = process.env.TRACE_OUT || join(ROOT, 'data', `${courseId}.geojson`);
writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log(`Pushed, and saved ${file}`);
