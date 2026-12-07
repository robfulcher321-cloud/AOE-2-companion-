// AOSiege: a simple Castle Fight for AoE2 units. Pure game state, no DOM.
//
// Two castles at the ends of one lane. Each side spends gold on buildings;
// every building trains its unit on a timer, and units march down the lane on
// their own, fighting whatever they meet. Knock down the enemy castle to win.
//
// Fighting uses the same damage rules as the Test tab (armour, bonus damage,
// civ bonuses, Blacksmith upgrades), with a lighter model of the rest: units
// target the nearest enemy close to them, shots roll accuracy and fly at their
// real speed, and a miss can still hit someone else. Charge attacks, dodging
// and other specials aren't modelled here, except trample.
//
// Times are game seconds (Normal speed runs 1.7 game seconds per real second).

import { damagePerHit, CLASS } from '../duel/combat.js';
import { MARKET, AGES, FOOTPRINT, structureStats } from './kit.js';

export const DT = 1 / 30;
export const LANE = { length: 86, half: 10 };
// The middle of the map is split by a river into two lanes, as in Castle Fight.
// Units cross only at the ends, near the bases; arrows fly over.
export const RIVER = { x0: 31, x1: 55, half: 2.6 };
const LANE_Y = (RIVER.half + LANE.half) / 2;   // centre line of each lane
export const CASTLE_X = [13, 73];
// Where each player may build: anywhere in their team's base (in front of the Wonder and
// behind it; teammates share it), leaving a small gap between buildings. Blue's x range; red mirrors it.
// gap: tiles kept clear between two buildings; pack: how much of each building's footprint
// counts for that (they can sit a little inside each other's edge). The Wonder keeps the full room.
export const BUILD = { x0: 1.5, x1: 26.5, gap: 0.15, pack: 0.78, wonderGap: 0.5 };
// Your own end of the map, a little beyond where you can build: the explosion only lands here.
export const TERRITORY = { edge: 30.5 };
// Gold mines beside the lanes, two along each bank of the river. When a team's soldiers get past
// one (and the other team's don't), the first of them past it builds a Mining Camp on their side
// of it, which pays its owner every income tick. Enemies getting past it pull the camp down
// (about 5 seconds), then build their own.
export const MINES = {
  spots: [[36.5, -1], [49.5, -1], [36.5, 1], [49.5, 1]],   // x, lane (−1 top, 1 bottom)
  y: 7.9,            // how far out from the middle, beside each lane
  gold: 2, solo: 2,  // a tick per mine: in team games, and in a 1v1
  camp: 1.9,         // camp this far from the mine, on its owner's side
  build: 5, raze: 5, // real seconds
};
// Base income per player: full in a 1v1, two thirds in team games.
export const TEAM_SHARE = 2 / 3;
// Game seconds per real second at Normal speed (build times are given in real seconds).
export const GAME_SPEED = 1.7;
const BUILD_HP = 0.15;          // a new building starts at this share of its HP...
const BUILD_WEAK = 1.5;         // ...and takes this much more damage until it's finished
const SIEGE_TURN = 1.2;         // game seconds for siege with a minimum range to turn about
// Holding on when you're losing: the Wonder shoots more arrows the more it's damaged
// (+1 for each quarter of its HP gone). The explosion and the call to arms stay once a game.
// (RALLY_AT: when the "it fires more arrows" notice shows.)
const WONDER_ARROWS = 4;
const RALLY_AT = [0.5, 0.25];
const BOUNTY = 0.02;            // a kill pays 2% of what the unit (or building) cost
const FRIENDLY_FIRE = 0.5;      // your own soldiers in a catapult or cannon blast take half the hit
const MOVING_HIT = 0.75;        // share of a shot's accuracy left against a walking soldier, without Ballistics
const COMMIT_GAP = 2.5;         // tiles: this close to the building it's going for, a soldier won't turn away
const BIN = 2;                 // tiles: units are bucketed along the lane for "who's near" lookups
const MELEE_SLACK = 0.35;      // tiles: a melee unit this close counts as touching (no running on the spot in a crowd)
const BUILDING_SLACK = 0.45;   // tiles: buildings are big; a unit at their foot can hit them
const STUCK_AFTER = 0.6;       // seconds without getting closer before a unit finds another way
const AGGRO = 6;               // tiles: how far a unit looks for enemies beyond its range
const RETARGET = 0.4;          // seconds between target checks
const CAP = 70;                // most units a side can have on the field
const INCOME_EVERY = 4;        // seconds between income ticks
export const START_GOLD = 250;
export const BASE_INCOME = 10;
export const BLAST = { radius: 4, per: 1 };   // the explosion: once per player, kills every enemy soldier it covers
export const OVERTIME = 25 * 60;   // after this, buildings take more damage every minute, so games end
const SELL_BACK = 0.5;
const CRUMBLE = 0.004;          // share of a castle's HP lost per second in overtime
const CASTLE_ACCURACY = 80;
const ARROW_SPEED = 7;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Math.hypot is slow in hot loops; this is the same for two values.
const hyp = (x, y) => Math.sqrt(x * x + y * y);
const cost = (f) => Object.values(f.cost || {}).reduce((a, b) => a + b, 0);

export class World {
  /**
   * kits: one per player, from buildKit; data: aoe2techtree data (for building stats).
   * opts.teams: each player's team (0 blue, 1 red); default one player a team.
   * opts.income: per-player income multipliers (the computer's difficulty).
   *
   * Players ("sides" below, for history) each have their own gold, buildings,
   * Armory and explosion. Teams share a castle; soldiers fight for their team.
   */
  constructor(kits, data, { seed = 1, income = null, teams = null } = {}) {
    teams ||= kits.map((_, i) => i);
    income ||= kits.map(() => 1);
    this.kits = kits;
    this.rand = mulberry32(seed);
    this.t = 0;
    this.units = [];
    this.structures = [];
    this.shots = [];
    this.events = [];          // { t, type, side, ... } for the UI (kills, builds, castle hits)
    this.winner = null;
    this.nextId = 1;
    this.sbins = [];
    this.incomeAt = INCOME_EVERY;
    this.alive = [0, 0];       // living units per team
    this.kills = [0, 0];       // enemy soldiers each team has killed (the Wonder's arrows included)
    this.territory = [false, false];   // (no longer used: kept for older snapshots)
    this.mines = MINES.spots.map(([x, lane], i) => ({ id: i, x, y: lane * MINES.y, lane, camp: null }));
    this.effects = [];         // explosions, for drawing: { t, x, y, side }
    this.chatSeq = 0;          // chat and emotes go out as events: { type: 'chat', owner, text, n }
    this.bins = [];            // living units by lane position, rebuilt each step
    this.teams = [0, 1].map((t) => ({ players: teams.map((x, i) => (x === t ? i : -1)).filter((i) => i >= 0), castle: null }));
    this.sides = kits.map((_, s) => ({
      team: teams[s],
      rank: this.teams[teams[s]].players.indexOf(s),   // 0 = top half of the base, 1 = bottom
      gold: START_GOLD,
      incomeMult: income[s],
      researched: new Set(),   // Armory techs done
      researchKey: '|1',
      research: null,          // { id, endsAt, time } being researched
      markets: 0,              // finished Markets
      stopAll: false,          // the red hand: every building holds its next unit until GO
      stats: { trained: 0, kills: 0, lost: 0, earned: 0, spent: 0 },
      blasts: BLAST.per,       // explosions left
      calls: 1,                // call to arms left (once a game)
      age: 1,                  // 1 Dark, 2 Feudal, 3 Castle, 4 Imperial
      aging: null,             // { to, endsAt, time } while advancing
    }));
    // Each team's Wonder is the one from a random player's civ on that team.
    for (const t of [0, 1]) {
      const ps = this.teams[t].players;
      this.teams[t].wonderOwner = ps[Math.floor(this.rand() * ps.length)];
      this.castle(t, structureStats(data, 82));
    }
    this.castles = this.teams.map((t) => t.castle);
    this.buildingStats = (id) => structureStats(data, id);
  }

  /** Player p's build area: { x0, x1, y0, y1 } in tiles. */
  zone(p) {
    const s = this.sides[p];
    const x0 = s.team === 0 ? BUILD.x0 : LANE.length - BUILD.x1;
    const x1 = s.team === 0 ? BUILD.x1 : LANE.length - BUILD.x0;
    const edge = LANE.half - 0.2;
    return { x0, x1, y0: -edge, y1: edge };
  }

  inZone(p, x, y) { const z = this.zone(p); return x >= z.x0 && x <= z.x1 && y >= z.y0 && y <= z.y1; }

  /** Size and build time of what `key` builds: a unit line, 'market', or a defence. */
  footprint(p, key) {
    if (key === 'market') return { r: MARKET.r, build: MARKET.build };
    const line = this.line(p, key);
    if (line?.defence) return { r: line.r, build: line.build };
    return FOOTPRINT.train;
  }

  /**
   * Can player p put a building of size r at (x, y)? Inside their area, and clear of
   * every other building (anyone's, the Wonder too) by a small gap. Soldiers walk
   * through buildings, so nothing can ever be walled off.
   */
  canPlace(p, r, x, y, ignore = null) {
    const z = this.zone(p);
    if (x - r < z.x0 || x + r > z.x1 || y - r < z.y0 || y + r > z.y1) return false;
    for (const b of this.structures) {
      if (b.hp <= 0 || b === ignore) continue;
      const room = b.kind === 'castle' ? b.r + r + BUILD.wonderGap : (b.r + r) * BUILD.pack + BUILD.gap;
      if (hyp(b.x - x, b.y - y) < room) return false;
    }
    return true;
  }

