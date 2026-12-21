// Original warm mid-century isometric pixel-art studio scene.
// Pure Canvas 2D ES module: zero DOM writes outside canvas drawing, zero external assets, zero listeners.

const W = 384;
const H = 192;

// Slight wide isometric projection (2.2:1 feel) tuned to fill 384x192 richly.
const OX = 178;
const OY = 58;
const SX = 14;
const SY = 5.5;
const ROOM_U = 12;
const ROOM_V = 10;
const WALL_H = 52;
const SLAB_H = 9;

// Fixed workstation seats in staggered layout so all 4 characters have clear sightlines.
const SEATS = [
  { u: 2.2, v: 6.2, deskDir: 'u', archetype: 0 }, // Upper-left: window nook
  { u: 5.4, v: 2.0, deskDir: 'v', archetype: 1 }, // Upper-right: library bay
  { u: 6.6, v: 7.2, deskDir: 'u', archetype: 2 }, // Lower-left-center: rug atelier
  { u: 9.8, v: 3.6, deskDir: 'v', archetype: 3 }, // Lower-right: plant corner
];

const FALLBACK_COLORS = ['#e08b63', '#6ca8a0', '#d8a64e', '#b57fa8'];

function iso(u, v, z = 0) {
  return {
    x: OX + (u - v) * SX,
    y: OY + (u + v) * SY - z,
  };
}

function ri(n) {
  return Math.round(n);
}

function clamp01(n) {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function hexToRgb(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return {
      r: parseInt(clean[0] + clean[0], 16),
      g: parseInt(clean[1] + clean[1], 16),
      b: parseInt(clean[2] + clean[2], 16),
    };
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
    };
  }
  return null;
}

function rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function mixColor(a, b, t) {
  const ra = hexToRgb(a);
  const rb = hexToRgb(b);
  if (!ra || !rb) return a;
  return rgbToHex(
    ra.r + (rb.r - ra.r) * t,
    ra.g + (rb.g - ra.g) * t,
    ra.b + (rb.b - ra.b) * t,
  );
}

function normalizeAccent(color, idx) {
  const fallback = FALLBACK_COLORS[idx % FALLBACK_COLORS.length];
  if (typeof color !== 'string' || !hexToRgb(color)) return fallback;
  // Blend slightly with warm cream so arbitrary user colors stay harmonious in dusk lighting.
  return mixColor(color, '#e6b88e', 0.14);
}

