// The concept film's stage. `seek(t)` draws the frame at t seconds from scratch-free, deterministic state: no timers, no randomness.
'use strict';
const D = window.DATA;
const S = document.getElementById('stage');
window.DURATION = 68.5;

// ---------------------------------------------------------------- helpers
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const prog = (t, a, b) => clamp((t - a) / (b - a));
const lerp = (a, b, p) => a + (b - a) * p;
const outCubic = p => 1 - (1 - p) ** 3;
const inOutCubic = p => p < .5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
const outBack = p => {const c = 1.6; return 1 + (c + 1) * (p - 1) ** 3 + c * (p - 1) ** 2;};
const typed = (text, t, start, cps = 14) => Array.from(text).slice(0, Math.max(0, Math.floor((t - start) * cps))).join('');
const typingDone = (text, start, cps = 14) => start + Array.from(text).length / cps;
function el(tag, cls, parent = S, html = '') {const node = document.createElement(tag); if (cls) node.className = cls; if (html) node.innerHTML = html; parent.appendChild(node); return node;}
function show(node, opacity, transform = '') {node.style.opacity = String(opacity); node.style.visibility = opacity <= 0.001 ? 'hidden' : 'visible'; node.style.transform = transform;}
function seeded(seed) {return () => {seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646;};}
const COLORS = {logox: '#7DA1DE', techne: '#E5C07B', kalon: '#B3A0D4', aletheia: '#7FAE99', recruit: '#B48EAD'};

// ---------------------------------------------------------------- background stars
const sky = el('canvas', 'abs'); sky.width = 1920; sky.height = 1080; sky.style.left = '0'; sky.style.top = '0';
const skyCtx = sky.getContext('2d');
const rand = seeded(42);
const stars = Array.from({length: 150}, () => ({x: rand() * 1920, y: rand() * 1080, s: 2 + Math.floor(rand() * 3), v: 4 + rand() * 10, p: rand() * 6.28, c: rand() < .25 ? '#B3A0D4' : rand() < .5 ? '#7DA1DE' : '#C9D7F2'}));
function drawSky(t) {
  skyCtx.clearRect(0, 0, 1920, 1080);
  for (const star of stars) {
    const y = ((star.y - star.v * t) % 1080 + 1080) % 1080;
    skyCtx.globalAlpha = 0.18 + 0.32 * (0.5 + 0.5 * Math.sin(star.p + t * 1.7));
    skyCtx.fillStyle = star.c;
    skyCtx.fillRect(Math.round(star.x), Math.round(y), star.s, star.s);
  }
  skyCtx.globalAlpha = 1;
}

// ---------------------------------------------------------------- critters
function paintFrame(ctx, frame, w, h, scale) {
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  for (let i = 0; i < frame.pixels.length; i++) {
    const color = frame.pixels[i];
    if (!color) continue;
    ctx.fillStyle = color;
    ctx.fillRect((i % w) * scale, Math.floor(i / w) * scale, scale, scale);
  }
}
function spriteFrame(name, pose, age) {
  const sprite = D.sprites[name], recipe = sprite.poses[pose] ?? sprite.poses.idle;
  let tick = Math.max(0, Math.floor(age * 10));
  if (recipe.loop) tick %= recipe.frames.length;
  else if (tick >= recipe.frames.length) {const idle = sprite.poses.idle.frames; return idle[(tick - recipe.frames.length) % idle.length];}
  return recipe.frames[tick];
}
function paintSymbol(ctx, kind, x, y, scale, alpha) {
  const art = D.symbols[kind];
  if (!art) return;
  ctx.globalAlpha = alpha;
  if (art.rows) art.rows.forEach((row, ry) => [...row].forEach((c, rx) => {if (c !== '.') {ctx.fillStyle = art.palette[c]; ctx.fillRect(x + rx * scale, y + ry * scale, scale, scale);}}));
  else {ctx.fillStyle = '#E8E6E0'; ctx.font = `${scale * 6}px Term`; ctx.fillText(art.glyph, x, y + scale * 6);}
  ctx.globalAlpha = 1;
}
/** A critter on stage: `poses` is [[startTime, pose], ...]; `place(t)` gives {x, y (feet), opacity}. */
class Critter {
  constructor(name, parent, scale) {
    const sprite = D.sprites[name];
    this.name = name; this.scale = scale; this.w = sprite.width; this.h = sprite.height;
    this.canvas = el('canvas', 'pixel', parent); this.canvas.style.zIndex = '5';
    this.canvas.width = (this.w + 10) * scale; this.canvas.height = (this.h + 10) * scale;
    this.ctx = this.canvas.getContext('2d');
    this.poses = [[0, 'idle']]; this.place = () => ({x: 0, y: 0, opacity: 0});
  }
  /** `override` = [pose, age] replaces the schedule (inserted segments drive the troupe on their own clock). */
  draw(t, override) {
    const {x, y, opacity} = this.place(t);
    show(this.canvas, opacity);
    if (opacity <= 0) return;
    let current = this.poses[0];
    for (const entry of this.poses) if (entry[0] <= t) current = entry;
    if (override) current = [t - override[1], override[0]];
    const frame = spriteFrame(this.name, current[1], t - current[0]);
    const s = this.scale, pad = 5 * s;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.save(); this.ctx.translate(pad, pad);
    paintFrame(this.ctx, frame, this.w, this.h, s);
    this.ctx.restore();
    if (frame.symbol) {
      const age = (t - current[0]) % 1.2;
      paintSymbol(this.ctx, frame.symbol, pad + (this.w - 2) * s, pad - 2 * s - age * 14, s, 1 - age / 1.2);
    }
    this.canvas.style.left = `${Math.round(x - this.canvas.width / 2)}px`;
    this.canvas.style.top = `${Math.round(y - this.canvas.height + pad)}px`;
  }
}

// ---------------------------------------------------------------- hook (0-5 s)
const hook = el('div', 'abs', S); hook.id = 'hook';
const enterKey = el('div', 'keycap', S, 'Enter ⏎'); enterKey.style.left = '1110px'; enterKey.style.top = '560px';
function drawHook(t) {
  const fade = 1 - prog(t, 3.55, 3.8);
  show(hook, fade);
  const caret = Math.floor(t * 2.2) % 2 === 0 || (t > 1.4 && t < 2.3) ? '<span class="caret"></span>' : '<span class="caret" style="opacity:0"></span>';
  hook.innerHTML = `<span class="prompt">❯</span>${typed('logox', t, 1.4, 6)}${caret}`;
  const press = prog(t, 2.75, 2.95), release = prog(t, 3.15, 3.35);
  show(enterKey, Math.min(press, 1 - prog(t, 3.4, 3.6)), `translateY(${(1 - outBack(press)) * 30 + (press >= 1 && release < 1 ? 5 : 0)}px) scale(${0.9 + 0.1 * outBack(press)})`);
}