  /**
   * A free spot for the computer: the first that fits, starting from where it would
   * like it (towers and castles to the front, training buildings round the Wonder).
   */
  spotFor(p, r, front = false) {
    const z = this.zone(p);
    const s = this.sides[p];
    const dir = s.team === 0 ? 1 : -1;
    const fx = s.team === 0 ? z.x1 - r : z.x0 + r;
    const ax = front ? fx : CASTLE_X[s.team] + dir * (s.rank === 2 ? -6 : 4);
    // Teammates share the base: the first starts above the Wonder, the second below, a third behind it
    const ay = this.teams[s.team].players.length > 1 ? [-4, 4, 0][s.rank] ?? 0 : 0;
    const spots = [];
    // (well clear of the top edge, where a tall building's health bar would go off the screen)
    for (let x = z.x0 + r; x <= z.x1 - r + 1e-6; x += 0.5) {
      for (let y = z.y0 + r + 3.2; y <= z.y1 - r + 1e-6; y += 0.5) spots.push([x, y, hyp(x - ax, (y - ay) * 0.8)]);
    }
    spots.sort((a, b) => a[2] - b[2]);
    for (const [x, y] of spots) if (this.canPlace(p, r, x, y)) return [x, y];
    return null;
  }

  castle(team, st) {
    const c = {
      // The team's Wonder: drawn as a Wonder (276), defended like a Castle (its arrows and armour).
      id: this.nextId++, side: team, kind: 'castle', building: 276, x: CASTLE_X[team], y: 0, r: 2.5,
      hp: st.hp, maxHp: st.hp, f: st, ready: 2,
    };
    this.structures.push(c);
    this.teams[team].castle = c;
    for (const p of this.teams[team].players) this.sides[p].castle = c;
    return c;
  }

  /**
   * Gold player p gets each tick: the base income (two thirds of it in team games),
   * their own Markets, and their Mining Camps at the gold mines.
   */
  income(side) {
    const s = this.sides[side];
    const team = this.teams[s.team].players.length > 1;
    const camps = this.mines.filter((m) => m.camp?.done && m.camp.owner === side).length;
    const markets = this.structures.filter((b) => b.line === 'market' && b.owner === side && b.done && b.hp > 0)
      .reduce((a, b) => a + this.marketIncome(b), 0);
    // (Grand Trunk Road: +10%; Vineyards, Paper Money, Tuntian: a little more each tick)
    const ut = this.kits[side].incomeBonus?.(s.researched) || { mult: 1, flat: 0 };
    const g = ((BASE_INCOME * (team ? TEAM_SHARE : 1) + markets + camps * this.mineGold()) * ut.mult + ut.flat) * s.incomeMult;
    return Math.round(g);   // whole gold only
  }

  /** Gold a Market adds each tick: its base plus its upgrades (Coinage, Banking). */
  marketIncome(b) { return MARKET.income + MARKET.upgrades.slice(0, b.tier || 0).reduce((a, u) => a + u.income, 0); }

  /** Gold a working Mining Camp adds each tick. */
  mineGold() { return this.sides.length > 2 ? MINES.gold : MINES.solo; }

  /** Mines a player's camps are working. */
  minesOf(side) { return this.mines.filter((m) => m.camp?.done && m.camp.owner === side).length; }

  /**
   * Who has got past each gold mine: the camp goes up for the first soldier past it,
   * comes down (after a few seconds) when only the other team has got past.
   */
  updateMines(t) {
    for (const m of this.mines) {
      // The most advanced soldier of each team past this mine, on its bank
      const past = [null, null];
      for (const u of this.units) {
        if (u.hp <= 0 || Math.sign(u.y) !== m.lane || Math.abs(u.y) < RIVER.half - 0.5) continue;
        if (u.side === 0 && u.x > m.x + 0.8 && (!past[0] || u.x > past[0].x)) past[0] = u;
        if (u.side === 1 && u.x < m.x - 0.8 && (!past[1] || u.x < past[1].x)) past[1] = u;
      }
      const claim = past[0] && !past[1] ? 0 : past[1] && !past[0] ? 1 : null;
      const c = m.camp;
      if (c && claim !== null && claim !== c.team) {
        // The enemy got past: the camp comes down (a camp still going up just stops)
        if (!c.done) { m.camp = null; continue; }
        c.razeStart ??= t;
        if (t - c.razeStart >= MINES.raze * GAME_SPEED) {
          m.camp = null;
          this.events.push({ t, type: 'mine-lost', side: c.team, owner: c.owner, mine: m.id, x: m.x, y: m.y });
        }
      } else if (c) c.razeStart = null;
      if (!m.camp && claim !== null) {
        const by = past[claim];
        m.camp = { owner: by.owner, team: claim, buildStart: t, buildEnd: t + MINES.build * GAME_SPEED, done: false, razeStart: null };
      }
      if (m.camp && !m.camp.done && t >= m.camp.buildEnd) {
        m.camp.done = true;
        this.events.push({ t, type: 'mine-won', side: m.camp.team, owner: m.camp.owner, mine: m.id, x: m.x, y: m.y });
      }
    }
  }

  // ---------- Spending ----------

  line(side, key) { return this.kits[side].line(key); }
  building(id) { return this.structures.find((b) => b.id === id && b.kind === 'building' && b.hp > 0) || null; }
  buildings(side) { return this.structures.filter((b) => b.owner === side && b.kind === 'building' && b.hp > 0); }
  /** Buildings that train soldiers (finished or not). */
  trainers(side) { return this.buildings(side).filter((b) => b.line !== 'market' && !b.def); }
  count(side, key) { return this.buildings(side).filter((b) => b.line === key).length; }
  tech(side, id) { return this.kits[side].techs.find((t) => t.id === id) || null; }

  /** Can this side's line be built yet? (Hand Cannoneers need Chemistry.) */
  unlocked(side, line) { return !line.needs || this.sides[side].researched.has(line.needs); }

  /** Is an Armory tech ready to research: not done, not under way, and the one before it done. */
  techOpen(side, t) {
    const s = this.sides[side];
    return t && !s.researched.has(t.id) && s.research?.id !== t.id && (!t.after || s.researched.has(t.after));
  }

  /**
   * What a purchase costs, or null if it can't be bought now.
   * kind: build (key = unit line, defence or 'market'; at = [x, y], checked if given)
   *     | market (same as build 'market') | upgrade (key = building id) | research (key = tech id) | age
   */
  price(side, kind, key, at = null) {
    const s = this.sides[side];
    if (this.winner !== null) return null;
    if (kind === 'market') { kind = 'build'; key = 'market'; }
    switch (kind) {
      case 'build': {
        if (at && !this.canPlace(side, this.footprint(side, key).r, at[0], at[1])) return null;
        if (key === 'market') return this.count(side, 'market') < MARKET.max && s.age >= MARKET.age ? MARKET.cost : null;
        const line = this.line(side, key);
        if (!line || !this.unlocked(side, line) || line.age > s.age) return null;
        return line.defence ? line.cost : this.kits[side].linePrice(line, s.age, s.researched);
      }
      case 'upgrade': {
        const b = this.building(key);
        if (!b || b.owner !== side || !b.done) return null;
        if (b.line === 'market') return MARKET.upgrades[b.tier || 0]?.cost ?? null;
        const line = this.line(side, b.line);
        const next = line.tiers[b.tier + 1];
        return next && next.age <= s.age ? next.upgrade : null;
      }
      case 'research': {
        const t = this.tech(side, key);
        return this.techOpen(side, t) && !s.research && t.age <= s.age ? t.cost : null;
      }
      case 'age':
        return s.age < 4 && !s.aging ? AGES[s.age + 1].cost : null;
      default: return null;
    }
  }

  canBuy(side, kind, key, at = null) {
    const p = this.price(side, kind, key, at);
    return p !== null && this.sides[side].gold >= p;
  }

  /** at: where to build ([x, y]); without it (the computer), the first free spot. */
  buy(side, kind, key, at = null) {
    if (kind === 'market') { kind = 'build'; key = 'market'; }
    if (kind === 'build' && !at) {
      const fp = this.footprint(side, key);
      at = this.spotFor(side, fp.r, Boolean(this.line(side, key)?.defence));
      if (!at) return false;
    }
    if (!this.canBuy(side, kind, key, at)) return false;
    const s = this.sides[side];
    const p = this.price(side, kind, key, at);
    s.gold -= p;
    s.stats.spent += p;
    if (kind === 'build') {
      const [x, y] = at;
      const isMarket = key === 'market';
      const line = isMarket ? null : this.line(side, key);
      const def = Boolean(line?.defence);
      const fp = this.footprint(side, key);
      const buildingId = isMarket ? MARKET.building : line.building;
      const st = def ? this.defenceStats(line, 0, side) : this.buildingStats(buildingId);
      const time = fp.build * GAME_SPEED;
      const b = {
        id: this.nextId++, side: s.team, owner: side, kind: 'building', building: buildingId,
        line: key, def, x, y, r: fp.r, hp: st.hp * BUILD_HP, maxHp: st.hp, f: st,
        tier: 0, invested: p, hold: false, waiting: false,
        done: false, buildStart: this.t, buildEnd: this.t + time, ready: 0,
        timer: 0, every: def || isMarket ? 0 : this.kits[side].every(line, 0, s.researched), builtAt: this.t,
      };
      this.structures.push(b);
    } else if (kind === 'upgrade') {
      // Only this building: its next units are the new type. Units already out stay as they are.
      const b = this.building(key);
      b.tier += 1;
      b.invested += p;
      b.upgradedAt = this.t;
      const line = b.line === 'market' ? null : this.line(side, b.line);
      if (!line) { /* a Market: more gold a tick (see marketIncome) */ } else if (b.def) {
        // A tower goes up a step in place: new look, more HP and a harder arrow.
        const st = this.defenceStats(line, b.tier, side);
        b.building = line.tiers[b.tier].building;
        b.hp += st.hp - b.maxHp;
        b.maxHp = st.hp;
        b.f = st;
      } else b.every = this.kits[side].every(line, b.tier, s.researched);
    } else if (kind === 'research') {
      const t = this.tech(side, key);
      s.research = { id: t.id, endsAt: this.t + t.time, time: t.time };
    } else if (kind === 'age') {
      const a = AGES[s.age + 1];
      s.aging = { to: s.age + 1, endsAt: this.t + a.time, time: a.time };
    }
    this.events.push({ t: this.t, type: kind, side, key });
    return true;
  }

