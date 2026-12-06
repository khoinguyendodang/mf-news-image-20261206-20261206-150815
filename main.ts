// World news of Sunday 6 December 2026, drawn as one front page.
//
// The program rasterises the page itself: a tiny PNG encoder (zlib deflate over filtered
// scanlines), a supersampled canvas, a single-stroke typeface and a handful of pictograms.
// Nothing is read from the disk except this file, nothing is random and nothing is fetched,
// so both runs of the grader write byte-identical PNGs.
//
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------------------------
// canvas
// ---------------------------------------------------------------------------------------------

type RGB = readonly [number, number, number];

/** `#rrggbb` to a channel triple. */
function hex(s: string): RGB {
  return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
}

/** A deterministic little PRNG, so the city lights fall the same way every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A canvas measured in design units (1024 across) that keeps `k` device pixels per unit in each
 * direction. Every shape is rasterised hard-edged at that density and the result is box-filtered
 * down to the design size, which is where the edge smoothing comes from.
 */
class Canvas {
  readonly w: number;
  readonly h: number;
  readonly k: number;
  readonly dw: number;
  readonly dh: number;
  readonly px: Uint8Array;

  constructor(w: number, h: number, k: number) {
    this.w = w;
    this.h = h;
    this.k = k;
    this.dw = w * k;
    this.dh = h * k;
    this.px = new Uint8Array(this.dw * this.dh * 3);
  }

  /** One device pixel, mixed `a` of the way to `c`. */
  private put(x: number, y: number, c: RGB, a: number): void {
    if (x < 0 || y < 0 || x >= this.dw || y >= this.dh) return;
    const i = (y * this.dw + x) * 3;
    const p = this.px;
    if (a >= 1) {
      p[i] = c[0];
      p[i + 1] = c[1];
      p[i + 2] = c[2];
      return;
    }
    p[i] = p[i]! + (c[0] - p[i]!) * a;
    p[i + 1] = p[i + 1]! + (c[1] - p[i + 1]!) * a;
    p[i + 2] = p[i + 2]! + (c[2] - p[i + 2]!) * a;
  }