// ---------------------------------------------------------------- terminal window
const win = el('div', 'abs', S); win.id = 'win';
win.innerHTML = `<div class="bar"><div class="dots"><i style="background:#DA8A93"></i><i style="background:#e5b567"></i><i style="background:#7ee7c4"></i></div>logox — ~/pelican-ride</div>`;
const body = el('div', '', win); body.id = 'body';
// window coordinates inside #body: the composer ledge (where critters stand) and the bottom chrome
const LEDGE = 640;
const ruleTop = el('div', 'rule', body); ruleTop.style.top = `${LEDGE}px`;
const composer = el('div', 'row', body); composer.style.top = `${LEDGE + 14}px`;
const ruleBottom = el('div', 'rule', body); ruleBottom.style.top = `${LEDGE + 58}px`;
const status = el('div', 'row', body, `<span class="accent">◈ Logox</span> <span class="gutter">│</span> <span class="muted">deepseek-v4-flash</span> <span class="gutter">│</span> <span class="muted">Permission</span> <span style="color:#70b7ff">auto</span> <span class="gutter">│</span> <span class="ok">████</span><span class="gutter">██████████</span> <span class="muted">8%</span>`);
status.style.top = `${LEDGE + 68}px`;
const hint = el('div', 'row muted', body, 'Enter send · Shift+Enter newline · @actor switch · / commands'); hint.style.top = `${LEDGE + 100}px`; hint.style.fontSize = '18px';
let composerOverride = null, clock = 0;
function drawWindow(t) {
  const p = prog(t, 3.6, 4.5), away = prog(t, 51.0, 51.8);
  show(win, Math.min(prog(t, 3.6, 3.85), 1 - away), `scale(${lerp(0.04, 1, outBack(p)) * (1 - 0.08 * outCubic(away))})`);
  const caretOn = Math.floor(clock * 2.2) % 2 === 0;
  const draft = composerOverride ?? (t < 10.8 ? typed(PROMPT, t, 9.3, 9) : t > 48.4 ? typed(INSTALL, t, 48.4, 11) : '');
  composer.innerHTML = `<span class="accent">❯</span> ${draft}<span style="background:#E8E6E0;opacity:${caretOn ? .85 : 0}"> </span>`;
}

// ---------------------------------------------------------------- splash (5-9 s)
const splash = el('div', 'abs', body); splash.id = 'splash';
const LOGO_SCALE = 7, logoSize = D.logo.size * LOGO_SCALE;
const logo = el('canvas', 'pixel', splash); logo.width = logoSize; logo.height = logoSize;
logo.style.left = `${(1520 - logoSize) / 2}px`; logo.style.top = '-30px';
const logoCtx = logo.getContext('2d');
const wordmark = el('div', 'abs', splash, 'LOGOX'); wordmark.id = 'wordmark';
const centre = D.logo.size / 2;
const cells = D.logo.cells.map(([x, y, c]) => ({x, y, c, d: Math.hypot(x + .5 - centre, y + .5 - centre)})).sort((a, b) => a.d - b.d);
const maxD = cells.at(-1).d;
function drawSplash(t) {
  const out = prog(t, 9.0, 9.5);
  show(splash, 1 - out, `translateY(${-30 * outCubic(out)}px)`);
  logoCtx.clearRect(0, 0, logoSize, logoSize);
  const grow = prog(t, 4.7, 5.9);
  for (const cell of cells) {
    const at = cell.d / maxD;
    if (at > grow) break;
    const pop = clamp((grow - at) * 8);
    const s = LOGO_SCALE * (0.4 + 0.6 * pop);
    logoCtx.fillStyle = cell.c;
    logoCtx.fillRect(cell.x * LOGO_SCALE + (LOGO_SCALE - s) / 2, cell.y * LOGO_SCALE + (LOGO_SCALE - s) / 2, s, s);
  }
  const w = prog(t, 5.7, 6.3);
  show(wordmark, w, `translateY(${(1 - outCubic(w)) * 24}px)`);
  wordmark.style.letterSpacing = `${lerp(0.6, 0.32, outCubic(w))}em`;
}

// ---------------------------------------------------------------- the troupe on the composer ledge
const PROMPT = '做个鹈鹕骑车的小网页';
const INSTALL = 'npx @kurios/logox';
const SHIFT = [23.9, 24.6, -200]; // the troupe walks left when the team sidebar opens
const TROUPE = [['logox', 560, 6.7], ['aletheia', 720, 7.05], ['techne', 880, 7.4], ['kalon', 1040, 7.75]];
const critters = Object.fromEntries(TROUPE.map(([name, x, enter]) => {
  const c = new Critter(name, body, 6);
  c.place = t => {
    const fall = prog(t, enter, enter + 0.42);
    return {x: x + SHIFT[2] * inOutCubic(prog(t, SHIFT[0], SHIFT[1])), y: LEDGE - (1 - fall ** 2) * 420 + 2, opacity: t < enter ? 0 : 1};
  };
  c.poses = [[0, 'idle'], [enter + 0.42, 'hop'], [enter + 0.9, 'idle'], [8.5, 'happy'], [9.4, 'idle']];
  return [name, c];
}));
const nap = [[33.8, 'doze'], [40.4, 'stretch'], [41.2, 'idle']];
critters.logox.poses.push([11.1, 'think'], [11.7, 'type'], [13.1, 'plan'], [16.2, 'idle'], [SHIFT[0], 'walking'], [SHIFT[1], 'conduct'], [30.6, 'happy'], [31.6, 'idle'], ...nap,
  [41.3, 'write'], [46.5, 'idle'], [46.9, 'happy'], [48.0, 'idle'], [48.4, 'type'], [50.0, 'salute']);
critters.techne.poses.push([10.0, 'lookAround'], [11.5, 'idle'], [SHIFT[0], 'walking'], [SHIFT[1], 'type'], [27.0, 'read'], [27.6, 'bench'], [28.6, 'letter'], [29.3, 'type'], [30.0, 'happy'], [31.0, 'idle'], ...nap,
  [46.9, 'happy'], [48.0, 'idle'], [50.0, 'happy']);
critters.kalon.poses.push([12.2, 'lookAround'], [13.6, 'idle'], [SHIFT[0], 'walking'], [SHIFT[1], 'easel'], [26.2, 'letter'], [27.0, 'easel'], [28.8, 'read'], [30.2, 'happy'], [31.2, 'idle'], ...nap,
  [46.9, 'happy'], [48.0, 'idle'], [50.0, 'happy']);
