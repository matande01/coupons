// Document edge detection on a small RGBA frame (~300-400px). Pure JS, no dependencies.
// detectQuad() returns 4 corners normalized to 0..1, ordered TL, TR, BR, BL — or null.
//
// Two strategies, best-scoring wins:
//  1. Edges: colour gradient -> threshold -> flood the background from the image border.
//     Whatever the flood can't reach is enclosed by a closed edge (the page).
//  2. Brightness: Otsu threshold, for a light page on a darker surface.
// Each candidate region becomes a convex hull, then the largest quadrilateral inside it.

export function detectQuad(img) {
  const { width: w, height: h, data } = img;
  const n = w * h;
  const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const gray = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = data[j], g = data[j + 1], b = data[j + 2];
    ch[0][i] = r; ch[1][i] = g; ch[2][i] = b;
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  for (const c of ch) { boxBlur(c, w, h, 1); boxBlur(c, w, h, 1); }
  boxBlur(gray, w, h, 1); boxBlur(gray, w, h, 1);

  const mag = gradient(ch, w, h);
  const thr = thresholds(mag, w, h);
  const cands = [];
  for (const t of thr.list) {
    const c = fromEdges(mag, w, h, t);
    if (c) cands.push(c);
  }
  const b = fromBrightness(gray, w, h);
  if (b) cands.push(b);
  for (const c of cands) {
    c.quad = shrink(refine(c.quad, mag, w, h), 0.7); // land just inside the paper edge
    const sup = edgeSupport(c.quad, mag, w, h, thr.strong);
    c.score = sup < 0.8 ? 0 : c.score * sup ** 3;
  }
  cands.sort((a, b) => b.score - a.score);
  if (!cands.length || !cands[0].score || !anglesOk(cands[0].quad)) return null;
  return cands[0].quad.map(([x, y]) => [clamp01(x / w), clamp01(y / h)]);
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function boxBlur(a, w, h, r) {
  const tmp = new Float32Array(Math.max(w, h));
  const d = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let s = 0;
    for (let k = -r; k <= r; k++) s += a[o + Math.min(w - 1, Math.max(0, k))];
    for (let x = 0; x < w; x++) {
      tmp[x] = s / d;
      s += a[o + Math.min(w - 1, x + r + 1)] - a[o + Math.max(0, x - r)];
    }
    for (let x = 0; x < w; x++) a[o + x] = tmp[x];
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let k = -r; k <= r; k++) s += a[Math.min(h - 1, Math.max(0, k)) * w + x];
    for (let y = 0; y < h; y++) {
      tmp[y] = s / d;
      s += a[Math.min(h - 1, y + r + 1) * w + x] - a[Math.max(0, y - r) * w + x];
    }
    for (let y = 0; y < h; y++) a[y * w + x] = tmp[y];
  }
}

function gradient(chs, w, h) {
  const mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      let m = 0;
      for (const p of chs) {
        const gx = p[i - w + 1] + 2 * p[i + 1] + p[i + w + 1] - p[i - w - 1] - 2 * p[i - 1] - p[i + w - 1];
        const gy = p[i + w - 1] + 2 * p[i + w] + p[i + w + 1] - p[i - w - 1] - 2 * p[i - w] - p[i - w + 1];
        const v = Math.sqrt(gx * gx + gy * gy) / 4;
        if (v > m) m = v;
      }
      mag[i] = m;
    }
  }
  return mag;
}

// Several edge thresholds: gradient percentiles plus mean+std. Low-contrast pages need the low ones,
// cluttered backgrounds need the high ones; validation in fromMask rejects the bad results.
function thresholds(mag, w, h) {
  const v = [];
  for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) v.push(mag[y * w + x]);
  v.sort((a, b) => a - b);
  const p = (q) => v[Math.min(v.length - 1, Math.floor(v.length * q))];
  const { mean, std } = stats(mag, w, h);
  return {
    list: [p(0.6), p(0.75), p(0.85), p(0.92), mean + std].map((t) => Math.max(t, 6)),
    strong: Math.max(p(0.8), 8),
  };
}