  /** A defence's stats at a step: the game's building (HP, arrow, range), with its arrows and shot. */
  defenceStats(line, tier, side = null) {
    const st = this.buildingStats(line.tiers[tier].building);
    // Its owner's unique techs (Yasama, Great Wall, Stronghold, Svan Towers, Citadels...)
    const ut = side !== null && this.kits[side].defenceBonus ? this.kits[side].defenceBonus(line.key, this.sides[side].researched) : null;
    // (towers hit a bit harder than in the game: `dmg`)
    const attacks = new Map([...st.attacks].map(([c, a]) => [c, a > 0 ? Math.round(a * (line.dmg || 1)) + (c === 3 && ut ? ut.attack : 0) : a]));
    return {
      ...st, hp: Math.round(st.hp * (line.hp || 1) * (ut?.hp || 1)), attacks, arrows: line.arrows + (ut?.arrows || 0),
      range: st.range + (ut?.range || 0), reload: Math.round(st.reload * (ut?.reload || 1) * 100) / 100, regen: ut?.regen || 0,
      special: ut?.poison ? { poison: ut.poison } : {},
      projectile: { sprite: line.shot, arc: line.shot === 'p_ball_x1' ? -0.05 : -0.06 },
    };
  }

  /**
   * The explosion (once per player, like Castle Fight's comeback ability): hurts
   * every enemy soldier within BLAST.radius of (x, y): kills them all, siege included.
   */
  /**
   * A chat line or emote from player p, seen by everyone (allies and enemies).
   * Spam guard by the clock, not game time, so chat still works while paused.
   */
  chat(p, text, now = Date.now()) {
    const s = this.sides[p];
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!clean || !s || (s.chatAt !== undefined && now - s.chatAt < 500)) return false;
    s.chatAt = now;
    this.events.push({ t: this.t, type: 'chat', owner: p, text: clean, n: ++this.chatSeq });
    return true;
  }

  /** Where team `team` may drop its explosion: its own third of the map (to defend, not to push). */
  blastZone(team) {
    const edge = TERRITORY.edge;
    return team === 0 ? [0, edge] : [LANE.length - edge, LANE.length];
  }

  canBlastAt(team, x) { const [a, b] = this.blastZone(team); return x >= a && x <= b; }

  blast(side, x, y) {
    const s = this.sides[side];
    if (s.blasts <= 0 || this.winner !== null || !this.canBlastAt(s.team, x)) return 0;
    s.blasts -= 1;
    let hit = 0;
    for (const v of this.units) {
      if (v.side === s.team || v.hp <= 0) continue;
      if (hyp(v.x - x, v.y - y) - v.r > BLAST.radius) continue;
      this.damage(s.team, v, Math.max(v.hp, v.f.hp) + 1, { side: s.team, owner: side });
      hit += 1;
    }
    this.effects.push({ t: this.t, x, y, side: s.team, owner: side, hit });
    this.events.push({ t: this.t, type: 'blast', side: s.team, owner: side, x, y, hit });
    return hit;
  }

  /** Enemy soldiers in team `team`'s end of the map (where its explosion and call to arms work). */
  intruders(team) {
    const [a, b] = this.blastZone(team);
    return this.units.filter((v) => v.side !== team && v.hp > 0 && v.x >= a && v.x <= b).length;
  }

  /** Why player p can't call to arms right now (or null if they can). */
  callBlocked(p) {
    const s = this.sides[p];
    if (this.winner !== null) return 'The game is over';
    if (s.calls <= 0) return 'Already used';
    if (!this.trainers(p).some((b) => b.done)) return 'No finished buildings';
    if (!this.intruders(s.team)) return 'Only when enemies are in your end';
    return null;
  }

  /**
   * Call to arms (tap your Wonder): once a game, while enemies are in your end of the map,
   * every one of your finished buildings sends out a unit at once. Their own training carries
   * on where it was.
   */
  callToArms(p) {
    if (this.callBlocked(p)) return 0;
    const s = this.sides[p];
    s.calls -= 1;
    let n = 0;
    for (const b of this.trainers(p)) {
      if (!b.done) continue;
      const before = s.stats.trained;
      this.spawn(p, b);
      if (s.stats.trained > before) n += 1;
    }
    this.events.push({ t: this.t, type: 'call', side: s.team, owner: p, n });
    return n;
  }

  /** Best spot for an explosion against team `team`'s enemies: [x, y, how many it would hit]. */
  blastSpot(team) {
    let best = null;
    const foes = this.units.filter((v) => v.side !== team && v.hp > 0);
    for (const a of foes) {
      if (!this.canBlastAt(team, a.x)) continue;
      let n = 0;
      for (const v of foes) if (hyp(v.x - a.x, v.y - a.y) <= BLAST.radius) n += 1;
      if (!best || n > best[2]) best = [a.x, a.y, n];
    }
    return best;
  }

  /** Knock down your own building for half of what you put into it. */
  sell(side, id) {
    const b = this.building(id);
    if (!b || b.owner !== side || this.winner !== null) return false;
    const s = this.sides[side];
    const back = Math.round(b.invested * SELL_BACK);
    s.gold += back;
    if (b.line === 'market' && b.done) s.markets -= 1;
    b.hp = 0; b.diedAt = this.t; b.sold = true;
    this.events.push({ t: this.t, type: 'sell', side, key: b.line, gold: back });
    return true;
  }

  sellValue(id) { const b = this.building(id); return b ? Math.round(b.invested * SELL_BACK) : 0; }

  /** Tap a building: hold its next unit (it waits when ready), or stop holding. */
  toggleHold(side, id) {
    const b = this.building(id);
    if (!b || b.owner !== side || b.line === 'market' || b.def) return false;
    b.hold = !b.hold;
    if (!b.hold && b.waiting) this.releaseUnit(b);
    return true;
  }

  /** GO: every held building lets its unit out now if it's ready, and stops holding (the red hand too). */
  go(side) {
    let n = 0;
    this.sides[side].stopAll = false;
    for (const b of this.trainers(side)) {
      b.hold = false;
      if (b.waiting) { this.releaseUnit(b); n += 1; }
    }
    this.events.push({ t: this.t, type: 'go', side, n });
    return n;
  }

  /** The red hand: every building keeps its next unit in until GO. Pressed again, it's GO. */
  stop(side) {
    const s = this.sides[side];
    if (s.stopAll) { this.go(side); return true; }
    s.stopAll = true;
    this.events.push({ t: this.t, type: 'stop', side });
    return true;
  }

  /** Buildings holding their next unit (by themselves or under the red hand). */
  held(side) { const all = this.sides[side].stopAll; return this.trainers(side).filter((b) => b.hold || all); }

  releaseUnit(b) {
    b.waiting = false;
    b.timer = b.every;
    this.spawn(b.owner, b);
  }

  /** Researched techs reach units already on the field, as in the game. */
  refit(side) {
    const s = this.sides[side];
    s.researchKey = `${[...s.researched].sort().join(',')}|${s.age}`;
    for (const u of this.units) {
      if (u.owner !== side || u.hp <= 0) continue;
      const f = this.kits[side].fighter(u.line, u.tier, s.researched, s.researchKey, s.age);
      u.hp += Math.max(0, f.hp - u.f.hp);
      u.f = f;
    }
    // Unique techs that speed up training reach the buildings too
    for (const b of this.trainers(side)) b.every = this.kits[side].every(this.line(side, b.line), b.tier, s.researched);
    // and ones for towers and castles reach those already standing
    for (const b of this.structures) {
      if (!b.def || b.owner !== side || b.hp <= 0) continue;
      const st = this.defenceStats(this.line(side, b.line), b.tier, side);
      if (b.done) b.hp = Math.max(1, b.hp + st.hp - b.maxHp); else b.hp = Math.min(b.hp, st.hp);
      b.maxHp = st.hp;
      b.f = st;
    }
  }

  // ---------- Simulation ----------

  spawn(side, b) {
    const s = this.sides[side];
    const team = s.team;
    // The unit cap is per team, shared fairly between its players.
    if (this.alive[team] >= CAP || (s.out ?? 0) >= Math.ceil(CAP / this.teams[team].players.length)) return;
    this.alive[team] += 1;
    s.out = (s.out ?? 0) + 1;
    const tier = b.tier;
    const f = this.kits[side].fighter(b.line, tier, s.researched, s.researchKey, s.age);
    const dir = team === 0 ? 1 : -1;
    // Which lane: by the building's row; the middle row takes turns.
    b.nextLane = -(b.nextLane || 1);
    const lane = b.y < -1 ? -1 : b.y > 1 ? 1 : b.nextLane;
    this.addUnit(side, b.line, tier, f, b.x + dir * (b.r + f.radius + 0.3), b.y + (this.rand() - 0.5) * 0.6, lane);
    s.stats.trained += 1;
  }

  /** Puts a soldier on the field (a new one from a building, or a Konnik's rider fighting on). */
  addUnit(side, line, tier, f, x, y, lane) {
    const team = this.sides[side].team;
    const u = {
      id: this.nextId++, side: team, owner: side, line, tier, f, r: f.radius, lane,
      x, y, px: x, py: y, hp: f.hp, target: null, retarget: 0, ready: 0, pending: null,
      attackStart: null, diedAt: null, face: team === 0 ? 1 : -1, moving: false, bornAt: this.t, stuck: 0, lastGap: null, sidestep: 0,
      // special abilities: charge (full to start), armour torn off by Obuch hits, poison
      charge: f.special?.charge ? f.special.charge.max : 0, armourLoss: 0,
    };
    if (f.packs) { u.packed = true; u.packing = null; }   // trebuchets come out packed
    this.units.push(u);
    return u;
  }

  enemyCastle(team) { return this.teams[1 - team].castle; }

  /** Calls fn(v) for living units whose lane position is within r of x (a quick pre-filter). */
  near(x, r, fn) {
    const b0 = Math.max(0, Math.floor((x - r) / BIN));
    const b1 = Math.min(this.bins.length - 1, Math.floor((x + r) / BIN));
    for (let b = b0; b <= b1; b++) {
      const list = this.bins[b];
      if (list) for (let i = 0; i < list.length; i++) fn(list[i]);
    }
  }

  /** Does the river stand between two points? (Only its long middle stretch blocks.) */
  acrossRiver(ax, ay, bx, by) {
    if ((ay > -RIVER.half && ay < RIVER.half) || (by > -RIVER.half && by < RIVER.half)) {
      // one end on the bank line: blocked if both ends are beside the river and on different sides of it
      if (Math.sign(ay) === Math.sign(by)) return false;
    }
    if (ay * by >= 0) return false;
    const k = ay / (ay - by);
    const xm = ax + (bx - ax) * k;
    return xm > RIVER.x0 && xm < RIVER.x1;
  }

  /** Melee units can't go after enemies across the river; ranged ones only if they can shoot from here. */
  canReach(u, v, gap) {
    if (!this.acrossRiver(u.x, u.y, v.x, v.y)) return true;
    return Boolean(u.f.projectile) && gap <= u.f.range;
  }

  /** Nearest enemy (soldier or building) it can already hit without moving, or null. */
  inReach(u, reach) {
    let best = null;
    let bd = Infinity;
    if (!u.f.buildingsOnly) this.near(u.x, reach + 1, (v) => {
      if (v.side === u.side || v.hp <= 0) return;
      const d = hyp(v.x - u.x, v.y - u.y) - v.r - u.r;
      if (d <= reach && d < bd && this.canReach(u, v, d)) { bd = d; best = v; }
    });
    for (const b of this.sbins[Math.max(0, Math.floor(u.x / BIN))] || []) {
      if (b.side === u.side || b.hp <= 0) continue;
      const d = hyp(b.x - u.x, b.y - u.y) - b.r - u.r;
      if (d <= reach && d < bd) { bd = d; best = b; }
    }
    return best;
  }

  /** Nearest enemy soldier in reach, else the nearest enemy building in reach. `skip`: a target to avoid. */
  pickTarget(u, skip = null) {
    let best = null;
    let bd = Infinity;
    const reach = u.f.range + AGGRO;
    // Rams and trebuchets ignore soldiers and go for buildings.
    if (!u.f.buildingsOnly) this.near(u.x, reach + 1, (v) => {
      if (v.side === u.side || v.hp <= 0 || v === skip) return;
      const d = hyp(v.x - u.x, v.y - u.y) - v.r - u.r;
      if (d < bd && d <= reach && this.canReach(u, v, d)) { bd = d; best = v; }
    });
    if (best) return best;
    // No enemy soldiers near: the nearest enemy building in reach, else keep marching.
    for (const b of this.structures) {
      if (b.side === u.side || b.hp <= 0 || b === skip) continue;
      const d = hyp(b.x - u.x, b.y - u.y) - b.r - u.r;
      if (d < bd && d <= reach) { bd = d; best = b; }
    }
    return best;
  }

  /** Damage of one blow or shot from u on v (attacks: the shot's own, if any). */
  hitOf(u, v, attacks = u.f.attacks, { extraMelee = 0, special = null } = {}) {
    const f = special ? { ...u.f, special } : u.f;
    const h = u.f.special?.hamask || 0;   // Hamask: harder the more HP it has lost
    const fury = h && !u.kind ? 1 + h * Math.max(0, 1 - u.hp / (u.maxHp || u.f.hp)) : 1;
    // (Jaguar Warriors: + what their kills have earned them, on their own blows)
    const kb = attacks === u.f.attacks ? u.kb || 0 : 0;
    return damagePerHit(f, v.fx || v.f, attacks, { armourLoss: v.armourLoss || 0, extraMelee: extraMelee + kb }) * fury;
  }

  attackOn(u, target, extra = 1, extraMelee = 0) {
    if (target.hp <= 0) return 0;
    const d = this.hitOf(u, target, u.f.attacks, { extraMelee }) * extra;
    this.damage(u.side, target, d, u);
    return d;
  }

  /** After a hit lands on a soldier or building: armour tearing (Obuch), poison (Curare), fire (Red Cliffs). */
  afterHit(by, v) {
    if (!by?.f?.special) return;
    const sp = by.f.special;
    if (!v.kind && (sp.combat || 0) & 4) v.armourLoss = (v.armourLoss || 0) + 1;
    const dot = v.kind ? sp.burn : sp.poison;
    if (dot && v.hp > 0) v.dot = { until: this.t + dot.secs, rate: dot.dmg / dot.secs, by };
    if (!v.kind) { v.fightAt = this.t; by.fightAt = this.t; }
  }

  /** Damage multiplier on buildings in overtime: +20% for each minute past it. */
  overtime() { return this.t > OVERTIME ? 1 + 0.2 * Math.ceil((this.t - OVERTIME) / 60) : 1; }

  damage(side, target, amount, by) {
    if (target.hp <= 0) return;
    if (target.kind) amount *= this.overtime() * (target.kind === 'building' && !target.done ? BUILD_WEAK : 1);
    target.hp -= amount;
    if (target.kind === 'castle' && target.hp > 0) {
      // Under siege: tell the team at 50% and 25% (the Wonder fires more arrows as it's damaged)
      target.rallied ??= 0;
      while (target.rallied < RALLY_AT.length && target.hp < target.maxHp * RALLY_AT[target.rallied]) {
        target.rallied += 1;
        this.events.push({ t: this.t, type: 'rally', side: target.side, at: RALLY_AT[target.rallied - 1] });
      }
    }
    if (target.hp > 0) return;
    target.diedAt = this.t;
    if (!target.kind) {
      this.alive[target.side] -= 1; this.sides[target.owner].out -= 1;
      // Jaguar Warrior: +1 attack for each enemy soldier it kills, up to +4
      const kb = by?.f?.special?.killBonus;
      if (kb && !by.kind && by.side !== target.side) by.kb = Math.min(kb.max, (by.kb || 0) + kb.per);
      // Konnik: the rider fights on, on foot
      const dm = target.f.dismount;
      if (dm) {
        const r = this.addUnit(target.owner, target.line, target.tier, dm, target.x, target.y, target.lane);
        r.dismounted = true;
        this.alive[target.side] += 1; this.sides[target.owner].out += 1;
      }
      // Thunderclap Bombs: it blows up, hurting enemies round it
      const db = target.f.special?.deathBlast;
      if (db) this.near(target.x, db.radius + 1, (v) => {
        if (v.side === target.side || v.hp <= 0) return;
        if (hyp(v.x - target.x, v.y - target.y) - v.r <= db.radius) this.damage(target.side, v, db.dmg, target);
      });
    }
    // Bounties (2% of what it cost) go to the player whose soldier, tower or explosion did it;
    // the Wonder's own arrows pay nobody.
    // (a soldier killed by its own side's siege pays nobody and isn't anyone's kill)
    const friendly = !target.kind && by && by.side === target.side;
    const payee = by?.owner !== undefined && !friendly ? this.sides[by.owner] : null;
    const s = payee || { gold: 0, stats: { earned: 0, kills: 0 } };
    const o = this.sides[target.owner ?? this.teams[target.side].players[0]];
    if (target.kind === 'castle') {
      this.winner = side;
      this.events.push({ t: this.t, type: 'castle', side });
    } else if (target.kind === 'building') {
      if (target.line === 'market' && target.done) o.markets -= 1;
      const bounty = Math.max(1, Math.round((target.invested || 0) * BOUNTY));
      s.gold += bounty; s.stats.earned += bounty;
      this.events.push({ t: this.t, type: 'razed', side, owner: by?.owner, lost: target.owner, key: target.line, x: target.x, y: target.y, bounty });
    } else if (friendly) {
      o.stats.lost += 1;
      this.events.push({ t: this.t, type: 'friendly', side, owner: by.owner, x: target.x, y: target.y });
    } else {
      s.stats.kills += 1;
      o.stats.lost += 1;
      this.kills[side] += 1;
      const bounty = Math.max(1, Math.round(cost(target.f) * BOUNTY));
      s.gold += bounty; s.stats.earned += bounty;
      if (payee) this.events.push({ t: this.t, type: 'kill', side, owner: by.owner, x: target.x, y: target.y, bounty });
    }
  }

  launch(u, target, attacks, { accuracy, speed, spread = 0.3, scatter = 0, proj = null }, isCastle = false) {
    const dist = Math.max(0.1, hyp(target.x - u.x, target.y - u.y));
    const hit = !scatter && this.rand() * 100 < accuracy;
    let x1 = target.x, y1 = target.y;
    if (scatter) {
      const a = this.rand() * Math.PI * 2, d = scatter * Math.sqrt(this.rand());
      x1 += Math.cos(a) * d; y1 += Math.sin(a) * d;
    } else if (u.f?.projectile?.pierces && !isCastle && !proj) {
      // a Scorpion bolt flies on 2 tiles past its target, through anyone in the way
      x1 += ((x1 - u.x) / dist) * 2; y1 += ((y1 - u.y) / dist) * 2;
    } else if (!hit) {
      const d = Math.max(0.5, spread * dist / 2);
      x1 += (this.rand() * 2 - 1) * d;
      y1 += (this.rand() * 2 - 1) * d;
    }
    this.shots.push({
      side: u.side, by: u, target, attacks, hit, castle: isCastle, proj,
      x0: u.x, y0: u.y, x1, y1, t0: this.t, t1: this.t + hyp(x1 - u.x, y1 - u.y) / speed,
      sprite: proj?.sprite || u.f?.projectile?.sprite || (isCastle ? 'p_arrow_x1' : undefined), arc: proj?.arc ?? u.f?.projectile?.arc ?? (isCastle ? -0.06 : 0),
    });
  }

  landShot(s) {
    const f = s.by.f;
    // A charge shot (Fire Lancer's lances, Gothikon's axe) has its own armour rule (combat)
    const special = s.proj ? { ...(f.special || {}), combat: s.proj.combat || 0 } : null;
    const dmgTo = (v) => (s.castle || s.by.kind ? damagePerHit({ ...f, attacks: s.attacks, special: f.special || {} }, v.fx || v.f) : this.hitOf(s.by, v, s.attacks, { special }));
    const p = s.proj ? { blast: 0 } : f.projectile || {};
    // Shrivamsha: a charge point dodges a shot aimed at it
    const dodges = (v) => {
      const ch = !v.kind && v.f.special?.charge;
      if (ch?.type !== 4 || v.charge < 1) return false;
      v.charge -= 1;
      return true;
    };
    const hit = (v, k = 1) => { if (dodges(v)) return; this.damage(s.side, v, dmgTo(v) * k, s.by); this.afterHit(s.by, v); };
    // Extra stones with no attack of their own (a mangonel's scatter) are just for show.
    if (s.attacks && (s.attacks.length === 0 || s.attacks.size === 0)) { s.landed = null; return; }
    // Catapult stones and cannon balls: everyone in the blast. Your own soldiers caught in it
    // take part of the hit too (FRIENDLY_FIRE), as in the game; your buildings don't.
    if (p.blast > 0 && !s.castle) {
      let any = null;
      const soldier = !s.by.kind;
      this.near(s.x1, p.blast + 1, (v) => {
        if (v.hp <= 0 || v === s.by) return;
        const own = v.side === s.side;
        if (own && (!soldier || v.kind)) return;
        if (hyp(v.x - s.x1, v.y - s.y1) > p.blast + v.r) return;
        if (own) { this.damage(s.side, v, dmgTo(v) * FRIENDLY_FIRE, s.by); return; }
        hit(v);
        any = any || v;
      });
      if (s.target.kind && s.target.hp > 0 && hyp(s.target.x - s.x1, s.target.y - s.y1) <= s.target.r + p.blast) { hit(s.target); any = any || s.target; }
      s.landed = any;
      return;
    }
    // Scorpion bolts go through: every enemy along the line takes the hit.
    if (p.pierces && !s.castle) {
      const ex = s.x1, ey = s.y1;   // (launch already carried it on past the target)
      const lx = Math.min(s.x0, ex), hx = Math.max(s.x0, ex);
      this.near((lx + hx) / 2, (hx - lx) / 2 + 1, (v) => {
        if (v.side === s.side || v.hp <= 0) return;
        const t = Math.max(0, Math.min(1, ((v.x - s.x0) * (ex - s.x0) + (v.y - s.y0) * (ey - s.y0)) / ((ex - s.x0) ** 2 + (ey - s.y0) ** 2 || 1)));
        if (hyp(v.x - (s.x0 + (ex - s.x0) * t), v.y - (s.y0 + (ey - s.y0) * t)) <= v.r + 0.15) hit(v);
      });
      if (s.target.kind && s.target.hp > 0) hit(s.target);
      s.landed = s.target;
      return;
    }
    if (s.hit && s.target.hp > 0) {
      hit(s.target);
      s.landed = s.target;
      // Malon, Pirotechnia: the shot goes on into the enemy just behind
      if (p.pass > 0 && !s.target.kind) {
        const tg = s.target, dx = tg.x - s.x0, dy = tg.y - s.y0, dl = hyp(dx, dy) || 1;
        let best = null, bestA = Infinity;
        this.near(tg.x, 2, (v) => {
          if (v === tg || v.side === s.side || v.hp <= 0) return;
          const along = ((v.x - tg.x) * dx + (v.y - tg.y) * dy) / dl;
          const off = Math.abs((v.x - tg.x) * dy - (v.y - tg.y) * dx) / dl;
          if (along > 0 && along < 1.5 && off < v.r + 0.2 && along < bestA) { bestA = along; best = v; }
        });
        if (best) hit(best, p.pass);
      }
      return;
    }
    // A miss can still come down on someone: half damage.
    let hitV = null;
    this.near(s.x1, 1, (v) => {
      if (hitV || v.side === s.side || v.hp <= 0) return;
      if (Math.abs(v.x - s.x1) <= v.r + 0.1 && Math.abs(v.y - s.y1) <= v.r + 0.1) hitV = v;
    });
    if (hitV) { hit(hitV, s.proj?.fullStray ? 1 : 0.5); s.landed = hitV; }
  }

  step() {
    if (this.winner !== null) return;
    const t = (this.t += DT);
    // Overtime: both castles crumble, so even a deadlocked game ends.
    if (t > OVERTIME) {
      for (const team of [0, 1]) {
        const c = this.teams[team].castle;
        if (c.hp > 0) this.damage(1 - team, c, (c.maxHp * CRUMBLE * DT) / this.overtime(), null);
        if (this.winner !== null) return;
      }
    }
    // Income
    if (t >= this.incomeAt) {
      this.incomeAt += INCOME_EVERY;
      this.sides.forEach((s, i) => { const g = this.income(i); s.gold += g; s.stats.earned += g; });
      // What each Market and Mining Camp paid, for the "+4" floating over it
      for (const b of this.structures) {
        if (b.line !== 'market' || !b.done || b.hp <= 0) continue;
        this.events.push({ t, type: 'pay', owner: b.owner, x: b.x, y: b.y, gold: Math.round(this.marketIncome(b) * this.sides[b.owner].incomeMult) });
      }
      for (const m of this.mines) {
        if (!m.camp?.done) continue;
        this.events.push({ t, type: 'pay', owner: m.camp.owner, x: m.x, y: m.y, gold: Math.round(this.mineGold() * this.sides[m.camp.owner].incomeMult), mine: true });
      }
    }
    // Gold mines change hands (checked a few times a second)
    if (Math.round(t / DT) % 6 === 0) this.updateMines(t);
    // Armory research and ages finishing
    for (let side = 0; side < this.sides.length; side++) {
      const s = this.sides[side];
      if (s.aging && t >= s.aging.endsAt) {
        s.age = s.aging.to;
        s.aging = null;
        this.events.push({ t, type: 'aged', side: s.team, owner: side, age: s.age });
        this.refit(side);
      }
      if (s.research && t >= s.research.endsAt) {
        s.researched.add(s.research.id);
        this.events.push({ t, type: 'researched', side, key: s.research.id });
        s.research = null;
        this.refit(side);
      }
    }
    // Construction: HP climbs to full while it goes up; then it starts work.
    for (const b of this.structures) {
      if (b.kind !== 'building' || b.done || b.hp <= 0) continue;
      const time = b.buildEnd - b.buildStart;
      b.hp = Math.min(b.maxHp, b.hp + (b.maxHp * (1 - BUILD_HP) * DT) / time);
      if (t < b.buildEnd) continue;
      b.done = true;
      b.hp = Math.max(b.hp, b.maxHp * 0.98);
      if (b.line === 'market') this.sides[b.owner].markets += 1;
      if (b.every) b.timer = Math.min(8, b.every * 0.4);
      this.events.push({ t, type: 'built', side: b.side, owner: b.owner, key: b.line });
    }
    // Buildings train their units; held ones wait when ready until GO (or tapped again).
    for (const b of this.structures) {
      if (b.kind !== 'building' || b.hp <= 0 || !b.done || !b.every || b.waiting) continue;
      b.timer -= DT;
      if (b.timer <= 0) {
        if (b.hold || this.sides[b.owner].stopAll) { b.timer = 0; b.waiting = true; } else this.releaseUnit(b);
      }
    }
    // The Wonder and finished defences shoot the nearest enemy soldier in range
    for (const c of this.structures) {
      if (c.hp <= 0 || t < c.ready || !(c.kind === 'castle' || (c.def && c.done))) continue;
      let best = null, bd = Infinity;
      this.near(c.x, c.f.range + c.r + 1, (v) => {
        if (v.side === c.side || v.hp <= 0) return;
        const d = hyp(v.x - c.x, v.y - c.y) - c.r;
        if (d <= c.f.range && d < bd) { bd = d; best = v; }
      });
      if (!best) continue;
      c.ready = t + c.f.reload;
      const ball = c.f.projectile?.sprite === 'p_ball_x1';
      const arrows = c.kind === 'castle' ? Math.min(WONDER_ARROWS, 1 + Math.floor((1 - c.hp / c.maxHp) * 4)) : c.f.arrows || 1;
      for (let k = 0; k < arrows; k++) this.launch(c, best, c.f.attacks, { accuracy: CASTLE_ACCURACY, speed: ball ? 4 : ARROW_SPEED, spread: 0.4 }, true);
    }
    // Units
    const live = this.units.filter((u) => u.hp > 0);
    this.bins = [];
    this.sbins = [];
    for (const b of this.structures) {
      if (b.hp <= 0) continue;
      for (let k = Math.floor((b.x - b.r - 2) / BIN); k <= Math.floor((b.x + b.r + 2) / BIN); k++) (this.sbins[Math.max(0, k)] ||= []).push(b);
    }
    for (const u of live) {
      const b = Math.max(0, Math.floor(u.x / BIN));
      (this.bins[b] ||= []).push(u);
      u.px = u.x; u.py = u.y; u.wantsMove = false;
    }
    // Special abilities: charges refill, regeneration (Ordo Cavalry: while fighting), poison and fire
    for (const u of live) {
      const sp = u.f.special;
      if (!sp) continue;
      const ch = sp.charge;
      if (ch && u.charge < ch.max) u.charge = Math.min(ch.max, u.charge + ch.rate * DT);
      const cap = u.maxHp || u.f.hp;
      const regen = (sp.regen || 0) + (sp.combatRegen && t - (u.fightAt ?? -9) < 2 ? sp.combatRegen : 0);
      if (regen > 0 && u.hp < cap) u.hp = Math.min(cap, u.hp + (regen / 60) * DT);
    }
    for (const b of this.structures) if (b.def && b.done && b.hp > 0 && b.f.regen && b.hp < b.maxHp) b.hp = Math.min(b.maxHp, b.hp + (b.f.regen / 60) * DT);
    for (const v of [...live, ...this.structures]) {
      if (!v.dot || v.hp <= 0) continue;
      if (t >= v.dot.until) { v.dot = null; continue; }
      this.damage(v.dot.by.side, v, v.dot.rate * DT, v.dot.by);
    }
    // Massed soldiers (Shield Wall armour, Coiled Serpent Array HP), counted twice a second
    if (Math.round(t / DT) % 30 === 0) {
      for (const u of live) {
        const sp = u.f.special;
        if (!sp || (!sp.shieldWall && !sp.serpent)) continue;
        if (sp.shieldWall) {
          const R = sp.shieldWall.radius;
          let n = 0;
          this.near(u.x, R, (v) => { if (v !== u && v.side === u.side && v.hp > 0 && v.f.cls === 6 && hyp(v.x - u.x, v.y - u.y) <= R) n++; });
          const lvl = Math.min(sp.shieldWall.max, Math.floor(n / sp.shieldWall.per));
          if (lvl !== (u.wall || 0)) {
            u.wall = lvl;
            u.fx = lvl ? { ...u.f, armours: new Map([...u.f.armours].map(([c, a]) => [c, c === 3 || c === 4 ? a + lvl : a])) } : null;
          }
        }
        if (sp.serpent) {
          const R = sp.serpent.radius;
          let n = 0;
          this.near(u.x, R, (v) => { if (v !== u && v.side === u.side && v.hp > 0 && v.f.special?.serpent && hyp(v.x - u.x, v.y - u.y) <= R) n++; });
          const want = u.f.hp * (1 + sp.serpent.share * Math.min(1, n / sp.serpent.full));
          const before = u.maxHp || u.f.hp;
          if (Math.abs(want - before) > 0.01) { u.maxHp = want; u.hp = Math.max(1, Math.min(want, u.hp + (want - before))); }
        }
      }
    }
    for (const u of live) {
      // A soldier already hitting a building sticks with it until it falls, even with defenders
      // turning up or hitting back: it doesn't break off to chase each new unit that comes out.
      // (and one already close to the building it's heading for: within a couple of tiles of its walls)
      const tb = u.target;
      const committed = tb && tb.kind && tb.hp > 0 && (u.sieging || hyp(tb.x - u.x, tb.y - u.y) - tb.r - u.r <= COMMIT_GAP);
      if (!committed && ((u.retarget -= DT) <= 0 || !u.target || u.target.hp <= 0)) {
        u.retarget = RETARGET * (0.8 + this.rand() * 0.4);
        u.target = this.pickTarget(u);
        u.lastGap = null;
        u.sieging = false;
      }
      if (u.pending) {
        if (t >= u.pending.at) {
          const { target: tg, kind } = u.pending;
          u.pending = null;
          if (tg.hp > 0 && u.hp > 0) this.release(u, tg, kind);
        }
        continue;
      }
      // Trebuchets: unpack to fire, pack to move; neither can do anything while (un)packing.
      if (u.f.packs) {
        if (u.packing) {
          if (t < u.packUntil) continue;
          u.packed = u.packing === 'pack';
          u.packing = null;
        }
        const g = u.target ? hyp(u.target.x - u.x, u.target.y - u.y) - u.target.r - u.r : Infinity;
        const inRange = g <= u.f.range + 0.1 + (u.target?.kind ? BUILDING_SLACK : 0) && g >= (u.f.minRange || 0);
        if (inRange === u.packed) {
          u.packing = inRange ? 'unpack' : 'pack';
          u.packStart = t;
          u.packUntil = t + u.f.packs;
          if (inRange) u.face = Math.sign(u.target.x - u.x) || u.face;
          continue;
        }
      }
      const tg = u.target;
      const dir = u.side === 0 ? 1 : -1;
      if (!tg) {
        // March down your lane towards the enemy castle; past the river, head for the castle.
        const c = this.enemyCastle(u.side);
        const past = dir > 0 ? u.x > RIVER.x1 + 1 : u.x < RIVER.x0 - 1;
        const before = dir > 0 ? u.x < RIVER.x0 - 6 : u.x > RIVER.x1 + 6;
        // Beside the river, its lane is whichever bank it's on (it may have chased someone across).
        if (u.x > RIVER.x0 - 1 && u.x < RIVER.x1 + 1) u.lane = Math.sign(u.y) || u.lane;
        const aimY = past ? c.y : u.lane * LANE_Y;
        const dx = c.x - u.x, dy = (aimY - u.y) * (before ? 0.12 : 0.35);
        const len = hyp(dx, dy) || 1;
        this.move(u, dx / len, dy / len);
        u.face = dir;
        continue;
      }
      const gap = hyp(tg.x - u.x, tg.y - u.y) - tg.r - u.r;
      const ranged = Boolean(u.f.projectile);
      const minR = ranged ? u.f.minRange || 0 : 0;
      // Melee units count as touching a little before their edges meet, so they
      // swing instead of shuffling on the spot when the crowd nudges them.
      const reach = u.f.range + (ranged ? 0.1 : MELEE_SLACK) + (tg.kind ? BUILDING_SLACK : 0);
      const ch = u.f.special?.charge;
      const full = ch && u.charge >= ch.max - 1e-9;
      // Melee units with a charge shot (Fire Lancer, Hearth Troop, Gothikon's axe) throw it as they close in
      if (!ranged && full && ch.type === 6 && ch.projectile && !tg.kind && gap <= ch.event && gap >= (ch.projectile.minRange || 0) && t >= u.ready) {
        u.pending = { at: t + (u.f.attackDelay || 0), target: tg, kind: 'charge' };
        u.ready = t + u.f.reload;
        u.charge = 0;
        u.attackStart = t;
        u.face = Math.sign(tg.x - u.x) || u.face;
        continue;
      }
      // Samurai: charges in faster from a few tiles away when its charge is full
      const rush = u.f.special?.rush;
      if (rush && full && !tg.kind) {
        const c = hyp(tg.x - u.x, tg.y - u.y);
        if (c >= rush.from && c <= rush.to) u.rushing = true;
      }
      u.speedK = u.rushing && rush ? rush.speed : 1;
      if (gap > reach) {
        // Blocked (by friends in the way): try another target, or step aside.
        if (u.lastGap !== null && u.lastGap - gap < u.f.speed * DT * 0.25) u.stuck += DT; else u.stuck = Math.max(0, u.stuck - DT);
        u.lastGap = gap;
        if (u.stuck > STUCK_AFTER) {
          u.stuck = 0;
          // First choice: anything it can hit from here (often the building it's pressed against).
          // (It sticks with the new choice for a while instead of switching straight back.)
          const here = this.inReach(u, u.f.range + (ranged ? 0 : MELEE_SLACK + BUILDING_SLACK) + 0.3);
          if (here) { u.target = here; u.lastGap = null; u.retarget = 1.5; u.sieging = false; continue; }
          const alt = this.pickTarget(u, tg);
          if (alt && alt !== tg) { u.target = alt; u.lastGap = null; u.retarget = 1.5; u.sieging = false; continue; }
          u.sidestep = 0.6;   // nobody else in reach: walk round the crowd for a moment
          u.retarget = Math.max(u.retarget, 0.8);
        }
        const len = hyp(tg.x - u.x, tg.y - u.y) || 1;
        let dx = (tg.x - u.x) / len, dy = (tg.y - u.y) / len;
        if (u.sidestep > 0) {
          u.sidestep -= DT;
          const k = (u.id % 2 ? 1 : -1) * (u.y > LANE.half - 1.5 ? -1 : u.y < -LANE.half + 1.5 ? 1 : 1);
          const sx = dx - dy * 1.2 * k, sy = dy + dx * 1.2 * k, sl = hyp(sx, sy) || 1;
          dx = sx / sl; dy = sy / sl;
        }
        this.move(u, dx, dy, gap - reach + 0.05);
      } else if (minR > 0 && gap < minR && tg.kind === undefined) {
        // Too close to shoot: turn round (slowly, it's siege), then back off
        const away = Math.sign(u.x - tg.x) || -u.face;
        if (u.face !== away) {
          u.turnUntil ??= t + SIEGE_TURN;
          if (t < u.turnUntil) continue;
          u.face = away; u.turnedAt = t; u.turnUntil = null;
        }
        const len = hyp(tg.x - u.x, tg.y - u.y) || 1;
        this.move(u, -(tg.x - u.x) / len, -(tg.y - u.y) / len);
      } else if (minR > 0 && u.face !== (Math.sign(tg.x - u.x) || u.face)) {
        // and turn back to face it before firing again
        u.turnUntil ??= t + SIEGE_TURN;
        if (t < u.turnUntil) continue;
        u.face = Math.sign(tg.x - u.x); u.turnedAt = t; u.turnUntil = null;
      } else {
        u.turnUntil = null;
        u.stuck = 0;
        u.lastGap = null;
        u.face = Math.sign(tg.x - u.x) || u.face;
        if (t >= u.ready) {
          if (tg.kind) u.sieging = true;
          // Bolas Rider, Xianbei Raider: a full charge makes the next shot a charge shot
          const charged = ranged && full && (ch.type === 6 || ch.type === 7) && ch.projectile && !tg.kind;
          u.pending = { at: t + (u.f.attackDelay || 0), target: tg, kind: charged ? 'charged' : 'normal' };
          if (charged) u.charge = 0;
          if (u.rushing) { u.rushing = false; u.charge = 0; u.chargedBlow = true; }
          u.ready = t + u.f.reload;
          u.attackStart = t;
        }
      }
    }
    // Keep units apart (a unit standing its ground gives way less than one
    // walking past), out of buildings, and on the lane.
    for (const u of live) {
      if (u.hp <= 0) continue;
      this.near(u.x, u.r + 0.7, (v) => {
        if (v.id <= u.id || v.hp <= 0) return;
        const dx = v.x - u.x, dy = v.y - u.y;
        const need = u.r + v.r;
        if (Math.abs(dx) >= need || Math.abs(dy) >= need) return;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d >= need) return;
        const nx = d > 1e-6 ? dx / d : 0, ny = d > 1e-6 ? dy / d : (u.id % 2 ? 1 : -1);
        const push = need - d;
        const wu = u.wantsMove ? (v.wantsMove ? 0.5 : 0.85) : (v.wantsMove ? 0.15 : 0.5);
        u.x -= nx * push * wu; u.y -= ny * push * wu;
        v.x += nx * push * (1 - wu); v.y += ny * push * (1 - wu);
      });
    }
    for (const u of live) {
      for (const b of this.sbins[Math.max(0, Math.floor(u.x / BIN))] || []) {
        if (b.hp <= 0 || b.kind !== 'castle') continue;   // soldiers walk through other buildings: nothing can be walled off
        const dx = u.x - b.x, dy = u.y - b.y;
        const d = hyp(dx, dy), need = b.r + u.r;
        if (d < need) { const k = d > 1e-6 ? need / d : 1; u.x = b.x + dx * k; u.y = b.y + (d > 1e-6 ? dy * k : need); }
      }
      u.y = Math.max(-LANE.half, Math.min(LANE.half, u.y));
      u.x = Math.max(0.5, Math.min(LANE.length - 0.5, u.x));
      // Out of the river, back onto the bank it came from
      if (u.x > RIVER.x0 - u.r && u.x < RIVER.x1 + u.r && Math.abs(u.y) < RIVER.half + u.r) {
        const bank = Math.sign(u.py || u.y || u.lane) || 1;
        u.y = bank * (RIVER.half + u.r);
      }
      // Only shown walking if it actually got somewhere (no running on the spot).
      // (and kept for a moment after, so a nudge in a crowd doesn't flicker idle/walk).
      if (u.wantsMove && hyp(u.x - u.px, u.y - u.py) > u.f.speed * DT * 0.3) u.movedAt = t;
      u.moving = u.wantsMove && t - (u.movedAt ?? -1) < 0.25;
    }
    // Shots land
    for (let k = this.shots.length - 1; k >= 0; k--) {
      const s = this.shots[k];
      if (t >= s.t1 && !s.done) { s.done = true; this.landShot(s); }
      if (t > s.t1 + 0.6) this.shots.splice(k, 1);
    }
    // Clear old bodies and rubble
    if (Math.round(t / DT) % 30 === 0) {
      this.units = this.units.filter((u) => u.hp > 0 || t - u.diedAt < 4);
      this.structures = this.structures.filter((b) => b.hp > 0 || b.kind === 'castle' || t - b.diedAt < 3);
      if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
      this.effects = this.effects.filter((e) => t - e.t < 8);
    }
  }

  /** Walk one step, steering round friends and buildings in the way. */
  move(u, dx, dy, maxStep = Infinity) {
    let side = 0;
    this.near(u.x, 1.3, (v) => {
      if (v === u || v.side !== u.side || v.hp <= 0) return;
      const ox = v.x - u.x, oy = v.y - u.y;
      if (Math.abs(oy) > 1.3) return;
      const od = hyp(ox, oy) || 1;
      const ahead = (ox * dx + oy * dy) / od;
      if (ahead < 0.55 || od > u.r + v.r + 0.45) return;
      side += ((dx * oy - dy * ox) >= 0 ? -1 : 1) * ahead * (1 - od / (u.r + v.r + 0.45));
    });
    // The Wonder is walked round, not pushed against. (Other buildings are walked through.)
    for (const b of this.sbins[Math.max(0, Math.floor(u.x / BIN))] || []) {
      if (b.hp <= 0 || b.kind !== 'castle') continue;
      const ox = b.x - u.x, oy = b.y - u.y;
      if (Math.abs(oy) > b.r + u.r + 1.2) continue;
      const od = hyp(ox, oy) || 1;
      if (od > b.r + u.r + 1.2) continue;
      const ahead = (ox * dx + oy * dy) / od;
      if (ahead < 0.3) continue;
      side += ((dx * oy - dy * ox) >= 0 ? -1.5 : 1.5) * ahead;
    }
    if (side) {
      const k = Math.max(-1, Math.min(1, side)) * 0.9;
      const nx = dx - dy * k, ny = dy + dx * k, nl = hyp(nx, ny) || 1;
      dx = nx / nl; dy = ny / nl;
    }
    const len = Math.min(u.f.speed * (u.speedK || 1) * DT, Math.max(0, maxStep));
    u.x += dx * len; u.y += dy * len;
    u.wantsMove = true;
    // Turn round only on a clear change of direction, not every sidestep.
    if (Math.abs(dx) > 0.35 && Math.sign(dx) !== u.face && this.t - (u.turnedAt ?? -1) > 0.4) { u.face = Math.sign(dx); u.turnedAt = this.t; }
  }

  release(u, tg, kind = 'normal') {
    const ch = u.f.special?.charge;
    // Charge shots: thrown while closing in (melee), or in place of a normal shot (Bolas Rider, Xianbei Raider)
    if ((kind === 'charge' || kind === 'charged') && ch?.projectile) {
      const cp = ch.projectile;
      for (let k = 0; k < (cp.count || 1); k++) this.launch(u, tg, cp.attacks, { accuracy: cp.accuracy ?? 100, speed: cp.speed || 7, spread: cp.spread || 0.3, proj: cp });
      const ex = kind === 'charged' && ch.extra;
      if (ex) for (let k = 0; k < (ex.count || 0); k++) this.launch(u, tg, ex.attacks, { accuracy: ex.accuracy ?? 100, speed: ex.speed || 7, spread: ex.spread || 0.5, proj: ex });
      return;
    }
    const p = u.f.projectile;
    if (!p) {
      if (hyp(tg.x - u.x, tg.y - u.y) - tg.r - u.r > u.f.range + MELEE_SLACK + BUILDING_SLACK + 0.5) return;
      // Charged blow (Coustillier, Comitatenses, Urumi's sweep, Samurai): its charge adds to the hit
      let extraMelee = 0;
      let bl = u.f.special?.blast;
      if (ch && (ch.type === 1 || ch.type === 3) && u.charge >= ch.max - 1e-9 && (ch.type === 3 || ch.event === 1)) {
        extraMelee = ch.max;
        u.charge = 0;
        if (ch.type === 3) bl = bl || { width: 0.75, level: 2, damage: 0.5 };
      } else if (ch?.type === 3) bl = null;   // the Urumi only sweeps with a charged blow
      u.chargedBlow = false;
      // Iron Pagoda: a full charge blocks a blow
      const tch = !tg.kind && tg.f.special?.charge;
      if (tch?.type === 5 && tg.charge >= tch.max - 1e-9) { tg.charge = 0; return; }
      const d = this.attackOn(u, tg, 1, extraMelee);
      this.afterHit(u, tg);
      // Lamellar Armor: some of a melee blow comes back on the attacker
      const refl = !tg.kind && tg.f.special?.reflect;
      if (refl > 0 && u.hp > 0) this.damage(tg.side, u, d * refl, tg);
      // Trample: enemies around the target take some of the blow.
      if (bl) {
        this.near(tg.x, bl.width + 1, (v) => {
          if (v === tg || v.side === u.side || v.hp <= 0) return;
          if (hyp(v.x - tg.x, v.y - tg.y) - v.r > bl.width) return;
          const amt = bl.damage < 0 ? -bl.damage : bl.damage * this.hitOf(u, v, u.f.attacks, { extraMelee });
          this.damage(u.side, v, amt, u);
        });
      }
      return;
    }
    for (let k = 0; k < (p.count || 1); k++) {
      const extra = k > 0 && p.secondary;
      const attacks = extra ? p.secondary.attacks : u.f.attacks;
      // A mangonel's extra stones spread round the target (just for show; the main stone does the damage).
      // Extra arrows that carry damage (Chu Ko Nu, Hul'che, Bolt Magazine) are aimed like the first.
      const show = extra && (p.blast > 0 || !(attacks?.size > 0));
      // A soldier on the move is harder to hit without Ballistics (or Arquebus) to lead it
      const acc = tg.kind ? 100 : p.accuracy * (tg.moving && !p.ballistics ? MOVING_HIT : 1);
      this.launch(u, tg, attacks, { accuracy: acc, speed: p.speed, spread: p.spread || 0.3, scatter: show ? 0.6 + 0.08 * p.count : 0 });
    }
  }

  /** Units of a side by what kind they are, for the computer's choices. */
  mix(side) {
    const m = { infantry: 0, archer: 0, cavalry: 0, spear: 0, skirm: 0 };
    for (const u of this.units) {
      if (u.side !== side || u.hp <= 0) continue;
      m[kindOf(u.line, u.f)] += 1;
    }
    for (const b of this.structures) {
      if (b.side !== side || b.kind !== 'building' || b.hp <= 0 || b.line === 'market' || b.def) continue;
      m[kindOf(b.line, this.kits[b.owner].fighter(b.line, b.tier))] += 2;
    }
    return m;
  }
}

