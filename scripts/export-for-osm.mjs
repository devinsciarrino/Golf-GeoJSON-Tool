#!/usr/bin/env node
// Export hand-drawn features for contribution to OpenStreetMap (via JOSM).
//
//   node scripts/export-for-osm.mjs <course_id> [...] | --all  [--out <dir>] [--no-check]
//   e.g. node scripts/export-for-osm.mjs torrey_pines_south
//
// Picks the features in data/<course_id>.geojson that were drawn in the viewer
// (source "user_draw", no osm_id) — i.e. the ones that aren't in OSM yet — and
// writes osm-export/<course_id>.geojson containing ONLY OSM tags as properties
// (golf=fairway, golf=bunker + natural=sand, …), ready to open as a layer in JOSM.
// Derived markers (tee_center, green_front/center/back) and points are never
// exported: they aren't real-world objects. Hole numbers aren't exported either —
// OSM keeps those on the golf=hole line of play, not on each polygon.
//
// Unless --no-check, each course is compared against live OSM (Overpass): a drawn
// feature that mostly overlaps an existing OSM feature of the same kind is reported
// as a likely duplicate and left out of the export (someone may have mapped it since).
//
// This only writes local files. Uploading is a manual JOSM step — review each
// feature against imagery first; don't bulk-upload (OSM import guidelines).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const UA = { 'User-Agent': 'GolfGeoJSONTool/1.0' }; // Overpass 406s without this
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data');

// feature_type → OSM tags, and the OSM tags that count as "the same kind" for the dupe check.
const TYPES = {
  fairway: { tags: { golf: 'fairway', surface: 'grass' }, same: t => t.golf === 'fairway' },
  green:   { tags: { golf: 'green', surface: 'grass' },   same: t => t.golf === 'green' },
  tee_box: { tags: { golf: 'tee', surface: 'grass' },     same: t => t.golf === 'tee' },
  bunker:  { tags: { golf: 'bunker', natural: 'sand' },   same: t => t.golf === 'bunker' || t.natural === 'sand' },
  water:   { tags: { golf: 'water_hazard', natural: 'water' },
             same: t => ['water_hazard', 'lateral_water_hazard', 'pond'].includes(t.golf) || t.natural === 'water' },
};
const DUPE_OVERLAP = 0.3; // fraction of the drawn polygon covered by an existing OSM feature

// ---- args ----
const argv = process.argv.slice(2);
let outDir = join(ROOT, 'osm-export'), check = true, all = false;
const ids = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out') outDir = resolve(argv[++i]);
  else if (argv[i] === '--no-check') check = false;
  else if (argv[i] === '--all') all = true;
  else ids.push(argv[i]);
}
if (all) ids.push(...readdirSync(DATA).filter(f => f.endsWith('.geojson')).map(f => f.replace(/\.geojson$/, '')));
if (!ids.length) {
  console.error('Usage: node scripts/export-for-osm.mjs <course_id> [...] | --all  [--out <dir>] [--no-check]');
  process.exit(1);
}

// ---- geometry helpers (planar lon/lat — fine at course scale) ----
function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// polygon = [outer, ...holes]
const pointInPolygon = (p, poly) => pointInRing(p, poly[0]) && !poly.slice(1).some(h => pointInRing(p, h));
const polygonsOf = g => (g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []);

// Grid-sample the drawn feature; return the fraction of its samples inside `others`.
function coveredFraction(geom, others) {
  const polys = polygonsOf(geom);
  const pts = polys.flatMap(p => p[0]);
  const xs = pts.map(c => c[0]), ys = pts.map(c => c[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const N = 24;
  let inA = 0, inBoth = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const p = [x0 + ((i + 0.5) / N) * (x1 - x0), y0 + ((j + 0.5) / N) * (y1 - y0)];
    if (!polys.some(poly => pointInPolygon(p, poly))) continue;
    inA++;
    if (others.some(o => pointInPolygon(p, o))) inBoth++;
  }
  return inA ? inBoth / inA : 0;
}

function cleanPolygon(poly) {
  return poly.map(ring => {
    const r = ring.map(([x, y]) => [Math.round(x * 1e7) / 1e7, Math.round(y * 1e7) / 1e7])
      .filter((c, i, a) => i === 0 || c[0] !== a[i - 1][0] || c[1] !== a[i - 1][1]);
    const [f, l] = [r[0], r[r.length - 1]];
    if (f[0] !== l[0] || f[1] !== l[1]) r.push([...f]);
    return r;
  });
}

// ---- Overpass ----
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function overpass(q) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch('https://overpass-api.de/api/interpreter', {
        method: 'POST', headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).elements;
    } catch (e) {
      if (attempt >= 4) throw e;
      await sleep(3000 * attempt);
    }
  }
}