critters.aletheia.poses.push([13.4, 'read'], [16.2, 'idle'], [SHIFT[0], 'walking'], [SHIFT[1], 'sit'], ...nap, [46.9, 'happy'], [48.0, 'idle'], [50.0, 'salute']);
// the new member, recruited in the RECRUIT segment
const RECRUIT_AT = 46.5;
critters.recruit = new Critter('recruit', body, 6);
critters.recruit.place = t => {const fall = prog(t, RECRUIT_AT, RECRUIT_AT + 0.45); return {x: 1010, y: LEDGE - (1 - fall ** 2) * 520 + 2, opacity: t < RECRUIT_AT ? 0 : 1};};
critters.recruit.poses = [[0, 'idle'], [RECRUIT_AT + 0.45, 'hop'], [RECRUIT_AT + 0.95, 'happy'], [48.0, 'idle'], [50.0, 'wave']];

// letters flying along the ledge between two critters
const letters = [['kalon', 'techne', 26.3, '#B3A0D4'], ['techne', 'kalon', 28.7, '#E5C07B']].map(([from, to, at, color]) => {
  const node = el('div', 'abs', body, '✉'); node.style.fontSize = '34px'; node.style.zIndex = '6'; node.style.color = color; node.style.textShadow = `0 0 12px ${color}`;
  return {node, from, to, at};
});
function drawLetters(t) {
  for (const {node, from, to, at} of letters) {
    const p = prog(t, at, at + 0.7);
    show(node, p > 0 && p < 1 ? 1 : 0);
    if (p <= 0 || p >= 1) continue;
    const a = critters[from].place(t), b = critters[to].place(t), e = inOutCubic(p);
    node.style.left = `${lerp(a.x, b.x, e) - 16}px`;
    node.style.top = `${LEDGE - 150 - Math.sin(Math.PI * e) * 90}px`;
  }
}

// ---------------------------------------------------------------- timeline rows
const SAY = '两件事可以并行：插画交给 Kalon，页面和动画交给 Techne。';
const rows = [];
/** One timeline row at line `index`, shown from `appear` until `until`; `dim(t)` scales its opacity. */
function row(index, appear, until, render, dim = () => 1) {const node = el('div', 'row', body); node.style.top = `${24 + index * 34}px`; rows.push({node, appear, until, render, dim}); return node;}
const g = '<span class="gutter">│</span>';
const dimA = t => 1 - 0.8 * prog(t, 16.1, 16.6);
row(0, 10.8, 23.6, () => '<span class="user strong" style="color:#D77757">❯ You</span>', dimA);
row(1, 10.8, 23.6, () => `${g} ${PROMPT}`, dimA);
row(3, 11.1, 23.6, t => `<span class="accent strong" style="color:#7DA1DE">◈ Logox</span> <span class="muted">· ${t < 13.1 ? 'Thinking' : 'Planning'}</span>`, dimA);
row(4, 11.1, 23.6, t => `${g} <span class="muted">▸ Thought · ${Math.max(1, Math.floor(Math.min(t, 13.1) - 11.1))}s</span>`, dimA);
row(5, 11.7, 23.6, t => `${g} ${typed(SAY, t, 11.7, 22)}`, dimA);
row(7, 13.15, 23.6, () => `${g} <span style="color:#F0D58C">▮</span> Plan · <span class="strong">"鹈鹕骑车"</span> <span class="muted">· 0 of 2 done</span>`, dimA);
row(8, 13.45, 23.6, () => `${g}   <span class="muted">1</span>  画鹈鹕骑车       <span style="color:#B3A0D4">✧ Kalon</span>`, dimA);
row(9, 13.75, 23.6, () => `${g}   <span class="muted">2</span>  页面与动画       <span style="color:#E5C07B">⊞ Techne</span>`, dimA);
// the collaboration (DIRECT segment)
const step = (t, list) => {let text = list[0][1]; for (const [at, value] of list) if (t >= at) text = value; return text;};
const card = (symbol, name, color, task, line, done) => `${g} <span style="display:inline-block;width:640px;overflow:hidden;vertical-align:top"><span style="color:${color}">${symbol} ${name}</span> · ${task} <span class="muted">· ${line}</span></span>`
  + (done ? '<span class="ok">Done ✓</span>' : '<span class="muted">Running · ■ Stop ▸</span>');
row(0, 24.2, 33.6, t => `<span class="accent strong" style="color:#7DA1DE">◈ Logox</span> <span class="muted">· ${t < 30.6 ? 'Waiting on Kalon, Techne' : 'Accepting'}</span>`);
row(1, 24.35, 33.6, t => `${g} <span style="color:#F0D58C">▮</span> Plan · <span class="strong">"鹈鹕骑车"</span> <span class="${t < 30.6 ? 'muted' : 'ok'}">· ${t < 30.2 ? 0 : t < 30.6 ? 1 : 2} of 2 done</span>`);
row(2, 24.5, 33.6, t => card('✧', 'Kalon', '#B3A0D4', '画鹈鹕骑车', step(t, [[0, '侧视构图，零件各自成组'], [26.2, '把零件 id 告诉 Techne'], [27.0, '继续上色'], [28.8, '看 Techne 加的动画'], [30.2, '汇报']]), t >= 30.2));
row(3, 24.65, 33.6, t => card('⊞', 'Techne', '#E5C07B', '页面与动画', step(t, [[0, '先搭场景：天空、远山、公路'], [27.0, '读 Kalon 的插画'], [27.6, '让轮子和脚蹬转起来'], [28.6, '告诉 Kalon 动起来了'], [30.0, '汇报']]), t >= 30.0));
row(5, 30.6, 33.6, t => `${g} ${typed('两份汇报都到了：插画分好了组，页面里它已经骑起来了。验收。', t, 30.6, 26)}`);

function drawTimeline(t) {
  for (const {node, appear, until, render, dim} of rows) {
    const p = prog(t, appear, appear + 0.25), q = 1 - prog(t, until - 0.35, until);
    show(node, Math.min(p, q) * dim(t), `translateX(${(1 - outCubic(p)) * -16}px)`);
    if (p > 0 && q > 0) node.innerHTML = render(t);
  }
}

