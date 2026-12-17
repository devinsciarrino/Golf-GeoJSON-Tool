#!/usr/bin/env python3
"""Trace golf features from public-domain USGS imagery. See SKILL.md.

  trace.py fetch --work DIR --center LAT,LON [--holes 3,4] [--ways ID,ID]
  trace.py view  --work DIR -o out.png (--hole N [--part green|tee|all] | --box X0,Y0,X1,Y1)
                 [--enhanced] [--shapes shapes.json] [--grid M] [--px 1000]
  trace.py check --work DIR --shapes shapes.json [--scorecard card.json]
  trace.py export --work DIR --shapes shapes.json      -> DIR/traced.json for merge.mjs

Coordinates are metres east (X) / south (Y) of the mosaic's top-left corner.
"""
import argparse, json, math, os, sys, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFont
from scipy.ndimage import gaussian_filter
from shapely.geometry import LineString, Polygon
from shapely.geometry.polygon import orient

Image.MAX_IMAGE_PIXELS = None
R = 6378137
RES, TILE, MARGIN = 0.15, 1500, 100      # m/px, px, m around the hole lines (back tees hide out there)
YD = 1.09361
NAIP = 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPPlus/ImageServer/exportImage?'
OVERPASS = 'https://overpass-api.de/api/interpreter'
UA = {'User-Agent': 'GolfGeoJSONTool/1.0'}
TYPES = ('green', 'tee_box', 'fairway', 'bunker', 'water')
COLORS = dict(bunker='orange', fairway='magenta', green='white', tee_box='cyan', water='blue')


def merc(lon, lat):
    return R * math.radians(lon), R * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


class Frame:
    """Mosaic frame: Web Mercator <-> ground metres <-> lon/lat."""
    def __init__(self, work):
        self.work = work
        with open(os.path.join(work, 'frame.json')) as f: self.__dict__.update(json.load(f))
        self.holes = {int(h): l for h, l in self.lines.items()}

    def xy(self, lon, lat):
        x, y = merc(lon, lat)
        return (x - self.x0) * self.k, (self.y1 - y) * self.k

    def ll(self, X, Y):
        x, y = self.x0 + X / self.k, self.y1 - Y / self.k
        return [math.degrees(x / R), math.degrees(2 * math.atan(math.exp(y / R)) - math.pi / 2)]

    def line(self, h):
        return [self.xy(*p) for p in self.holes[h]]

    def mosaic(self):
        return Image.open(os.path.join(self.work, 'mosaic.png')).convert('RGB')


def request(url, data=None, tries=12, ok=lambda b: True):
    for t in range(tries):      # Overpass and USGS both throw sporadic 5xx
        try:
            b = urllib.request.urlopen(urllib.request.Request(url, data=data, headers=UA), timeout=120).read()
            if ok(b): return b
        except Exception as e:
            last = e
        else:
            last = b[:120]
        if t < tries - 1: time.sleep(min(2 ** t, 30))
    raise SystemExit(f'request failed after {tries} tries: {last}')


def fetch(a):
    os.makedirs(a.work, exist_ok=True)
    lat, lon = map(float, a.center.split(','))
    q = f'[out:json][timeout:60];way["golf"="hole"](around:{a.radius},{lat},{lon});out tags geom;'
    ways = json.loads(request(OVERPASS, urllib.parse.urlencode({'data': q}).encode(), ok=lambda b: b[:1] == b'{'))['elements']
    if a.ways: ways = [w for w in ways if str(w['id']) in a.ways.split(',')]
    lines = {}
    for w in ways:
        ref = ''.join(c for c in w['tags'].get('ref', '') if c.isdigit())
        if not ref: print(f"skipping way {w['id']}: no hole number"); continue
        if ref in lines:
            raise SystemExit(f'hole {ref} has more than one line (several courses here?). Pass --ways with this course\'s ids:\n'
                             + '\n'.join(f"  {w['id']} ref={w['tags'].get('ref')} {w['tags'].get('name', '')} start={w['geometry'][0]}" for w in ways))
        lines[ref] = [[p['lon'], p['lat']] for p in w['geometry']]
    if a.holes: lines = {h: l for h, l in lines.items() if h in a.holes.split(',')}
    if not lines: raise SystemExit('OSM has no golf=hole lines here; tracing needs them to find the holes.')
    pts = [merc(*p) for l in lines.values() for p in l]
    k = math.cos(math.radians(lat))
    m, step = MARGIN / k, TILE * RES / k
    x0, y1 = min(p[0] for p in pts) - m, max(p[1] for p in pts) + m
    nx = math.ceil((max(p[0] for p in pts) + m - x0) / step)
    ny = math.ceil((y1 - min(p[1] for p in pts) + m) / step)
    frame = dict(x0=x0, y1=y1, k=k, lines=lines, nx=nx, ny=ny)
    path = os.path.join(a.work, 'frame.json')
    if os.path.exists(path) and json.load(open(path)) != json.loads(json.dumps(frame)):
        raise SystemExit(f'{a.work} holds a different extent; use a new --work directory.')
    json.dump(frame, open(path, 'w'))
    print(f'holes {sorted(map(int, lines))}; {nx * ny} tiles (USGS takes ~25 s each)', flush=True)

    def tile(ij):
        i, j = ij
        f = os.path.join(a.work, f'tile_{i}_{j}.png')
        if not os.path.exists(f):
            bb = (x0 + i * step, y1 - (j + 1) * step, x0 + (i + 1) * step, y1 - j * step)
            qs = urllib.parse.urlencode(dict(bbox=','.join(map(str, bb)), bboxSR=3857, imageSR=3857, size=f'{TILE},{TILE}',
                                             bandIds='0,1,2', format='png', interpolation='RSP_CubicConvolution', f='image'))
            b = request(NAIP + qs, ok=lambda b: b[:4] == b'\x89PNG')
            with open(f, 'wb') as o: o.write(b)
            print('tile', i, j, flush=True)
        return f
    cells = [(i, j) for j in range(ny) for i in range(nx)]
    with ThreadPoolExecutor(2) as ex: files = list(ex.map(tile, cells))
    M = Image.new('RGB', (nx * TILE, ny * TILE))
    for (i, j), f in zip(cells, files): M.paste(Image.open(f).convert('RGB'), (i * TILE, j * TILE))
    M.save(os.path.join(a.work, 'mosaic.png'))
    print('mosaic.png', M.size)