/** Rough role of a unit line: what counters what. */
export function kindOf(line, f) {
  const root = Number(String(line).split('-')[1]);
  if (root === 93) return 'spear';     // Spearman line
  if (root === 7) return 'skirm';      // Skirmisher line
  if (f.buildingsOnly) return 'ram';   // rams, trebuchets
  if (f.armours.has(CLASS.SIEGE)) return 'siege';
  if (f.armours.has(CLASS.CAVALRY) || f.armours.has(CLASS.ELEPHANT) || f.armours.has(CLASS.CAMEL)) return 'cavalry';
  if (f.projectile) return 'archer';
  return 'infantry';
}

// ---------- The computer player ----------

// What each kind beats (higher = better against it).
const BEATS = {
  infantry: { spear: 2, skirm: 2, archer: 0.5, infantry: 1, cavalry: 0.3 },
  spear: { cavalry: 3, infantry: 0.4, archer: 0.3, spear: 1, skirm: 1.5 },
  archer: { infantry: 1.5, spear: 2, archer: 1, cavalry: 0.3, skirm: 0.2 },
  skirm: { archer: 3, spear: 1, skirm: 1, infantry: 0.2, cavalry: 0.2 },
  cavalry: { archer: 2.5, skirm: 2.5, infantry: 1, cavalry: 1, spear: 0.2, siege: 3 },
  siege: { infantry: 2, archer: 2, spear: 2, skirm: 2, cavalry: 0.4, siege: 1 },
  ram: { infantry: 0.2, archer: 0.4, spear: 0.4, skirm: 0.4, cavalry: 0.2, siege: 0.3 },
};
// How good a kind of unit is on its own, before counters (spearmen and skirmishers are cheap specialists).
const BASE = { cavalry: 1.1, infantry: 1.1, archer: 1, spear: 0.8, skirm: 0.7, siege: 0.8, ram: 0.6 };