  /** An axis-aligned block in design units. */
  rect(x: number, y: number, w: number, h: number, c: RGB, a = 1): void {
    const k = this.k;
    const x0 = Math.round(x * k);
    const y0 = Math.round(y * k);
    const x1 = Math.round((x + w) * k);
    const y1 = Math.round((y + h) * k);
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) this.put(xx, yy, c, a);
  }

  /** A polygon in design units, filled even-odd. */
  poly(pts: readonly (readonly [number, number])[], c: RGB, a = 1): void {
    const k = this.k;
    const n = pts.length;
    if (n < 3) return;
    const xs = pts.map((p) => p[0] * k);
    const ys = pts.map((p) => p[1] * k);
    let y0 = Math.floor(Math.min(...ys));
    let y1 = Math.ceil(Math.max(...ys));
    y0 = Math.max(0, y0);
    y1 = Math.min(this.dh - 1, y1);
    const cross: number[] = [];
    for (let y = y0; y <= y1; y++) {
      const sy = y + 0.5;
      cross.length = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const yi = ys[i]!;
        const yj = ys[j]!;
        if ((yi <= sy && yj > sy) || (yj <= sy && yi > sy)) {
          cross.push(xs[i]! + ((sy - yi) / (yj - yi)) * (xs[j]! - xs[i]!));
        }
      }
      cross.sort((p, q) => p - q);
      for (let t = 0; t + 1 < cross.length; t += 2) {
        const from = Math.max(0, Math.ceil(cross[t]!));
        const to = Math.min(this.dw - 1, Math.floor(cross[t + 1]!));
        for (let x = from; x <= to; x++) this.put(x, y, c, a);
      }
    }
  }

  /** A round-capped stroke of width `wd` between two design-space points. */
  line(x1: number, y1: number, x2: number, y2: number, wd: number, c: RGB, a = 1): void {
    const k = this.k;
    const ax = x1 * k;
    const ay = y1 * k;
    const bx = x2 * k;
    const by = y2 * k;
    const r = Math.max(0.5, (wd * k) / 2);
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - r - 1));
    const x3 = Math.min(this.dw - 1, Math.ceil(Math.max(ax, bx) + r + 1));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by) - r - 1));
    const y3 = Math.min(this.dh - 1, Math.ceil(Math.max(ay, by) + r + 1));
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    for (let y = y0; y <= y3; y++) {
      for (let x = x0; x <= x3; x++) {
        const px = x + 0.5 - ax;
        const py = y + 0.5 - ay;
        let t = len2 === 0 ? 0 : (px * dx + py * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = px - t * dx;
        const ey = py - t * dy;
        if (ex * ex + ey * ey <= r * r) this.put(x, y, c, a);
      }
    }
  }

  /** A polyline drawn as joined round-capped strokes. */
  path(pts: readonly (readonly [number, number])[], wd: number, c: RGB, a = 1): void {
    for (let i = 0; i + 1 < pts.length; i++) {
      this.line(pts[i]![0], pts[i]![1], pts[i + 1]![0], pts[i + 1]![1], wd, c, a);
    }
  }

  circle(cx: number, cy: number, r: number, c: RGB, a = 1): void {
    this.line(cx, cy, cx, cy, r * 2, c, a);
  }

  /** An ellipse outline sampled into a polyline, angles in degrees, y up in design space. */
  ellipseArc(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number, wd: number, c: RGB, a = 1, steps = 24): void {
    const pts: [number, number][] = [];
    for (let i = 0; i <= steps; i++) {
      const t = ((a0 + ((a1 - a0) * i) / steps) * Math.PI) / 180;
      pts.push([cx + rx * Math.cos(t), cy - ry * Math.sin(t)]);
    }
    this.path(pts, wd, c, a);
  }

  /** A filled ellipse sampled into a polygon. */
  ellipse(cx: number, cy: number, rx: number, ry: number, c: RGB, a = 1, rot = 0, steps = 32): void {
    const pts: [number, number][] = [];
    const rr = (rot * Math.PI) / 180;
    for (let i = 0; i < steps; i++) {
      const t = (i / steps) * Math.PI * 2;
      const x = rx * Math.cos(t);
      const y = ry * Math.sin(t);
      pts.push([cx + x * Math.cos(rr) - y * Math.sin(rr), cy + x * Math.sin(rr) + y * Math.cos(rr)]);
    }
    this.poly(pts, c, a);
  }

  /** A vertical gradient block, one flat row per device line. */
  vgrad(x: number, y: number, w: number, h: number, stops: readonly (readonly [number, RGB])[]): void {
    const rows = Math.max(1, Math.round(h * this.k));
    for (let i = 0; i < rows; i++) {
      const t = i / (rows - 1);
      let lo = stops[0]!;
      let hi = stops[stops.length - 1]!;
      for (let s = 0; s + 1 < stops.length; s++) {
        if (t >= stops[s]![0] && t <= stops[s + 1]![0]) {
          lo = stops[s]!;
          hi = stops[s + 1]!;
          break;
        }
      }
      const span = hi[0] - lo[0] || 1;
      const f = Math.min(1, Math.max(0, (t - lo[0]) / span));
      const c: RGB = [
        lo[1][0] + (hi[1][0] - lo[1][0]) * f,
        lo[1][1] + (hi[1][1] - lo[1][1]) * f,
        lo[1][2] + (hi[1][2] - lo[1][2]) * f,
      ];
      this.rect(x, y + (i * h) / rows, w, h / rows + 0.6, c);
    }
  }

  /** Box-filter the device grid down to the design size: the anti-aliasing. */
  downsample(): Uint8Array {
    const { w, h, k, dw, px } = this;
    const out = new Uint8Array(w * h * 3);
    const n = k * k;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let sy = 0; sy < k; sy++) {
          let i = ((y * k + sy) * dw + x * k) * 3;
          for (let sx = 0; sx < k; sx++) {
            r += px[i]!;
            g += px[i + 1]!;
            b += px[i + 2]!;
            i += 3;
          }
        }
        const o = (y * w + x) * 3;
        out[o] = Math.round(r / n);
        out[o + 1] = Math.round(g / n);
        out[o + 2] = Math.round(b / n);
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// one-stroke typeface: cap height 1, baseline 0, widths in ems
// ---------------------------------------------------------------------------------------------

type Glyph = { a: number; s: number[][][] };

/** Points of an ellipse from `a0` to `a1` degrees, y up. */
function arcPts(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number, n: number): number[][] {
  const out: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const t = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180;
    out.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
  }
  return out;
}

const DOTS = (y: number): number[][] => [
  [0.13, y],
  [0.13, y + 0.03],
];

