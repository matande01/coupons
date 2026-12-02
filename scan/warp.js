// Perspective correction: map a quadrilateral of the source image onto a W x H rectangle.

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      if (!f) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / (row[i] || 1e-12));
}

// Homography H mapping from[i] -> to[i].
export function homography(from, to) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  return [...solve(A, b), 1];
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Output size for the quad. When the image size is known, recover the page's real aspect ratio from the
// perspective (Zhang & He, "Whiteboard scanning and image enhancement", assuming the optical centre is the
// image centre); otherwise fall back to the longest edges. Capped at maxSide.
export function outputSize(q, maxSide, imgW, imgH) {
  const wTop = dist(q[0], q[1]), wBot = dist(q[3], q[2]);
  const hL = dist(q[0], q[3]), hR = dist(q[1], q[2]);
  let w = Math.max(wTop, wBot), h = Math.max(hL, hR);
  const ar = imgW && imgH ? trueAspect(q, imgW, imgH) : null;
  if (ar) {
    // Keep the resolution of the longer measured side, derive the other from the aspect ratio.
    if (w / ar >= h) h = w / ar; else w = h * ar;
  }
  const s = Math.min(1, maxSide / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

export function trueAspect(q, imgW, imgH) {
  const u0 = imgW / 2, v0 = imgH / 2;
  const m = (p) => [p[0] - u0, p[1] - v0, 1];
  const m1 = m(q[0]), m2 = m(q[1]), m3 = m(q[3]), m4 = m(q[2]); // TL, TR, BL, BR
  const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = dot(cr(m1, m4), m3) / dot(cr(m2, m4), m3);
  const k3 = dot(cr(m1, m4), m2) / dot(cr(m3, m4), m2);
  const n2 = m2.map((v, i) => k2 * v - m1[i]);
  const n3 = m3.map((v, i) => k3 * v - m1[i]);
  const diag = Math.hypot(imgW, imgH);
  const den = n2[2] * n3[2];
  let f2 = Math.abs(den) > 1e-9 ? -(n2[0] * n3[0] + n2[1] * n3[1]) / den : -1;
  // A phone's main camera is ~26mm equivalent ≈ 0.6 × the image diagonal. The focal length recovered from
  // the corners is noisy (and undefined when two sides are parallel), so trust it only near that value.
  const fd = (0.6 * diag) ** 2;
  if (!(f2 > 0 && f2 / fd > 0.49 && f2 / fd < 1.96)) f2 = fd;
  const ar = Math.sqrt((n2[0] ** 2 + n2[1] ** 2 + f2 * n2[2] ** 2) / (n3[0] ** 2 + n3[1] ** 2 + f2 * n3[2] ** 2));
  return Number.isFinite(ar) && ar > 0.1 && ar < 10 ? ar : null;
}

// src: {data, width, height} RGBA. quad: 4 points in source pixels (TL, TR, BR, BL).
export function warp(src, quad, W, H) {
  const [h0, h1, h2, h3, h4, h5, h6, h7] = homography([[0, 0], [W, 0], [W, H], [0, H]], quad);
  const sw = src.width, sh = src.height, sd = src.data;
  const out = new Uint8ClampedArray(W * H * 4);
  let o = 0;
  for (let y = 0; y < H; y++) {
    const yy = y + 0.5;
    for (let x = 0; x < W; x++) {
      const xx = x + 0.5;
      const den = h6 * xx + h7 * yy + 1;
      let u = (h0 * xx + h1 * yy + h2) / den - 0.5;
      let v = (h3 * xx + h4 * yy + h5) / den - 0.5;
      if (u < 0) u = 0; else if (u > sw - 1.001) u = sw - 1.001;
      if (v < 0) v = 0; else if (v > sh - 1.001) v = sh - 1.001;
      const x0 = u | 0, y0 = v | 0, fx = u - x0, fy = v - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      out[o] = sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
      out[o + 1] = sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
      out[o + 2] = sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
      out[o + 3] = 255;
      o += 4;
    }
  }
  return { data: out, width: W, height: H };
}