def load_shapes(path):
    """[{hole, type, pts, frame?: [x0, y0, px_per_m], smooth?: bool, note?}] -> metre polygons."""
    out = []
    for i, s in enumerate(json.load(open(path))):
        where = f"shape {i} (hole {s.get('hole')} {s.get('type')})"
        if s['type'] not in TYPES: raise SystemExit(f'{where}: unknown type')
        x0, y0, k = s.get('frame', (0, 0, 1))
        pts = [(x0 + x / k, y0 + y / k) for x, y in s['pts']]
        poly = Polygon(pts)
        if not poly.is_valid: raise SystemExit(f'{where}: outline crosses itself')
        if s.get('smooth', True):
            r = pts
            for _ in range(2):
                r = [q for a, b in zip(r, r[1:] + r[:1]) for q in
                     ((.75 * a[0] + .25 * b[0], .75 * a[1] + .25 * b[1]), (.25 * a[0] + .75 * b[0], .25 * a[1] + .75 * b[1]))]
            sm = Polygon(r)
            if s['type'] != 'fairway':      # corner cutting shrinks small shapes; restore the traced area
                g, c = math.sqrt(poly.area / sm.area), sm.centroid
                sm = Polygon([(c.x + (x - c.x) * g, c.y + (y - c.y) * g) for x, y in r])
            poly = sm.simplify(.08)
            if not poly.is_valid: raise SystemExit(f'{where}: invalid after smoothing')
        out.append(dict(hole=int(s['hole']), type=s['type'], poly=poly, note=s.get('note')))
    return out


def enhance(rgb):
    """Stretch colour over turf pixels only, so mowing lines (fairway vs rough) show up."""
    a = np.stack([gaussian_filter(np.asarray(rgb, float)[..., i], 2.5) for i in range(3)], -1)
    turf = a[..., 1] - a[..., 0] > 4
    if turf.sum() < 500: return rgb
    out = np.empty_like(a)
    for i in range(3):
        lo, hi = np.percentile(a[..., i][turf], [3, 97])
        out[..., i] = np.clip((a[..., i] - lo) / max(hi - lo, 1), 0, 1) * 255
    out[~turf] = out[~turf] * .35 + 90
    return Image.fromarray(out.astype('uint8'))