// ---------------------------------------------------------------- role cards (ENSEMBLE, 16-24 s)
const ROLES = [
  {name: 'aletheia', symbol: '◎', title: 'Aletheia', role: 'Scout · 侦察', job: '读代码、查资料，摸清事实', creed: '无物证，不下断言。', pose: 'read', x: 150, at: 16.5},
  {name: 'techne', symbol: '⊞', title: 'Techne', role: 'Builder · 匠人', job: '写代码、跑测试，靠执行验证', creed: '行胜于思，真章在执行。', pose: 'bench', x: 560, at: 17.6},
  {name: 'kalon', symbol: '✧', title: 'Kalon', role: 'Aesthete · 美学', job: '界面、文案与设计的品味', creed: '光彩在于精准与克制。', pose: 'easel', x: 970, at: 18.7},
];
for (const r of ROLES) {
  const color = COLORS[r.name];
  r.node = el('div', 'abs', body);
  Object.assign(r.node.style, {left: `${r.x}px`, top: '40px', width: '400px', height: '500px', borderRadius: '18px', background: '#242B3A',
    border: `2px solid ${color}`, boxShadow: `0 20px 50px rgba(0,0,0,.45), 0 0 40px ${color}22`, overflow: 'hidden'});
  el('div', 'abs', r.node).style.cssText = `left:0;right:0;top:0;height:200px;background:linear-gradient(${color}33, ${color}05)`;
  r.critter = new Critter(r.name, r.node, 7);
  r.critter.place = () => ({x: 200, y: 190, opacity: 1});
  r.critter.poses = [[0, 'idle'], [r.at + 0.4, r.pose]];
  r.head = el('div', 'abs', r.node, `<span style="color:${color}">${r.symbol}</span> ${r.title}`);
  r.head.style.cssText = 'left:0;right:0;top:214px;text-align:center;font-size:40px;font-weight:700;color:#fff';
  r.sub = el('div', 'abs', r.node, r.role); r.sub.style.cssText = `left:0;right:0;top:268px;text-align:center;font-size:22px;color:${color};letter-spacing:.08em`;
  r.jobNode = el('div', 'abs', r.node, r.job); r.jobNode.style.cssText = "left:24px;right:24px;top:330px;text-align:center;font-family:'Noto Sans SC',sans-serif;font-size:25px;color:#E8E6E0";
  r.creedNode = el('div', 'abs', r.node); r.creedNode.style.cssText = "left:24px;right:24px;top:400px;text-align:center;font-family:'Noto Serif SC',serif;font-size:25px;color:#C9D7F2;font-style:italic";
}
function drawRoles(t) {
  for (const r of ROLES) {
    const flip = prog(t, r.at, r.at + 0.55), out = prog(t, 23.0 + (r.at - 16.5) * 0.15, 23.5 + (r.at - 16.5) * 0.15);
    show(r.node, Math.min(clamp(flip * 3), 1 - out), `perspective(1200px) rotateY(${(1 - outBack(flip)) * 80}deg) translateY(${-50 * outCubic(out)}px)`);
    if (flip <= 0 || out >= 1) continue;
    r.critter.draw(t);
    r.creedNode.textContent = `“${typed(r.creed, t, r.at + 0.6, 12)}”`;
  }
}

// ---------------------------------------------------------------- team sidebar (DIRECT, 24-33 s)
const side = el('div', '', body); side.id = 'side'; side.style.height = `${LEDGE}px`; side.style.bottom = 'auto';
el('div', 'abs', side, '<span class="strong">Team</span>  <span class="muted">+</span>').style.cssText = 'left:22px;top:14px;font-size:21px';
const sideCount = el('div', 'abs muted', side); sideCount.style.cssText = 'right:22px;top:14px;font-size:21px';
el('div', 'abs', side).style.cssText = 'left:0;right:0;top:56px;border-top:1.5px solid #333B4A';
function node(x, y, html) {const n = el('div', 'node', side, html); n.style.left = `${x}px`; n.style.top = `${y}px`; return n;}
const nLogox = node(140, 80, '<span style="color:#7DA1DE">◈</span> Logox<div class="muted" style="font-size:17px">鹈鹕骑车</div>');
const nKalon = node(24, 250, '<span style="color:#B3A0D4">✧</span> Kalon<div class="muted" style="font-size:17px">画鹈鹕骑车</div>');
const nTechne = node(256, 250, '<span style="color:#E5C07B">⊞</span> Techne<div class="muted" style="font-size:17px">页面与动画</div>');
const edges = el('canvas', 'abs', side); edges.width = 470; edges.height = 420; edges.style.left = '0'; edges.style.top = '0';
const edgeCtx = edges.getContext('2d');
const feed = [
  [26.9, '#B3A0D4', '✧ kalon → @techne', '轮子 #wheel-back / #wheel-front…'],
  [29.3, '#E5C07B', '⊞ techne → @kalon', '按你给的 id 转起来了'],
  [30.0, '#E5C07B', '⊞ techne → @logox · report', '打开 index.html 就能看'],
  [30.2, '#B3A0D4', '✧ kalon → @logox · report', '插画在 pelican.svg'],
].map(([at, color, head, text], i) => {const n = el('div', 'abs', side, `<div style="color:${color}">${head}</div><div class="muted">  ${text}</div>`);
  n.style.cssText = `left:22px;top:${404 + i * 58}px;font-size:18px;line-height:26px;white-space:pre`; return {n, at};});
function drawSide(t) {
  const open = prog(t, 24.0, 24.5), close = prog(t, 33.2, 33.7);
  show(side, open > 0 && close < 1 ? 1 : 0, `translateX(${(1 - outCubic(open) + outCubic(close)) * 480}px)`);
  if (open <= 0 || close >= 1) return;
  sideCount.textContent = `≡ ${t < 30.2 ? 0 : t < 30.6 ? 1 : 2}/2`;
  nKalon.style.borderColor = t >= 30.2 ? '#7ee7c4' : '#B3A0D4'; nTechne.style.borderColor = t >= 30.0 ? '#7ee7c4' : '#E5C07B';
  nLogox.style.borderColor = t >= 30.6 ? '#7ee7c4' : '#7DA1DE';
  const ctx = edgeCtx; ctx.clearRect(0, 0, 470, 420); ctx.lineWidth = 2; ctx.font = '17px Term';
  // assign edges
  const grow = prog(t, 24.6, 25.2);
  ctx.strokeStyle = '#636F83'; ctx.beginPath();
  ctx.moveTo(235, 172); ctx.lineTo(235, 172 + 40 * grow);
  if (grow > 0.5) {const w = (grow - 0.5) * 2; ctx.moveTo(235, 212); ctx.lineTo(235 - 116 * w, 212); ctx.moveTo(235, 212); ctx.lineTo(235 + 116 * w, 212);}
  if (grow >= 1) {ctx.moveTo(119, 212); ctx.lineTo(119, 248); ctx.moveTo(351, 212); ctx.lineTo(351, 248);}
  ctx.stroke();
  if (grow >= 1) {ctx.fillStyle = '#969EB0'; ctx.fillText('assign', 128, 238); ctx.fillText('assign', 360, 238);}
  // the message edge between Kalon and Techne, lit while a letter travels
  const firstMsg = prog(t, 26.3, 27.0), secondMsg = prog(t, 28.7, 29.4);
  if (t >= 26.3) {
    const live = (firstMsg > 0 && firstMsg < 1) || (secondMsg > 0 && secondMsg < 1);
    ctx.strokeStyle = live ? '#C9D7F2' : '#636F83'; ctx.beginPath();
    ctx.moveTo(119, 344); ctx.lineTo(119, 372); ctx.lineTo(351, 372); ctx.lineTo(351, 344); ctx.stroke();
    ctx.fillStyle = '#969EB0'; ctx.fillText('msg', 220, 395);
    const dot = (p, from, to) => {if (p <= 0 || p >= 1) return; const x = lerp(from, to, inOutCubic(p)); ctx.fillStyle = '#fff'; ctx.shadowColor = '#C9D7F2'; ctx.shadowBlur = 12; ctx.fillRect(x - 6, 366, 12, 12); ctx.shadowBlur = 0;};
    dot(firstMsg, 119, 351); dot(secondMsg, 351, 119);
  }
  for (const {n, at} of feed) {const p = prog(t, at, at + 0.3); show(n, p, `translateY(${(1 - outCubic(p)) * 10}px)`);}
}

