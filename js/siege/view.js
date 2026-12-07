// Draws an AOSiege game: the lane on the game's grass, buildings as their
// icons on stone platforms (with the unit they train on a badge above), units
// with their in-game animations, and a minimap. Also turns touches into
// actions: drag to look around, tap your base to build, tap a building, drag a new building into place.

import { LANE, CASTLE_X, RIVER, BLAST, TERRITORY, MINES, GAME_SPEED } from './world.js';
import { TEAM_RGB } from '../duel/spritepack.js';

const TILE = 96 / Math.SQRT2;   // screen px per tile at zoom 1 (same as the Test arena)
const DEPTH = 0.5;
const SIDE = ['#4a8de3', '#d5473d'];
const SIDE_DARK = ['#1f3f73', '#6e1f19'];
const MAX_DPR = 2;
const UNIT_SCALE = 1.2;   // soldiers (and their arrows) drawn a little bigger than the game's scale, for a phone screen
const SHORE = { res: 40, margin: 3, beach: 0.9 };   // river image: px per tile, and how far the beach reaches past the water   // sharper than this costs a lot of drawing on 3x phone screens for little visible gain

/** Player colours. The first two are the sprite pack's own blue and red; others are repainted. */
export const COLOURS = [
  { name: 'Blue', hex: '#2f6fe0' }, { name: 'Red', hex: '#d6322b' }, { name: 'Green', hex: '#3bb143' }, { name: 'Yellow', hex: '#e8cf2b' },
  { name: 'Teal', hex: '#2bc8d6' }, { name: 'Purple', hex: '#a04fe0' }, { name: 'Grey', hex: '#a0a0a0' }, { name: 'Orange', hex: '#ee8a2b' },
];
const rgbOf = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const m = Math.max(...c, 1);
  return c.map((v) => Math.round((v * 236) / m));
};
const BUILDING_KIND = { 276: 'wonder', 12: 'barracks', 87: 'archery', 101: 'stable', 82: 'castle', 84: 'market', 103: 'blacksmith', 49: 'workshop', 104: 'monastery', 79: 'tower1', 234: 'tower2', 235: 'tower3', 236: 'bombard', 584: 'miningcamp' };

export class SiegeView {
  /** handlers: { tapGround(x, y), tapBuilding(b), holdBuilding(b), tapEmpty(), aimAt(x, y), placed() } */
  constructor(canvas, mini, handlers = {}) {
    this.handlers = handlers;
    this.selected = null;     // building id highlighted while its menu is open
    this.buildAt = null;      // where you tapped to build: [x, y]
    this.placing = null;      // a new building being put in place: { key, building, r, x, y, ok }
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.mini = mini;
    this.mctx = mini.getContext('2d');
    this.cam = { x: 14, zoom: 0.55 };
    this.follow = false;
    this.glideTo = null;
    this.lastTouch = 0;
    this.floaters = [];
    this.seen = 0;
    this.tinted = new Map();   // unit or building + colour -> its tinted sprite (or 'pending' / 'failed')
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(canvas); ro.observe(mini);
    this.bindPan();
  }

  /**
   * mySide: the player this screen belongs to. colours: each player's chosen colour,
   * on their buildings, the minimap and their soldiers (blue and red come straight
   * from the sprite pack; other colours are repainted in a worker the first time
   * that unit is needed).
   */
  setup(world, { sprites = null, unitIcons = {}, buildingIcons = {}, mySide = 0, colours = null, civs = [], names = [] } = {}) {
    this.w = world;
    this.sprites = sprites;
    this.unitIcons = unitIcons;
    this.buildingIcons = buildingIcons;
    this.me = mySide;
    this.myTeam = world.sides[mySide].team;
    this.colours = colours || world.sides.map((s) => SIDE[s.team]);
    // The pack's own blue and red, or any other colour (brightest channel scaled like theirs)
    this.paint = this.colours.map((hex) => (hex === COLOURS[0].hex ? 'blue' : hex === COLOURS[1].hex ? 'red' : rgbOf(hex)));
    this.civs = civs;
    this.names = names;
    this.grassPattern = null;
    this.riverImg = undefined;
    this.trees = null;
    this.glideTo = null;
    this.cam.x = CASTLE_X[this.myTeam] + (this.myTeam === 0 ? 6 : -6);
    this.homed = false;
    this.pings = [];
    this.floaters = [];
    this.seen = world.events.length;
  }