const GLYPHS: Record<string, Glyph> = {
  A: { a: 0.78, s: [[[0, 0], [0.3, 1], [0.6, 0]], [[0.11, 0.36], [0.49, 0.36]]] },
  B: {
    a: 0.72,
    s: [
      [
        [0, 0], [0, 1], [0.28, 1],
        ...arcPts(0.28, 0.775, 0.2, 0.225, 90, -90, 8),
        [0, 0.55],
        ...arcPts(0.3, 0.275, 0.22, 0.275, 90, -90, 8),
        [0, 0],
      ],
    ],
  },
  C: { a: 0.76, s: [arcPts(0.34, 0.5, 0.31, 0.5, 48, 312, 14)] },
  D: {
    a: 0.74,
    s: [[[0, 0], [0, 1], [0.24, 1], ...arcPts(0.24, 0.5, 0.36, 0.5, 90, -90, 12), [0.24, 0], [0, 0]]],
  },
  E: { a: 0.66, s: [[[0.52, 1], [0, 1], [0, 0], [0.52, 0]], [[0, 0.52], [0.42, 0.52]]] },
  F: { a: 0.62, s: [[[0.5, 1], [0, 1], [0, 0]], [[0, 0.52], [0.4, 0.52]]] },
  G: {
    a: 0.8,
    s: [arcPts(0.36, 0.5, 0.33, 0.5, 45, 318, 14), [[0.69, 0.48], [0.69, 0.16]], [[0.69, 0.48], [0.44, 0.48]]],
  },
  H: { a: 0.75, s: [[[0, 0], [0, 1]], [[0.62, 0], [0.62, 1]], [[0, 0.53], [0.62, 0.53]]] },
  I: { a: 0.3, s: [[[0.13, 0], [0.13, 1]]] },
  J: { a: 0.6, s: [[[0.5, 1], [0.5, 0.26], ...arcPts(0.25, 0.26, 0.25, 0.26, 0, -180, 10)]] },
  K: { a: 0.7, s: [[[0, 0], [0, 1]], [[0.58, 1], [0, 0.4]], [[0.17, 0.58], [0.6, 0]]] },
  L: { a: 0.6, s: [[[0, 1], [0, 0], [0.5, 0]]] },
  M: { a: 0.92, s: [[[0, 0], [0, 1], [0.41, 0.34], [0.82, 1], [0.82, 0]]] },
  N: { a: 0.78, s: [[[0, 0], [0, 1], [0.62, 0], [0.62, 1]]] },
  O: { a: 0.8, s: [arcPts(0.34, 0.5, 0.34, 0.5, 0, 360, 20)] },
  P: {
    a: 0.7,
    s: [[[0, 0], [0, 1], [0.28, 1], ...arcPts(0.28, 0.75, 0.22, 0.25, 90, -90, 10), [0, 0.5]]],
  },
  Q: { a: 0.8, s: [arcPts(0.34, 0.5, 0.34, 0.5, 0, 360, 20), [[0.42, 0.2], [0.68, -0.03]]] },
  R: {
    a: 0.72,
    s: [
      [[0, 0], [0, 1], [0.28, 1], ...arcPts(0.28, 0.75, 0.22, 0.25, 90, -90, 10), [0, 0.5]],
      [[0.3, 0.5], [0.62, 0]],
    ],
  },
  S: {
    a: 0.72,
    s: [
      [
        [0.58, 0.84], [0.46, 0.97], [0.26, 1], [0.1, 0.92], [0.06, 0.78], [0.12, 0.64],
        [0.26, 0.55], [0.44, 0.47], [0.56, 0.36], [0.58, 0.22], [0.5, 0.08], [0.32, 0],
        [0.12, 0.03], [0, 0.16],
      ],
    ],
  },
  T: { a: 0.66, s: [[[0, 1], [0.62, 1]], [[0.31, 1], [0.31, 0]]] },
  U: { a: 0.76, s: [[[0, 1], [0, 0.3], ...arcPts(0.3, 0.3, 0.3, 0.3, 180, 360, 10), [0.6, 1]]] },
  V: { a: 0.7, s: [[[0, 1], [0.31, 0], [0.62, 1]]] },
  W: { a: 0.96, s: [[[0, 1], [0.18, 0], [0.39, 0.62], [0.6, 0], [0.78, 1]]] },
  X: { a: 0.7, s: [[[0, 0], [0.6, 1]], [[0, 1], [0.6, 0]]] },
  Y: { a: 0.7, s: [[[0, 1], [0.31, 0.55], [0.62, 1]], [[0.31, 0.55], [0.31, 0]]] },
  Z: { a: 0.7, s: [[[0, 1], [0.6, 1], [0, 0], [0.6, 0]]] },
  '0': { a: 0.68, s: [arcPts(0.3, 0.5, 0.3, 0.5, 0, 360, 18)] },
  '1': { a: 0.46, s: [[[0.06, 0.8], [0.24, 1], [0.24, 0]], [[0.04, 0], [0.46, 0]]] },
  '2': {
    a: 0.66,
    s: [[[0.04, 0.8], [0.14, 0.95], [0.3, 1], [0.46, 0.96], [0.54, 0.82], [0.5, 0.66], [0.04, 0.06], [0.04, 0], [0.58, 0]]],
  },
  '3': {
    a: 0.66,
    s: [
      [
        [0.06, 0.88], [0.2, 0.99], [0.38, 0.98], [0.52, 0.87], [0.54, 0.72], [0.44, 0.6],
        [0.3, 0.56], [0.42, 0.52], [0.54, 0.4], [0.56, 0.24], [0.48, 0.08], [0.32, 0],
        [0.14, 0.02], [0.02, 0.12],
      ],
    ],
  },
  '4': { a: 0.68, s: [[[0.44, 0], [0.44, 1], [0.02, 0.32], [0.6, 0.32]]] },
  '5': {
    a: 0.66,
    s: [
      [
        [0.54, 1], [0.14, 1], [0.1, 0.58], [0.24, 0.64], [0.4, 0.62], [0.52, 0.5],
        [0.56, 0.34], [0.5, 0.14], [0.34, 0.02], [0.16, 0.01], [0.02, 0.1],
      ],
    ],
  },
  '6': {
    a: 0.68,
    s: [
      [
        [0.52, 0.94], [0.38, 1], [0.22, 0.95], [0.1, 0.82], [0.04, 0.62], [0.05, 0.36],
        [0.14, 0.14], [0.3, 0.03], [0.44, 0.05], [0.56, 0.18], [0.56, 0.34], [0.46, 0.46],
        [0.3, 0.5], [0.14, 0.43], [0.06, 0.3],
      ],
    ],
  },
  '7': { a: 0.64, s: [[[0.02, 1], [0.58, 1], [0.22, 0]]] },
  '8': { a: 0.68, s: [arcPts(0.3, 0.76, 0.24, 0.24, 0, 360, 14), arcPts(0.3, 0.26, 0.28, 0.26, 0, 360, 14)] },
  '9': {
    a: 0.68,
    s: [
      [
        [0.16, 0.06], [0.3, 0], [0.46, 0.05], [0.58, 0.18], [0.64, 0.38], [0.63, 0.64],
        [0.54, 0.86], [0.38, 0.97], [0.24, 0.95], [0.12, 0.82], [0.12, 0.66], [0.22, 0.54],
        [0.38, 0.5], [0.54, 0.57], [0.62, 0.7],
      ],
    ],
  },
  ' ': { a: 0.34, s: [] },
  '.': { a: 0.28, s: [DOTS(0.03)] },
  ',': { a: 0.28, s: [[[0.14, 0.05], [0.06, -0.16]]] },
  ':': { a: 0.28, s: [DOTS(0.6), DOTS(0.03)] },
  ';': { a: 0.28, s: [[[0.13, 0.62], [0.13, 0.66]], [[0.14, 0.05], [0.06, -0.16]]] },
  "'": { a: 0.22, s: [[[0.12, 1], [0.08, 0.78]]] },
  '-': { a: 0.42, s: [[[0.05, 0.44], [0.37, 0.44]]] },
  '·': { a: 0.3, s: [DOTS(0.44)] },
  '/': { a: 0.5, s: [[[0, -0.02], [0.46, 1]]] },
  '!': { a: 0.26, s: [[[0.11, 0.98], [0.11, 0.32]], DOTS(0.03)] },
  '?': {
    a: 0.62,
    s: [[[0.04, 0.82], [0.12, 0.95], [0.28, 1], [0.44, 0.94], [0.5, 0.8], [0.44, 0.66], [0.3, 0.56], [0.26, 0.44], [0.26, 0.34]], DOTS(0.03)],
  },
  '(': { a: 0.3, s: [[[0.24, 1.06], [0.12, 0.9], [0.06, 0.68], [0.06, 0.3], [0.12, 0.08], [0.24, -0.06]]] },
  ')': { a: 0.3, s: [[[0.06, 1.06], [0.18, 0.9], [0.24, 0.68], [0.24, 0.3], [0.18, 0.08], [0.06, -0.06]]] },
  '&': { a: 0.66, s: [] },
};