// ---------------------------------------------------------------- the result: a photo of the running page (31-33.4 s)
const photo = el('div', 'abs', body);
Object.assign(photo.style, {zIndex: '8', left: '420px', top: '60px', width: '640px', height: '500px', background: '#F4F1EA', borderRadius: '6px', padding: '22px 22px 0', boxShadow: '0 30px 70px rgba(0,0,0,.6)'});
const view = el('div', 'abs', photo); Object.assign(view.style, {left: '22px', top: '22px', width: '596px', height: '400px', overflow: 'hidden', background: 'linear-gradient(#8EC5E8, #DDEFF7 75%)'});
const sun = el('div', 'abs', view); Object.assign(sun.style, {right: '60px', top: '34px', width: '64px', height: '64px', borderRadius: '50%', background: '#FFD66B', boxShadow: '0 0 40px #FFE7A3'});
const hills = el('div', 'abs', view); Object.assign(hills.style, {left: '0', right: '0', bottom: '80px', height: '120px', background: 'radial-gradient(60% 100% at 25% 100%, #9CCB86 98%, transparent), radial-gradient(50% 90% at 80% 100%, #86BC74 98%, transparent)'});
const road = el('div', 'abs', view); Object.assign(road.style, {left: '0', right: '0', bottom: '0', height: '86px', background: '#5B6170'});
const dashes = el('div', 'abs', road); Object.assign(dashes.style, {left: '0', top: '40px', width: '1400px', height: '7px', background: 'repeating-linear-gradient(90deg, #F3E6B5 0 50px, transparent 50px 100px)'});
const rider = el('div', 'abs', view, D.pelicanSvg); Object.assign(rider.style, {left: '78px', bottom: '28px', width: '440px', height: '293px'});
const riderSvg = rider.querySelector('svg'); riderSvg.setAttribute('width', '440'); riderSvg.setAttribute('height', '293');
const spin = [['#wheel-back', 150, 240], ['#wheel-front', 330, 240], ['#crank', 240, 240]].map(([id, x, y]) => [riderSvg.querySelector(id), x, y]);
const riderBody = riderSvg.querySelector('#rider');
const label = el('div', 'abs', photo, 'pelican-ride/index.html'); Object.assign(label.style, {left: '0', right: '0', bottom: '20px', textAlign: 'center', color: '#4a4f5c', fontSize: '24px'});
function drawPhoto(t) {
  const inP = prog(t, 31.0, 31.5), out = prog(t, 33.0, 33.4);
  show(photo, Math.min(clamp(inP * 2), 1 - out), `rotate(${-3 + 3 * out}deg) scale(${(0.6 + 0.4 * outBack(inP)) * (1 - 0.3 * out)}) translateY(${-80 * outCubic(out)}px)`);
  if (inP <= 0 || out >= 1) return;
  for (const [node, x, y] of spin) node.setAttribute('transform', `rotate(${t * 330} ${x} ${y})`);
  riderBody.setAttribute('transform', `translate(0 ${-3 * (0.5 + 0.5 * Math.sin(t * 11))})`);
  dashes.style.transform = `translateX(${-((t * 260) % 100)}px)`;
}

// ---------------------------------------------------------------- night: memory and skills (ANAMNESIS, 33.4-41 s)
const night = el('div', 'abs', body); Object.assign(night.style, {zIndex: '3', left: '0', right: '0', top: '0', height: `${LEDGE}px`, background: 'linear-gradient(#070b1d, #121a33 80%, rgba(18,26,51,0))'});
const moon = el('div', 'abs', night); Object.assign(moon.style, {right: '120px', top: '60px', width: '70px', height: '70px', borderRadius: '50%', boxShadow: '-14px 10px 0 0 #F4E9C1'});
const book = el('div', 'abs', body); Object.assign(book.style, {zIndex: '6', left: '510px', top: '70px', width: '500px', height: '150px', borderRadius: '14px', background: 'rgba(36,43,58,.92)', border: '2px solid #C9D7F2', boxShadow: '0 0 40px rgba(201,215,242,.18)'});
const bookHead = el('div', 'abs', book); bookHead.style.cssText = 'left:24px;top:18px;font-size:26px;font-weight:700;color:#C9D7F2';
const bookCount = el('div', 'abs', book); bookCount.style.cssText = "left:24px;top:68px;font-family:'Noto Sans SC',sans-serif;font-size:26px;color:#E8E6E0";
const bookSkill = el('div', 'abs', book); bookSkill.style.cssText = 'left:24px;top:106px;font-size:20px;color:#7ee7c4';
const MEMORIES = [
  ['kalon', 35.0, '插画先分组，动画才好接'],
  ['techne', 35.7, '动画只加 <style>，不改图形'],
  ['logox', 36.4, '并行的两人，让他们直接对口'],
  ['aletheia', 37.1, '这个项目偏爱扁平像素风'],
  ['techne', 38.1, 'skill · svg 动画的做法', true],
].map(([who, at, text, skill]) => {const n = el('div', 'abs', body); n.textContent = text;
  n.style.cssText = `z-index:6;padding:8px 16px;border-radius:10px;white-space:nowrap;font-family:'Noto Sans SC',sans-serif;font-size:22px;background:#242B3A;border:2px solid ${skill ? '#7ee7c4' : COLORS[who]};color:#E8E6E0`;
  return {who, at, n, skill};});