  resize() {
    const dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1);
    for (const [c, key] of [[this.canvas, 'ctx'], [this.mini, 'mctx']]) {
      const { width, height } = c.getBoundingClientRect();
      c.width = Math.round(width * dpr);
      c.height = Math.round(height * dpr);
      this[key].setTransform(dpr, 0, 0, dpr, 0, 0);
      if (c === this.canvas) { this.vw = width; this.vh = height; } else { this.mw = width; this.mh = height; }
    }
    // Fit the lane's width (top to bottom) to the view.
    // (the outermost tile of each edge may be cut off, so units stay a readable size)
    // (a short, wide view, like a phone held sideways, keeps less spare room so soldiers stay bigger)
    const spare = this.vh < 320 ? 16 : 50;
    if (this.vh) this.cam.zoom = Math.max(0.3, Math.min(1, (this.vh - spare) / ((LANE.half * 2 - 1) * TILE * DEPTH)));
  }

  // ---------- Camera ----------

  bindPan() {
    // One finger: a short tap acts on what's under it, holding still for half a
    // second opens a building's menu, and moving pans the view.
    let p = null;
    const HOLD_MS = 450;
    const SLOP = 10;
    this.canvas.addEventListener('pointerdown', (e) => {
      this.canvas.setPointerCapture(e.pointerId);
      const r = this.canvas.getBoundingClientRect();
      p = { x0: e.clientX, y0: e.clientY, sx: e.clientX - r.left, sy: e.clientY - r.top, camX: this.cam.x, moved: false, used: false };
      if (this.placing) {
        // Placing a building: drag moves it (from wherever you put your finger); a tap puts it there
        p.place = { x: this.placing.x, y: this.placing.y };
        return;
      }
      if (this.aiming) {
        // Aiming the explosion: the circle follows your finger
        p.aim = true;
        this.handlers.aimAt?.(...this.toWorld(p.sx, p.sy));
        return;
      }
      const hit = this.hitTest(p.sx, p.sy);
      if (hit?.wonder && !this.aiming) {
        p.timer = setTimeout(() => { if (p && !p.moved) { p.used = true; navigator.vibrate?.(20); this.handlers.tapWonder?.(hit.wonder); } }, HOLD_MS);
      }
      if (hit?.b && !this.aiming) {
        p.timer = setTimeout(() => {
          if (p && !p.moved) { p.used = true; navigator.vibrate?.(20); this.handlers.holdBuilding?.(hit.b); }
        }, HOLD_MS);
      }
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (!p) return;
      if (p.place && this.placing) {
        if (!p.moved && Math.hypot(e.clientX - p.x0, e.clientY - p.y0) > SLOP) p.moved = true;
        if (!p.moved) return;
        const r = this.canvas.getBoundingClientRect();
        const sx = e.clientX - r.left;
        const ppt = TILE * this.cam.zoom;
        if (sx < 36 || sx > this.vw - 36) { this.cam.x += (sx < 36 ? -1 : 1) * 0.2; this.clampCam(); p.place.x += (sx < 36 ? -1 : 1) * 0.2; }
        this.movePlacing(p.place.x + (e.clientX - p.x0) / ppt, p.place.y + (e.clientY - p.y0) / (ppt * DEPTH));
        return;
      }
      if (p.aim) {
        const r = this.canvas.getBoundingClientRect();
        const sx = e.clientX - r.left, sy = e.clientY - r.top;
        // near the left/right edge, the view slides along so you can drag further
        const edge = 36;
        if (sx < edge || sx > this.vw - edge) { this.cam.x += (sx < edge ? -1 : 1) * 0.25; this.clampCam(); }
        this.handlers.aimAt?.(...this.toWorld(sx, sy));
        return;
      }
      if (!p.moved && Math.hypot(e.clientX - p.x0, e.clientY - p.y0) > SLOP) { p.moved = true; clearTimeout(p.timer); this.glideTo = null; }
      if (p.moved) {
        this.cam.x = p.camX - (e.clientX - p.x0) / (TILE * this.cam.zoom);
        this.clampCam();
        this.lastTouch = performance.now();
      }
    });
    const end = (e, cancelled) => {
      if (!p) return;
      clearTimeout(p.timer);
      if (p.aim) { p = null; return; }
      if (p.place) {
        if (!cancelled && !p.moved && this.placing) this.movePlacing(...this.toWorld(p.sx, p.sy));
        p = null;
        return;
      }
      if (!cancelled && !p.moved && !p.used) {
        const hit = this.hitTest(p.sx, p.sy);
        if (hit?.b) this.handlers.tapBuilding?.(hit.b);
        else if (hit?.wonder) this.handlers.tapWonder?.(hit.wonder);
        else if (hit?.ground) this.handlers.tapGround?.(...hit.ground);
        else this.handlers.tapEmpty?.();
      }
      p = null;
    };
    this.canvas.addEventListener('pointerup', (e) => end(e, false));
    this.canvas.addEventListener('pointercancel', (e) => end(e, true));
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // Minimap: tap or drag to look somewhere.
    const jump = (e) => {
      const r = this.mini.getBoundingClientRect();
      this.cam.x = ((e.clientX - r.left) / r.width) * LANE.length;
      this.clampCam();
      this.glideTo = null;
      this.lastTouch = performance.now();
    };
    let mdown = false;
    this.mini.addEventListener('pointerdown', (e) => { mdown = true; this.mini.setPointerCapture(e.pointerId); jump(e); });
    this.mini.addEventListener('pointermove', (e) => { if (mdown) jump(e); });
    this.mini.addEventListener('pointerup', () => { mdown = false; });
  }

  /** Your building or empty plot under a screen point (CSS px in the canvas). */
  hitTest(px, py) {
    if (!this.w) return null;
    // Buildings: their platform and the icon standing on it
    let best = null;
    for (const b of this.w.structures) {
      if (b.owner !== this.me || b.kind !== 'building' || b.hp <= 0) continue;
      const box = this.boxOf(b);
      if (px >= box.x0 - 6 && px <= box.x1 + 6 && py >= box.y0 - 6 && py <= box.y1 + 6) {
        if (!best || box.y1 > best.box.y1) best = { b, box };
      }
    }
    if (best) return { b: best.b };
    // Your team's Wonder (for the call to arms)
    const c = this.w.teams[this.myTeam]?.castle;
    if (c && c.hp > 0) {
      const box = this.boxOf(c);
      if (px >= box.x0 && px <= box.x1 && py >= box.y0 - 40 && py <= box.y1) return { wonder: c };
    }
    const [x, y] = this.toWorld(px, py);
    if (this.w.inZone(this.me, x, y)) return { ground: [x, y] };
    return null;
  }

  /** Move the building being placed (kept inside your area), and check the spot. */
  movePlacing(x, y) {
    const pl = this.placing;
    if (!pl) return;
    const z = this.w.zone(this.me);
    pl.x = Math.max(z.x0 + pl.r, Math.min(z.x1 - pl.r, x));
    pl.y = Math.max(z.y0 + pl.r, Math.min(z.y1 - pl.r, y));
    // Too near the top edge, the building (or its health bar) would be cut off the screen
    pl.high = this.topOf({ building: pl.building, owner: this.me, side: this.myTeam, x: pl.x, y: pl.y, r: pl.r, kind: 'building' }) < 4;
    pl.ok = !pl.high && this.w.canPlace(this.me, pl.r, pl.x, pl.y);
    this.handlers.placed?.(pl);
  }

  /** Screen y of the top of a building's health bar (where it's drawn over the building). */
  topOf(b) {
    const bs = this.buildingSprite(b);
    const { lx, rx, iy } = this.boxOf(b);
    if (!bs) return iy - 16;
    const [, , fw, , , ay] = bs.frame;
    const [, gy] = this.toScreen(b.x, b.y);
    return gy - ay * (((rx - lx) * 1.3) / fw) - 16;
  }

  /** Screen box covering a building's platform, icon and badge. */
  boxOf(b) {
    const ppt = TILE * this.cam.zoom;
    const half = b.r * 0.95;
    const [lx, ty] = this.toScreen(b.x - half, b.y - half);
    const [rx, by] = this.toScreen(b.x + half, b.y + half);
    const [, sy] = this.toScreen(b.x, b.y);
    const castle = b.kind === 'castle';
    const lift = Math.max(5, (castle ? 16 : 10) * this.cam.zoom);
    const size = Math.max(26, b.r * 2 * ppt * (castle ? 0.46 : 0.5));
    const iy = sy - lift - size * 0.8;
    return { x0: lx, x1: rx, y0: iy - 16, y1: by, size, iy, lift, lx, rx, ty, by };
  }

  clampCam() {
    const half = this.vw / (2 * TILE * this.cam.zoom);
    this.cam.x = Math.max(half - 1, Math.min(LANE.length + 1 - half, this.cam.x));
  }

  /**
   * The camera stays where you put it. "To the fight" glides it once to where the
   * armies meet (or the front of whichever army exists), then leaves it there.
   */
  jumpToFight() { this.glideTo = this.fightX(); }

  autoCam() {
    if (this.glideTo === null || this.glideTo === undefined) return;
    this.cam.x += (this.glideTo - this.cam.x) * 0.15;
    if (Math.abs(this.glideTo - this.cam.x) < 0.05) this.glideTo = null;
    this.clampCam();
  }

  fightX() {
    const live = this.w.units.filter((u) => u.hp > 0);
    const team = this.myTeam;
    const dir = team === 0 ? 1 : -1;
    let target = CASTLE_X[team] + dir * 8;
    const mine = live.filter((u) => u.side === team);
    const theirs = live.filter((u) => u.side !== team);
    // Where the two armies meet, else the front of whichever army exists.
    const front = (arr, s) => (arr.length ? (s === 0 ? Math.max(...arr.map((u) => u.x)) : Math.min(...arr.map((u) => u.x))) : null);
    const a = front(mine, team);
    const b = front(theirs, 1 - team);
    if (a !== null && b !== null) target = dir > 0 ? Math.min(a, b) + 2 : Math.max(a, b) - 2;
    else if (a !== null) target = a;
    else if (b !== null) target = b;
    return target;
  }

  /** Screen point (CSS px in the canvas) to lane position. */
  toWorld(px, py) {
    const ppt = TILE * this.cam.zoom;
    return [this.cam.x + (px - this.vw / 2) / ppt, (py - this.vh * 0.56) / (ppt * DEPTH)];
  }

  toScreen(x, y) {
    const ppt = TILE * this.cam.zoom;
    return [this.vw / 2 + (x - this.cam.x) * ppt, this.vh * 0.56 + y * ppt * DEPTH];
  }

  // ---------- Drawing ----------

  /**
   * alpha: how far between the last two game steps to draw soldiers (0..1).
   * renderT: the game time those positions belong to, used for everything that
   * moves with time (animations, arrows, explosions) so it all glides together
   * instead of jumping a step at a time.
   */
  draw(alpha = 1, renderT = null) {
    if (!this.w || !this.vw) return;
    if (!this.homed) {
      // First look: your whole Wonder on screen, with as much of the base in front of it as fits
      this.homed = true;
      const half = this.vw / (2 * TILE * this.cam.zoom);
      this.cam.x = CASTLE_X[this.myTeam] + (this.myTeam === 0 ? 1 : -1) * Math.min(6, Math.max(0, half - 4.5));
      this.clampCam();
    }
    this.autoCam();
    const { ctx, vw, vh } = this;
    const zoom = this.cam.zoom;
    const ppt = TILE * zoom;
    const t = renderT ?? this.w.t;

    // Ground
    if (this.sprites?.grass) {
      if (!this.grassPattern) this.grassPattern = ctx.createPattern(this.sprites.grass, 'repeat');
      const [ox, oy] = this.toScreen(0, 0);
      this.grassPattern.setTransform(new DOMMatrix().translateSelf(ox, oy).scaleSelf(1, 0.5).rotateSelf(45).scaleSelf(zoom * 0.5));
      ctx.fillStyle = this.grassPattern;
    } else ctx.fillStyle = '#4c6a33';
    ctx.fillRect(0, 0, vw, vh);
    // Outside the lane: darker
    const [, top] = this.toScreen(0, -LANE.half - 0.6);
    const [, bottom] = this.toScreen(0, LANE.half + 0.6);
    ctx.fillStyle = 'rgb(10 18 6 / .45)';
    ctx.fillRect(0, 0, vw, top);
    ctx.fillRect(0, bottom, vw, vh - bottom);
    // Midline
    const [mx] = this.toScreen(LANE.length / 2, 0);
    ctx.strokeStyle = 'rgb(255 255 255 / .12)';
    ctx.setLineDash([6, 8]);
    ctx.beginPath(); ctx.moveTo(mx, top); ctx.lineTo(mx, bottom); ctx.stroke();
    ctx.setLineDash([]);
    this.drawThirds(top, bottom);
    this.drawRiver(t);
    this.drawScorch(t);

    this.drawZone();

    // Everything that stands, back to front
    const items = [];
    for (const b of this.w.structures) items.push({ y: b.y, b });
    if (this.placing) items.push({ y: this.placing.y, ghost: this.placing });
    for (const m of this.w.mines || []) {
      items.push({ y: m.y, mine: m });
      if (m.camp) items.push({ y: m.y + 0.01, b: this.campOf(m, t) });
    }
    for (const tr of this.treeList()) items.push({ y: tr.y, tree: tr });
    for (const u of this.w.units) {
      const x = u.px + (u.x - u.px) * alpha;
      const y = u.py + (u.y - u.py) * alpha;
      items.push({ y: u.hp > 0 ? y : y - 100, u, x, uy: y });
    }
    items.sort((a, b) => a.y - b.y);
    // Buildings first, then their badges and health bars over everything, so a building
    // in front never hides the bar of the one behind it.
    const tops = [];
    for (const it of items) {
      if (it.mine) this.drawMine(it.mine, t);
      else if (it.b) { this.drawStructure(it.b, t, ppt, 'body'); tops.push(it.b); }
      else if (it.ghost) this.drawGhost(it.ghost);
      else if (it.tree) this.drawTree(it.tree, zoom);
      else this.drawUnit(it.u, it.x, it.uy, t, zoom * UNIT_SCALE);
    }
    for (const b of tops) this.drawStructure(b, t, ppt, 'top');
    this.drawShots(t, zoom * UNIT_SCALE, ppt);
    this.drawBlasts(t);
    this.drawFloaters(t, zoom);
    this.drawMini();
  }

  /**
   * Your build area: a faint dashed outline (brighter while building), with
   * "Tap here to build" until your first building, and a marker where you tapped.
   */
  drawZone() {
    const { ctx } = this;
    const z = this.w.zone(this.me);
    const [x0, y0] = this.toScreen(z.x0, z.y0);
    const [x1, y1] = this.toScreen(z.x1, z.y1);
    if (x1 < 0 || x0 > this.vw) return;
    const active = Boolean(this.placing || this.buildAt);
    ctx.save();
    ctx.setLineDash([8, 8]);
    ctx.lineWidth = active ? 2.5 : 2;
    ctx.strokeStyle = active ? 'rgb(255 217 122 / .8)' : 'rgb(255 248 220 / .5)';
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.fillStyle = active ? 'rgb(255 217 122 / .07)' : 'rgb(255 248 220 / .035)';
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
    if (!this.w.buildings(this.me).length && !active) {
      const [zx, cy] = this.toScreen((z.x0 + z.x1) / 2 + (this.myTeam === 0 ? 5 : -5), (z.y0 + z.y1) / 2 + (z.y1 - z.y0 > 12 ? 5 : 0));
      // (kept on screen, clear of the buttons down the sides)
      const cx = Math.max(Math.max(x0, 0) + 110, Math.min(Math.min(x1, this.vw) - 110, zx));
      ctx.fillStyle = 'rgb(255 248 220 / .55)';
      ctx.font = `700 ${Math.round(12 + 6 * this.cam.zoom)}px "Merriweather", Georgia, serif`;
      ctx.textAlign = 'center';
      ctx.fillText('Tap here to build', cx, cy);
    }
    if (this.buildAt && !this.placing) this.diamond(this.buildAt[0], this.buildAt[1], 0.9, 'rgb(255 217 122 / .25)', '#ffd97a');
  }

  /** The building you're placing: see-through, on a green (fits) or red (too close) footprint. */
  drawGhost(pl) {
    const { ctx } = this;
    const [gx, gy] = this.toScreen(pl.x, pl.y);
    const ppt = TILE * this.cam.zoom;
    ctx.beginPath();
    ctx.ellipse(gx, gy, (pl.r + 0.25) * ppt, (pl.r + 0.25) * ppt * DEPTH, 0, 0, Math.PI * 2);
    ctx.fillStyle = pl.ok ? 'rgb(90 220 90 / .28)' : 'rgb(240 60 40 / .38)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = pl.ok ? '#7fe07f' : '#ff5a3c';
    ctx.stroke();
    const fake = { building: pl.building, owner: this.me, side: this.myTeam, x: pl.x, y: pl.y, r: pl.r, kind: 'building' };
    const bs = this.buildingSprite(fake);
    if (bs && !pl.measured) { pl.measured = true; this.movePlacing(pl.x, pl.y); }   // its graphic just arrived: check the height again
    const { size, iy, lx, rx } = this.boxOf(fake);
    ctx.globalAlpha = pl.ok ? 0.6 : 0.45;
    if (bs) {
      const [fx, fy, fw, fh, ax, ay] = bs.frame;
      const k = ((rx - lx) * 1.3) / fw;
      ctx.drawImage(bs.atlas, fx, fy, fw, fh, gx - ax * k, gy - ay * k, fw * k, fh * k);
      if (!pl.ok) {
        // red wash over it
        ctx.globalAlpha = 0.35;
        ctx.fillStyle = '#ff3a20';
        ctx.fillRect(gx - ax * k, gy - ay * k, fw * k, fh * k * 0.9);
      }
    } else {
      const img = this.buildingIcons[pl.building];
      if (img?.complete && img.naturalWidth) ctx.drawImage(img, gx - size / 2, iy, size, size);
    }
    ctx.globalAlpha = 1;
  }

  /** A gold mine's Mining Camp as a building to draw: going up, working, or coming down (its HP bar runs out). */
  campOf(m, t) {
    const c = m.camp;
    const dir = c.team === 0 ? -1 : 1;
    const razing = c.razeStart !== null && c.razeStart !== undefined ? Math.min(1, (t - c.razeStart) / (MINES.raze * GAME_SPEED)) : 0;
    const key = `${m.id}|${c.owner}|${c.buildStart}`;
    this.camps ||= new Map();
    let b = this.camps.get(key);
    if (!b) { b = { id: -100 - m.id, kind: 'building', building: 584, line: 'camp', owner: c.owner, side: c.team, r: 0.9 }; this.camps.set(key, b); }
    Object.assign(b, { x: m.x + dir * MINES.camp, y: m.y, done: c.done, buildStart: c.buildStart, buildEnd: c.buildEnd, maxHp: 1, hp: c.done ? 1 - razing : 0.15 + 0.85 * Math.min(1, (t - c.buildStart) / Math.max(0.1, c.buildEnd - c.buildStart)) });
    return b;
  }

  /** A gold mine: the game's graphic (or gold rocks), with a pickaxe in the owner's colour while their camp works it. */
  drawMine(m, t) {
    const { ctx } = this;
    const [gx, gy] = this.toScreen(m.x, m.y);
    if (gx < -80 || gx > this.vw + 80) return;
    const zoom = this.cam.zoom;
    const g = this.sprites?.goldmine;
    let top = gy - 30 * zoom;
    if (g) {
      const [fx, fy, fw, fh, ax, ay] = g.frames[m.id % g.frames.length];
      const k = zoom * 1.5;
      ctx.drawImage(g.atlas, fx, fy, fw, fh, gx - ax * k, gy - ay * k, fw * k, fh * k);
      top = gy - ay * k;
    } else {
      // gold-flecked rocks
      const ppt = TILE * zoom;
      for (const [dx, dy, r, c] of [[-0.35, 0.05, 0.42, '#7a6a48'], [0.3, -0.1, 0.38, '#8a7650'], [0, 0.18, 0.34, '#6e5f40'], [-0.1, -0.15, 0.3, '#d9b13a'], [0.25, 0.12, 0.22, '#f0cc4a'], [-0.35, 0.15, 0.18, '#e8c23a']]) {
        ctx.beginPath();
        ctx.ellipse(gx + dx * ppt, gy + dy * ppt * DEPTH - r * ppt * 0.45, r * ppt, r * ppt * 0.7, 0, 0, Math.PI * 2);
        ctx.fillStyle = c; ctx.fill();
      }
      top = gy - 0.8 * ppt * 0.7;
    }
    if (m.camp?.done) {
      const col = this.colours[m.camp.owner] || SIDE[m.camp.team];
      const sz = Math.max(16, 26 * zoom);
      const bob = Math.sin(t * 3 + m.id) * 2;
      ctx.beginPath();
      ctx.arc(gx, top - sz * 0.6 + bob, sz * 0.62, 0, Math.PI * 2);
      ctx.fillStyle = 'rgb(20 14 8 / .75)'; ctx.fill();
      ctx.lineWidth = 2.5; ctx.strokeStyle = col; ctx.stroke();
      // a pickaxe (drawn, so it looks the same on every phone)
      const cx = gx, cy = top - sz * 0.6 + bob, k = sz * 0.36;
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#a8763c'; ctx.lineWidth = Math.max(2, k * 0.28);
      ctx.beginPath(); ctx.moveTo(cx - k * 0.75, cy + k * 0.75); ctx.lineTo(cx + k * 0.45, cy - k * 0.45); ctx.stroke();
      ctx.strokeStyle = '#d8dde2'; ctx.lineWidth = Math.max(2, k * 0.3);
      // the head: across the top of the handle, bowed away from it, pointed at both ends
      const hx = cx + k * 0.45, hy = cy - k * 0.45;
      ctx.beginPath(); ctx.moveTo(hx - k * 0.95, hy - k * 0.35); ctx.quadraticCurveTo(hx + k * 0.25, hy - k * 0.25, hx + k * 0.35, hy + k * 0.95); ctx.stroke();
      ctx.lineCap = 'butt';
    }
  }

  /** A team's colour: its first player's. */
  teamColour(team) {
    const p = this.w.sides.findIndex((s) => s.team === team);
    return this.colours[p] || SIDE[team];
  }

  /**
   * Where each team's end of the map stops (its explosion zone): a faint dashed line in
   * the team's colour, a small label at the top.
   */
  drawThirds(top, bottom) {
    const { ctx } = this;
    const edge = TERRITORY.edge;
    ctx.save();
    ctx.lineWidth = 2;
    ctx.setLineDash([10, 10]);
    ctx.font = '600 11px sans-serif';
    ctx.textAlign = 'center';
    for (const team of [0, 1]) {
      const [x] = this.toScreen(team === 0 ? edge : LANE.length - edge, 0);
      if (x < -40 || x > this.vw + 40) continue;
      ctx.globalAlpha = 0.32;
      ctx.strokeStyle = this.teamColour(team);
      ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
      ctx.globalAlpha = 0.5;
      ctx.fillStyle = '#fff4d6';
      ctx.fillText(team === this.myTeam ? 'Your end' : 'Enemy end', x + (team === 0 ? -1 : 1) * 38, Math.max(14, top - 4));
    }
    ctx.restore();
  }

  // The river splitting the middle of the map into two lanes
  drawRiver(t) {
    const { ctx } = this;
    const [x0, y0] = this.toScreen(RIVER.x0, -RIVER.half);
    const [x1, y1] = this.toScreen(RIVER.x1, RIVER.half);
    if (x1 < -200 || x0 > this.vw + 200) return;
    const img = this.riverImage();
    if (img) {
      // The game's water, shallows, wet sand and beach, made once (riverImage) and scaled to the view
      const ppt = TILE * this.cam.zoom;
      const [ox, oy] = this.toScreen(RIVER.x0 - SHORE.margin, -RIVER.half - SHORE.margin);
      ctx.drawImage(img, ox, oy, img.width * (ppt / SHORE.res), img.height * (ppt / SHORE.res));
    } else {
      const g = ctx.createLinearGradient(0, y0, 0, y1);
      g.addColorStop(0, '#2f5d73'); g.addColorStop(0.5, '#3d7590'); g.addColorStop(1, '#2f5d73');
      ctx.fillStyle = '#6b5a3a';   // muddy banks
      ctx.fillRect(x0 - 6, y0 - 5, x1 - x0 + 12, y1 - y0 + 10);
      ctx.fillStyle = g;
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    }
    // The game's shore foam, washing in and out along both banks
    const foam = this.sprites?.foam;
    if (foam) {
      const ppt = TILE * this.cam.zoom;
      const n = foam.cols * foam.rows;
      const w = 2.4 * ppt, h = w * 0.5;
      ctx.globalAlpha = 0.5;
      for (const bank of [-1, 1]) {
        for (let i = 0, x = RIVER.x0 + 1.2; x < RIVER.x1 - 1.2; x += 2.1, i++) {
          const [fx, fy] = this.toScreen(x, bank * (RIVER.half - 0.35));
          if (fx < -w || fx > this.vw + w) continue;
          const f = Math.floor(t * 9 + i * 11 + (bank > 0 ? 31 : 0)) % n;
          const sx = (f % foam.cols) * foam.size, sy = Math.floor(f / foam.cols) * foam.size;
          if (bank > 0) {
            ctx.save(); ctx.translate(0, fy * 2); ctx.scale(1, -1);
            ctx.drawImage(foam.atlas, sx, sy, foam.size, foam.size, fx - w / 2, fy - h / 2, w, h);
            ctx.restore();
          } else ctx.drawImage(foam.atlas, sx, sy, foam.size, foam.size, fx - w / 2, fy - h / 2, w, h);
        }
      }
      ctx.globalAlpha = 1;
    }
  }

  /**
   * The river as the game draws water: deep water in the middle, lighter shallows,
   * wet sand and beach out to a wavy shoreline, each edge feathered. Painted once
   * into an image (SHORE.res px a tile, squashed like the ground) and reused.
   */
  riverImage() {
    if (this.riverImg !== undefined) return this.riverImg;
    const tex = this.sprites?.textures;
    if (!tex?.water || !tex?.beach) { this.riverImg = null; return null; }
    const R = SHORE.res, m = SHORE.margin;
    const wTiles = RIVER.x1 - RIVER.x0 + 2 * m, hTiles = 2 * (RIVER.half + m);
    const c = document.createElement('canvas');
    c.width = Math.round(wTiles * R);
    c.height = Math.round(hTiles * R * DEPTH);
    const ctx = c.getContext('2d');
    // Smooth wobble along each bank (the same shape every game)
    const wob = (x, seed) => 0.18 * Math.sin(x * 0.9 + seed) + 0.12 * Math.sin(x * 2.3 + seed * 1.7) + 0.06 * Math.sin(x * 5.1 + seed * 0.4);
    const shape = (d) => {
      // outline of the water grown by d tiles, in image pixels; ends rounded
      const pts = [];
      const L = RIVER.x1 - RIVER.x0;
      for (let i = 0; i <= 60; i++) { const x = (i / 60) * L; pts.push([x, -(RIVER.half + d + wob(x, 1))]); }
      for (let i = 1; i < 12; i++) { const a = -Math.PI / 2 + (i / 12) * Math.PI; pts.push([L + Math.cos(a) * (0.2 + d), Math.sin(a) * (RIVER.half + d)]); }
      for (let i = 60; i >= 0; i--) { const x = (i / 60) * L; pts.push([x, RIVER.half + d + wob(x, 4)]); }
      for (let i = 1; i < 12; i++) { const a = Math.PI / 2 + (i / 12) * Math.PI; pts.push([Math.cos(a) * (0.2 + d), Math.sin(a) * (RIVER.half + d)]); }
      ctx.beginPath();
      pts.forEach(([x, y], i) => { const px = (x + m) * R, py = (y + RIVER.half + m) * R * DEPTH; if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py); });
      ctx.closePath();
    };
    const pattern = (bmp, tiles) => {
      const p = ctx.createPattern(bmp, 'repeat');
      p.setTransform(new DOMMatrix().scaleSelf(1, DEPTH).rotateSelf(45).scaleSelf((tiles * R) / bmp.width));
      return p;
    };
    // Toned down to sit with the grass: less saturated, a little darker and greener,
    // a narrow beach, and every edge feathered (the image is big enough that nothing is cut off square).
    const layer = (d, bmp, tiles, blur, tone = 'saturate(.7) brightness(.92)') => {
      if (!bmp) return;
      ctx.save();
      ctx.filter = `${blur ? `blur(${blur}px) ` : ''}${tone}`;
      shape(d);
      ctx.fillStyle = pattern(bmp, tiles);
      ctx.fill();
      ctx.restore();
    };
    layer(SHORE.beach, tex.beach, 5, R * 0.45, 'saturate(.55) brightness(.8)');
    layer(0.3, tex.wetbeach || tex.beach, 5, R * 0.2, 'saturate(.6) brightness(.8)');
    layer(0, tex.shallow || tex.water, 6, R * 0.15);
    layer(-0.7, tex.water, 6, R * 0.4, 'saturate(.6) brightness(.85)');
    // a wash of the grass's olive over everything drawn
    ctx.globalCompositeOperation = 'source-atop';
    ctx.fillStyle = 'rgb(74 96 44 / .2)';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.globalCompositeOperation = 'source-over';
    this.riverImg = c;
    return c;
  }

  /** Trees, bushes and reeds along the river banks: placed the same way every game (decoration only). */
  treeList() {
    if (this.trees) return this.trees;
    const all = this.sprites?.trees || {};
    const out = [];
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const pick = (names) => names.filter((n) => all[n]);
    const near = pick(['n_tree_reeds_x1', 'n_tree_bush_a_x1']);
    const big = pick(['n_tree_oak_x1', 'n_tree_green_oak_x1', 'n_tree_willow_x1', 'n_tree_palm_x1', 'n_tree_pine_x1']);
    if (!near.length && !big.length) { this.trees = []; return this.trees; }
    const add = (x, y, names) => {
      if (!names.length) return;
      const n = names[Math.floor(rnd() * names.length)];
      out.push({ x, y, name: n, big: names === big, frame: Math.floor(rnd() * all[n].frames.length) });
    };
    for (const side of [-1, 1]) {
      // reeds and bushes right at the water's edge, a few trees just behind
      for (let x = RIVER.x0 + 0.5; x < RIVER.x1 - 0.5; x += 1.1 + rnd() * 1.6) add(x, side * (RIVER.half + 0.35 + rnd() * 0.35), near);
      for (let x = RIVER.x0 + 1.5; x < RIVER.x1 - 1.5; x += 5 + rnd() * 4) add(x, side * (RIVER.half + 0.9 + rnd() * 0.3), big);
    }
    // small groves at both ends of the river
    for (const ex of [RIVER.x0 - 0.6, RIVER.x1 + 0.6]) for (let i = 0; i < 3; i++) add(ex + (rnd() - 0.5) * 0.8, (rnd() - 0.5) * 1.6, i ? near : big);
    this.trees = out;
    return out;
  }

  drawTree(tr, zoom) {
    const sp = this.sprites?.trees?.[tr.name];
    if (!sp) return;
    const [sx, sy] = this.toScreen(tr.x, tr.y);
    if (sx < -120 || sx > this.vw + 120) return;
    const [fx, fy, fw, fh, ax, ay] = sp.frames[tr.frame];
    // Smaller than in the game, so they decorate the banks without hiding the fighting
    const z = zoom * (tr.big ? 0.36 : 0.5);
    this.ctx.drawImage(sp.atlas, fx, fy, fw, fh, sx - ax * z, sy - ay * z, fw * z, fh * z);
  }

  ellipse(x, y, r, fill) {
    const [sx, sy] = this.toScreen(x, y);
    const ppt = TILE * this.cam.zoom;
    this.ctx.beginPath();
    this.ctx.ellipse(sx, sy, r * ppt, r * ppt * DEPTH, 0, 0, Math.PI * 2);
    this.ctx.fillStyle = fill;
    this.ctx.fill();
  }

  // Scorched ground where an explosion went off, fading over 8 seconds
  drawScorch(t) {
    for (const e of this.w.effects) {
      const age = t - e.t;
      if (age > 8) continue;
      this.ellipse(e.x, e.y, BLAST.radius * 0.9, `rgb(30 20 10 / ${0.45 * (1 - age / 8)})`);
    }
  }

  // The blast itself: a flash and an expanding ring of fire
  drawBlasts(t) {
    const { ctx } = this;
    const ppt = TILE * this.cam.zoom;
    for (const e of this.w.effects) {
      const age = t - e.t;
      if (age > 1.4) continue;
      const k = age / 1.4;
      const [sx, sy] = this.toScreen(e.x, e.y);
      if (age < 0.25) this.ellipse(e.x, e.y, BLAST.radius * (0.4 + age * 2.4), `rgb(255 245 200 / ${0.85 - age * 2})`);
      ctx.beginPath();
      ctx.ellipse(sx, sy, BLAST.radius * ppt * (0.3 + k * 0.8), BLAST.radius * ppt * DEPTH * (0.3 + k * 0.8), 0, 0, Math.PI * 2);
      ctx.strokeStyle = `rgb(255 140 40 / ${1 - k})`;
      ctx.lineWidth = 10 * (1 - k) + 2;
      ctx.stroke();
      // a column of smoke and fire rising
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2 + e.x;
        const rr = BLAST.radius * ppt * 0.35 * k;
        ctx.fillStyle = i % 2 ? `rgb(255 120 30 / ${0.7 * (1 - k)})` : `rgb(70 60 50 / ${0.6 * (1 - k)})`;
        ctx.beginPath();
        ctx.arc(sx + Math.cos(a) * rr, sy - k * 60 - Math.sin(a) * rr * DEPTH, (10 + 18 * k) * this.cam.zoom * 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // Aiming: darken where it can't go (outside your third), then the area it would hit
    if (this.aiming) {
      const [z0, z1] = this.w.blastZone(this.myTeam);
      const [sx0] = this.toScreen(z0, 0);
      const [sx1] = this.toScreen(z1, 0);
      ctx.fillStyle = 'rgb(0 0 0 / .35)';
      if (sx0 > 0) ctx.fillRect(0, 0, sx0, this.vh);
      if (sx1 < this.vw) ctx.fillRect(sx1, 0, this.vw - sx1, this.vh);
      ctx.strokeStyle = 'rgb(255 170 60 / .9)';
      ctx.lineWidth = 2;
      ctx.setLineDash([10, 6]);
      ctx.beginPath();
      for (const ex of [sx0, sx1]) if (ex > 0 && ex < this.vw) { ctx.moveTo(ex, 0); ctx.lineTo(ex, this.vh); }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (this.aiming && this.aimPoint) {
      const [ax, ay] = this.toScreen(this.aimPoint[0], this.aimPoint[1]);
      this.ellipse(this.aimPoint[0], this.aimPoint[1], BLAST.radius, 'rgb(255 120 30 / .18)');
      ctx.setLineDash([8, 6]);
      ctx.strokeStyle = 'rgb(255 170 60 / .95)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.ellipse(ax, ay, BLAST.radius * ppt, BLAST.radius * ppt * DEPTH, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  /** A selection circle on the ground round (x, y), r tiles across, in gold. */
  ring(x, y, r) {
    const { ctx } = this;
    const [cx, cy] = this.toScreen(x, y);
    const [ex] = this.toScreen(x + r, y);
    const [, ey] = this.toScreen(x, y + r);
    const rx = Math.abs(ex - cx), ry = Math.max(4, Math.abs(ey - cy));
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = 'rgb(255 217 122 / .16)'; ctx.fill();
    ctx.strokeStyle = '#ffd97a'; ctx.lineWidth = 2.5; ctx.stroke();
  }

  diamond(x, y, half, fill, stroke) {
    const { ctx } = this;
    const pts = [[x - half, y - half], [x + half, y - half], [x + half, y + half], [x - half, y + half]].map(([px, py]) => this.toScreen(px, py));
    ctx.beginPath();
    pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
    ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1.5; ctx.stroke(); }
  }

  /** pass: 'body' (the building), 'top' (its badge and bars, drawn after everything else), or 'all'. */
  drawStructure(b, t, ppt, pass = 'all') {
    const { ctx } = this;
    const [sx] = this.toScreen(b.x, b.y);
    if (sx < -200 || sx > this.vw + 200) return;
    const dead = b.hp <= 0;
    const { size, iy, lift, lx, rx, ty, by } = this.boxOf(b);
    const zoom = this.cam.zoom;
    ctx.globalAlpha = dead ? Math.max(0, 1 - (t - b.diedAt) / 3) : 1;
    const selected = this.selected === b.id || Boolean(this.group?.has(b.id));
    const own = b.owner !== undefined ? this.colours[b.owner] : SIDE[b.side];
    // The building itself: the game's graphic for the owner's civ, in their colour.
    // (Until it's ready, or without the graphics: a stone platform.)
    const bs = this.buildingSprite(b);
    // Without the graphics (a plain platform), or collapsing, or going up: all in one go
    if (pass === 'top' && (!bs || dead || (b.kind === 'building' && b.done === false))) { ctx.globalAlpha = 1; return; }
    if (dead && bs) { ctx.globalAlpha = 1; this.drawCollapse(b, bs, t, rx - lx); return; }
    if (!dead && b.kind === 'building' && b.done === false) { this.drawConstruction(b, bs, t, selected); return; }
    let spriteTop = null;
    if (bs) {
      const [fx, fy, fw, fh, ax, ay] = bs.frame;
      const [gx, gy] = this.toScreen(b.x, b.y);
      const k = this.spriteScale(b, bs, rx - lx);
      if (pass !== 'top') {
        if (selected) this.ring(b.x, b.y, b.r * 1.25);
        ctx.drawImage(bs.atlas, fx, fy, fw, fh, gx - ax * k, gy - ay * k, fw * k, fh * k);
        if (pass === 'body') { ctx.globalAlpha = 1; return; }
      }
      if (dead) ctx.globalAlpha *= 0.5;
      spriteTop = gy - ay * k;
    } else {
      // A raised stone platform: front face, then the top in the side's trim
      ctx.fillStyle = dead ? '#2a241c' : '#4b4335';
      ctx.fillRect(lx, by - lift, rx - lx, lift + 2);
      ctx.fillStyle = dead ? '#3a3328' : '#7a7160';
      ctx.fillRect(lx, ty - lift, rx - lx, by - ty);
      ctx.strokeStyle = selected ? '#ffd97a' : own; ctx.lineWidth = selected ? 3 : 2;
      ctx.strokeRect(lx, ty - lift, rx - lx, by - ty);
    }
    // The picture on the platform: for a training building, the unit it makes now
    // (it changes when you upgrade), with the building's own icon small in the corner.
    const trains = b.kind === 'building' && b.line !== 'market' && b.line !== 'camp' && !b.def;
    const line = trains ? this.w.line(b.owner, b.line) : null;
    const unitImg = trains ? this.unitIcons[line.tiers[b.tier].unitId] : null;
    if (trains) {
      const f = this.w.kits[b.owner].fighter(b.line, b.tier);
      this.spriteFor(f.unitId, b.owner);
      if (f.walkAs) this.spriteFor(f.walkAs, b.owner);
    }   // get its soldiers' colours ready before they come out
    const bImg = this.buildingIcons[b.building];
    const main = unitImg?.complete && unitImg.naturalWidth ? unitImg : bImg;
    // A short pop and gold flash right after an upgrade
    const since = b.upgradedAt !== undefined ? Math.max(0, t - b.upgradedAt) : 99;
    const pop = since < 0.6 ? 1 + 0.18 * Math.sin((since / 0.6) * Math.PI) : 1;
    // With the building graphic, the unit it trains is a smaller badge over its roof.
    const base = bs ? size * 0.62 : size;
    const sz = base * pop;
    const ix = sx - sz / 2;
    const iy2 = (bs ? Math.max(spriteTop - base * 0.35, iy - base) : iy) - (sz - base);
    if (bs && (!trains || b.kind === 'castle')) {
      // Castle and Market: no badge, just their bars
      ctx.globalAlpha = 1;
      if (dead) return;
      const bw = Math.max(40, (rx - lx) * 0.8);
      this.bar(sx - bw / 2, spriteTop - 4, bw, 5, b.hp / b.maxHp);
      return;
    }
    ctx.fillStyle = SIDE_DARK[b.side];
    ctx.fillRect(ix - 3, iy2 - 3, sz + 6, sz + 6);
    if (main?.complete && main.naturalWidth) {
      ctx.drawImage(main, ix, iy2, sz, sz);
      // Destroyed: darkened. (A canvas filter would be simpler but is very slow on phones.)
      if (dead) { ctx.fillStyle = 'rgb(20 16 10 / .65)'; ctx.fillRect(ix, iy2, sz, sz); }
    } else {
      ctx.fillStyle = '#8a7a5a';
      ctx.fillRect(ix, iy2, sz, sz);
    }
    const frame = selected ? '#ffd97a' : b.hold ? '#6cc3ff' : own;
    ctx.strokeStyle = frame; ctx.lineWidth = 2.5;
    ctx.strokeRect(ix - 2, iy2 - 2, sz + 4, sz + 4);
    if (since < 1.2 && !dead) {
      ctx.strokeStyle = `rgb(255 217 122 / ${1 - since / 1.2})`;
      ctx.lineWidth = 4;
      const g = 4 + since * 14;
      ctx.strokeRect(ix - g, iy2 - g, sz + 2 * g, sz + 2 * g);
    }
    ctx.globalAlpha = 1;
    if (dead) return;
    if (trains) {
      // Building icon in the bottom-left corner
      const c = Math.max(12, sz * 0.36);
      ctx.fillStyle = SIDE_DARK[b.side];
      ctx.fillRect(ix - 4, iy2 + sz - c + 4, c + 2, c + 2);
      if (bImg?.complete && bImg.naturalWidth) ctx.drawImage(bImg, ix - 3, iy2 + sz - c + 5, c, c);
      ctx.strokeStyle = frame; ctx.lineWidth = 1.5;
      ctx.strokeRect(ix - 4, iy2 + sz - c + 4, c + 2, c + 2);
      // Upgrade step in the top-right corner: I, II, III...
      if (b.tier > 0) {
        const label = ['I', 'II', 'III', 'IV', 'V', 'VI'][b.tier];
        ctx.font = `700 ${Math.round(10 + 4 * zoom)}px "Merriweather", Georgia, serif`;
        ctx.textAlign = 'right';
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgb(0 0 0 / .85)';
        ctx.strokeText(label, ix + sz - 2, iy2 + 13 + 3 * zoom);
        ctx.fillStyle = '#ffd97a';
        ctx.fillText(label, ix + sz - 2, iy2 + 13 + 3 * zoom);
      }
    }
    // Slow ones (siege, mostly): seconds to the next unit, in the badge's bottom-right corner
    const left = trains && b.every ? Math.ceil(Math.max(0, b.timer) / GAME_SPEED) : 0;
    if (b.owner === this.me && !b.waiting && b.every / GAME_SPEED >= 20 && left > 0) {
      ctx.font = `700 ${Math.round(9 + 3 * zoom)}px system-ui, sans-serif`;
      ctx.textAlign = 'right';
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgb(0 0 0 / .9)';
      ctx.strokeText(`${left}s`, ix + sz - 2, iy2 + sz - 3);
      ctx.fillStyle = '#ffe9a8';
      ctx.fillText(`${left}s`, ix + sz - 2, iy2 + sz - 3);
    }
    const top = iy2 - 12;
    // HP bar
    const bw = Math.max(40, sz + 6);
    this.bar(sx - bw / 2, top, bw, 5, b.hp / b.maxHp);
    // Training bar: fills until the next unit comes out. Held: blue, and glowing when the unit is waiting.
    if (trains && b.every) {
      const frac = b.waiting ? 1 : 1 - Math.max(0, b.timer) / b.every;
      const h = Math.max(5, 6 * zoom);
      const y = bs ? by + 2 : iy2 + sz + 5;
      ctx.fillStyle = 'rgb(0 0 0 / .6)';
      ctx.fillRect(ix - 3, y - 1, sz + 6, h + 2);
      ctx.fillStyle = b.hold ? '#4fb0ff' : '#e8d9a8';
      ctx.fillRect(ix - 2, y, (sz + 4) * frac, h);
      if (b.waiting) {
        // Ready and waiting for GO: a pulsing outline (shadow blur is too slow on phones)
        ctx.strokeStyle = `rgb(140 210 255 / ${0.45 + 0.45 * Math.sin(performance.now() / 160)})`;
        ctx.lineWidth = 3;
        ctx.strokeRect(ix - 5, y - 3, sz + 10, h + 6);
      }
    }
  }

  /**
   * How much to scale a building's graphic. Wonders are tall and some (the Indian and Gothic
   * ones) very tall: a Wonder is shrunk further if it would push its health bar off the top.
   */
  spriteScale(b, bs, boxW) {
    const [, , fw, , , ay] = bs.frame;
    const k = (boxW * (b.kind === 'castle' ? 1.35 : 1.3)) / fw;
    if (b.kind !== 'castle') return k;
    const [, gy] = this.toScreen(b.x, b.y);
    return Math.min(k, (gy - 22) / Math.max(1, ay));   // keep 22 px above it for the bar
  }

  /**
   * A building going up: the game's construction graphic when the sprite pack has it,
   * otherwise the building rising out of the ground inside wooden scaffolding.
   * A yellow bar shows how far along it is; it's weak until finished.
   */
  drawConstruction(b, bs, t, selected) {
    const { ctx } = this;
    const k = Math.max(0, Math.min(1, (t - b.buildStart) / Math.max(0.1, b.buildEnd - b.buildStart)));
    const [gx, gy] = this.toScreen(b.x, b.y);
    const { lx, rx, size, iy } = this.boxOf(b);
    if (selected) this.ring(b.x, b.y, b.r * 1.25);
    const found = this.sprites?.foundations?.[BUILDING_KIND[b.building]];
    let top = iy;
    if (bs) {
      const [fx, fy, fw, fh, ax, ay] = bs.frame;
      const sc = ((rx - lx) * 1.3) / fw;
      const x0 = gx - ax * sc, y0 = gy - ay * sc, w = fw * sc, h = fh * sc;
      const shown = 0.12 + 0.88 * k;   // how much of it is up, from the ground
      ctx.save();
      ctx.beginPath(); ctx.rect(x0 - 2, y0 + h * (1 - shown), w + 4, h * shown + 2); ctx.clip();
      ctx.globalAlpha = 0.9;
      ctx.drawImage(bs.atlas, fx, fy, fw, fh, x0, y0, w, h);
      ctx.restore();
      top = y0 + h * (1 - shown) - 6;
      if (found) {
        // the game's scaffolding round it, a stage further on each third of the build
        const [qx, qy, qw, qh, qax, qay] = found.frames[Math.min(found.frames.length - 1, Math.floor(k * found.frames.length))];
        ctx.drawImage(found.atlas, qx, qy, qw, qh, gx - qax * sc, gy - qay * sc, qw * sc, qh * sc);
        top = Math.min(top, gy - qay * sc);
      } else {
        // no scaffolding graphic: poles and planks in front, up to just above the work
        const yBot = gy + 2;
        ctx.strokeStyle = 'rgb(122 88 46 / .95)';
        ctx.lineWidth = Math.max(1.5, 2.2 * this.cam.zoom);
        const poles = 4;
        ctx.beginPath();
        for (let i = 0; i < poles; i++) {
          const px = x0 + w * (0.14 + (0.72 * i) / (poles - 1));
          ctx.moveTo(px, yBot); ctx.lineTo(px, top);
        }
        for (let py = yBot - 10; py > top; py -= Math.max(9, 14 * this.cam.zoom)) { ctx.moveTo(x0 + w * 0.1, py); ctx.lineTo(x0 + w * 0.9, py); }
        ctx.stroke();
      }
    } else {
      // no graphics: the stone platform, faded, with the icon
      ctx.globalAlpha = 0.6;
      const img = this.buildingIcons[b.building];
      if (img?.complete && img.naturalWidth) ctx.drawImage(img, gx - size / 2, iy, size, size);
      ctx.globalAlpha = 1;
    }
    const bw = Math.max(40, (rx - lx) * 0.8);
    this.bar(gx - bw / 2, top - 12, bw, 5, b.hp / b.maxHp);
    ctx.fillStyle = 'rgb(0 0 0 / .7)';
    ctx.fillRect(gx - bw / 2 - 1, top - 5, bw + 2, 6);
    ctx.fillStyle = '#ffd24a';
    ctx.fillRect(gx - bw / 2, top - 4, bw * k, 4);
  }

  /**
   * A building falling: it sinks into the ground behind a cloud of dust, leaving the
   * game's rubble. (The game's own per-civ collapse animations would add tens of MB.)
   */
  drawCollapse(b, bs, t, boxW) {
    const { ctx } = this;
    const age = Math.max(0, t - b.diedAt);
    const k = Math.min(1, age / 1.4);
    const [gx, gy] = this.toScreen(b.x, b.y);
    const [fx, fy, fw, fh, ax, ay] = bs.frame;
    const sc = this.spriteScale(b, bs, boxW);
    const fade = age > 2.2 ? Math.max(0, 1 - (age - 2.2) / 0.8) : 1;
    // rubble on the ground
    const rub = this.sprites?.rubble?.[BUILDING_KIND[b.building]];
    if (rub) {
      const [rx0, ry0, rw, rh, rax, ray] = rub.frame;
      const rs = sc * Math.min(1.2, fw / Math.max(1, rw));
      ctx.globalAlpha = Math.min(1, age * 2) * fade;
      ctx.drawImage(rub.atlas, rx0, ry0, rw, rh, gx - rax * rs, gy - ray * rs, rw * rs, rh * rs);
    }
    // the building, sinking and shaking, cut off at the ground
    if (k < 1) {
      ctx.save();
      ctx.globalAlpha = (1 - k * 0.7) * fade;
      const ground = gy - ay * sc + fh * sc;   // bottom of the sprite
      ctx.beginPath(); ctx.rect(gx - fw * sc, gy - ay * sc - 20, fw * sc * 2, ground - (gy - ay * sc) + 20); ctx.clip();
      const shake = Math.sin(age * 40) * 2 * (1 - k);
      ctx.drawImage(bs.atlas, fx, fy, fw, fh, gx - ax * sc + shake, gy - ay * sc + k * k * fh * sc * 0.75, fw * sc, fh * sc);
      ctx.restore();
    }
    // dust rolling out from the base
    const puffs = 9;
    for (let i = 0; i < puffs; i++) {
      const a = (i / puffs) * Math.PI * 2 + b.id;
      const spread = boxW * (0.25 + 0.45 * Math.min(1, age / 1.8));
      const r = boxW * (0.12 + 0.12 * Math.min(1, age / 1.5));
      ctx.globalAlpha = Math.max(0, 0.55 * (1 - age / 2.8));
      ctx.fillStyle = i % 3 ? 'rgb(150 135 110)' : 'rgb(110 98 82)';
      ctx.beginPath();
      ctx.arc(gx + Math.cos(a) * spread, gy - r * 0.6 + Math.sin(a) * spread * DEPTH - age * 8, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  bar(x, y, w, h, frac) {
    const { ctx } = this;
    ctx.fillStyle = 'rgb(0 0 0 / .7)';
    ctx.fillRect(x - 1, y - 1, w + 2, h + 2);
    ctx.fillStyle = frac > 0.5 ? '#3fcf3f' : frac > 0.25 ? '#e8c23a' : '#e2412e';
    ctx.fillRect(x, y, w * Math.max(0, frac), h);
  }

  /**
   * The sprite to draw a unit with, in its player's colour: { sprite, side } where
   * side says which frames ('blue' face right, 'red' face left). Colours are
   * applied in the background (spritepack tint) the first time a unit is needed;
   * buildings ask for theirs as soon as they're built, so it's ready before the
   * first soldier comes out. Until then: any colour already made, else the icon.
   */
  spriteFor(unitId, player) {
    const pack = this.sprites?.pack;
    if (!pack?.has(unitId)) return { sprite: null, side: 'blue' };
    const paint = this.paint?.[player] ?? 'blue';
    const team = typeof paint === 'string';
    const key = team ? `${unitId}|team` : `${unitId}|${paint.join(',')}`;
    const got = this.tinted.get(key);
    if (got && typeof got === 'object') return { sprite: got, side: team ? paint : 'blue' };
    if (!got) {
      this.tinted.set(key, 'pending');
      (team ? pack.unit(unitId) : pack.unitIn(unitId, paint))
        .then((sp) => this.tinted.set(key, sp || 'failed'), () => this.tinted.set(key, 'failed'));
    }
    const any = this.tinted.get(`${unitId}|team`);
    return typeof any === 'object' ? { sprite: any, side: team ? paint : 'blue' } : { sprite: null, side: 'blue' };
  }

  /** A structure's building graphic, in its owner's colour and civ's architecture: { atlas, frame } or null. */
  buildingSprite(b) {
    const pack = this.sprites?.pack;
    const kind = BUILDING_KIND[b.building];
    if (!pack || !kind) return null;
    const player = b.owner ?? this.w.teams[b.side].wonderOwner ?? this.w.teams[b.side].players[0];
    const name = pack.buildingSet(this.civs?.[player])?.[kind];
    if (!name) return null;
    const paint = this.paint?.[player] ?? 'blue';
    const rgb = typeof paint === 'string' ? TEAM_RGB[paint] : paint;
    const key = `${name}|${rgb.join(',')}`;
    const got = this.tinted.get(key);
    if (got && typeof got === 'object') return got;
    if (!got) {
      this.tinted.set(key, 'pending');
      pack.building(name, rgb).then((sp) => this.tinted.set(key, sp || 'failed'), () => this.tinted.set(key, 'failed'));
    }
    return null;
  }

  dispose() { this.tinted.clear(); }

  drawUnit(u, x, y, t, zoom) {
    const { ctx } = this;
    const [sx, sy] = this.toScreen(x, y);
    if (sx < -80 || sx > this.vw + 80) return;
    const dead = u.hp <= 0;
    // (A trebuchet uses the packed unit's graphics while packed.)
    const packedLook = u.f.walkAs && (u.packed || u.moving) && !u.packing;
    const { sprite, side } = this.spriteFor(packedLook ? u.f.walkAs : u.f.unitId, u.owner ?? this.w.teams[u.side].players[0]);
    let fr = null;
    if (sprite) {
      const { anims } = sprite;
      const seq = (a) => anims[a]?.frames?.[side];
      const at = (a, el, loop) => {
        const fs = seq(a);
        if (!fs?.length) return null;
        let n = Math.floor(Math.max(0, el) / (anims[a].fdur || 0.1));   // (single-frame poses have no frame time)
        n = loop ? ((n % fs.length) + fs.length) % fs.length : Math.min(n, fs.length - 1);
        return fs[n];
      };
      if (dead) fr = at('death', t - u.diedAt, false);
      else if (u.packing && seq('pack')?.length) {
        // (Un)packing: the assembly stages forwards to unpack, backwards to pack.
        const fs = seq('pack');
        const k = Math.max(0, Math.min(0.999, (t - u.packStart) / (u.f.packs || 1)));
        const i = Math.floor(k * (fs.length + 1));
        fr = u.packing === 'unpack' ? (i < fs.length ? fs[i] : at('idle', 0, true)) : (i === 0 ? at('idle', 0, true) : fs[fs.length - i] || fs[0]);
      } else {
        const atk = seq('attack');
        if (u.attackStart !== null && atk && t - u.attackStart < atk.length * anims.attack.fdur) fr = at('attack', t - u.attackStart, false);
        else if (u.moving) fr = at('walk', t + u.id * 0.13, true) || at('idle', t, true);
        else fr = at('idle', t + u.id * 0.21, true);
      }
      if (fr) {
        const [fx, fy, fw, fh, ax, ay] = fr;
        if (dead) ctx.globalAlpha = Math.max(0, 1 - Math.max(0, t - u.diedAt - 2.5) / 1.5);
        const flip = side === 'blue' ? u.face < 0 : u.face > 0;   // blue frames face right, red ones left
        if (flip) {
          ctx.save(); ctx.translate(sx, 0); ctx.scale(-1, 1);
          ctx.drawImage(sprite.atlas, fx, fy, fw, fh, -ax * zoom, sy - ay * zoom, fw * zoom, fh * zoom);
          ctx.restore();
        } else ctx.drawImage(sprite.atlas, fx, fy, fw, fh, sx - ax * zoom, sy - ay * zoom, fw * zoom, fh * zoom);
        ctx.globalAlpha = 1;
      }
    }
    if (!fr) {
      // No in-game graphics for this unit: its icon in a ring of the side's colour.
      if (dead) return;
      const r = Math.max(9, 22 * zoom);
      ctx.beginPath(); ctx.arc(sx, sy - r, r, 0, Math.PI * 2);
      ctx.fillStyle = SIDE_DARK[u.side]; ctx.fill();
      const img = this.unitIcons[u.f.unitId];
      if (img?.complete && img.naturalWidth) {
        ctx.save(); ctx.clip(); ctx.drawImage(img, sx - r, sy - 2 * r, 2 * r, 2 * r); ctx.restore();
      }
      ctx.lineWidth = 2.5; ctx.strokeStyle = SIDE[u.side]; ctx.stroke();
    }
    if (!dead && u.hp < u.f.hp) {
      const top = sy - (fr ? fr[5] : 44) * zoom - 6;
      const bw = Math.max(16, 26 * zoom);
      this.bar(sx - bw / 2, top, bw, 3, u.hp / u.f.hp);
    }
  }

  drawShots(t, zoom, ppt) {
    const { ctx } = this;
    for (const s of this.w.shots) {
      if (t < s.t0 || t > s.t1) continue;
      const k = (t - s.t0) / Math.max(1e-3, s.t1 - s.t0);
      const dist = Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
      const gun = /shot/.test(s.sprite || '');
      const flat = /bolt|chakram/.test(s.sprite || '');   // Scorpion bolts fly dead level
      const peak = flat ? 0 : gun ? 0.03 * dist : Math.min(1.8, 0.1 + dist * 0.08 + Math.max(0, s.arc) * dist);
      const startH = s.castle ? 2.2 : 0.55;
      const h = (q) => startH * (1 - q) + 0.3 * q + 4 * peak * q * (1 - q);
      const at = (q) => {
        const [x, y] = this.toScreen(s.x0 + (s.x1 - s.x0) * q, s.y0 + (s.y1 - s.y0) * q);
        return [x, y - h(q) * ppt * 0.82];
      };
      const [px, py] = at(k);
      const [qx, qy] = at(Math.min(1, k + 0.03));
      const sprite = this.sprites?.projectiles?.[s.sprite];
      const seq = sprite?.frames?.[s.x1 >= s.x0 ? 'right' : 'left'];
      if (seq?.length) {
        // The game's projectile at the same scale as the units: arrows, bolts and spears tilt
        // with the flight (pitch frames); stones, balls and axes tumble (spin frames).
        let n;
        if (sprite.mode === 'pitch') {
          const ang = Math.atan2(qy - py, Math.abs(qx - px) || 1e-6);
          n = Math.round(Math.min(1, Math.max(0, (ang + Math.PI / 2.4) / (Math.PI / 1.2))) * (seq.length - 1));
        } else n = Math.floor((t - s.t0) / (sprite.fdur || 0.05)) % seq.length;
        const [fx, fy, fw, fh, ax, ay] = seq[n];
        ctx.drawImage(sprite.atlas, fx, fy, fw, fh, px - ax * zoom, py - ay * zoom, fw * zoom, fh * zoom);
        continue;
      }
      const len = Math.hypot(qx - px, qy - py) || 1;
      const tail = (gun ? 30 : 12) * Math.max(zoom, 0.6);
      ctx.strokeStyle = gun ? 'rgb(255 245 205 / .9)' : 'rgb(240 225 180 / .95)';
      ctx.lineWidth = Math.max(1.4, 2 * zoom);
      ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px - ((qx - px) / len) * tail, py - ((qy - py) / len) * tail); ctx.stroke();
    }
  }

  // Gold floating up: "+3" and who got it over each kill or razed building, and "+4"
  // over each Market and Mining Camp when income comes in.
  drawFloaters(t, zoom) {
    const ev = this.w.events;
    // The world trims old events; keep our place in the list.
    if (this.seen > ev.length) this.seen = 0;
    for (; this.seen < ev.length; this.seen++) {
      const e = ev[this.seen];
      if ((e.type === 'kill' || e.type === 'razed') && e.owner !== undefined && e.bounty) {
        this.floaters.push({ t: e.t, x: e.x, y: e.y, text: `+${e.bounty}`, who: this.names[e.owner] || `P${e.owner + 1}`, col: this.colours[e.owner], life: 2.4, lift: 50, dx: ((this.seen * 5) % 7 - 3) * 7, dy: ((this.seen * 3) % 4) * 9 });
      } else if (e.type === 'friendly') {
        this.floaters.push({ t: e.t, x: e.x, y: e.y, text: 'friendly fire', fill: '#ff8a3d', life: 2.2, lift: 40, small: true });
      } else if (e.type === 'pay' && e.gold > 0) {
        this.floaters.push({ t: e.t, x: e.x, y: e.y, text: `+${e.gold}`, life: 2.6, lift: e.mine ? 78 : 64, big: true });
      }
    }
    if (this.floaters.length > 120) this.floaters.splice(0, this.floaters.length - 120);
    const { ctx } = this;
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    this.floaters = this.floaters.filter((f) => t - f.t < f.life && t >= f.t - 0.5);
    const gold = `700 ${Math.round(11 + 4 * zoom)}px "Merriweather", Georgia, serif`;
    const goldBig = `700 ${Math.round(13 + 5 * zoom)}px "Merriweather", Georgia, serif`;
    const small = `700 ${Math.round(9 + 2.5 * zoom)}px system-ui, sans-serif`;
    for (const f of this.floaters) {
      const age = Math.max(0, t - f.t);
      const [sx, sy] = this.toScreen(f.x, f.y);
      if (sx < -60 || sx > this.vw + 60) continue;
      const y = sy - f.lift * zoom - age * 16 - (f.dy || 0);
      const x = sx + (f.dx || 0);
      ctx.globalAlpha = Math.min(1, 1.6 * (1 - age / f.life));
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgb(0 0 0 / .75)';
      ctx.font = f.big ? goldBig : f.small ? small : gold;
      ctx.fillStyle = f.fill || '#ffd34d';
      ctx.strokeText(f.text, x, y);
      ctx.fillText(f.text, x, y);
      if (f.who) {
        // who killed it (and got the gold), in their colour, just above
        ctx.font = small;
        ctx.fillStyle = f.col || '#fff';
        ctx.strokeText(f.who, x, y - 12 - 3 * zoom);
        ctx.fillText(f.who, x, y - 12 - 3 * zoom);
      }
    }
    ctx.globalAlpha = 1;
  }

  /** A red ping on the minimap at a lane position (a few at once, each fading out). */
  ping(x, y) { this.pings.push({ x, y, at: performance.now() }); }

  /** Whether a lane position is on screen now. */
  onScreen(x) { const [sx] = this.toScreen(x, 0); return sx > 20 && sx < this.vw - 20; }

  drawMini() {
    const { mctx: c, mw, mh } = this;
    if (!mw) return;
    const sx = (x) => (x / LANE.length) * mw;
    const sy = (y) => ((y + LANE.half) / (LANE.half * 2)) * (mh - 6) + 3;
    c.fillStyle = '#3d5229';
    c.fillRect(0, 0, mw, mh);
    c.fillStyle = '#3d7590';
    c.fillRect(sx(RIVER.x0), sy(-RIVER.half), sx(RIVER.x1) - sx(RIVER.x0), sy(RIVER.half) - sy(-RIVER.half));
    // Where each team's end of the map stops
    const edge = TERRITORY.edge;
    c.globalAlpha = 0.75;
    for (const team of [0, 1]) {
      c.fillStyle = this.teamColour(team);
      c.fillRect(Math.round(sx(team === 0 ? edge : LANE.length - edge)) - 0.5, 0, 1, mh);
    }
    c.globalAlpha = 1;
    for (const m of this.w.mines || []) {
      c.fillStyle = '#e8c23a';
      c.fillRect(sx(m.x) - 2.5, sy(m.y) - 2.5, 5, 5);
      if (m.camp?.done) { c.strokeStyle = this.colours[m.camp.owner] || SIDE[m.camp.team]; c.lineWidth = 1.5; c.strokeRect(sx(m.x) - 3.5, sy(m.y) - 3.5, 7, 7); }
    }
    for (const b of this.w.structures) {
      if (b.hp <= 0) continue;
      const s = b.kind === 'castle' ? 9 : 5;
      c.fillStyle = b.owner !== undefined ? this.colours[b.owner] : SIDE[b.side];
      c.fillRect(sx(b.x) - s / 2, sy(b.y) - s / 2, s, s);
    }
    for (const u of this.w.units) {
      if (u.hp <= 0) continue;
      c.fillStyle = this.colours[u.owner] || (u.side === 0 ? '#9cc4ff' : '#ff9c8f');
      c.fillRect(sx(u.x) - 1, sy(u.y) - 1, 2.5, 2.5);
    }
    // Attack warnings: a red ring spreading out where you're being hit
    const now = performance.now();
    this.pings = this.pings.filter((p) => now - p.at < 1800);
    for (const p of this.pings) {
      const k = (now - p.at) / 1800;
      c.strokeStyle = `rgb(255 80 50 / ${1 - k})`; c.lineWidth = 2;
      c.beginPath(); c.arc(sx(p.x), sy(p.y), 4 + k * 14, 0, Math.PI * 2); c.stroke();
    }
    const half = this.vw / (2 * TILE * this.cam.zoom);
    c.strokeStyle = '#ffe9a8'; c.lineWidth = 1.5;
    c.strokeRect(sx(this.cam.x - half), 1, sx(half * 2), mh - 2);
  }
}