// Share of points along the weakest side of the quad that sit on a strong gradient (searched ±3px).
function edgeSupport(q, mag, w, h, strong) {
  let worst = 1;
  for (let s = 0; s < 4; s++) {
    const a = q[s], b = q[(s + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const nx = -(b[1] - a[1]) / (len || 1), ny = (b[0] - a[0]) / (len || 1);
    const steps = Math.max(8, Math.round(len / 2));
    let hit = 0, tot = 0;
    for (let k = 1; k < steps; k++) {
      const t = k / steps;
      const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t;
      let m = 0;
      for (let d = -3; d <= 3; d++) {
        const x = Math.round(px + nx * d), y = Math.round(py + ny * d);
        if (x > 0 && y > 0 && x < w - 1 && y < h - 1 && mag[y * w + x] > m) m = mag[y * w + x];
      }
      tot++;
      if (m > strong) hit++;
    }
    worst = Math.min(worst, hit / tot);
  }
  return worst;
}

function stats(a, w, h) {
  let s = 0, s2 = 0, c = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const v = a[y * w + x]; s += v; s2 += v * v; c++;
  }
  const mean = s / c;
  return { mean, std: Math.sqrt(Math.max(0, s2 / c - mean * mean)) };
}

function dilate(m, w, h) {
  const o = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    o[i] = m[i] || (x > 0 && m[i - 1]) || (x < w - 1 && m[i + 1]) || (y > 0 && m[i - w]) || (y < h - 1 && m[i + w]) ? 1 : 0;
  }
  return o;
}

function erode(m, w, h) {
  const o = new Uint8Array(m.length);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    o[i] = m[i] && m[i - 1] && m[i + 1] && m[i - w] && m[i + w] ? 1 : 0;
  }
  return o;
}