function drawNight(t) {
  const dark = Math.min(prog(t, 33.4, 34.2), 1 - prog(t, 40.0, 40.6));
  show(night, dark);
  const b = Math.min(prog(t, 34.2, 34.6), 1 - prog(t, 40.3, 40.7));
  show(book, b, `translateY(${(1 - outCubic(b)) * -20}px)`);
  const landed = MEMORIES.filter(m => !m.skill && t >= m.at + 0.9).length, skill = t >= 38.1 + 0.9;
  bookHead.textContent = '◈ memory · 记忆';
  bookCount.textContent = `今天沉淀了 ${landed} 条经验`;
  bookSkill.textContent = skill ? '+ 1 个技能：svg 动画' : '';
  for (const m of MEMORIES) {
    const rise = prog(t, m.at, m.at + 0.35), fly = prog(t, m.at + 0.35, m.at + 0.9);
    show(m.n, rise > 0 && fly < 1 ? Math.min(1, rise * 2) : 0);
    if (rise <= 0 || fly >= 1) continue;
    const from = critters[m.who].place(t), w = m.n.offsetWidth;
    const x = lerp(from.x - w / 2, 760 - w / 2, inOutCubic(fly)), y = lerp(LEDGE - 190 - 50 * outCubic(rise), 130, inOutCubic(fly));
    m.n.style.left = `${x}px`; m.n.style.top = `${y}px`; m.n.style.transform = `scale(${1 - 0.5 * fly})`;
  }
}

// ---------------------------------------------------------------- recruiting through question pages (RECRUIT, 41-48 s)
const ask = el('div', 'abs', body); Object.assign(ask.style, {left: '30px', top: '30px', width: '1460px', height: '560px'});
const askRows = Array.from({length: 13}, (_, i) => {const n = el('div', 'row', ask); n.style.left = '0'; n.style.top = `${i * 36}px`; return n;});
const TABS = ['Role', 'Name', 'Color'];
const PAGES = [
  {at: 41.3, q: '新成员负责到哪一步？', options: ['文档与发版 (Recommended)', '只管发版说明', '文档、发版与 CI'], pick: [[0, 0]]},
  {at: 42.7, q: '叫什么名字？', options: ['Mneme  · 记忆', 'Grammateus  · 书记', 'Kleio  · 历史'], pick: [[0, 0], [43.3, 1]]},
  {at: 44.0, q: '代表色？', options: ['<span style="color:#8FBCBB">■</span> 青灰', '<span style="color:#B48EAD">■</span> 暮紫', '<span style="color:#D08770">■</span> 陶橙'], pick: [[0, 0], [44.5, 1]]},
];
const CONFIRM = 45.2;
function drawAsk(t) {
  const open = prog(t, 41.2, 41.5), close = prog(t, 46.2, 46.5);
  show(ask, Math.min(open, 1 - close), `translateY(${(1 - outCubic(open)) * 20}px)`);
  if (open <= 0 || close >= 1) return;
  const rule = '<span class="gutter">' + '─'.repeat(69) + '</span>';
  const page = t >= CONFIRM ? 3 : Math.max(0, PAGES.findLastIndex(p => t >= p.at));
  const tabs = TABS.map((name, i) => i === page ? `<span class="accent strong" style="color:#7DA1DE">${i < page ? '☒' : '☐'} ${name}</span>` : i < page ? `<span class="ok">☒</span> ${name}` : `<span class="muted">☐ ${name}</span>`).join('   ');
  const submit = page === 3 ? '<span class="accent strong" style="color:#7DA1DE">✔ Submit</span>' : '<span class="muted">✔ Submit</span>';
  const lines = [rule, ` <span class="muted">←</span> ${tabs}   ${submit} <span class="muted">→</span>`, rule, ''];
  if (page < 3) {
    const p = PAGES[page], sel = step(t, p.pick);
    lines.push(`<span class="strong">${p.q}</span>`, '');
    p.options.forEach((o, i) => lines.push(i === sel ? `<span class="accent" style="color:#7DA1DE">❯ ${i + 1}. ${o}</span>` : `  <span class="muted">${i + 1}.</span> ${o}`));
    lines.push(`  <span class="muted">${p.options.length + 1}. My view…</span>`);
  } else {
    const pressed = t >= 45.9;
    lines.push('<span class="strong">New team member</span>', '',
      '<span style="color:#B48EAD;font-weight:700">✎ Grammateus</span> · Archivist   <span class="muted">color #B48EAD</span>',
      '<span class="muted">Role</span>   文档、发版说明与签名牌同步',
      '<span class="muted">Scope</span>  project · .logox/actors/grammateus.md', '',
      `<span class="accent" style="color:#7DA1DE;${pressed ? 'background:#3B4A66' : ''}">❯ Create</span>`, '  <span class="muted">Cancel</span>');
  }
  askRows.forEach((n, i) => {n.innerHTML = lines[i] ?? '';});
}

// ---------------------------------------------------------------- end card (51-55 s)
const end = el('div', 'abs', S); Object.assign(end.style, {left: '0', right: '0', top: '0', bottom: '0'});
const endLogo = el('canvas', 'pixel', end); endLogo.width = D.logo.size * 4; endLogo.height = D.logo.size * 4;
Object.assign(endLogo.style, {left: `${960 - D.logo.size * 2}px`, top: '110px'});
{const c = endLogo.getContext('2d'); for (const [x, y, color] of D.logo.cells) {c.fillStyle = color; c.fillRect(x * 4, y * 4, 4, 4);}}
const endWord = el('div', 'abs', end, 'LOGOX'); endWord.style.cssText = 'left:0;right:0;top:330px;text-align:center;font-size:110px;font-weight:700;letter-spacing:.32em;padding-left:.32em;color:#E8E4DA';
const endTag = el('div', 'abs', end, '一支和你一起成长的团队'); endTag.style.cssText = "left:0;right:0;top:478px;text-align:center;font-family:'Noto Sans SC',sans-serif;font-weight:700;font-size:44px;color:#fff";
const endCmd = el('div', 'abs', end, '<span style="color:#7DA1DE">❯</span> npx @kurios/logox');
endCmd.style.cssText = 'left:50%;top:760px;transform:translateX(-50%);padding:14px 34px;border-radius:12px;font-size:36px;background:#1C2330;border:2px solid #3B4A66;white-space:nowrap';
const endLink = el('div', 'abs muted', end, 'github.com/MARKIR123/Logox'); endLink.style.cssText = 'left:0;right:0;top:860px;text-align:center;font-size:26px;color:#969EB0';
const endNote = el('div', 'abs', end, '预览版，仍在开发中　Preview, under active development'); endNote.style.cssText = "left:0;right:0;top:920px;text-align:center;font-family:'Noto Sans SC',sans-serif;font-size:22px;color:#636F83";
const endTroupe = ['logox', 'aletheia', 'techne', 'kalon', 'recruit'].map((name, i) => {
  const c = new Critter(name, end, 6);
  const at = 51.9 + i * 0.12;
  c.place = t => {const p = prog(t, at, at + 0.35); return {x: 960 + (i - 2) * 140, y: 720 - (1 - outBack(p)) * 40, opacity: p};};
  c.poses = [[0, 'idle'], [at + 0.4, 'hop'], [at + 1.0, i % 2 ? 'happy' : 'salute']];
  return c;
});
const fadeOut = el('div', 'abs', S); Object.assign(fadeOut.style, {left: '0', right: '0', top: '0', bottom: '0', background: '#000'});
function drawEnd(t) {
  const items = [[endLogo, 51.4], [endWord, 51.6], [endTag, 52.0], [endCmd, 52.6], [endLink, 53.0], [endNote, 53.2]];
  show(end, t >= 51.3 ? 1 : 0);
  if (t < 51.3) {show(fadeOut, 0); return;}
  for (const [n, at] of items) {const p = prog(t, at, at + 0.4); n.style.opacity = String(p); n.style.translate = `0 ${(1 - outCubic(p)) * 16}px`;}
  for (const c of endTroupe) c.draw(t);
  show(fadeOut, prog(t, 54.3, 55));
}