/** The advance of `text` in design units. */
function measure(text: string, size: number, tracking: number): number {
  let w = 0;
  for (const ch of text) {
    const g = GLYPHS[ch];
    w += ((g ? g.a : 0.5) + tracking) * size;
  }
  return Math.max(0, w - tracking * size);
}

type TextOpts = { align?: 'left' | 'center' | 'right'; tracking?: number; weight?: number };

/** Draws `text` with its baseline at `y`, in capitals, using the stroke face. */
function fillText(cv: Canvas, text: string, x: number, y: number, size: number, c: RGB, opts: TextOpts = {}): void {
  const { align = 'left', tracking = 0, weight = 0.1 } = opts;
  const total = measure(text, size, tracking);
  let cx = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
  const sw = Math.max(0.6, size * weight);
  for (const ch of text) {
    const g = GLYPHS[ch] ?? GLYPHS['?']!;
    for (const stroke of g.s) {
      for (let i = 0; i + 1 < stroke.length; i++) {
        const a = stroke[i]!;
        const b = stroke[i + 1]!;
        cv.line(cx + a[0]! * size, y - a[1]! * size, cx + b[0]! * size, y - b[1]! * size, sw, c);
      }
      if (stroke.length === 1) {
        const a = stroke[0]!;
        cv.line(cx + a[0]! * size, y - a[1]! * size, cx + a[0]! * size, y - a[1]! * size, sw, c);
      }
    }
    cx += (g.a + tracking) * size;
  }
}

