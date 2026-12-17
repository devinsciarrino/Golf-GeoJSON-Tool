---
name: trace-course-holes
description: Trace golf hole geometry (greens, tees, fairways, bunkers, water) from USGS aerial imagery when OSM is missing it. Use when an imported course has holes with no polygons, a back tee is missing, or the user asks Claude to draw, map or trace holes or fix a traced fairway/tee.
---

# Trace course holes

Fills the holes OSM doesn't have. It slots into the new-course workflow in `CLAUDE.md` between the
import (step 1) and the geometry review gate (step 2). **The gates still apply:** traced shapes are
drafts for the user to review, and nothing here uploads to Supabase.

## Rules

- **Never trace from Mapbox imagery**, even if asked. Its terms allow tracing only for OSM or
  non-commercial use, and Looper is a commercial app. Use USGS (public domain). If USGS looks
  unclear, use `--enhanced` before giving up.
- Needs OSM `golf=hole` lines to locate the holes. US courses only.
- Don't invent features. If an edge isn't visible, say so in the shape's `note` and in the report.

## Setup

Paths below are from the repo root. Keep the work directory and venv in the scratchpad.

```bash
python3 -m venv $S/venv && $S/venv/bin/pip -q install numpy pillow scipy shapely
T="$S/venv/bin/python .claude/skills/trace-course-holes/trace.py"
```

The viewer must be running with the imported course loaded (`scripts/import-course.mjs`).

## Steps

1. **Find the gaps.** List feature types per hole in the live map. Check raw OSM too, so you know
   the data is missing and the importer didn't drop it.
2. **Get the scorecard first** (`data/scorecards/<course_id>.json`, sources in `CLAUDE.md`). Its
   yardages are the best check on tees. If one source is ~9% shorter throughout, it's in meters.
3. **Fetch imagery**, in the background (about 25 s a tile, two at a time, with sporadic 502s that are retried):
   `$T fetch --work $S/trace --center LAT,LON`
   The lat/lon is in the import output. If several courses overlap, it lists way ids to pass as `--ways`.
4. **Look**, then trace. Coordinates are metres from the mosaic's top-left, labelled on the grid.
   ```bash
   $T view --work $S/trace --hole 7 -o h7.png                       # whole hole
   $T view --work $S/trace --hole 7 --part green -o g7.png          # zoom: green or tee
   $T view --work $S/trace --hole 7 --enhanced -o e7.png            # mowing lines
   $T view --work $S/trace --box 195,1178,295,1278 -o b.png         # anywhere
   ```
5. **Write `shapes.json`**: `[{"hole":7,"type":"green","pts":[[183,1254],...]}, ...]`.
   Types: `green tee_box fairway bunker water`. 8-16 points is plenty; outlines are smoothed
   (`"smooth": false` to keep them as given). To trace in image pixels, add the `"frame"` that `view` printed.
6. **Check** the numbers, then look at every overlay and fix what's off:
   ```bash
   $T check --work $S/trace --shapes shapes.json --scorecard data/scorecards/<course_id>.json
   $T view  --work $S/trace --hole 7 --enhanced --shapes shapes.json -o o7.png
   ```
7. **Merge into the viewer.** Dry run first, then `--push` (also saves `data/<course_id>.geojson`):
   ```bash
   $T export --work $S/trace --shapes shapes.json
   node .claude/skills/trace-course-holes/merge.mjs $S/trace/traced.json <course_id> [--push]
   ```
   It appends to the live map, so viewer edits survive, and re-derives tee/green markers for the
   traced holes. To redraw, pass `--replace fairway` (only drops earlier *traced* shapes of that
   type). Before replacing, check whether the user has edited those shapes.
8. **🛑 Stop for review.** Report back-tee differences per hole and list every shape you weren't sure of.

## What to trace

- **Green:** the smooth, paler surface, often inside a brown or striped collar. Trace the inside of the collar.
- **Fairway:** **always trace from `--enhanced`.** In the normal view rough and fairway are both
  green, and tracing the edge of the grass made fairways up to 50% too big. Follow the mowing line:
  even stripes inside, blotchy or yellowish rough outside. Expect 22-30 m wide; over 35 m
  probably includes rough. Include the mown area around the green, as OSM does.
- **Tee box:** the small flat box inside the mown area, not the whole patch. It's darker in `--enhanced`.
- **Back tee:** OSM lines often start at a middle tee. If the hole measures short of the card, look
  *behind* the line's start, by the missing distance, for an isolated patch of mown grass.
  It can be across a cart path or past another green.
- **Bunker:** sand, and also grassy hollows with a raised rim beside a green if OSM marks them that
  way on the course's finished holes. Compare first.
- **Water:** the pond edge. The importer only takes `golf=*` water, so plain `natural=water` ponds
  in OSM need adding; use OSM's shape when there is one.

## How accurate it is

Measured on Crooked Tree (Tucson, 2026-12): six greens traced and compared with OSM put every front
and back edge within 3 yards, most within about 1. Back tees on the 12 traced holes landed within
13 yards of the card, most within 7. That was one desert course, where turf edges stand out; expect
tree-lined courses to be harder. With finished holes available, trace one and compare before
trusting the rest.

## Also check the OSM holes

Run the scorecard comparison on every hole, not just the traced ones. At Crooked Tree, OSM itself was
missing the back tees on 11 and 18 (54 and 73 yards short). When adding a tee to a hole OSM already
has, put only the `tee_box` in `shapes.json`; the marker moves to the furthest tee.