// ---------------------------------------------------------------- caption plate
const CAPTIONS = [
  {from: 6.2, to: 9.6, tag: 'LOGOX', who: 'logox', title: '一支和你一起成长的团队', sub: 'A team that grows with you, in your terminal'},
  {from: 10.6, to: 16.0, tag: 'DIRECTOR', who: 'logox', title: '小事自己做，大事排计划', sub: 'The Director works alone, or plans the work for the team'},
  {from: 16.3, to: 23.8, tag: 'ENSEMBLE', who: 'techne', title: '每位成员有自己的性格、专长和记忆', sub: 'Each member keeps a persona, a craft and a memory'},
  {from: 24.0, to: 33.4, tag: 'DIRECT', who: 'kalon', title: '成员之间，直接对话', sub: 'Members talk to each other, not only through the Director'},
  {from: 33.6, to: 41.0, tag: 'ANAMNESIS', who: 'aletheia', title: '空闲时入梦，沉淀记忆与技能', sub: 'Idle time turns the day\'s work into memory and skills'},
  {from: 41.2, to: 48.3, tag: 'RECRUIT', who: 'recruit', title: '缺什么人，就招什么人', sub: 'Missing a role? Design a new member, and keep them'},
];
const plate = el('div', 'abs', S); plate.id = 'plate';
const tag = el('div', 'abs tag', plate), title = el('div', 'abs title', plate), sub = el('div', 'abs sub', plate);
const avatarBox = el('div', 'abs avatar', plate);
let avatar = new Critter('logox', avatarBox, 4);
function drawPlate(t, list = CAPTIONS) {
  const cap = list.find(c => t >= c.from - 0.01 && t < c.to);
  if (!cap) {show(plate, 0); return;}
  const enter = prog(t, cap.from, cap.from + 0.3), leave = prog(t, cap.to - 0.3, cap.to);
  show(plate, Math.min(enter, 1 - leave), `translateY(${(1 - outCubic(enter)) * 40 + leave * 20}px)`);
  const color = COLORS[cap.who];
  plate.style.borderColor = color; tag.style.borderColor = color;
  tag.textContent = cap.tag;
  title.textContent = typed(cap.title, t, cap.from + 0.25, 16);
  const done = typingDone(cap.title, cap.from + 0.25, 16);
  sub.textContent = cap.sub; sub.style.opacity = String(prog(t, done, done + 0.3));
  if (avatar.name !== cap.who) {avatarBox.innerHTML = ''; avatar = new Critter(cap.who, avatarBox, 4);}
  avatar.place = () => ({x: 52, y: 96, opacity: 1});
  avatar.poses = [[0, 'idle']];
  avatar.draw(t);
}


// ---------------------------------------------------------------- inserted segments
// The base timeline above was cut at two clean moments; these segments play there while the base scene holds still.
const GAPS = [{at: 23.85, len: 6.5, name: 'models'}, {at: 40.95, len: 7.0, name: 'skills'}];
/** Real time T -> base time t, plus the inserted segment and its local time when T falls inside one. */
function mapTime(T) {
  let shift = 0;
  for (const g of GAPS) {
    const start = g.at + shift;
    if (T < start) return {t: T - shift};
    if (T < start + g.len) return {t: g.at, gap: g.name, u: T - start};
    shift += g.len;
  }
  return {t: T - shift};
}
const panelIn = (u, a, b) => {const p = prog(u, a, a + 0.3), q = 1 - prog(u, b - 0.3, b); return Math.min(p, q);};

// MODELS: every member on the model that suits its role
const models = el('div', 'abs', body); Object.assign(models.style, {left: '30px', top: '24px', width: '1460px', height: '560px'});
const provHead = el('div', 'abs', models, '<span class="strong">/model</span>  <span class="muted">· providers</span>'); provHead.style.cssText = 'left:0;top:0;font-size:22px';
const PROVIDERS = [['DeepSeek', '#7DA1DE'], ['OpenAI', '#7ee7c4'], ['Anthropic', '#D77757'], ['Gemini', '#B3A0D4'], ['OpenAI 兼容端点', '#969EB0']];
const chipRow = el('div', 'abs', models); chipRow.style.cssText = 'left:0;top:44px;display:flex;gap:18px';
const chips = PROVIDERS.map(([name, color], i) => {const n = el('div', '', chipRow, name);
  n.style.cssText = `padding:6px 18px;border-radius:20px;font-size:21px;border:2px solid ${color};color:${color};background:${color}14;white-space:nowrap`;
  return n;});