function fromEdges(mag, w, h, thr) {
  const n = w * h;
  let edge = new Uint8Array(n);
  for (let i = 0; i < n; i++) edge[i] = mag[i] > thr ? 1 : 0;
  edge = dilate(edge, w, h);

  const reached = new Uint8Array(n);
  const stack = new Int32Array(n);
  let sp = 0;
  const push = (i) => { if (!edge[i] && !reached[i]) { reached[i] = 1; stack[sp++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (sp) {
    const i = stack[--sp];
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < n - w) push(i + w);
  }
  let mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = reached[i] ? 0 : 1;
  mask = dilate(erode(mask, w, h), w, h); // cut thin bridges into background clutter
  return fromMask(mask, w, h, { weight: 1, inset: 2, checkBorder: false });
}

function fromBrightness(gray, w, h) {
  const t = otsu(gray);
  let mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = gray[i] > t ? 1 : 0;
  mask = dilate(dilate(erode(erode(mask, w, h), w, h), w, h), w, h);
  return fromMask(mask, w, h, { weight: 0.9, inset: 0, checkBorder: true });
}

function otsu(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[Math.min(255, Math.max(0, gray[i] | 0))]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

function fromMask(mask, w, h, { weight, inset, checkBorder }) {
  const n = w * h;
  const label = new Int32Array(n);
  const stack = new Int32Array(n);
  let next = 0, bestLabel = 0, bestArea = 0;
  for (let s = 0; s < n; s++) {
    if (!mask[s] || label[s]) continue;
    next++;
    let sp = 0, area = 0;
    label[s] = next; stack[sp++] = s;
    while (sp) {
      const i = stack[--sp];
      area++;
      const x = i % w;
      if (x > 0 && mask[i - 1] && !label[i - 1]) { label[i - 1] = next; stack[sp++] = i - 1; }
      if (x < w - 1 && mask[i + 1] && !label[i + 1]) { label[i + 1] = next; stack[sp++] = i + 1; }
      if (i >= w && mask[i - w] && !label[i - w]) { label[i - w] = next; stack[sp++] = i - w; }
      if (i < n - w && mask[i + w] && !label[i + w]) { label[i + w] = next; stack[sp++] = i + w; }
    }
    if (area > bestArea) { bestArea = area; bestLabel = next; }
  }
  if (bestArea < n * 0.03) return null;

  const pts = [];
  let touch = [0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    let lo = -1, hi = -1;
    for (let x = 0; x < w; x++) if (label[y * w + x] === bestLabel) { if (lo < 0) lo = x; hi = x; }
    if (lo < 0) continue;
    pts.push([lo, y], [lo, y + 1], [hi + 1, y], [hi + 1, y + 1]);
    if (lo <= 1) touch[0]++;
    if (hi >= w - 2) touch[1]++;
    if (y <= 1) touch[2] += hi - lo;
    if (y >= h - 2) touch[3] += hi - lo;
  }
  if (checkBorder) {
    const sides = (touch[0] > h * 0.05) + (touch[1] > h * 0.05) + (touch[2] > w * 0.05) + (touch[3] > w * 0.05);
    if (sides >= 2) return null;
  }

  const hull = convexHull(pts);
  if (hull.length < 4) return null;
  let quad = maxAreaQuad(hull);
  if (!quad) return null;
  const qa = Math.abs(polyArea(quad));
  const ha = Math.abs(polyArea(hull));
  const frac = qa / n;
  const fill = Math.min(1, bestArea / qa);
  const quadness = qa / ha;
  if (frac < 0.05 || frac > 0.985 || fill < 0.8 || quadness < 0.88) return null;
  quad = orderQuad(quad);
  if (!anglesOk(quad)) return null;
  if (inset) quad = shrink(quad, inset);
  return { quad, score: frac * fill * fill * quadness ** 4 * weight };
}

function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }

function convexHull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lower = [], upper = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

function polyArea(p) {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

// Largest-area quadrilateral with vertices on a convex polygon. O(n^2) with monotone pointers.
function maxAreaQuad(P) {
  const n = P.length;
  if (n < 4) return null;
  const at = (i) => P[i % n];
  const tri = (a, b, c) => Math.abs(cross(at(a), at(b), at(c)));
  let best = -1, res = null;
  for (let i = 0; i < n; i++) {
    let j = i + 1, l = i + 3;
    for (let k = i + 2; k <= i + n - 2; k++) {
      if (j >= k) j = k - 1;
      while (j + 1 < k && tri(i, j + 1, k) >= tri(i, j, k)) j++;
      if (l <= k) l = k + 1;
      while (l + 1 < i + n && tri(i, k, l + 1) >= tri(i, k, l)) l++;
      const a = tri(i, j, k) + tri(i, k, l);
      if (a > best) { best = a; res = [at(i), at(j), at(k), at(l)]; }
    }
  }
  return res && res.map((p) => [p[0], p[1]]);
}

export function orderQuad(q) {
  let p = q.map((v) => [v[0], v[1]]);
  if (polyArea(p) < 0) p.reverse();
  let start = 0;
  for (let i = 1; i < 4; i++) if (p[i][0] + p[i][1] < p[start][0] + p[start][1]) start = i;
  return [0, 1, 2, 3].map((k) => p[(start + k) % 4]);
}

function anglesOk(q) {
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
    const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
    const deg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    if (deg < 35 || deg > 145) return false;
  }
  return true;
}

// Snap each side to the strongest straight edge within ±5px (endpoints move independently),
// then rebuild the corners as intersections of neighbouring sides.
function refine(q, mag, w, h) {
  const sample = (x, y) => {
    const xi = Math.round(x), yi = Math.round(y);
    return xi > 0 && yi > 0 && xi < w - 1 && yi < h - 1 ? mag[yi * w + xi] : 0;
  };
  const lines = [];
  for (let s = 0; s < 4; s++) {
    const a = q[s], b = q[(s + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
    const steps = Math.max(10, Math.round(len / 2));
    let best = -1, bl = [a, b];
    for (let da = -5; da <= 5; da++) for (let db = -5; db <= 5; db++) {
      const A = [a[0] + nx * da, a[1] + ny * da], B = [b[0] + nx * db, b[1] + ny * db];
      let sum = 0;
      for (let k = 1; k < steps; k++) {
        const t = 0.1 + (0.8 * k) / steps;
        sum += sample(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t);
      }
      sum -= (Math.abs(da) + Math.abs(db)) * 0.01 * sum / (steps || 1); // tiny bias toward staying put
      if (sum > best) { best = sum; bl = [A, B]; }
    }
    lines.push(bl);
  }
  const out = [];
  for (let s = 0; s < 4; s++) {
    const p = intersect(lines[(s + 3) % 4], lines[s]);
    if (!p || Math.hypot(p[0] - q[s][0], p[1] - q[s][1]) > 12) return q;
    out.push(p);
  }
  return out;
}

function intersect([p1, p2], [p3, p4]) {
  const d = (p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]);
  if (Math.abs(d) < 1e-9) return null;
  const a = p1[0] * p2[1] - p1[1] * p2[0], b = p3[0] * p4[1] - p3[1] * p4[0];
  return [(a * (p3[0] - p4[0]) - (p1[0] - p2[0]) * b) / d, (a * (p3[1] - p4[1]) - (p1[1] - p2[1]) * b) / d];
}

function shrink(q, d) {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4;
  const cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  return q.map(([x, y]) => {
    const dx = cx - x, dy = cy - y, len = Math.hypot(dx, dy) || 1;
    return [x + (dx / len) * d * 1.4, y + (dy / len) * d * 1.4];
  });
}