// What the computer says now and then (rarely, so it doesn't spam the chat).
const BANTER = {
  razedYou: ['😏', 'Oops, was that yours?', '🔥'],
  lostOne: ['😠', 'Hey!', '😤'],
  aged: ['⏫', 'Upgrades incoming', '💪'],
  losing: ['😰', 'Help!', '🙏'],
};

export class Computer {
  constructor(world, side, { level = 'normal' } = {}) {
    this.w = world;
    this.side = side;
    this.level = level;
    this.next = 1;
  }

  banter(s, team) {
    const w = this.w;
    if (w.t - (this.saidAt ?? -60) < 40) return;
    const say = (kind) => {
      const lines = BANTER[kind];
      if (w.rand() < 0.35 && w.chat(this.side, lines[Math.floor(w.rand() * lines.length)])) this.saidAt = w.t;
      else this.saidAt = w.t - 30;   // don't keep re-rolling every think
    };
    for (let i = w.events.length - 1; i >= 0 && w.events[i].t > w.t - 3; i--) {
      const e = w.events[i];
      if (e.type === 'razed' && e.owner === this.side) return say('razedYou');
      if (e.type === 'razed' && e.lost === this.side) return say('lostOne');
      if (e.type === 'aged' && e.owner === this.side) return say('aged');
    }
    const c = w.teams[team].castle;
    if (c.hp < c.maxHp * 0.3 && !this.panicked) { this.panicked = true; say('losing'); }
  }