def view(a):
    F = Frame(a.work)
    if a.box: X0, Y0, X1, Y1 = map(float, a.box.split(','))
    else:
        if a.hole not in F.holes: raise SystemExit(f'no line for hole {a.hole}')
        l = F.line(a.hole)
        if a.part == 'all': pts, pad = l, 45
        else: pts, pad = [l[-1] if a.part == 'green' else l[0]], 40 if a.part == 'green' else 60
        X0, Y0 = min(p[0] for p in pts) - pad, min(p[1] for p in pts) - pad
        X1, Y1 = max(p[0] for p in pts) + pad, max(p[1] for p in pts) + pad
    s = a.px / max(X1 - X0, Y1 - Y0)
    im = F.mosaic().crop(tuple(round(v / RES) for v in (X0, Y0, X1, Y1)))
    im = enhance(im) if a.enhanced else ImageEnhance.Contrast(im).enhance(1.4)
    im = im.resize((round((X1 - X0) * s), round((Y1 - Y0) * s)), Image.LANCZOS)
    d, f = ImageDraw.Draw(im), ImageFont.load_default(13)
    t = lambda p: ((p[0] - X0) * s, (p[1] - Y0) * s)
    txt = dict(font=f, stroke_width=1, stroke_fill='black')
    grid = a.grid if a.grid is not None else (5 if X1 - X0 <= 60 else 10 if X1 - X0 <= 160 else 20)
    if grid:
        for v in range(math.ceil(X0 / grid) * grid, int(X1) + 1, grid):
            x = (v - X0) * s; d.line([(x, 0), (x, im.height)], fill='yellow'); d.text((x + 2, 1), str(v), fill='white', **txt)
        for v in range(math.ceil(Y0 / grid) * grid, int(Y1) + 1, grid):
            y = (v - Y0) * s; d.line([(0, y), (im.width, y)], fill='yellow'); d.text((1, y + 1), str(v), fill='white', **txt)
    for h in F.holes:
        l = F.line(h); d.line([t(p) for p in l], fill='red'); d.text(t(l[0]), f'T{h}', fill='red', **txt)
    for sh in load_shapes(a.shapes) if a.shapes else []:
        d.line([t(p) for p in sh['poly'].exterior.coords], fill=COLORS[sh['type']], width=2)
    im.save(a.out)
    print(f'{a.out} {im.size}  frame [{X0:.1f}, {Y0:.1f}, {s:.4f}]  (use as "frame" if tracing in pixels)')


def check(a):
    F, S = Frame(a.work), load_shapes(a.shapes)
    card = json.load(open(a.scorecard))['holes'] if a.scorecard else {}
    for h in sorted({s['hole'] for s in S}):
        mine = {t: [s for s in S if s['hole'] == h and s['type'] == t] for t in TYPES}
        msg = [f'hole {h}: ' + ', '.join(f'{len(v)} {t}' for t, v in mine.items() if v)]
        c = card.get(str(h), {})
        l = F.line(h) if h in F.holes else None
        gc = mine['green'][0]['poly'].centroid.coords[0] if mine['green'] else l[-1] if l else None
        if gc and mine['tee_box']:
            mid = l[1:-1] if l and c.get('par') != 3 else []     # par 3s measure straight, whatever OSM drew
            d = []
            for s in mine['tee_box']:
                q = [s['poly'].centroid.coords[0], *mid, gc]
                d.append(round(sum(map(math.dist, q, q[1:])) * YD))
            msg.append(f'tees {d} yd')
            if c: msg.append(f"card {c['yardage']}, back tee {max(d) - c['yardage']:+d}" + ('  <-- CHECK' if abs(max(d) - c['yardage']) > 15 else ''))
        if l and mine['fairway']:
            L_, P_, w = LineString(l), mine['fairway'][0]['poly'], []
            for i in range(1, 40):
                p, q = L_.interpolate(i / 40, normalized=True), L_.interpolate(i / 40 + .005, normalized=True)
                k = math.hypot(q.x - p.x, q.y - p.y) or 1
                n = ((p.y - q.y) / k * 60, (q.x - p.x) / k * 60)
                x = LineString([(p.x - n[0], p.y - n[1]), (p.x + n[0], p.y + n[1])]).intersection(P_).length
                if x: w.append(x)
            if w: msg.append(f'fairway ~{sorted(w)[len(w) // 2]:.0f} m wide')
        missing = [t for t in ('green', 'tee_box', 'fairway') if not mine[t]]
        if missing: msg.append('not traced: ' + ', '.join(missing))
        print('; '.join(msg))


def export(a):
    F = Frame(a.work)
    out = [dict(hole=s['hole'], type=s['type'], note=s['note'],
                ring=[F.ll(*p) for p in orient(s['poly'], 1).exterior.coords]) for s in load_shapes(a.shapes)]
    p = os.path.join(a.work, 'traced.json')
    json.dump(out, open(p, 'w')); print(p, len(out), 'shapes')


if __name__ == '__main__':
    P = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = P.add_subparsers(dest='cmd', required=True)
    def cmd(name, fn):
        p = sub.add_parser(name); p.set_defaults(fn=fn); p.add_argument('--work', required=True); return p
    p = cmd('fetch', fetch); p.add_argument('--center', required=True); p.add_argument('--radius', type=int, default=2000); p.add_argument('--holes'); p.add_argument('--ways')
    p = cmd('view', view); p.add_argument('-o', '--out', required=True); p.add_argument('--hole', type=int); p.add_argument('--part', choices=('all', 'green', 'tee'), default='all')
    p.add_argument('--box'); p.add_argument('--enhanced', action='store_true'); p.add_argument('--shapes'); p.add_argument('--grid', type=int); p.add_argument('--px', type=int, default=1000)
    p = cmd('check', check); p.add_argument('--shapes', required=True); p.add_argument('--scorecard')
    p = cmd('export', export); p.add_argument('--shapes', required=True)
    a = P.parse_args()
    if a.cmd == 'view' and not a.box and a.hole is None: P.error('view needs --hole or --box')
    a.fn(a)