const MODEL_ROWS = [
  ['logox', '◈ Logox', 'Director', 'Anthropic · Claude', '#D77757', '统筹与判断'],
  ['techne', '⊞ Techne', 'Builder', 'OpenAI · GPT', '#7ee7c4', '写代码、跑测试'],
  ['kalon', '✧ Kalon', 'Aesthete', 'Gemini · Pro', '#B3A0D4', '视觉与文案'],
  ['aletheia', '◎ Aletheia', 'Scout', 'DeepSeek · Flash', '#7DA1DE', '大量阅读，又快又省'],
].map(([who, name, role, model, color, why], i) => {
  const n = el('div', 'abs', models); n.style.cssText = `left:0;top:${134 + i * 92}px;width:1150px;height:78px;border-radius:12px;background:#242B3A;border:1.5px solid #333B4A`;
  const face = new Critter(who, n, 3); face.place = () => ({x: 44, y: 70, opacity: 1}); face.poses = [[0, 'idle']];
  el('div', 'abs', n, `<span style="color:${COLORS[who]};font-weight:700">${name}</span> <span class="muted">· ${role}</span>`).style.cssText = 'left:96px;top:22px;font-size:24px;white-space:nowrap';
  const pill = el('div', 'abs', n, model); pill.style.cssText = `left:520px;top:18px;padding:5px 16px;border-radius:10px;font-size:22px;color:${color};border:2px solid ${color};white-space:nowrap`;
  el('div', 'abs', n, why).style.cssText = "left:830px;top:22px;font-family:'Noto Sans SC',sans-serif;font-size:23px;color:#969EB0;white-space:nowrap";
  return {n, face, at: 1.4 + i * 0.45, who};
});
function drawModels(u, T) {
  const on = u === undefined ? 0 : panelIn(u, 0.1, 6.4);
  show(models, on, `translateY(${(1 - on) * 12}px)`);
  if (!on) return;
  chips.forEach((c, i) => {const p = prog(u, 0.35 + i * 0.16, 0.6 + i * 0.16); show(c, p, `scale(${0.8 + 0.2 * outBack(p)})`);});
  for (const r of MODEL_ROWS) {const p = prog(u, r.at, r.at + 0.35); show(r.n, p, `translateX(${(1 - outCubic(p)) * -30}px)`); if (p > 0) r.face.draw(T);}
}
const modelPose = (name, u) => {const r = MODEL_ROWS.find(x => x.who === name); return r && u >= r.at && u < r.at + 1 ? ['happy', u - r.at] : ['idle', u];};

// SKILLS: hand an outside skill to Kalon, who rewrites it into an SOP of her own
const SKILL_PROMPT = '让 Kalon 吸收 frontend-design 这个 skill';
const skillCard = el('div', 'abs', body); skillCard.style.zIndex = '7';
Object.assign(skillCard.style, {left: '120px', top: '60px', width: '520px', height: '300px', borderRadius: '12px', background: '#F4F1EA', color: '#2E3440', boxShadow: '0 24px 60px rgba(0,0,0,.5)', overflow: 'hidden'});
el('div', 'abs', skillCard, 'skills/frontend-design/SKILL.md').style.cssText = 'left:0;right:0;top:0;height:42px;line-height:42px;padding-left:18px;font-size:18px;background:#E4DED2;color:#5b6170';
el('div', 'abs', skillCard, '# Frontend Design<br>- ground the design in the subject<br>- typography carries the personality<br>- one orchestrated motion moment<br>- avoid templated defaults').style.cssText = 'left:22px;top:58px;font-size:22px;line-height:40px';
const tree = el('div', 'abs', body); Object.assign(tree.style, {left: '760px', top: '60px', width: '640px', height: '290px', borderRadius: '14px', background: '#242B3A', border: '2px solid #B3A0D4', padding: '22px 26px', fontSize: '22px', lineHeight: '38px', whiteSpace: 'pre'});
tree.innerHTML = `<span style="color:#B3A0D4;font-weight:700">✧ Kalon</span> <span class="muted">· skills</span>
<span class="muted">kalon/</span>
<span class="gutter">├─</span> agent.md
<span class="gutter">├─</span> <span class="muted">design/</span>
<span class="gutter">│  ├─</span> visual-hierarchy.md
<span class="gutter">│  └─</span> <span id="newSkill" style="color:#7ee7c4;font-weight:700">frontend-design.md  ← 新的 SOP</span>`;
const treeNote = el('div', 'abs', body, '改写成 Kalon 自己的 SOP：参数、步骤原样保留'); treeNote.style.cssText = "left:760px;top:372px;font-family:'Noto Sans SC',sans-serif;font-size:23px;color:#C9D7F2;white-space:nowrap";
function drawSkills(u, t) {
  composerOverride = u === undefined ? null : u < 2.0 ? typed(SKILL_PROMPT, u, 0.5, 13) : '';
  if (u === undefined) {show(skillCard, 0); show(tree, 0); show(treeNote, 0); return;}
  const drop = prog(u, 0.2, 0.6), absorb = prog(u, 3.4, 4.2);
  const kalon = critters.kalon.place(t);
  const x = lerp(0, kalon.x - 380, inOutCubic(absorb)), y = lerp(0, LEDGE - 240, inOutCubic(absorb));
  show(skillCard, Math.min(drop, 1 - prog(u, 3.9, 4.2)), `translate(${x}px, ${y - (1 - outBack(drop)) * 60}px) scale(${1 - 0.85 * absorb}) rotate(${-2 + 6 * absorb}deg)`);
  const tr = panelIn(u, 4.3, 6.95);
  show(tree, tr, `translateY(${(1 - tr) * 12}px)`);
  const fresh = tree.querySelector('#newSkill'); fresh.style.opacity = String(prog(u, 4.7, 5.0)); fresh.style.textShadow = u > 4.7 && u < 5.6 ? '0 0 14px #7ee7c4' : 'none';
  show(treeNote, Math.min(prog(u, 5.0, 5.3), 1 - prog(u, 6.65, 6.95)));
}
const skillPose = (name, u) => name === 'kalon' ? (u >= 2.0 && u < 3.4 ? ['read', u - 2.0] : u >= 4.2 && u < 5.4 ? ['happy', u - 4.2] : ['idle', u])
  : u >= 4.3 && u < 5.0 ? ['lookAround', u - 4.3] : ['idle', u];

const GAP_CAPTIONS = {
  models: [{from: 0.2, to: 6.5, tag: 'MODELS', who: 'logox', title: '多家模型，按职责分配', sub: 'Give each member the model that fits its role'}],
  skills: [{from: 0.2, to: 7.0, tag: 'SKILLS', who: 'kalon', title: '看中的 skill，交给对的人吸收', sub: "A skill you like becomes a member's own SOP"}],
};

// ---------------------------------------------------------------- frame
window.seek = T => {
  const {t, gap, u} = mapTime(T);
  clock = T;
  drawSky(T);
  drawHook(t);
  drawSkills(gap === 'skills' ? u : undefined, t);
  drawWindow(t);
  drawSplash(t);
  drawTimeline(t);
  drawRoles(t);
  drawSide(t);
  drawNight(t);
  drawModels(gap === 'models' ? u : undefined, T);
  for (const [name, c] of Object.entries(critters)) {
    const override = gap === 'models' ? modelPose(name, u) : gap === 'skills' ? skillPose(name, u) : undefined;
    c.draw(t, override);
  }
  drawLetters(t);
  drawPhoto(t);
  drawAsk(t);
  if (gap) drawPlate(u, GAP_CAPTIONS[gap]); else drawPlate(t);
  drawEnd(t);
};
window.seek(0);