  think() {
    const w = this.w;
    if (w.t < this.next || w.winner !== null) return;
    this.next = w.t + (this.level === 'easy' ? 4 : 2.5);
    const side = this.side;
    const s = w.sides[side];
    const team = s.team;
    // Call to arms: when the enemy is pressing on its Wonder
    if (s.calls > 0 && !w.callBlocked(side)) {
      const c = w.teams[team].castle;
      if (w.intruders(team) >= (this.level === 'easy' ? 14 : 8) || c.hp < c.maxHp * 0.6) { w.callToArms(side); return; }
    }
    // The explosion: on a big enough clump, or when the castle is in danger.
    if (s.blasts > 0) {
      const spot = w.blastSpot(team);
      const castle = w.teams[team].castle;
      const nearCastle = w.units.filter((v) => v.side !== team && v.hp > 0 && Math.abs(v.x - castle.x) < 16).length;
      const need = this.level === 'easy' ? 22 : this.level === 'hard' ? 11 : 15;
      if (spot && (spot[2] >= need || (nearCastle >= 10 && spot[2] >= 6))) { w.blast(side, spot[0], spot[1]); return; }
    }
    this.banter(s, team);
    const foe = w.mix(1 - team);
    const foeTotal = 1 + Object.values(foe).reduce((a, b) => a + b, 0);
    const kit = w.kits[side];
    const builds = w.buildings(side);
    const military = builds.filter((b) => b.line !== 'market' && !b.def);
    const vs = (kind) => Object.entries(foe).reduce((acc, [k, n]) => acc + (BEATS[kind][k] ?? 1) * n, 0) / foeTotal;
    const options = [];
    const mine = w.blastZone(team);
    const intruders = w.units.filter((v) => v.side !== team && v.hp > 0 && v.x >= mine[0] && v.x <= mine[1]).length;
    const free = w.spotFor(side, FOOTPRINT.train.r) !== null;
    for (const line of kit.lines) {
      if (!w.unlocked(side, line)) continue;
      const kind = kindOf(line.key, kit.fighter(line.key, 0));
      const have = w.count(side, line.key);
      // More buildings means more units: build plenty early, then upgrade.
      const early = free && military.length < 6 ? 0.8 : 0;
      if (w.price(side, 'build', line.key) !== null) {
        options.push({ kind: 'build', key: line.key, score: (BASE[kind] ?? 1) + (line.unique ? 0.2 : 0) + early + 0.7 * vs(kind) - have * 0.25 });
      }
    }
    // Upgrade the lowest-tier building of a useful line.
    for (const b of builds.filter((x) => x.def)) {
      const p = w.price(side, 'upgrade', b.id);
      if (p !== null) options.push({ kind: 'upgrade', key: b.id, score: 0.8 + Math.min(1, intruders * 0.08) - p / 1500 });
    }
    for (const b of military) {
      const p = w.price(side, 'upgrade', b.id);
      if (p === null) continue;
      const kind = kindOf(b.line, kit.fighter(b.line, b.tier));
      options.push({ kind: 'upgrade', key: b.id, score: 1 + 0.5 * vs(kind) - b.tier * 0.25 + (w.t > 180 ? 0.5 : 0) - p / 1500 });
    }
    // Ages: when the army is growing and the gold is there (Easy waits longer).
    const nextAge = w.price(side, 'age');
    if (nextAge !== null && military.length >= s.age + (this.level === 'easy' ? 2 : this.level === 'hard' ? 0 : 1)) {
      options.push({ kind: 'age', key: null, score: 4 + military.length * 0.1 - s.age * 0.3 });
    }
    // Armory: once there's an army to make better
    if (military.length >= 3 && !s.research) {
      for (const t of kit.techs) {
        if (w.price(side, 'research', t.id) === null) continue;
        options.push({ kind: 'research', key: t.id, score: 0.7 + military.length * 0.08 + (t.group === 'Blacksmith' ? 0.3 : 0) - t.cost / 1200 });
      }
    }
    if (military.length >= 1 && w.price(side, 'market') !== null && w.t < 600) options.push({ kind: 'market', score: 2.2 - w.count(side, 'market') * 0.5 });
    // Market upgrades pay for themselves in a few minutes
    for (const b of builds.filter((x) => x.line === 'market')) {
      const p = w.price(side, 'upgrade', b.id);
      if (p !== null && military.length >= 2 && w.t < 900) options.push({ kind: 'upgrade', key: b.id, score: 1.6 - (b.tier || 0) * 0.3 - p / 1500 });
    }
    // Defences: when enemies are getting into its end of the map (and not before it has an army)
    if (military.length >= 3) {
      for (const d of kit.defences) {
        if (w.price(side, 'build', d.key) === null) continue;
        const have = w.count(side, d.key);
        const base = d.key === 'def:castle' ? 0.6 : 0.4;
        options.push({ kind: 'build', key: d.key, score: base + Math.min(1.5, intruders * 0.1) - have * (d.key === 'def:castle' ? 1.5 : 0.5) - d.cost / 2000 });
      }
    }
    // Area full and gold piling up: replace the building that does least against the enemy.
    if (!free && s.gold > 600 && this.level !== 'easy' && military.length) {
      const rate = (key, tier) => vs(kindOf(key, kit.fighter(key, tier)));
      const worst = [...military].sort((a, b) => rate(a.line, a.tier) - rate(b.line, b.tier))[0];
      const best = kit.lines.filter((l) => w.unlocked(side, l)).sort((a, b) => rate(b.key, 0) - rate(a.key, 0))[0];
      if (worst && best && worst.tier === 0 && rate(best.key, 0) > rate(worst.line, worst.tier) * 1.3) { w.sell(side, worst.id); return; }
    }
    if (!options.length) return;
    // Easy plays at random; Normal and Hard pick well, with a little variety.
    const noise = this.level === 'easy' ? 3 : this.level === 'hard' ? 0.25 : 0.6;
    for (const o of options) o.score += w.rand() * noise;
    options.sort((a, b) => b.score - a.score);
    const pick = options[0];
    // Save up for the best choice rather than spending on whatever is cheap.
    if (w.canBuy(side, pick.kind, pick.key)) w.buy(side, pick.kind, pick.key);
  }
}