// Deterministic pseudo-random helper (no Math.random flicker across frames).
function hash(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function px(ctx, x, y, w, h, color) {
  ctx.fillStyle = color;
  ctx.fillRect(ri(x), ri(y), ri(w), ri(h));
}

function poly(ctx, pts, fill, stroke = null) {
  if (pts.length < 3) return;
  ctx.beginPath();
  ctx.moveTo(ri(pts[0].x), ri(pts[0].y));
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(ri(pts[i].x), ri(pts[i].y));
  }
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

function drawIsoBox(ctx, u0, v0, u1, v1, z0, z1, topC, leftC, rightC, outline = null) {
  const p00t = iso(u0, v0, z1);
  const p10t = iso(u1, v0, z1);
  const p11t = iso(u1, v1, z1);
  const p01t = iso(u0, v1, z1);

  const p10b = iso(u1, v0, z0);
  const p11b = iso(u1, v1, z0);
  const p01b = iso(u0, v1, z0);

  // Left-facing (front-left) face: v = v1
  poly(ctx, [p01t, p11t, p11b, p01b], leftC, outline);
  // Right-facing (front-right) face: u = u1
  poly(ctx, [p11t, p10t, p10b, p11b], rightC, outline);
  // Top face
  poly(ctx, [p00t, p10t, p11t, p01t], topC, outline);
}

function drawSoftEllipse(ctx, x, y, rx, ry, color, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(ri(x), ri(y), Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawGlow(ctx, x, y, r, innerColor, innerAlpha) {
  ctx.save();
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  const rgb = hexToRgb(innerColor) || { r: 255, g: 204, b: 120 };
  g.addColorStop(0, `rgba(${rgb.r},${rgb.g},${rgb.b},${innerAlpha})`);
  g.addColorStop(0.45, `rgba(${rgb.r},${rgb.g},${rgb.b},${innerAlpha * 0.42})`);
  g.addColorStop(1, `rgba(${rgb.r},${rgb.g},${rgb.b},0)`);
  ctx.fillStyle = g;
  ctx.fillRect(ri(x - r), ri(y - r), ri(r * 2), ri(r * 2));
  ctx.restore();
}

function drawBackdrop(ctx) {
  // Deep plum-espresso warm studio night backdrop.
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#1e1623');
  bg.addColorStop(0.52, '#291e2c');
  bg.addColorStop(1, '#150f17');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle warm ambient aura behind the cutaway room.
  drawGlow(ctx, 184, 96, 165, '#8a5248', 0.22);
  drawGlow(ctx, 118, 62, 110, '#c87752', 0.14);

  // Faint distant horizontal architectural horizon specks for depth (no clutter).
  for (let i = 0; i < 26; i++) {
    const sx = Math.floor(hash(i * 3.1) * W);
    const sy = Math.floor(hash(i * 5.7) * 58);
    if (sx > 48 && sx < 332 && sy > 12) continue;
    const bright = hash(i * 9.3) > 0.65 ? 0.32 : 0.16;
    ctx.fillStyle = `rgba(246, 224, 190, ${bright})`;
    ctx.fillRect(sx, sy, 1, 1);
  }

  // Soft grounded shadow under the floating cutaway slab.
  const cLeft = iso(0, ROOM_V, -SLAB_H);
  const cFront = iso(ROOM_U, ROOM_V, -SLAB_H);
  const cRight = iso(ROOM_U, 0, -SLAB_H);
  const cBack = iso(0, 0, -SLAB_H);
  ctx.save();
  ctx.globalAlpha = 0.42;
  poly(
    ctx,
    [
      { x: cLeft.x - 4, y: cLeft.y + 4 },
      { x: cBack.x, y: cBack.y + 5 },
      { x: cRight.x + 4, y: cRight.y + 4 },
      { x: cFront.x, y: cFront.y + 7 },
    ],
    '#0d0810',
  );
  ctx.restore();
}

function drawSlabAndFloor(ctx) {
  const f00 = iso(0, 0, 0);
  const f10 = iso(ROOM_U, 0, 0);
  const f11 = iso(ROOM_U, ROOM_V, 0);
  const f01 = iso(0, ROOM_V, 0);

  const b10 = iso(ROOM_U, 0, -SLAB_H);
  const b11 = iso(ROOM_U, ROOM_V, -SLAB_H);
  const b01 = iso(0, ROOM_V, -SLAB_H);

  // Slab left bevel (warm dark walnut)
  poly(ctx, [f01, f11, b11, b01], '#513423');
  // Top lip highlight along left slab edge
  poly(
    ctx,
    [f01, f11, { x: f11.x, y: f11.y + 2 }, { x: f01.x, y: f01.y + 2 }],
    '#744e35',
  );
  // Subtle lower floor trim line
  poly(
    ctx,
    [{ x: b01.x, y: b01.y - 2 }, { x: b11.x, y: b11.y - 2 }, b11, b01],
    '#341f15',
  );

  // Slab right bevel (deeper walnut shadow)
  poly(ctx, [f11, f10, b10, b11], '#392317');
  poly(
    ctx,
    [f11, f10, { x: f10.x, y: f10.y + 2 }, { x: f11.x, y: f11.y + 2 }],
    '#5c3c29',
  );
  poly(
    ctx,
    [{ x: b11.x, y: b11.y - 2 }, { x: b10.x, y: b10.y - 2 }, b10, b11],
    '#25160e',
  );

  // Clip floor surface for crisp staggered oak/walnut planks.
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(f00.x, f00.y);
  ctx.lineTo(f10.x, f10.y);
  ctx.lineTo(f11.x, f11.y);
  ctx.lineTo(f01.x, f01.y);
  ctx.closePath();
  ctx.fillStyle = '#7b5134';
  ctx.fill();
  ctx.clip();

  const plankColors = ['#8c5d3c', '#7f5335', '#966644', '#72492d', '#865838'];
  const rowCount = ROOM_V * 2; // plank width = 0.5 in v
  for (let r = 0; r < rowCount; r++) {
    const v0 = r * 0.5;
    const v1 = v0 + 0.5;
    const offset = (r % 2) * 1.15;
    for (let u = -1.5 + offset; u < ROOM_U + 0.5; u += 2.3) {
      const u0 = Math.max(0, u);
      const u1 = Math.min(ROOM_U, u + 2.3);
      if (u1 <= u0) continue;
      const idx = Math.floor(hash(r * 13.7 + u * 7.3) * plankColors.length);
      const base = plankColors[idx];
      const p0 = iso(u0, v0, 0);
      const p1 = iso(u1, v0, 0);
      const p2 = iso(u1, v1, 0);
      const p3 = iso(u0, v1, 0);
      poly(ctx, [p0, p1, p2, p3], base);

      // Subtle wood grain streak along plank length
      const gShift = 0.16 + hash(r * 21.1 + u * 3.9) * 0.18;
      const gp0 = iso(u0 + 0.15, v0 + gShift, 0);
      const gp1 = iso(u1 - 0.15, v0 + gShift, 0);
      ctx.strokeStyle = mixColor(base, '#b68255', 0.28);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(ri(gp0.x), ri(gp0.y));
      ctx.lineTo(ri(gp1.x), ri(gp1.y));
      ctx.stroke();

      // Occasional darker wood knot
      if (hash(r * 5.1 + u * 17.7) > 0.78) {
        const kp = iso(u0 + (u1 - u0) * 0.5, v0 + 0.25, 0);
        px(ctx, kp.x, kp.y, 2, 1, '#583723');
      }

      // Plank end seam
      ctx.strokeStyle = '#533421';
      ctx.beginPath();
      ctx.moveTo(ri(p1.x), ri(p1.y));
      ctx.lineTo(ri(p2.x), ri(p2.y));
      ctx.stroke();
    }

    // Long plank groove along u
    const l0 = iso(0, v1, 0);
    const l1 = iso(ROOM_U, v1, 0);
    ctx.strokeStyle = '#4e301e';
    ctx.beginPath();
    ctx.moveTo(ri(l0.x), ri(l0.y));
    ctx.lineTo(ri(l1.x), ri(l1.y));
    ctx.stroke();
  }

  // Soft ambient occlusion strip along both interior walls.
  ctx.globalAlpha = 0.28;
  poly(ctx, [iso(0, 0), iso(0, ROOM_V), iso(0.65, ROOM_V), iso(0.65, 0)], '#2a180f');
  poly(ctx, [iso(0, 0), iso(ROOM_U, 0), iso(ROOM_U, 0.7), iso(0, 0.7)], '#2a180f');
  ctx.restore();
}

function drawArchedWindow(ctx, vStart, vEnd, zBot, zTop, seconds, idx) {
  const archSpan = vEnd - vStart;
  const vMid = (vStart + vEnd) * 0.5;
  const archDrop = 11;
  const zSpring = zTop - archDrop;

  // Build smooth pixel-friendly arch polygon on back-left wall (u = 0).
  const buildArch = (padV, padZ) => {
    const vs = vStart + padV;
    const ve = vEnd - padV;
    const zb = zBot + padZ;
    const zt = zTop - padZ;
    const zs = zSpring - padZ * 0.5;
    const pts = [];
    pts.push(iso(0, vs, zb));
    pts.push(iso(0, ve, zb));
    pts.push(iso(0, ve, zs));
    const segs = 12;
    const rV = (ve - vs) * 0.5;
    const rZ = zt - zs;
    for (let i = 1; i < segs; i++) {
      const a = (i / segs) * Math.PI;
      pts.push(iso(0, vMid + Math.cos(a) * rV, zs + Math.sin(a) * rZ));
    }
    pts.push(iso(0, vs, zs));
    return pts;
  };

  // Outer deep wood casing shadow & thick warm walnut arch frame
  const outer = buildArch(-0.12, -1);
  poly(ctx, outer, '#4a2f21');
  // Inner rim lit slightly by dusk light
  const frameMid = buildArch(-0.02, 0);
  poly(ctx, frameMid, '#714a34');

  // Window opening clip (dusk sky + exterior roofs + crescent moon!)
  const glass = buildArch(0.14, 1.5);
  const pTop = iso(0, vMid, zTop - 1.5);
  const pBot = iso(0, vMid, zBot + 1.5);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(glass[0].x, glass[0].y);
  for (let i = 1; i < glass.length; i++) ctx.lineTo(glass[i].x, glass[i].y);
  ctx.closePath();
  ctx.clip();

  // Dusk twilight sky gradient: twilight indigo -> rose plum -> amber apricot -> golden horizon
  const sky = ctx.createLinearGradient(0, pTop.y, 0, pBot.y);
  sky.addColorStop(0, '#2e2b54');
  sky.addColorStop(0.32, '#643d63');
  sky.addColorStop(0.58, '#b8635a');
  sky.addColorStop(0.8, '#e39458');
  sky.addColorStop(1, '#f7c873');
  ctx.fillStyle = sky;
  ctx.fillRect(pTop.x - 46, pTop.y - 4, 92, pBot.y - pTop.y + 18);

  // Twinkling dusk stars in the upper arch
  for (let s = 0; s < 5; s++) {
    const sv = vStart + 0.35 + hash(idx * 17 + s * 4.3) * (archSpan - 0.7);
    const sz = zSpring - 2 + hash(idx * 9 + s * 7.1) * 10;
    const sp = iso(0, sv, sz);
    const twinkle = 0.55 + 0.45 * Math.sin(seconds * 1.6 + s * 2.1 + idx);
    ctx.fillStyle = `rgba(255, 241, 200, ${twinkle})`;
    ctx.fillRect(ri(sp.x), ri(sp.y), 1, 1);
  }

  // Crescent moon in first window only for poetic focal point
  if (idx === 0) {
    const mp = iso(0, vStart + 0.85, zSpring + 3);
    px(ctx, mp.x - 2, mp.y - 2, 5, 5, '#fff1c9');
    px(ctx, mp.x - 1, mp.y - 2, 4, 4, '#43335a');
    px(ctx, mp.x - 2, mp.y - 1, 1, 3, '#fff1c9');
    px(ctx, mp.x - 1, mp.y + 2, 3, 1, '#fff1c9');
  }

  // Soft drifting dusk clouds
  const cloudDrift = ((seconds * 1.4) % 14) - 7;
  const c1 = iso(0, vMid + 0.2, zBot + 24);
  drawSoftEllipse(ctx, c1.x + cloudDrift * 0.45, c1.y, 12, 2.2, '#f2b27a', 0.38);
  const c2 = iso(0, vMid - 0.45, zBot + 17);
  drawSoftEllipse(ctx, c2.x - cloudDrift * 0.3, c2.y, 10, 1.8, '#e89066', 0.34);

  // Far rooftop silhouettes
  const farPts = [
    iso(0, vEnd + 0.1, zBot),
    iso(0, vEnd + 0.1, zBot + 13),
    iso(0, vStart + archSpan * 0.72, zBot + 16),
    iso(0, vStart + archSpan * 0.52, zBot + 11),
    iso(0, vStart + archSpan * 0.33, zBot + 18),
    iso(0, vStart + archSpan * 0.18, zBot + 14),
    iso(0, vStart - 0.1, zBot + 12),
    iso(0, vStart - 0.1, zBot),
  ];
  poly(ctx, farPts, '#6c3b4c');

  // Closer warm terracotta pitched roofs + chimney + tiny lit neighbor window
  const roofLeft = iso(0, vEnd + 0.1, zBot + 8);
  const roofPeak = iso(0, vMid + 0.25, zBot + 14);
  const roofRight = iso(0, vStart + 0.55, zBot + 8);
  const roofBaseR = iso(0, vStart + 0.55, zBot);
  const roofBaseL = iso(0, vEnd + 0.1, zBot);
  poly(ctx, [roofBaseL, roofLeft, roofPeak, roofRight, roofBaseR], '#3c2430');

  // Sunlit roof tile edge highlight
  ctx.strokeStyle = '#c46c4e';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(ri(roofLeft.x), ri(roofLeft.y));
  ctx.lineTo(ri(roofPeak.x), ri(roofPeak.y));
  ctx.lineTo(ri(roofRight.x), ri(roofRight.y));
  ctx.stroke();

  // Chimney
  const ch = iso(0, vMid - 0.65, zBot + 13);
  px(ctx, ch.x - 2, ch.y - 5, 4, 6, '#38212b');
  px(ctx, ch.x - 3, ch.y - 6, 6, 1, '#58333a');

  // Distant neighbor cozy lit windows
  const nw1 = iso(0, vMid + 0.55, zBot + 5.5);
  px(ctx, nw1.x, nw1.y, 2, 3, '#ffd27d');
  const nw2 = iso(0, vMid + 0.05, zBot + 4.5);
  px(ctx, nw2.x, nw2.y, 2, 2, '#f4ae5e');
  const nw3 = iso(0, vStart + 0.3, zBot + 9);
  px(ctx, nw3.x, nw3.y, 2, 2, '#ffda8a');

  // Delicate window mullions (cross + upper arch spokes)
  ctx.strokeStyle = '#533526';
  ctx.lineWidth = 1;
  const mvTop = iso(0, vMid, zTop - 1.5);
  const mvBot = iso(0, vMid, zBot + 1.5);
  ctx.beginPath();
  ctx.moveTo(ri(mvTop.x), ri(mvTop.y));
  ctx.lineTo(ri(mvBot.x), ri(mvBot.y));
  ctx.stroke();

  const hBars = [zBot + 13, zBot + 26];
  for (const hz of hBars) {
    const hl = iso(0, vStart + 0.12, hz);
    const hr = iso(0, vEnd - 0.12, hz);
    ctx.beginPath();
    ctx.moveTo(ri(hl.x), ri(hl.y));
    ctx.lineTo(ri(hr.x), ri(hr.y));
    ctx.stroke();
  }

  // Slight warm glass sheen along lower pane
  ctx.globalAlpha = 0.14;
  poly(
    ctx,
    [
      iso(0, vStart + 0.15, zBot + 2),
      iso(0, vEnd - 0.15, zBot + 2),
      iso(0, vEnd - 0.15, zBot + 15),
      iso(0, vStart + 0.15, zBot + 15),
    ],
    '#ffcb78',
  );
  ctx.restore();

  // Protruding warm sunlit window sill
  drawIsoBox(ctx, -0.05, vStart - 0.14, 0.28, vEnd + 0.14, zBot - 1.8, zBot + 0.2, '#b6855d', '#6e4934', '#8e6243');
}

function drawWalls(ctx, seconds) {
  const b00 = iso(0, 0, 0);
  const t00 = iso(0, 0, WALL_H);
  const b01 = iso(0, ROOM_V, 0);
  const t01 = iso(0, ROOM_V, WALL_H);
  const b10 = iso(ROOM_U, 0, 0);
  const t10 = iso(ROOM_U, 0, WALL_H);

  // Back-left wall (u = 0) — catches warm golden dusk light
  const lwGrad = ctx.createLinearGradient(t01.x, t01.y, b00.x, b00.y);
  lwGrad.addColorStop(0, '#c69d73');
  lwGrad.addColorStop(0.55, '#b68a62');
  lwGrad.addColorStop(1, '#986e4d');
  poly(ctx, [t01, t00, b00, b01], lwGrad);

  // Back-right wall (v = 0) — richer shadowed warm ochre-terracotta plaster
  const rwGrad = ctx.createLinearGradient(t00.x, t00.y, b10.x, b10.y);
  rwGrad.addColorStop(0, '#8d6649');
  rwGrad.addColorStop(0.55, '#9d7453');
  rwGrad.addColorStop(1, '#815b40');
  poly(ctx, [t00, t10, b10, b00], rwGrad);

  // Subtle vertical plaster texture speckles for vintage warmth
  for (let i = 0; i < 42; i++) {
    const tv = hash(i * 4.7) * ROOM_V;
    const tz = 12 + hash(i * 8.3) * (WALL_H - 16);
    const p = iso(0, tv, tz);
    ctx.fillStyle = hash(i * 2.3) > 0.5 ? 'rgba(255,232,198,0.08)' : 'rgba(65,38,24,0.09)';
    ctx.fillRect(ri(p.x), ri(p.y), 2, 1);
  }
  for (let i = 0; i < 48; i++) {
    const tu = hash(i * 6.1 + 99) * ROOM_U;
    const tz = 12 + hash(i * 3.9 + 55) * (WALL_H - 16);
    const p = iso(tu, 0, tz);
    ctx.fillStyle = hash(i * 7.7) > 0.5 ? 'rgba(255,220,180,0.07)' : 'rgba(52,30,18,0.1)';
    ctx.fillRect(ri(p.x), ri(p.y), 2, 1);
  }

  // Wood wainscoting dado rail + lower paneling on both walls
  const dadoH = 11;
  poly(ctx, [iso(0, ROOM_V, 0), iso(0, 0, 0), iso(0, 0, dadoH), iso(0, ROOM_V, dadoH)], '#6a4631');
  poly(ctx, [iso(0, ROOM_V, dadoH), iso(0, 0, dadoH), iso(0, 0, dadoH + 1.4), iso(0, ROOM_V, dadoH + 1.4)], '#8c6144');
  poly(ctx, [iso(0, 0, 0), iso(ROOM_U, 0, 0), iso(ROOM_U, 0, dadoH), iso(0, 0, dadoH)], '#563726');
  poly(ctx, [iso(0, 0, dadoH), iso(ROOM_U, 0, dadoH), iso(ROOM_U, 0, dadoH + 1.4), iso(0, 0, dadoH + 1.4)], '#764f36');

  // Vertical paneling grooves on wainscoting
  ctx.strokeStyle = '#472c1d';
  ctx.lineWidth = 1;
  for (let v = 1; v < ROOM_V; v++) {
    const p0 = iso(0, v, 0.8);
    const p1 = iso(0, v, dadoH - 0.5);
    ctx.beginPath();
    ctx.moveTo(ri(p0.x), ri(p0.y));
    ctx.lineTo(ri(p1.x), ri(p1.y));
    ctx.stroke();
  }
  for (let u = 1; u < ROOM_U; u++) {
    const p0 = iso(u, 0, 0.8);
    const p1 = iso(u, 0, dadoH - 0.5);
    ctx.beginPath();
    ctx.moveTo(ri(p0.x), ri(p0.y));
    ctx.lineTo(ri(p1.x), ri(p1.y));
    ctx.stroke();
  }

  // Crown molding & dark corner seam
  poly(ctx, [iso(0, ROOM_V, WALL_H - 2), iso(0, 0, WALL_H - 2), iso(0, 0, WALL_H), iso(0, ROOM_V, WALL_H)], '#6a4733');
  poly(ctx, [iso(0, 0, WALL_H - 2), iso(ROOM_U, 0, WALL_H - 2), iso(ROOM_U, 0, WALL_H), iso(0, 0, WALL_H)], '#553726');

  // Wall cutaway cap thickness
  poly(ctx, [t01, t00, { x: t00.x, y: t00.y - 3 }, { x: t01.x - 4, y: t01.y - 2 }], '#4a2f20');
  poly(ctx, [t00, t10, { x: t10.x + 4, y: t10.y - 2 }, { x: t00.x, y: t00.y - 3 }], '#3d261a');
  // Outer vertical cutaway strips on far left and far right edges
  poly(ctx, [{ x: t01.x - 4, y: t01.y - 2 }, t01, b01, { x: b01.x - 4, y: b01.y + 1 }], '#3d2519');
  poly(ctx, [t10, { x: t10.x + 4, y: t10.y - 2 }, { x: b10.x + 4, y: b10.y + 1 }, b10], '#301d13');

  // Subtle corner shadow line where left & right walls meet
  ctx.strokeStyle = '#472c1e';
  ctx.beginPath();
  ctx.moveTo(ri(t00.x), ri(t00.y));
  ctx.lineTo(ri(b00.x), ri(b00.y));
  ctx.stroke();

  // Two tall floor-to-ceiling arched dusk windows on back-left wall!
  drawArchedWindow(ctx, 1.3, 4.7, 5, 46, seconds, 0);
  drawArchedWindow(ctx, 5.4, 8.8, 5, 46, seconds, 1);

  // Subtle warm light bounce on left wall plaster between/around arches
  const bounce1 = iso(0, 3.0, 26);
  drawGlow(ctx, bounce1.x, bounce1.y, 44, '#ffbe6c', 0.14);
  const bounce2 = iso(0, 7.1, 26);
  drawGlow(ctx, bounce2.x, bounce2.y, 42, '#ffbe6c', 0.13);
}

function drawWallArtAndBookshelf(ctx, seconds) {
  // Tall mid-century walnut bookshelf on back-right wall (u: 0.9 .. 3.9, v: 0 .. 0.72)
  const bu0 = 0.95;
  const bu1 = 3.85;
  const bv1 = 0.72;
  const bz1 = 41;

  // Bookshelf cast shadow
  poly(ctx, [iso(bu0, 0, 0), iso(bu1 + 0.3, 0, 0), iso(bu1 + 0.3, bv1 + 0.25, 0), iso(bu0, bv1 + 0.25, 0)], 'rgba(30,16,10,0.3)');
  // Carcass
  drawIsoBox(ctx, bu0, 0.02, bu1, bv1, 0, bz1, '#7c5237', '#4a2f1f', '#3c2518');

  // Recessed interior shelf cavity (darker warm walnut)
  poly(
    ctx,
    [iso(bu0 + 0.18, bv1 + 0.01, 2), iso(bu1 - 0.18, bv1 + 0.01, 2), iso(bu1 - 0.18, bv1 + 0.01, bz1 - 2.2), iso(bu0 + 0.18, bv1 + 0.01, bz1 - 2.2)],
    '#2a1a12',
  );

  const bookPalette = ['#c95f49', '#567d73', '#d9a44c', '#e5d4b6', '#7b5b7a', '#b86f49', '#4f6b82', '#9e4742'];
  const shelves = [3, 12, 21, 30];
  shelves.forEach((sz, si) => {
    // Shelf lip
    poly(
      ctx,
      [iso(bu0 + 0.14, bv1 + 0.02, sz - 1.1), iso(bu1 - 0.14, bv1 + 0.02, sz - 1.1), iso(bu1 - 0.14, bv1 + 0.02, sz), iso(bu0 + 0.14, bv1 + 0.02, sz)],
      '#6d4831',
    );
    // Colorful vertical & leaning books
    let curU = bu0 + 0.28;
    let bIdx = 0;
    while (curU < bu1 - 0.42) {
      const gap = hash(si * 31 + bIdx * 13) > 0.84;
      if (gap) {
        // Tiny decorative object (pot or brass globe)
        const obj = iso(curU + 0.14, bv1 + 0.02, sz);
        if (si === 2) {
          px(ctx, obj.x - 1, obj.y - 4, 4, 4, '#c26d48');
          px(ctx, obj.x - 2, obj.y - 6, 5, 2, '#5e8756');
        } else {
          px(ctx, obj.x - 1, obj.y - 4, 3, 4, '#d8aa58');
        }
        curU += 0.36;
      } else {
        const bw = 0.17 + hash(si * 17 + bIdx * 7) * 0.09;
        const bh = 5.2 + hash(si * 11 + bIdx * 19) * 2.5;
        const bc = bookPalette[Math.floor(hash(si * 23 + bIdx * 5) * bookPalette.length)];
        const bp0 = iso(curU, bv1 + 0.02, sz);
        const bp1 = iso(curU + bw, bv1 + 0.02, sz);
        const bp2 = iso(curU + bw, bv1 + 0.02, sz + bh);
        const bp3 = iso(curU, bv1 + 0.02, sz + bh);
        poly(ctx, [bp0, bp1, bp2, bp3], bc);
        // Tiny pale spine band
        if (hash(si * 7 + bIdx * 29) > 0.4) {
          const sp0 = iso(curU + 0.02, bv1 + 0.02, sz + bh - 1.5);
          const sp1 = iso(curU + bw - 0.02, bv1 + 0.02, sz + bh - 1.5);
          ctx.strokeStyle = 'rgba(255,244,220,0.45)';
          ctx.beginPath();
          ctx.moveTo(ri(sp0.x), ri(sp0.y));
          ctx.lineTo(ri(sp1.x), ri(sp1.y));
          ctx.stroke();
        }
        curU += bw + 0.04;
      }
      bIdx++;
    }
  });

  // Trailing little plant & brass ceramic on top of the bookshelf
  const topPlant = iso(bu0 + 0.7, 0.38, bz1);
  px(ctx, topPlant.x - 3, topPlant.y - 4, 6, 4, '#c0714d');
  px(ctx, topPlant.x - 4, topPlant.y - 7, 8, 3, '#527e4e');
  px(ctx, topPlant.x - 2, topPlant.y - 9, 4, 2, '#6c9c61');
  // Trailing vine pixels
  px(ctx, topPlant.x - 5, topPlant.y - 3, 2, 4, '#4e7a4a');
  px(ctx, topPlant.x - 6, topPlant.y + 1, 2, 4, '#65935a');
  px(ctx, topPlant.x - 5, topPlant.y + 5, 1, 3, '#4e7a4a');

  // Brass vase on top-right of bookshelf
  const topVase = iso(bu1 - 0.7, 0.38, bz1);
  px(ctx, topVase.x - 2, topVase.y - 6, 4, 6, '#d6a452');
  px(ctx, topVase.x - 1, topVase.y - 9, 2, 3, '#b8883e');

  // Helper for framed mid-century art prints on back-right wall (v = 0.02)
  const drawFrame = (u0, u1, z0, z1, frameC, matC, paintFn) => {
    poly(ctx, [iso(u0 - 0.08, 0.03, z0 - 0.8), iso(u1 + 0.08, 0.03, z0 - 0.8), iso(u1 + 0.08, 0.03, z1 + 0.8), iso(u0 - 0.08, 0.03, z1 + 0.8)], 'rgba(30,15,10,0.32)');
    poly(ctx, [iso(u0, 0.04, z0), iso(u1, 0.04, z0), iso(u1, 0.04, z1), iso(u0, 0.04, z1)], frameC);
    poly(ctx, [iso(u0 + 0.14, 0.05, z0 + 1.4), iso(u1 - 0.14, 0.05, z0 + 1.4), iso(u1 - 0.14, 0.05, z1 - 1.4), iso(u0 + 0.14, 0.05, z1 - 1.4)], matC);
    paintFn(u0 + 0.14, u1 - 0.14, z0 + 1.4, z1 - 1.4);
  };

  // Frame 1: Warm mid-century sunset hill & sun abstract
  drawFrame(4.7, 6.7, 23, 41, '#4a2f1f', '#ead8b8', (u0, u1, z0, z1) => {
    const sun = iso((u0 + u1) * 0.52, 0.06, z0 + 8.5);
    drawSoftEllipse(ctx, sun.x, sun.y, 4.2, 4.2, '#d96b43', 0.95);
    poly(ctx, [iso(u0, 0.06, z0), iso(u1, 0.06, z0), iso(u1, 0.06, z0 + 5.2), iso(u0, 0.06, z0 + 3.2)], '#3f5b55');
    poly(ctx, [iso(u0, 0.06, z0), iso(u1, 0.06, z0), iso(u1, 0.06, z0 + 2.4), iso(u0, 0.06, z0 + 4.4)], '#8c4b37');
  });

  // Frame 2: Bauhaus geometric warm ochre & teal print
  drawFrame(7.3, 8.85, 25, 39, '#c9964e', '#f0e2c6', (u0, u1, z0, z1) => {
    poly(ctx, [iso(u0 + 0.15, 0.06, z0 + 1), iso(u0 + 0.72, 0.06, z0 + 1), iso(u0 + 0.72, 0.06, z1 - 1.2), iso(u0 + 0.15, 0.06, z1 - 1.2)], '#c75a42');
    const c = iso(u1 - 0.34, 0.06, (z0 + z1) * 0.58);
    drawSoftEllipse(ctx, c.x, c.y, 3.2, 3.2, '#496e68', 0.96);
    const d = iso(u1 - 0.35, 0.06, z0 + 2.5);
    drawSoftEllipse(ctx, d.x, d.y, 2.1, 2.1, '#dca349', 0.95);
  });

  // Frame 3: Botanical cream/sage leaf print
  drawFrame(9.45, 11.0, 22, 38, '#533524', '#ebe0c8', (u0, u1, z0, z1) => {
    const stem0 = iso((u0 + u1) * 0.5, 0.06, z0 + 1);
    const stem1 = iso((u0 + u1) * 0.52, 0.06, z1 - 2.2);
    ctx.strokeStyle = '#3b5c43';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ri(stem0.x), ri(stem0.y));
    ctx.lineTo(ri(stem1.x), ri(stem1.y));
    ctx.stroke();
    drawSoftEllipse(ctx, stem1.x - 2, stem1.y + 3, 2.6, 1.4, '#4e7856', 0.95);
    drawSoftEllipse(ctx, stem1.x + 2, stem1.y + 5, 2.6, 1.4, '#628f66', 0.95);
    drawSoftEllipse(ctx, stem1.x - 1, stem1.y + 7, 2.2, 1.2, '#4e7856', 0.95);
  });

  // Warm brass wall sconces flanking the art gallery wall
  const sconcePulse = 0.85 + 0.15 * Math.sin(seconds * 1.8);
  for (const su of [4.25, 9.15]) {
    const sp = iso(su, 0.06, 33);
    drawGlow(ctx, sp.x, sp.y + 2, 22, '#ffc36e', 0.34 * sconcePulse);
    px(ctx, sp.x - 1, sp.y - 1, 2, 4, '#8f6239');
    px(ctx, sp.x - 2, sp.y - 3, 4, 3, '#ffe19e');
    px(ctx, sp.x - 1, sp.y - 4, 2, 1, '#fff3cf');
  }
}

function drawRugAndFloorDetails(ctx) {
  // Large warm vintage woven rug anchoring the center studio floor
  const ru0 = 3.0;
  const ru1 = 8.4;
  const rv0 = 3.7;
  const rv1 = 8.3;

  // Soft rug thickness shadow
  poly(ctx, [iso(ru0, rv0), iso(ru1, rv0), iso(ru1, rv1), iso(ru0, rv1)], '#5b2824');
  // Main terracotta-crimson weave
  poly(ctx, [iso(ru0 + 0.05, rv0 + 0.05, 0.2), iso(ru1 - 0.05, rv0 + 0.05, 0.2), iso(ru1 - 0.05, rv1 - 0.05, 0.2), iso(ru0 + 0.05, rv1 - 0.05, 0.2)], '#903f36');
  // Ochre inner border
  poly(ctx, [iso(ru0 + 0.38, rv0 + 0.38, 0.2), iso(ru1 - 0.38, rv0 + 0.38, 0.2), iso(ru1 - 0.38, rv1 - 0.38, 0.2), iso(ru0 + 0.38, rv1 - 0.38, 0.2)], '#c7934d');
  // Deep terracotta center field
  poly(ctx, [iso(ru0 + 0.65, rv0 + 0.65, 0.2), iso(ru1 - 0.65, rv0 + 0.65, 0.2), iso(ru1 - 0.65, rv1 - 0.65, 0.2), iso(ru0 + 0.65, rv1 - 0.65, 0.2)], '#7c332d');
  // Cream & sage geometric medallion diamond in center
  const cu = (ru0 + ru1) * 0.5;
  const cv = (rv0 + rv1) * 0.5;
  poly(ctx, [iso(cu, cv - 1.35, 0.2), iso(cu + 1.55, cv, 0.2), iso(cu, cv + 1.35, 0.2), iso(cu - 1.55, cv, 0.2)], '#e5cfb0');
  poly(ctx, [iso(cu, cv - 0.85, 0.2), iso(cu + 0.98, cv, 0.2), iso(cu, cv + 0.85, 0.2), iso(cu - 0.98, cv, 0.2)], '#516c58');
  poly(ctx, [iso(cu, cv - 0.4, 0.2), iso(cu + 0.46, cv, 0.2), iso(cu, cv + 0.4, 0.2), iso(cu - 0.46, cv, 0.2)], '#dca24b');

  // Subtle cream fringe pixels along the two short edges of the rug
  ctx.fillStyle = '#dec9a6';
  for (let v = rv0 + 0.22; v < rv1 - 0.15; v += 0.38) {
    const fl = iso(ru0 - 0.14, v, 0.1);
    const fr = iso(ru1 + 0.08, v, 0.1);
    ctx.fillRect(ri(fl.x), ri(fl.y), 2, 1);
    ctx.fillRect(ri(fr.x), ri(fr.y), 2, 1);
  }

  // Sun-projected golden dusk window light pools on the wood floor & rug
  ctx.save();
  ctx.globalAlpha = 0.16;
  poly(ctx, [iso(0.05, 1.35, 0.3), iso(4.4, 1.35, 0.3), iso(5.1, 4.85, 0.3), iso(0.05, 4.65, 0.3)], '#ffd485');
  poly(ctx, [iso(0.05, 5.45, 0.3), iso(4.2, 5.65, 0.3), iso(4.8, 8.85, 0.3), iso(0.05, 8.75, 0.3)], '#ffd485');
  ctx.restore();
}

function drawFloorPlant(ctx, u, v, scale = 1, variant = 0) {
  const p = iso(u, v, 0);
  drawSoftEllipse(ctx, p.x, p.y + 1, 7 * scale, 3 * scale, '#24130b', 0.34);

  const potW = ri(8 * scale);
  const potH = ri(7 * scale);
  // Terracotta / ceramic pot
  const potColor = variant === 1 ? '#d8c5a3' : variant === 2 ? '#597468' : '#b86443';
  const potShade = mixColor(potColor, '#2e1a12', 0.32);
  const potRim = mixColor(potColor, '#f4dfc2', 0.2);

  px(ctx, p.x - potW * 0.5, p.y - potH, potW, potH, potColor);
  px(ctx, p.x + 1, p.y - potH, potW * 0.5 - 1, potH, potShade);
  px(ctx, p.x - potW * 0.5 - 1, p.y - potH - 1, potW + 2, 2, potRim);
  px(ctx, p.x - potW * 0.5 + 1, p.y - potH - 1, potW - 2, 1, '#3b2618');

  if (variant === 2) {
    // Tall slender snake plant blades
    const blades = [
      [-3, -15, 2, 14, '#436e4b'],
      [-1, -20, 2, 19, '#5e8e5c'],
      [1, -17, 2, 16, '#4d7a4f'],
      [3, -12, 2, 11, '#6f9f63'],
    ];
    for (const [bx, by, bw, bh, bc] of blades) {
      px(ctx, p.x + bx * scale, p.y + by * scale - potH + 2, Math.max(1, bw * scale), bh * scale, bc);
    }
  } else {
    // Lush monstera / fiddle-leaf foliage clusters
    const ly = p.y - potH - 2;
    const stems = [
      [-4, -8],
      [0, -13],
      [4, -7],
      [-2, -4],
      [2, -5],
    ];
    ctx.strokeStyle = '#3c5d39';
    ctx.lineWidth = 1;
    for (const [sx, sy] of stems) {
      ctx.beginPath();
      ctx.moveTo(ri(p.x), ri(ly + 2));
      ctx.lineTo(ri(p.x + sx * scale), ri(ly + sy * scale));
      ctx.stroke();
    }
    const leaves = [
      [-6, -9, 5.2, 3.2, '#3c6840'],
      [5, -8, 5.0, 3.0, '#4c7c48'],
      [0, -14, 5.8, 3.6, '#629456'],
      [-3, -12, 4.4, 2.8, '#53824c'],
      [3, -12, 4.5, 2.8, '#6ea15d'],
      [-4, -4, 4.2, 2.6, '#4b7847'],
      [4, -4, 4.2, 2.6, '#39613b'],
      [0, -7, 4.8, 2.8, '#72a862'],
    ];
    for (const [lx, lyOff, rx, ry, lc] of leaves) {
      drawSoftEllipse(ctx, p.x + lx * scale, ly + lyOff * scale, rx * scale, ry * scale, lc, 1);
    }
  }
}

function drawCredenza(ctx) {
  // Cozy mid-century record player console near back-right corner (u: 10.6..11.6, v: 0.7..2.7)
  const u0 = 10.6;
  const u1 = 11.65;
  const v0 = 0.65;
  const v1 = 2.45;
  poly(ctx, [iso(u0 - 0.15, v0, 0), iso(u1 + 0.1, v0, 0), iso(u1 + 0.1, v1 + 0.2, 0), iso(u0 - 0.15, v1 + 0.2, 0)], 'rgba(28,14,9,0.34)');
  // Tapered legs
  for (const [lu, lv] of [[u0 + 0.15, v0 + 0.15], [u1 - 0.15, v0 + 0.15], [u0 + 0.15, v1 - 0.15], [u1 - 0.15, v1 - 0.15]]) {
    const lp = iso(lu, lv, 0);
    px(ctx, lp.x, lp.y - 4, 1, 4, '#3d2517');
  }
  drawIsoBox(ctx, u0, v0, u1, v1, 3.5, 11, '#8c5d3c', '#5b3925', '#422819');
  // Cabinet seam & tiny brass knobs
  const m1 = iso(u0, (v0 + v1) * 0.5, 7.2);
  px(ctx, m1.x - 1, m1.y, 1, 2, '#d8aa58');
  // Vintage turntable on top
  drawIsoBox(ctx, u0 + 0.2, v0 + 0.35, u1 - 0.2, v0 + 1.35, 11, 13, '#4c3224', '#311f16', '#24160f');
  const platter = iso((u0 + u1) * 0.5, v0 + 0.85, 13.1);
  drawSoftEllipse(ctx, platter.x, platter.y, 4.5, 2.2, '#222126', 1);
  drawSoftEllipse(ctx, platter.x, platter.y, 1.3, 0.7, '#d97a4a', 1);
}

function drawCoffeeTable(ctx) {
  // Low walnut coffee table sitting cleanly in center-open aisle (u: 4.9..6.4, v: 4.6..5.7)
  const u0 = 4.95;
  const u1 = 6.35;
  const v0 = 4.55;
  const v1 = 5.65;
  poly(ctx, [iso(u0 - 0.1, v0 + 0.1, 0), iso(u1 + 0.15, v0 + 0.1, 0), iso(u1 + 0.15, v1 + 0.25, 0), iso(u0 - 0.1, v1 + 0.25, 0)], 'rgba(28,12,8,0.28)');
  for (const [lu, lv] of [[u0 + 0.18, v0 + 0.18], [u1 - 0.18, v0 + 0.18], [u0 + 0.18, v1 - 0.18], [u1 - 0.18, v1 - 0.18]]) {
    const lp = iso(lu, lv, 0);
    px(ctx, lp.x, lp.y - 4, 1, 4, '#3e2618');
  }
  drawIsoBox(ctx, u0, v0, u1, v1, 3.8, 5.4, '#9a6844', '#634029', '#4b2f1d');
  // Stack of warm art books
  drawIsoBox(ctx, u0 + 0.25, v0 + 0.25, u0 + 0.85, v0 + 0.8, 5.4, 6.4, '#d9c5a0', '#8f4739', '#6e342a');
  drawIsoBox(ctx, u0 + 0.3, v0 + 0.28, u0 + 0.78, v0 + 0.72, 6.4, 7.2, '#6c8d7a', '#4d6a5a', '#3c5447');
  // Tiny ceramic cup
  const cup = iso(u1 - 0.32, v1 - 0.32, 5.4);
  px(ctx, cup.x - 1, cup.y - 3, 3, 3, '#eadbc1');
  px(ctx, cup.x - 1, cup.y - 3, 3, 1, '#583724');
}

function drawChibiCharacter(ctx, x, y, archetype, accent, active, seconds, idx) {
  // x, y = seat anchor (pelvis/torso base behind desk)
  const bob = active
    ? Math.sin(seconds * 3.1 + idx * 1.4) * 0.9
    : Math.sin(seconds * 1.5 + idx * 1.7) * 0.45;
  const by = ri(y + bob);
  const bx = ri(x);

  // Natural staggered blinking (~every 3.4-4.8s, closed for ~0.16s)
  const blinkCycle = (seconds + idx * 1.37) % (3.6 + (idx % 3) * 0.55);
  const isBlinking = seconds > 0 && blinkCycle < 0.16;

  // Skin tones & distinct hair/outfit palettes per colleague
  const profiles = [
    // 0: Soft bob hair, round glasses, warm cream sweater + accent scarf
    { skin: '#f6d1b6', skinShade: '#dfa888', hair: '#4a3028', hairHi: '#745044', body: '#e8d7be', bodyShade: '#c8b093', blush: '#ea8f82' },
    // 1: Fluffy short layered hair w/ ahoge, tweed vest over cream shirt + accent tie
    { skin: '#f1c6a8', skinShade: '#d59d7a', hair: '#2c3340', hairHi: '#515e73', body: '#5a4d42', bodyShade: '#3e342c', blush: '#e0897c' },
    // 2: High fluffy ponytail w/ accent ribbon, cozy cardigan + striped tee
    { skin: '#f8d5bd', skinShade: '#e1ab8b', hair: '#a05737', hairHi: '#d48256', body: '#557063', bodyShade: '#3d5248', blush: '#ee9488' },
    // 3: Long flowing hair w/ cute headphones, clean studio hoodie/smock
    { skin: '#f5ccb0', skinShade: '#d9a180', hair: '#3b2b48', hairHi: '#6b517f', body: '#d8b795', bodyShade: '#b5916e', blush: '#ea8f82' },
  ];
  const p = profiles[archetype % 4];
  const accShade = mixColor(accent, '#2b1a14', 0.28);

  // Subtle shoulder sway / hand movement when active
  const typing = active ? Math.sin(seconds * 10.5 + idx * 2.1) * 0.8 : 0;

  // ---- Torso / Outfit ----
  px(ctx, bx - 5, by - 9, 10, 9, p.body);
  px(ctx, bx + 1, by - 9, 4, 9, p.bodyShade);
  // Cute round sleeves reaching forward to desk
  px(ctx, bx - 6, by - 7 + ri(typing * 0.5), 2, 5, p.body);
  px(ctx, bx + 4, by - 7 - ri(typing * 0.5), 2, 5, p.bodyShade);
  // Tiny hands
  px(ctx, bx - 6, by - 2 + ri(typing * 0.5), 2, 2, p.skin);
  px(ctx, bx + 4, by - 2 - ri(typing * 0.5), 2, 2, p.skin);

  // Signature outfit accents colored with member.color
  if (archetype === 0) {
    // Cozy wrapped scarf
    px(ctx, bx - 4, by - 9, 8, 3, accent);
    px(ctx, bx + 1, by - 7, 2, 4, accShade);
  } else if (archetype === 1) {
    // Crisp collar + accent tie
    px(ctx, bx - 2, by - 9, 4, 2, '#f0e2c8');
    px(ctx, bx - 1, by - 8, 2, 5, accent);
  } else if (archetype === 2) {
    // Striped tee under open cardigan
    px(ctx, bx - 2, by - 9, 4, 7, '#f0e0c4');
    px(ctx, bx - 2, by - 7, 4, 1, accent);
    px(ctx, bx - 2, by - 4, 4, 1, accent);
  } else {
    // Studio hoodie trim + accent drawstring
    px(ctx, bx - 3, by - 9, 6, 2, accent);
    px(ctx, bx - 2, by - 7, 1, 3, accShade);
    px(ctx, bx + 1, by - 7, 1, 3, accShade);
  }

  // ---- Head (Cute big Q-version chibi proportion!) ----
  const hy = by - 20;

  // Back hair layers for silhouettes
  if (archetype === 0) {
    // Wavy bob sides
    px(ctx, bx - 8, hy + 2, 16, 10, p.hair);
    px(ctx, bx - 7, hy + 11, 4, 2, p.hair);
    px(ctx, bx + 3, hy + 11, 4, 2, p.hair);
  } else if (archetype === 2) {
    // Bouncy side-high ponytail + accent ribbon
    px(ctx, bx + 5, hy - 1, 5, 7, p.hair);
    px(ctx, bx + 6, hy + 5, 4, 4, p.hair);
    px(ctx, bx + 4, hy - 1, 3, 2, accent);
    px(ctx, bx + 5, hy + 1, 2, 1, accShade);
  } else if (archetype === 3) {
    // Long flowing back hair
    px(ctx, bx - 8, hy + 1, 16, 14, p.hair);
    px(ctx, bx - 7, hy + 14, 14, 2, p.hair);
  }

  // Face oval (soft pixel-rounded chibi cheeks)
  px(ctx, bx - 6, hy + 1, 12, 9, p.skin);
  px(ctx, bx - 5, hy + 10, 10, 1, p.skinShade);
  px(ctx, bx - 7, hy + 3, 1, 5, p.skin);
  px(ctx, bx + 6, hy + 3, 1, 5, p.skinShade);

  // Rosy chibi cheeks
  px(ctx, bx - 5, hy + 7, 2, 1, p.blush);
  px(ctx, bx + 3, hy + 7, 2, 1, p.blush);

  // Expressive anime eyes (with real blink!)
  if (isBlinking) {
    px(ctx, bx - 4, hy + 6, 2, 1, '#2d1c17');
    px(ctx, bx + 2, hy + 6, 2, 1, '#2d1c17');
  } else {
    // Left eye
    px(ctx, bx - 4, hy + 4, 2, 3, '#261816');
    px(ctx, bx - 4, hy + 4, 1, 1, '#fff6e8'); // sparkle
    // Right eye
    px(ctx, bx + 2, hy + 4, 2, 3, '#261816');
    px(ctx, bx + 2, hy + 4, 1, 1, '#fff6e8'); // sparkle
  }

  // Round glasses for Colleague 0
  if (archetype === 0) {
    ctx.fillStyle = 'rgba(255,235,195,0.22)';
    ctx.fillRect(bx - 5, hy + 4, 4, 3);
    ctx.fillRect(bx + 1, hy + 4, 4, 3);
    px(ctx, bx - 1, hy + 5, 2, 1, '#583b28');
  }

  // Top hair dome & bangs
  px(ctx, bx - 7, hy - 1, 14, 5, p.hair);
  px(ctx, bx - 6, hy - 2, 12, 2, p.hair);
  // Warm dusk hair highlight strip
  px(ctx, bx - 4, hy - 1, 5, 1, p.hairHi);
  px(ctx, bx + 2, hy - 1, 2, 1, p.hairHi);

  // Distinct fringe / bang shapes + cute head accessories
  if (archetype === 0) {
    px(ctx, bx - 6, hy + 2, 3, 2, p.hair);
    px(ctx, bx - 1, hy + 2, 2, 2, p.hair);
    px(ctx, bx + 4, hy + 2, 3, 2, p.hair);
    // Tiny warm gold hairpin clip
    px(ctx, bx - 5, hy + 1, 2, 1, accent);
  } else if (archetype === 1) {
    // Spiky layered bangs + cute ahoge tuft!
    px(ctx, bx - 7, hy + 1, 2, 4, p.hair);
    px(ctx, bx + 5, hy + 1, 2, 4, p.hair);
    px(ctx, bx - 3, hy + 2, 2, 2, p.hair);
    px(ctx, bx + 1, hy + 2, 2, 2, p.hair);
    px(ctx, bx - 1, hy - 4, 2, 2, p.hair);
    px(ctx, bx + 1, hy - 5, 2, 2, p.hairHi);
  } else if (archetype === 2) {
    px(ctx, bx - 6, hy + 2, 2, 3, p.hair);
    px(ctx, bx - 2, hy + 2, 3, 2, p.hair);
    px(ctx, bx + 3, hy + 2, 3, 3, p.hair);
  } else {
    // Soft full bangs + cozy studio headphones in accent color!
    px(ctx, bx - 6, hy + 2, 12, 1, p.hair);
    px(ctx, bx - 7, hy + 2, 2, 3, p.hair);
    px(ctx, bx + 5, hy + 2, 2, 3, p.hair);
    // Headphone band
    px(ctx, bx - 6, hy - 3, 12, 1, '#3b2e3c');
    // Ear cups
    px(ctx, bx - 8, hy + 2, 2, 4, accent);
    px(ctx, bx + 6, hy + 2, 2, 4, accent);
    px(ctx, bx - 8, hy + 3, 1, 2, accShade);
    px(ctx, bx + 7, hy + 3, 1, 2, accShade);
  }

  // Return normalized head-top point for button overlay
  return {
    headX: bx,
    headY: hy - 5,
  };
}

function drawWorkstation(ctx, seat, member, isSelected, seconds, idx) {
  const accent = normalizeAccent(member?.color, idx);
  const active = Boolean(member?.active);
  const u = seat.u;
  const v = seat.v;

  // Center anchor for the desk/chair pair
  const center = iso(u, v, 0);

  // Subtle warm selection halo on floor when this colleague is selected (no wireframe!)
  if (isSelected && member) {
    const pulse = 0.8 + 0.2 * Math.sin(seconds * 2.8);
    drawSoftEllipse(ctx, center.x, center.y + 3, 26, 11, '#ffd07d', 0.24 * pulse);
    drawSoftEllipse(ctx, center.x, center.y + 3, 19, 7.5, accent, 0.26 * pulse);
  }

  // Soft floor contact shadow under desk + chair
  drawSoftEllipse(ctx, center.x + 1, center.y + 5, 22, 8.5, '#1d100a', 0.36);

  // Chair back behind character (mid-century rounded wood + accent cushion)
  const chairX = center.x;
  const chairY = center.y - 2;
  px(ctx, chairX - 6, chairY - 12, 12, 9, '#5e3b28');
  px(ctx, chairX - 5, chairY - 11, 10, 7, mixColor(accent, '#6e4934', 0.35));
  px(ctx, chairX - 5, chairY - 4, 2, 6, '#3a2216');
  px(ctx, chairX + 3, chairY - 4, 2, 6, '#3a2216');

  // Character sits behind desk facing forward toward viewer!
  let headMarker = null;
  if (member) {
    headMarker = drawChibiCharacter(ctx, chairX, chairY + 1, seat.archetype, accent, active, seconds, idx);
  }

  // ---- Desk in front of character ----
  const du0 = u - 1.05;
  const du1 = u + 1.05;
  const dv0 = v + 0.15;
  const dv1 = v + 1.15;
  const deskZ = 9.5;

  // Desk wooden legs
  for (const [lu, lv] of [[du0 + 0.12, dv0 + 0.12], [du1 - 0.12, dv0 + 0.12], [du0 + 0.12, dv1 - 0.12], [du1 - 0.12, dv1 - 0.12]]) {
    const lp = iso(lu, lv, 0);
    px(ctx, lp.x, lp.y - deskZ + 1, 2, deskZ - 1, '#44291b');
  }
  // Modesty front wood panel on desk for rich furniture silhouette
  const deskTop = '#9e6b44';
  const deskLeft = '#6c452c';
  const deskRight = '#533420';
  drawIsoBox(ctx, du0, dv0, du1, dv1, deskZ - 2.2, deskZ, deskTop, deskLeft, deskRight);

  // Subtle brass drawer pull on desk front
  const pull = iso(u + 0.4, dv1 + 0.02, deskZ - 1.2);
  px(ctx, pull.x - 1, pull.y, 3, 1, '#d8aa58');

  // ---- Desk Props ----
  const screenGlowPulse = active ? 0.8 + 0.2 * Math.sin(seconds * 5.2 + idx * 1.9) : 0.22;

  // Monitor / laptop / sketchbook sitting slightly to the side so character's face stays unobstructed!
  const monU = seat.deskDir === 'u' ? u + 0.48 : u - 0.48;
  const monPos = iso(monU, dv0 + 0.48, deskZ);
  // Stand
  px(ctx, monPos.x - 1, monPos.y - 2, 3, 2, '#3a2c2b');
  // Frame
  px(ctx, monPos.x - 5, monPos.y - 9, 10, 7, '#2d2324');
  // Screen face (warm cream/amber paper glow when active, muted slate-amber when idle)
  const screenColor = active
    ? (idx % 2 === 0 ? '#ffe6a8' : '#b7dfd6')
    : '#53474a';
  px(ctx, monPos.x - 4, monPos.y - 8, 8, 5, screenColor);
  if (active) {
    // Tiny abstract code/sketch bars (NO text!)
    px(ctx, monPos.x - 3, monPos.y - 7, 5, 1, 'rgba(65,45,35,0.45)');
    px(ctx, monPos.x - 3, monPos.y - 5, 3, 1, 'rgba(65,45,35,0.35)');
  }

  // Open notebook / sketchbook directly in front of character
  const padPos = iso(u, dv0 + 0.56, deskZ);
  poly(
    ctx,
    [
      { x: padPos.x - 5, y: padPos.y - 1 },
      { x: padPos.x + 2, y: padPos.y - 3 },
      { x: padPos.x + 6, y: padPos.y },
      { x: padPos.x - 1, y: padPos.y + 2 },
    ],
    '#f0e2c6',
  );
  px(ctx, padPos.x - 1, padPos.y - 1, 3, 1, accent);

  // Cute coffee mug in member accent color + gentle rising steam
  const mugU = seat.deskDir === 'u' ? u - 0.72 : u + 0.72;
  const mugPos = iso(mugU, dv0 + 0.62, deskZ);
  px(ctx, mugPos.x - 1, mugPos.y - 3, 3, 3, accent);
  px(ctx, mugPos.x - 1, mugPos.y - 3, 3, 1, '#f4e6cc');
  if (member) {
    const steamShift = seconds * 3.5 + idx * 1.3;
    const s1y = mugPos.y - 5 - (steamShift % 5);
    const s2y = mugPos.y - 5 - ((steamShift + 2.5) % 5);
    ctx.fillStyle = 'rgba(255, 244, 224, 0.36)';
    ctx.fillRect(ri(mugPos.x + Math.sin(steamShift) * 1.2), ri(s1y), 1, 2);
    ctx.fillRect(ri(mugPos.x + Math.cos(steamShift) * 1.2), ri(s2y), 1, 1);
  }

  // Signature mid-century brass dome desk lamp (bright warm pool when active!)
  const lampU = seat.deskDir === 'u' ? u - 0.85 : u + 0.85;
  const lampPos = iso(lampU, dv0 + 0.25, deskZ);
  // Base & curved brass stem
  px(ctx, lampPos.x - 2, lampPos.y - 1, 4, 2, '#69482c');
  px(ctx, lampPos.x, lampPos.y - 9, 1, 8, '#c8994d');
  // Dome shade
  px(ctx, lampPos.x - 3, lampPos.y - 12, 6, 3, active ? '#e5b864' : '#9c7742');
  px(ctx, lampPos.x - 2, lampPos.y - 13, 4, 1, '#f2d38a');
  // Glowing bulb rim
  px(ctx, lampPos.x - 2, lampPos.y - 9, 4, 1, active ? '#fff4c8' : '#bfa16c');

  // Collect deferred light bloom so warm light sits softly over desk/character!
  const lights = [];
  lights.push({
    x: lampPos.x,
    y: lampPos.y - 8,
    r: active ? 28 : 14,
    color: '#ffca72',
    alpha: active ? 0.38 * screenGlowPulse : 0.14,
  });
  if (active) {
    lights.push({
      x: monPos.x,
      y: monPos.y - 5,
      r: 18,
      color: idx % 2 === 0 ? '#ffd285' : '#9be0d4',
      alpha: 0.24 * screenGlowPulse,
    });
  }

  return {
    marker: headMarker && member
      ? {
          id: member.id,
          x: clamp01(headMarker.headX / W),
          y: clamp01(headMarker.headY / H),
        }
      : null,
    lights,
  };
}

function drawSunbeamsAndDust(ctx, seconds) {
  // Diagonal volumetric golden-hour dusk rays slanting from both arched windows
  ctx.save();
  ctx.globalCompositeOperation = 'screen';

  const drawBeam = (vA, vB, reachU, alpha) => {
    const tA = iso(0.05, vA, 42);
    const tB = iso(0.05, vB, 42);
    const bA = iso(reachU, vA + 0.65, 0);
    const bB = iso(reachU + 0.4, vB + 0.85, 0);

    const g = ctx.createLinearGradient(tA.x, tA.y, bB.x, bB.y);
    g.addColorStop(0, `rgba(255, 212, 132, ${alpha})`);
    g.addColorStop(0.55, `rgba(246, 174, 96, ${alpha * 0.42})`);
    g.addColorStop(1, 'rgba(246, 174, 96, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(ri(tA.x), ri(tA.y));
    ctx.lineTo(ri(tB.x), ri(tB.y));
    ctx.lineTo(ri(bB.x), ri(bB.y));
    ctx.lineTo(ri(bA.x), ri(bA.y));
    ctx.closePath();
    ctx.fill();
  };

  const breath = 0.92 + 0.08 * Math.sin(seconds * 0.7);
  drawBeam(1.5, 4.5, 5.2, 0.22 * breath);
  drawBeam(5.6, 8.6, 4.8, 0.19 * breath);

  // Floating golden dust motes drifting softly in the dusk light
  for (let i = 0; i < 18; i++) {
    const baseU = 0.6 + hash(i * 11.3) * 4.8;
    const baseV = 1.6 + hash(i * 19.7) * 7.2;
    const baseZ = 4 + hash(i * 7.1) * 34;
    const driftY = ((seconds * (1.2 + hash(i * 3.3) * 1.4)) % 12) - 6;
    const driftX = Math.sin(seconds * 0.9 + i * 2.1) * 2.2;
    const mp = iso(baseU, baseV, baseZ);
    const a = 0.28 + 0.25 * Math.sin(seconds * 1.8 + i * 1.7);
    ctx.fillStyle = `rgba(255, 236, 182, ${a})`;
    ctx.fillRect(ri(mp.x + driftX), ri(mp.y - driftY * 0.4), 1, 1);
  }
  ctx.restore();
}

function drawVignette(ctx) {
  const g = ctx.createRadialGradient(W * 0.5, H * 0.48, H * 0.36, W * 0.5, H * 0.5, W * 0.62);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(14,8,18,0.42)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}

/**
 * Draw the warm mid-century isometric pixel-art studio onto `canvas`.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {Array<{id: string, name?: string, color?: string, active?: boolean}>} members
 * @param {string} selected
 * @param {number} seconds
 * @returns {Array<{id: string, x: number, y: number}>}
 */
export function drawRoom(canvas, members = [], selected = '', seconds = 0) {
  if (!canvas || typeof canvas.getContext !== 'function') return [];

  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;

  const ctx = canvas.getContext('2d');
  if (!ctx) return [];
  ctx.imageSmoothingEnabled = false;

  const safeSeconds = Number.isFinite(seconds) ? seconds : 0;
  const list = Array.isArray(members) ? members.slice(0, SEATS.length) : [];

  drawBackdrop(ctx);
  drawSlabAndFloor(ctx);
  drawWalls(ctx, safeSeconds);
  drawWallArtAndBookshelf(ctx, safeSeconds);
  drawRugAndFloorDetails(ctx);

  // Depth-sorted scene objects (higher u+v draws later = closer to viewer)
  const drawables = [
    { depth: 1.9, draw: () => drawFloorPlant(ctx, 0.9, 1.0, 1.15, 0) }, // Back corner monstera
    { depth: 9.1, draw: () => drawFloorPlant(ctx, 0.8, 8.6, 0.92, 2) }, // Left window snake plant
    { depth: 10.6, draw: () => drawCoffeeTable(ctx) },                  // Central cozy coffee table
    { depth: 12.1, draw: () => drawCredenza(ctx) },                     // Right wall record console
    { depth: 12.4, draw: () => drawFloorPlant(ctx, 11.15, 0.95, 0.9, 1) }, // Right corner potted plant
    { depth: 18.2, draw: () => drawFloorPlant(ctx, 10.75, 7.6, 0.85, 0) }, // Foreground right framing plant
  ];

  const markers = [];
  const deferredLights = [];

  SEATS.forEach((seat, idx) => {
    const member = list[idx] || null;
    const isSelected = Boolean(member && selected && member.id === selected);
    drawables.push({
      depth: seat.u + seat.v + 0.55,
      draw: () => {
        const res = drawWorkstation(ctx, seat, member, isSelected, safeSeconds, idx);
        if (res.marker) markers.push(res.marker);
        for (const l of res.lights) deferredLights.push(l);
      },
    });
  });

  drawables.sort((a, b) => a.depth - b.depth);
  for (const item of drawables) item.draw();

  // Soft additive warm pools for active lamps & monitors
  for (const l of deferredLights) {
    drawGlow(ctx, l.x, l.y, l.r, l.color, l.alpha);
  }

  // Atmospheric volumetric dusk rays & floating dust motes
  drawSunbeamsAndDust(ctx, safeSeconds);
  drawVignette(ctx);

  // Return markers in input member order
  const order = new Map(list.map((m, i) => [m.id, i]));
  markers.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
  return markers;
}