/** Splits `text` into lines no wider than `maxW`, breaking on spaces. */
function wrapText(text: string, size: number, maxW: number, tracking = 0): string[] {
  const words = text.split(' ');
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line === '' ? word : `${line} ${word}`;
    if (measure(candidate, size, tracking) <= maxW || line === '') line = candidate;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// the page
// ---------------------------------------------------------------------------------------------

const PAPER = hex('#f6f2e8');
const INK = hex('#121a26');
const BODY = hex('#3d434a');
const MUTED = hex('#6f7478');
const RULE = hex('#dad3c1');
const NAVY = hex('#0e1726');
const GOLD = hex('#c9a227');
const CREAM = hex('#f6f2e8');

type Story = {
  region: string;
  colour: RGB;
  headline: string;
  body: string;
  icon: 'strike' | 'tank' | 'capitol' | 'mine' | 'plane' | 'ball';
};

const STORIES: Story[] = [
  {
    region: 'ISRAEL / GAZA',
    colour: hex('#8a5628'),
    headline: 'ISRAEL SAYS IT KILLED HAMAS MILITARY CHIEF',
    body: 'Nafez Sabih was targeted in an overnight strike on Gaza City; medics report more dead in al-Sahaba.',
    icon: 'strike',
  },
  {
    region: 'EUROPE',
    colour: hex('#2e5e8c'),
    headline: 'CIA CHIEF: PUTIN WILL NOT MAKE PEACE THIS WINTER',
    body: 'Ratcliffe says Moscow means to break Ukraine; Russian strikes hit central Kyiv, near the opera house.',
    icon: 'tank',
  },
  {
    region: 'AMERICAS',
    colour: hex('#3c6e4a'),
    headline: 'US EXECUTES FORT HOOD SHOOTER AFTER 65 YEARS',
    body: 'Nidal Hasan was shot by firing squad in Texas: the first US military execution since 1961.',
    icon: 'capitol',
  },
  {
    region: 'SOUTH ASIA',
    colour: hex('#75417c'),
    headline: 'GUNMEN STORM BALOCHISTAN GOLD MINE',
    body: 'Eight killed, three of them foreign staff, at a copper and gold camp; troops freed the hostages.',
    icon: 'mine',
  },
  {
    region: 'ASIA-PACIFIC',
    colour: hex('#2a6e6b'),
    headline: 'MH370 SEARCH RESUMES, 12 YEARS ON',
    body: 'Families say a new hunt for the Malaysia Airlines wreckage began on Sunday in the Indian Ocean.',
    icon: 'plane',
  },
  {
    region: 'SPORT',
    colour: hex('#a8801f'),
    headline: 'GEORGIA WINS SEC; WAKE FOREST STUNS MIAMI',
    body: 'No. 1 Georgia beat Texas for the SEC crown; Wake Forest took the ACC title from Miami.',
    icon: 'ball',
  },
];

/** A four-sided hairline in design units. */
function frame(cv: Canvas, x: number, y: number, w: number, h: number, c: RGB, t = 1): void {
  cv.rect(x, y, w, t, c);
  cv.rect(x, y + h - t, w, t, c);
  cv.rect(x, y, t, h, c);
  cv.rect(x + w - t, y, t, h, c);
}

/** The night skyline of Riyadh under missile trails: the lead picture. */
function drawRiyadh(cv: Canvas, x: number, y: number, w: number, h: number): void {
  const capH = 28;
  const gnd = y + h - capH;
  const rnd = mulberry32(0x51f3a7);

  cv.vgrad(x, y, w, gnd - y, [
    [0, [9, 15, 30]],
    [0.5, [22, 26, 48]],
    [0.78, [62, 38, 46]],
    [1, [116, 60, 40]],
  ]);

  // the skyline, with lit windows
  let bx = x - 4;
  while (bx < x + w) {
    const bw = 20 + rnd() * 44;
    const bh = 34 + rnd() * rnd() * 150;
    const top = gnd - bh;
    const wdt = Math.min(bw, x + w - bx);
    cv.rect(bx, top, wdt, bh, [6, 8, 16]);
    for (let wy = top + 7; wy < gnd - 8; wy += 11) {
      for (let wx = bx + 5; wx < bx + wdt - 6; wx += 8) {
        if (rnd() < 0.34) cv.rect(wx, wy, 3, 5, [240, 186, 96], 0.8);
      }
    }
    if (rnd() < 0.3) cv.rect(bx + wdt / 2 - 1, top - 18, 2, 18, [10, 12, 22]);
    bx += bw + 3 + rnd() * 6;
  }

  // three missile trails arcing in from the top
  const ex = x + w * 0.7;
  const ey = gnd - 126;
  const trail = (sx: number, sy: number, cx: number, cy: number, tx: number, ty: number, width: number) => {
    const pts: [number, number][] = [];
    for (let i = 0; i <= 48; i++) {
      const t = i / 48;
      const mx = (1 - t) * (1 - t) * sx + 2 * (1 - t) * t * cx + t * t * tx;
      const my = (1 - t) * (1 - t) * sy + 2 * (1 - t) * t * cy + t * t * ty;
      pts.push([mx, my]);
    }
    cv.path(pts, width * 3.4, [255, 150, 70], 0.16);
    cv.path(pts, width, [255, 196, 110], 0.8);
    cv.path(pts, width * 0.34, [255, 246, 220], 0.95);
  };
  trail(x + 22, y + 8, x + 150, y + 30, ex - 12, ey + 12, 3.2);
  trail(x + w - 8, y + 4, x + w - 130, y + 84, ex + 10, ey - 8, 2.6);
  trail(x + 92, y + 2, x + 260, y + 12, ex - 4, ey - 4, 2.2);

  // the burst
  const spikes = 11;
  const star: [number, number][] = [];
  for (let i = 0; i < spikes * 2; i++) {
    const ang = (i / (spikes * 2)) * Math.PI * 2 - Math.PI / 2;
    const r = i % 2 === 0 ? 44 : 17;
    star.push([ex + Math.cos(ang) * r, ey + Math.sin(ang) * r * 0.92]);
  }
  cv.circle(ex, ey, 74, [255, 120, 60], 0.1);
  cv.circle(ex, ey, 50, [255, 150, 80], 0.2);
  cv.poly(star, [255, 208, 120], 0.95);
  cv.circle(ex, ey, 21, [255, 244, 214]);
  cv.circle(ex, ey, 11, [255, 255, 248]);

  // caption
  cv.rect(x, y + h - capH, w, capH, [6, 8, 16], 0.76);
  fillText(cv, 'RIYADH, 6 DECEMBER 2026', x + 12, y + h - 9, 11, [226, 216, 200], { tracking: 0.2, weight: 0.14 });
  frame(cv, x, y, w, h, [28, 36, 52], 1);
}

/** A one-colour pictogram filling the `s`-sized box whose top-left is (x, y). */
function drawIcon(cv: Canvas, kind: Story['icon'], x: number, y: number, s: number, c: RGB): void {
  const u = (px: number, py: number): [number, number] => [x + px * s, y + py * s];
  const line = (p: [number, number], q: [number, number], w: number) => {
    const a = u(p[0], p[1]);
    const b = u(q[0], q[1]);
    cv.line(a[0], a[1], b[0], b[1], w * s, c);
  };
  const box = (px: number, py: number, pw: number, ph: number) => cv.rect(...u(px, py), pw * s, ph * s, c);
  const tri = (pts: [number, number][]) => cv.poly(pts.map((p) => u(p[0], p[1])), c);

  if (kind === 'strike') {
    const cx = x + s * 0.52;
    const cy = y + s * 0.52;
    const star: [number, number][] = [];
    for (let i = 0; i < 16; i++) {
      const ang = (i / 16) * Math.PI * 2 - Math.PI / 2;
      const r = (i % 2 === 0 ? 0.46 : 0.18) * s;
      star.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]);
    }
    cv.poly(star, c);
    cv.circle(cx, cy, s * 0.1, PAPER);
  } else if (kind === 'tank') {
    box(0.08, 0.6, 0.84, 0.24);
    box(0.14, 0.64, 0.72, 0.16);
    for (const px of [0.24, 0.5, 0.76]) cv.circle(x + px * s, y + 0.72 * s, s * 0.07, PAPER);
    box(0.2, 0.42, 0.46, 0.18);
    box(0.28, 0.26, 0.26, 0.2);
    line([0.54, 0.34], [0.98, 0.34], 0.09);
  } else if (kind === 'capitol') {
    tri([[0.5, 0.08], [0.95, 0.32], [0.05, 0.32]]);
    for (const px of [0.16, 0.35, 0.5, 0.65, 0.84]) box(px - 0.035, 0.38, 0.07, 0.42);
    box(0.04, 0.86, 0.92, 0.1);
  } else if (kind === 'mine') {
    tri([[0.02, 0.8], [0.3, 0.22], [0.56, 0.8]]);
    tri([[0.38, 0.86], [0.64, 0.38], [0.96, 0.86]]);
    line([0.18, 0.9], [0.66, 0.34], 0.07);
    line([0.5, 0.3], [0.78, 0.42], 0.09);
  } else if (kind === 'plane') {
    line([0.5, 0.12], [0.5, 0.9], 0.13);
    tri([[0.5, 0.48], [0.04, 0.74], [0.5, 0.66]]);
    tri([[0.5, 0.48], [0.96, 0.74], [0.5, 0.66]]);
    tri([[0.5, 0.82], [0.24, 0.98], [0.5, 0.92]]);
    tri([[0.5, 0.82], [0.76, 0.98], [0.5, 0.92]]);
    cv.circle(x + 0.5 * s, y + 0.22 * s, s * 0.07, c);
  } else {
    cv.ellipse(x + 0.5 * s, y + 0.5 * s, s * 0.46, s * 0.28, c, 1, -22);
    cv.ellipse(x + 0.5 * s, y + 0.5 * s, s * 0.4, s * 0.22, PAPER, 1, -22);
    for (let i = -1; i <= 1; i++) {
      const p: [number, number] = [x + 0.5 * s + i * s * 0.11, y + 0.5 * s];
      cv.line(p[0] + s * 0.06, p[1] - s * 0.13, p[0] - s * 0.06, p[1] + s * 0.13, s * 0.05, c);
    }
  }
}