// Existing OSM areas in the bbox, as { tags, polys: [[outerRing], ...] }.
async function osmAreas([w, s, e, n]) {
  const bb = `${s},${w},${n},${e}`;
  const els = await overpass(`[out:json][timeout:90];(way[golf](${bb});rel[golf](${bb});way[natural~"^(water|sand)$"](${bb});rel[natural~"^(water|sand)$"](${bb}););out body geom;`); // "body", not "tags": tags-only omits relation members
  const ring = geom => geom.map(p => [p.lon, p.lat]);
  const closed = r => r.length > 3 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1];
  const out = [];
  for (const el of els) {
    if (el.type === 'way' && el.geometry) {
      const r = ring(el.geometry);
      if (closed(r)) out.push({ tags: el.tags || {}, polys: [[r]] });
    } else if (el.type === 'relation' && el.members) {
      // Approximate: each closed outer member way is its own polygon (unclosed segments ignored).
      const polys = el.members.filter(m => m.role === 'outer' && m.geometry).map(m => ring(m.geometry)).filter(closed).map(r => [r]);
      if (polys.length) out.push({ tags: el.tags || {}, polys });
    }
  }
  return out;
}

// ---- main ----
mkdirSync(outDir, { recursive: true });
let totalOut = 0, failed = 0;
for (const id of ids) {
  const file = join(DATA, `${id}.geojson`);
  if (!existsSync(file)) { console.error(`✗ ${id}: no ${file}`); failed++; continue; }
  const fc = JSON.parse(readFileSync(file, 'utf8'));
  const drawn = fc.features.filter(f => f.properties?.source === 'user_draw' && !f.properties?.osm_id);
  const skipped = {};
  const candidates = [];
  for (const f of drawn) {
    const t = f.properties.feature_type;
    if (!TYPES[t] || !/Polygon$/.test(f.geometry?.type)) { skipped[t] = (skipped[t] || 0) + 1; continue; }
    candidates.push(f);
  }
  if (!candidates.length) { console.log(`– ${id}: no drawn features to export`); continue; }

  let existing = null;
  if (check) {
    const pts = candidates.flatMap(f => polygonsOf(f.geometry).flatMap(p => p[0]));
    const pad = 0.0005; // ~50 m
    const bbox = [Math.min(...pts.map(p => p[0])) - pad, Math.min(...pts.map(p => p[1])) - pad,
                  Math.max(...pts.map(p => p[0])) + pad, Math.max(...pts.map(p => p[1])) + pad];
    try { existing = await osmAreas(bbox); }
    catch (e) { console.error(`✗ ${id}: OSM duplicate check failed (${e.message}) — skipped; retry, or pass --no-check`); failed++; continue; }
  }

  const features = [], dupes = [], counts = {};
  for (const f of candidates) {
    const t = f.properties.feature_type;
    if (existing) {
      const same = existing.filter(a => TYPES[t].same(a.tags)).flatMap(a => a.polys);
      const frac = coveredFraction(f.geometry, same);
      if (frac >= DUPE_OVERLAP) {
        dupes.push(`${t}${f.properties.hole_number ? ` (hole ${f.properties.hole_number})` : ''} ${Math.round(frac * 100)}% overlap`);
        continue;
      }
    }
    const geometry = f.geometry.type === 'Polygon'
      ? { type: 'Polygon', coordinates: cleanPolygon(f.geometry.coordinates) }
      : { type: 'MultiPolygon', coordinates: f.geometry.coordinates.map(cleanPolygon) };
    features.push({ type: 'Feature', properties: { ...TYPES[t].tags }, geometry });
    counts[t] = (counts[t] || 0) + 1;
  }

  const outFile = join(outDir, `${id}.geojson`);
  if (features.length) writeFileSync(outFile, JSON.stringify({ type: 'FeatureCollection', features }, null, 1) + '\n');
  totalOut += features.length;
  const summary = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing';
  console.log(`✓ ${id}: ${summary}${features.length ? ` → ${outFile}` : ''}`);
  if (dupes.length) console.log(`    already in OSM, left out: ${dupes.join('; ')}`);
  if (Object.keys(skipped).length) console.log(`    not exportable: ${Object.entries(skipped).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  if (check && ids.length > 1) await sleep(1500); // be polite to Overpass
}
console.log(`\n${totalOut} feature(s) exported${check ? '' : ' (OSM duplicate check skipped)'}${failed ? `, ${failed} course(s) failed` : ''}.`);
process.exit(failed ? 1 : 0);
