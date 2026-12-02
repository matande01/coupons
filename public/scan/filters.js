// Scan filters, applied in place to {data, width, height} RGBA.
//  magic    – divide by an estimated paper background (removes shadows and colour cast), then punch up contrast
//  gray     – magic, desaturated
//  bw       – crisp black text on white, soft-edged threshold against the local background
//  original – untouched

export const FILTERS = ['magic', 'original', 'gray', 'bw'];

export function applyFilter(img, mode) {
  if (mode === 'original') return img;
  const { data, width: w, height: h } = img;
  const bg = background(img);

  if (mode === 'bw') {
    for (let y = 0, o = 0; y < h; y++) for (let x = 0; x < w; x++, o += 4) {
      const [br, bgG, bb] = bg(x, y);
      const g = (0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]) / Math.max(24, 0.299 * br + 0.587 * bgG + 0.114 * bb);
      const t = smooth(0.52, 0.76, g) * 255;
      data[o] = data[o + 1] = data[o + 2] = t;
    }
    return img;
  }

  for (let y = 0, o = 0; y < h; y++) for (let x = 0; x < w; x++, o += 4) {
    const b = bg(x, y);
    let r = curve(data[o] / Math.max(24, b[0]));
    let g = curve(data[o + 1] / Math.max(24, b[1]));
    let bl = curve(data[o + 2] / Math.max(24, b[2]));
    const l = 0.299 * r + 0.587 * g + 0.114 * bl;
    if (mode === 'gray') { r = g = bl = l; }
    else { r = l + (r - l) * 1.25; g = l + (g - l) * 1.25; bl = l + (bl - l) * 1.25; }
    data[o] = r * 255; data[o + 1] = g * 255; data[o + 2] = bl * 255;
  }
  return img;
}

function curve(v) {
  v = (v - 0.1) / 0.82;
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return Math.pow(v, 1.35);
}

function smooth(a, b, v) {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// Paper background per channel: block averages -> max filter (erases text) -> blur. Sampled bilinearly.
function background({ data, width: w, height: h }) {
  const s = Math.max(1, Math.round(Math.max(w, h) / 180));
  const bw = Math.ceil(w / s), bh = Math.ceil(h / s);
  const ch = [new Float32Array(bw * bh), new Float32Array(bw * bh), new Float32Array(bw * bh)];
  const cnt = new Float32Array(bw * bh);
  for (let y = 0; y < h; y++) {
    const by = ((y / s) | 0) * bw;
    for (let x = 0; x < w; x++) {
      const i = by + ((x / s) | 0), o = (y * w + x) * 4;
      ch[0][i] += data[o]; ch[1][i] += data[o + 1]; ch[2][i] += data[o + 2]; cnt[i]++;
    }
  }
  for (const c of ch) {
    for (let i = 0; i < c.length; i++) c[i] /= cnt[i] || 1;
    maxFilter(c, bw, bh, 3);
    blur(c, bw, bh, 4);
    blur(c, bw, bh, 4);
  }
  const out = [0, 0, 0];
  return (x, y) => {
    let fx = (x + 0.5) / s - 0.5, fy = (y + 0.5) / s - 0.5;
    if (fx < 0) fx = 0; else if (fx > bw - 1) fx = bw - 1;
    if (fy < 0) fy = 0; else if (fy > bh - 1) fy = bh - 1;
    const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(bw - 1, x0 + 1), y1 = Math.min(bh - 1, y0 + 1);
    const ax = fx - x0, ay = fy - y0;
    for (let k = 0; k < 3; k++) {
      const c = ch[k];
      const top = c[y0 * bw + x0] * (1 - ax) + c[y0 * bw + x1] * ax;
      const bot = c[y1 * bw + x0] * (1 - ax) + c[y1 * bw + x1] * ax;
      out[k] = top * (1 - ay) + bot * ay;
    }
    return out;
  };
}

function maxFilter(a, w, h, r) {
  const t = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) if (a[y * w + k] > m) m = a[y * w + k];
    t[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) if (t[k * w + x] > m) m = t[k * w + x];
    a[y * w + x] = m;
  }
}

function blur(a, w, h, r) {
  const t = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, c = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) { s += a[y * w + k]; c++; }
    t[y * w + x] = s / c;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, c = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) { s += t[k * w + x]; c++; }
    a[y * w + x] = s / c;
  }
}