/** A chip: coloured block with a small caps label. */
function chip(cv: Canvas, text: string, x: number, y: number, h: number, size: number, tracking: number, c: RGB): number {
  const pad = h * 0.5;
  const w = measure(text, size, tracking) + pad * 2;
  cv.rect(x, y, w, h, c);
  fillText(cv, text, x + pad, y + h / 2 + size * 0.36, size, CREAM, { tracking, weight: 0.15 });
  return w;
}

/** One story card. */
function drawCard(cv: Canvas, x: number, y: number, w: number, h: number, s: Story): void {
  cv.rect(x, y, w, h, [252, 249, 241]);
  frame(cv, x, y, w, h, RULE, 1);
  cv.rect(x, y, w, 5, s.colour);
  drawIcon(cv, s.icon, x + w - 58, y + 14, 40, s.colour);
  chip(cv, s.region, x + 16, y + 14, 21, 10.5, 0.17, s.colour);

  const lines = wrapText(s.headline.toUpperCase(), 21, w - 36, 0.02).slice(0, 3);
  lines.forEach((line, i) => fillText(cv, line, x + 16, y + 86 + i * 26, 21, INK, { tracking: 0.02, weight: 0.11 }));

  const body = wrapText(s.body.toUpperCase(), 15, w - 42, 0.01).slice(0, 4);
  body.forEach((line, i) => fillText(cv, line, x + 16, y + 164 + i * 18.5, 15, BODY, { tracking: 0.01, weight: 1 / 13 }));
}

/** The whole page. */
function drawPage(): Canvas {
  const cv = new Canvas(W, H, SS);
  cv.rect(0, 0, W, H, PAPER);

  // masthead
  cv.rect(0, 0, W, 132, NAVY);
  cv.rect(0, 132, W, 4, GOLD);
  fillText(cv, 'THE DAILY WORLD', 36, 40, 14, GOLD, { tracking: 0.34, weight: 0.16 });
  fillText(cv, 'WORLD NEWS IN ONE IMAGE', W - 36, 40, 14, [158, 168, 182], { align: 'right', tracking: 0.3, weight: 0.15 });
  cv.rect(36, 54, W - 72, 1, [255, 255, 255], 0.22);
  fillText(cv, 'SUNDAY 6 DECEMBER 2026', W / 2, 116, 52, CREAM, { align: 'center', tracking: 0.05, weight: 0.1 });

  // lead
  drawRiyadh(cv, 36, 156, 484, 310);
  chip(cv, 'MIDDLE EAST', 548, 156, 28, 12.5, 0.18, hex('#a63d2f'));
  const lead = wrapText('HOUTHIS STRIKE RIYADH; SAUDI ARABIA HITS BACK', 36, 436, 0.01).slice(0, 3);
  lead.forEach((line, i) => fillText(cv, line, 548, 226 + i * 41, 36, INK, { tracking: 0.01, weight: 0.1 }));
  const standfirst = wrapText(
    "DRONES AND MISSILES HIT RIYADH'S AIRPORT AND OIL SITES; SAUDI ARABIA PROMISES A RESPONSE AS IRAN TELLS THE DOHA FORUM THAT TALKS WITH GULF STATES HAVE BEGUN.",
    18,
    440,
    0.01,
  ).slice(0, 5);
  standfirst.forEach((line, i) => fillText(cv, line, 548, 340 + i * 23, 18, BODY, { tracking: 0.01, weight: 1 / 15 }));

  // six more stories
  const gap = 24;
  const cw = (W - 72 - gap * 2) / 3;
  STORIES.forEach((story, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    drawCard(cv, 36 + col * (cw + gap), 486 + row * 258, cw, 232, story);
  });

  // footer
  cv.rect(36, 984, W - 72, 1, RULE);
  fillText(cv, 'SUNDAY 6 DECEMBER 2026', 36, 1008, 12, MUTED, { tracking: 0.22, weight: 0.16 });
  fillText(cv, 'THE DAY IN SEVEN STORIES', W - 36, 1008, 12, MUTED, { align: 'right', tracking: 0.22, weight: 0.16 });

  return cv;
}

// ---------------------------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const body = Buffer.concat([head, Buffer.from(data)]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])), 0);
  return Buffer.concat([body, sum]);
}

/** A truecolour 8-bit PNG of the given RGB raster. */
function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

// ---------------------------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------------------------

const W = 1024;
const H = 1024;
const SS = 3;

const png = encodePng(W, H, drawPage().downsample());
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'entry.png'), png);

// The gate's limits, checked on the file just written: a whole PNG of at most 1 MiB and 1024 square.
if (png.length > 1048576) console.error(`gate: entry.png is ${png.length} bytes (max 1048576)`);
const isPng = png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
if (!isPng) console.error('gate: entry.png does not start with the PNG signature');
if (png.readUInt32BE(16) !== W || png.readUInt32BE(20) !== H) console.error('gate: entry.png is not 1024x1024');
console.log(`entry.png: ${W}x${H}, ${png.length} bytes`);
