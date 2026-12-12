// Pseudo-3D road renderer (classic arcade style) + HUD + particles.
import { SEGMENT_LENGTH, clamp } from './physics.js';
import { SPRITES, spriteImage, rrect, ANIMAL_COLORS } from './art.js';
import { drawMinimap } from './minimap.js';
import { START_LINE } from './course.js';
import { drawRankBadge, drawSpeedo, drawPositionBar, drawFlash, drawStartLights, drawPhotoFinish } from './render-hud.js';

// Optional visual layers (sky, road surface, screen effects). Loaded lazily so a problem in one of
// them can never stop the game: until (or unless) they load, the classic drawing is used.
const MOD = { sky: null, road: null, fx: null };
const lazy = (key, path) => {
  import(path).then((m) => { MOD[key] = m; }).catch(() => {});
};
lazy('sky', './render-sky.js');
lazy('road', './render-road.js');
lazy('fx', './render-fx.js');
// Circuit mode (sports cars, sim HUD): optional as well.
import('./art-gt.js')
  .then((m) => {
    MOD.gt = m;
    // circuit dressing (pit wall, gantry, brake boards ...) joins the sprite table
    if (m.GT_SPRITES) for (const k of Object.keys(m.GT_SPRITES)) if (!SPRITES[k]) SPRITES[k] = m.GT_SPRITES[k];
  })
  .catch(() => {});
lazy('simhud', './render-simhud.js');
const safeCall = (fn, ...args) => {
  try {
    return fn(...args);
  } catch (e) {
    return undefined;
  }
};

const ROAD_W = 1000;
const CAM_H = 900;
const DEPTH = 1 / Math.tan((100 / 2) * Math.PI / 180);
const FOV_BOOST = 0.84; // depth multiplier while boosting (wider field of view = feels faster)
const FOG_START = 0.32; // fraction of the draw distance where haze begins
const FOG_MAX = 0.78;
const DRAW = 130;
const CURVE_K = 0.55;
const FOLLOW = 0.65;
const RIVAL_BEHIND = 450; // rivals this far behind the player are still drawn (big, at the bottom)
const SHAKE_T = 0.35;
const OVER = 90; // extra pixels painted beyond the canvas so the camera lean never shows gaps

const PALETTES = {
  meadow: {
    sky: ['#6fcbff', '#c9f0ff', '#f2fbff'],
    grass: ['#8ee06a', '#81d65e'],
    rumble: ['#ff6b7f', '#ffffff'],
    road: ['#a3a7b8', '#9ba0b2'],
    lane: '#ffffff',
    hills: ['#a6e88c', '#7fd36a'],
  },
  sea: {
    sky: ['#4fc3ff', '#bdeeff', '#f0fbff'],
    grass: ['#ffe6a6', '#fbdc93'],
    rumble: ['#ff8fb1', '#ffffff'],
    road: ['#aaa6b9', '#a29eb2'],
    lane: '#ffffff',
    water: ['#4cc4f0', '#43b9e8'],
    hills: ['#6fd2c0', '#58c2ae'],
  },
  city: {
    sky: ['#0b1433', '#1f2a5c', '#3b3f80'],
    grass: ['#3b4057', '#363b51'],
    rumble: ['#ffd23f', '#3d2c3e'],
    road: ['#4d5164', '#474b5d'],
    lane: '#ffe680',
    hills: ['#262c4f', '#1c2142'],
  },
  snow: {
    sky: ['#8fc0ff', '#dbe9ff', '#f6f9ff'],
    grass: ['#f6faff', '#e7f0fb'],
    rumble: ['#4aa3ff', '#ffffff'],
    road: ['#a5b4cc', '#9dadc6'],
    lane: '#ffffff',
    hills: ['#dbe8f7', '#c3d6ee'],
  },
};
const BOOST_COLS = ['#ff7eb6', '#ffd23f', '#5ce1e6'];
const RIVAL_SHORT = { bear: 'くま', rabbit: 'うさぎ', frog: 'かえる', pig: 'ぶた', cat: 'ねこ' };
const RAINBOW = ['#ff5a6e', '#ffd23f', '#5cc75c', '#4aa8ff', '#a77bff'];
// Jumps: same curve as race.js (kept local so the renderer never depends on race internals).
const AIR_TIME = 0.85;
export function airLift(air) {
  if (!(air > 0)) return 0;
  return Math.max(0, Math.sin(Math.PI * (1 - Math.min(1, air / AIR_TIME))));
}
const isNight = (race) => !!(race && race.course && race.course.def && race.course.def.night);
const palOf = (id) => PALETTES[id] || PALETTES.meadow;

// ---------- circuit mode ----------
const isCircuit = (race) => !!(race && race.course && race.course.circuit === true);
const CIRCUIT_PAL = {
  sky: ['#5ab8f5', '#bfe6ff', '#eef8ff'],
  grass: ['#5fae4a', '#579f43'],
  rumble: ['#e8312f', '#ffffff'],
  road: ['#5c5f68', '#585b64'],
  lane: '#ffffff',
  hills: ['#7fbf6a', '#6aae58'],
};
/** Scenery style used for the sky/backdrop/road verge of a circuit. */
const circuitScenery = (race) => {
  const d = race.course.def || {};
  if (d.scenery && PALETTES[d.scenery]) return d.scenery;
  if (d.base && PALETTES[d.base]) return d.base;
  return race.courseId === 'coast' || d.id === 'coast' ? 'sea' : 'meadow';
};
/**
 * Camera rigs. h = height above the road, back = distance behind the player in units of the
 * classic chase distance (CAM_H * depth). 'tv' is a trackside camera handled separately.
 */
const CAMS = {
  chase: { h: CAM_H, back: 1 },
  far: { h: 1300, back: 1.8 },
  bumper: { h: 330, back: 0.06 },
  heli: { h: 3600, back: 3.4 },
  tv: { h: 760, back: 1 },
};
export const PLAYER_CAMS = ['chase', 'far', 'bumper'];
/** Start/finish line of every lap (cached on the course). */
function course_lines(course) {
  if (!course._lapSet) course._lapSet = new Set(course.startLines);
  return course._lapSet;
}
const CAR_WORLD = 0.82; // sports-car width in road units
const LINE_COLS = { go: 'rgba(58,160,255,', ease: 'rgba(255,205,40,', brake: 'rgba(240,50,40,' };


export class Renderer {
  constructor(canvas) {
    this.cv = canvas;
    this.c = canvas.getContext('2d'); // with alpha: the 3D circuit view shows through in HUD-only mode
    this.dpr = 1;
    this.W = 1;
    this.H = 1;
    this.safe = { top: 0, right: 0, bottom: 0, left: 0 };
    this.particles = [];
    this.flyers = [];
    this.bgOffset = 0;
    this.bgCourse = null;
    this.flakes = [];
    // camera / HUD feedback state
    this.shakeT = 0;
    this.lean = 0;
    this.rankPulse = 0;
    this.flashInfo = null;
    this._t = 0;
    this._race = null;
    this._lastRank = 0;
    // camera depth (field of view); eased toward a wider view while boosting
    this.depth = DEPTH;
    // visual quality 0 (low) .. 2 (high), tuned automatically from the frame time
    const dprNow = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.quality = dprNow > 2 ? 1 : 2;
    this.qualityLock = null;
    try {
      const q = new URLSearchParams(location.search).get('q');
      if (q === '0' || q === '1' || q === '2') this.qualityLock = Number(q);
    } catch (e) {
      /* no location (tests) */
    }
    this._ft = [];
    this._fastSince = 0;
    this._qAt = 0;
    // circuit mode: camera rig, replay flag, racing-line guide, sports-car sprite cache
    this.camMode = 'chase';
    this.replayMode = false;
    this.showLine = true;
    this.tvZ = null;
    this.tvSide = 1;
    this._carCache = new Map();
  }

  /** Cycle the driving cameras (chase → far → bumper). Returns the new mode. */
  nextCamera() {
    const i = PLAYER_CAMS.indexOf(this.camMode);
    this.camMode = PLAYER_CAMS[(i + 1) % PLAYER_CAMS.length];
    return this.camMode;
  }

  /** Auto quality: drop when frames are slow, climb back after a calm stretch. */
  tuneQuality(dt, now) {
    if (this.qualityLock !== null && this.qualityLock !== undefined) {
      this.quality = this.qualityLock;
      return;
    }
    if (!(dt > 0) || dt > 0.25) return; // ignore pauses / tab switches
    const ft = this._ft;
    ft.push(dt * 1000);
    if (ft.length > 60) ft.shift();
    if (ft.length < 60 || now - this._qAt < 2) return;
    let sum = 0;
    for (const v of ft) sum += v;
    const avg = sum / ft.length;
    if (avg > 22 && this.quality > 0) {
      this.quality--;
      this._qAt = now;
      this._fastSince = 0;
      ft.length = 0;
    } else if (avg < 12 && this.quality < 2) {
      if (!this._fastSince) this._fastSince = now;
      if (now - this._fastSince > 5) {
        this.quality++;
        this._qAt = now;
        this._fastSince = 0;
        ft.length = 0;
      }
    } else this._fastSince = 0;
  }

  resize(safe) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.max(1, window.innerWidth);
    const H = Math.max(1, window.innerHeight);
    this.dpr = dpr;
    this.W = W;
    this.H = H;
    if (safe) this.safe = safe;
    this.cv.width = Math.round(W * dpr);
    this.cv.height = Math.round(H * dpr);
    this.cv.style.width = W + 'px';
    this.cv.style.height = H + 'px';
    const portrait = H >= W;
    this.portrait = portrait;
    this.SX = portrait ? W * 0.47 : Math.min(W * 0.36, H * 0.78);
    this.HZ = portrait ? H * 0.4 : H * 0.34;
    this.SY = (H - this.HZ) * (portrait ? 0.6 : 0.56);
    this.carW = portrait ? Math.min(this.SX * 0.8, H * 0.2) : Math.min(this.SX * 0.8, H * 0.34);
    this.bgCourse = null; // rebuild background at new size
    this.skyCache = null;
  }

  /** Camera shake (bumps, curbs). k scales the strength; decays by itself. */
  shake(k = 1) {
    this.shakeT = Math.max(this.shakeT || 0, SHAKE_T * k);
  }

  /** Big pop-up word in the middle of the screen (e.g. "ぬいた！"). */
  flash(text) {
    this.flashInfo = { text, t0: this._t || 0 };
  }


  // ---------- background ----------
  buildBackground(courseId, night = false) {
    const pal = palOf(courseId);
    const W = this.W;
    const dpr = this.dpr;
    const lw = Math.ceil(W * 1.5);
    const lh = Math.ceil(this.H * 0.3);
    const cv = document.createElement('canvas');
    cv.width = Math.ceil(lw * dpr);
    cv.height = Math.ceil(lh * dpr);
    const c = cv.getContext('2d');
    c.scale(dpr, dpr);
    // clouds
    const cloud = (x, y, s) => {
      c.fillStyle = 'rgba(255,255,255,0.95)';
      for (const [dx, dy, r] of [[0, 0, 1], [1.1, -0.4, 1.25], [2.2, 0, 0.95], [1.1, 0.35, 1]]) {
        c.beginPath();
        c.arc(x + dx * s, y + dy * s, r * s, 0, Math.PI * 2);
        c.fill();
      }
    };
    if (!night) {
      for (let i = 0; i < 5; i++) {
        const x = ((i + 0.3) / 5) * lw;
        cloud(x, lh * (0.15 + (i % 2) * 0.12), Math.max(10, lh * 0.08));
      }
    }
    // hills / mountains (tileable: use sine sums with integer periods)
    const layer = (amp, base, col, periods, phase, peaky) => {
      c.fillStyle = col;
      c.beginPath();
      c.moveTo(0, lh);
      for (let x = 0; x <= lw; x += 4) {
        const u = (x / lw) * Math.PI * 2;
        let y = 0;
        periods.forEach((p, k) => {
          y += Math.sin(u * p + phase * (k + 1)) / (k + 1);
        });
        if (peaky) y = Math.abs(y) * 1.2;
        c.lineTo(x, lh - base - y * amp);
      }
      c.lineTo(lw, lh);
      c.closePath();
      c.fill();
    };
    if (night) {
      // city skyline with lit windows (tileable: building widths wrap at lw)
      let seed = 7;
      const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      for (const [depth, col, hMul] of [[0, pal.hills[0], 0.75], [1, pal.hills[1], 0.55]]) {
        let x = 0;
        while (x < lw) {
          const bw = Math.min(lw - x, 22 + rnd() * 40);
          const bh = lh * (0.22 + rnd() * hMul);
          c.fillStyle = col;
          c.fillRect(x, lh - bh, bw - 2, bh);
          if (depth === 1) {
            for (let wy = lh - bh + 6; wy < lh - 6; wy += 9) {
              for (let wx = x + 4; wx < x + bw - 8; wx += 8) {
                if (rnd() < 0.45) {
                  c.fillStyle = rnd() < 0.8 ? '#ffe28a' : '#9fe0ff';
                  c.fillRect(wx, wy, 4, 5);
                }
              }
            }
          }
          x += bw;
        }
      }
    } else if (courseId === 'snow') {
      layer(lh * 0.32, lh * 0.25, '#c9dcf4', [3, 5], 0.5, true);
      // snow caps highlight
      layer(lh * 0.22, lh * 0.12, pal.hills[0], [4, 7], 1.7, false);
    } else if (courseId === 'sea') {
      layer(lh * 0.15, lh * 0.12, pal.hills[0], [2, 3], 1, false);
      c.fillStyle = '#3fb4ea';
      c.fillRect(0, lh - lh * 0.12, lw, lh * 0.12);
      c.fillStyle = 'rgba(255,255,255,0.7)';
      for (let x = 0; x < lw; x += 46) c.fillRect(x, lh - lh * 0.08, 18, 2);
    } else {
      layer(lh * 0.18, lh * 0.3, pal.hills[0], [2, 3], 0.4, false);
      layer(lh * 0.14, lh * 0.12, pal.hills[1], [3, 5], 2.1, false);
    }
    this.bgLayer = cv;
    this.bgLW = lw;
    this.bgLH = lh;
    // sky gradient
    const sky = this.c.createLinearGradient(0, 0, 0, this.HZ);
    sky.addColorStop(0, pal.sky[0]);
    sky.addColorStop(0.7, pal.sky[1]);
    sky.addColorStop(1, pal.sky[2]);
    this.skyGrad = sky;
    this.bgCourse = courseId;
    this.bgNight = night;
    this.stars = [];
    if (night) {
      for (let i = 0; i < 60; i++) this.stars.push({ x: Math.random(), y: Math.random() * 0.75, r: 0.6 + Math.random() * 1.4, ph: Math.random() * 6 });
    }
    this.flakes = [];
    if (courseId === 'snow') {
      for (let i = 0; i < 40; i++) this.flakes.push({ x: Math.random() * this.W, y: Math.random() * this.H, r: 1.5 + Math.random() * 2.5, s: 20 + Math.random() * 30 });
    }
  }

  // ---------- helpers ----------
  project(p, camX, camY, camZ, wx, wy, wz) {
    const cz = wz - camZ;
    const r = (this.depth / cz) * CAM_H;
    p.r = r;
    p.x = this.W / 2 + r * ((wx - camX) / ROAD_W) * this.SX;
    p.y = this.HZ - r * ((wy - camY) / CAM_H) * this.SY;
    p.w = r * this.SX;
    p.cz = cz;
  }

  sprite(id, frame, x, y, r, worldW, lift = 0, clipY = 0, rot = 0, sizeOverride = 0) {
    const def = SPRITES[id];
    if (!def) return;
    const dw = sizeOverride || (worldW || def.world) * r * this.SX;
    if (dw < 2) return;
    const dh = dw * (def.box[1] / def.box[0]);
    const dx = x - dw / 2;
    const dy = y - dh - lift;
    if (dx > this.W + OVER || dx + dw < -OVER || dy > this.H + OVER) return;
    const devW = dw * this.dpr;
    const bucket = devW < 56 ? 64 : devW < 120 ? 128 : devW < 240 ? 256 : devW < 600 ? 512 : 1024;
    const img = spriteImage(id, Math.round((bucket * Math.max(def.box[0], def.box[1])) / def.box[0]), frame);
    if (!img) return;
    const c = this.c;
    if (clipY && dy + dh > clipY) {
      const cut = (dy + dh - clipY) / dh;
      if (cut >= 1) return;
      const sh = img.height * (1 - cut);
      if (rot) {
        c.save();
        c.translate(x, y - lift);
        c.rotate(rot);
        c.drawImage(img, 0, 0, img.width, sh, -dw / 2, -dh, dw, dh * (1 - cut));
        c.restore();
      } else c.drawImage(img, 0, 0, img.width, sh, dx, dy, dw, dh * (1 - cut));
      return;
    }
    if (rot) {
      c.save();
      c.translate(x, y - lift);
      c.rotate(rot);
      c.drawImage(img, -dw / 2, -dh, dw, dh);
      c.restore();
    } else c.drawImage(img, dx, dy, dw, dh);
  }

  poly(x1, y1, x2, y2, x3, y3, x4, y4, color) {
    const c = this.c;
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.lineTo(x3, y3);
    c.lineTo(x4, y4);
    c.closePath();
    c.fill();
  }

  // ---------- main draw ----------
  draw(race, t) {
    const c = this.c;
    const { W, H } = this;
    const dt = this.dt || 1 / 60;
    this._t = t;
    if (this._race !== race) {
      // a new race: reset per-race feedback state
      this._race = race;
      this._lastRank = race.rank;
      this.rankPulse = 0;
      this.flashInfo = null;
      this.lean = 0;
      this.shakeT = 0;
    } else if (race.rank !== this._lastRank) {
      this._lastRank = race.rank;
      this.rankPulse = 1;
    }
    if (this.hudOnly) {
      // a WebGL view (circuit 3D) draws the world underneath; only the HUD goes here
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, this.cv.width, this.cv.height);
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      if (this.replayMode) return;
      let done = false;
      if (isCircuit(race) && MOD.simhud && !this._simFail) {
        try {
          MOD.simhud.drawSimHud(this, race, t);
          done = true;
        } catch (e) {
          this._simFail = true;
        }
      }
      if (!done) this.drawHud(race, t);
      drawPhotoFinish(this, race, t);
      return;
    }
    this.tuneQuality(dt, t);
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const night = isNight(race);
    const circuit = isCircuit(race);
    // circuits borrow the sky/backdrop of a matching scenery (coast → sea, otherwise meadow)
    const visId = circuit ? circuitScenery(race) : race.courseId;
    if (this.bgCourse !== visId || this.bgNight !== night) this.buildBackground(visId, night);
    if (MOD.sky && (!this.skyCache || this.skyCache._course !== visId || this.skyCache._night !== night)) {
      this.skyCache = safeCall(MOD.sky.buildSky, this, visId, night) || null;
      if (this.skyCache) {
        this.skyCache._course = visId;
        this.skyCache._night = night;
      }
    }
    const pal = circuit ? CIRCUIT_PAL : palOf(race.courseId);
    this._lapLines = circuit && Array.isArray(race.course.startLines) ? course_lines(race.course) : null;
    // road style: circuits use the mown-grass verge (no beach/snow banks next to the tarmac)
    const roadId = circuit ? 'meadow' : race.courseId;
    // camera rig: alternative cameras only in circuit mode or a replay
    const mode = (circuit || this.replayMode) && CAMS[this.camMode] ? this.camMode : 'chase';
    const rig = CAMS[mode];
    const projPlayer = mode !== 'chase'; // the player car is placed in the world, not pinned to the screen
    const course = race.course;
    this.goalIndex = course.goalIndex;
    const segs = course.segments;
    const p = race.player;
    // field-of-view kick while boosting
    const wantDepth = p.boost > 0 && race.state === 'race' ? DEPTH * FOV_BOOST : DEPTH;
    this.depth += (wantDepth - this.depth) * Math.min(1, dt * (wantDepth < this.depth ? 5 : 2.5));
    let camZ = p.z - CAM_H * this.depth * rig.back;
    let tvX = null;
    if (mode === 'tv') {
      // a trackside camera: it stays put while the cars drive away, then jumps ahead
      const gap = this.tvZ === null ? -1 : p.z - this.tvZ;
      if (gap < 250 || gap > 5200) {
        this.tvZ = Math.max(0, p.z - 300);
        this.tvSide = -this.tvSide;
      }
      camZ = this.tvZ;
      tvX = this.tvSide * 1.55;
    } else this.tvZ = null;
    camZ = Math.max(0, camZ);
    const baseI = Math.max(0, Math.min(segs.length - 1, Math.floor(camZ / SEGMENT_LENGTH)));
    const base = segs[baseI];
    const basePct = (camZ % SEGMENT_LENGTH) / SEGMENT_LENGTH;
    const pSeg = segs[Math.min(segs.length - 1, Math.floor(p.z / SEGMENT_LENGTH))];
    const pPct = (p.z % SEGMENT_LENGTH) / SEGMENT_LENGTH;
    const playerY = pSeg.y1 + (pSeg.y2 - pSeg.y1) * pPct;
    // a gentle engine bob at speed (felt more than seen); stronger and quicker in the bumper cam
    const bobK = mode === 'bumper' ? 3 : mode === 'chase' ? 6 : 0;
    const bob = race.state === 'race' ? Math.sin(t * (mode === 'bumper' ? 21 : 13)) * bobK * Math.min(1, race.speedPct) : 0;
    const camRefY = mode === 'tv' ? base.y1 + (base.y2 - base.y1) * basePct : playerY;
    const camY = camRefY + rig.h + bob;
    const camXRoad = tvX !== null ? tvX : p.x * (mode === 'bumper' ? 1 : FOLLOW);
    const camX = camXRoad * ROAD_W;
    this._mode = mode;

    // camera feel: lean into curves, shake on bumps. The world only; the HUD stays level.
    const leanK = mode === 'chase' ? 0.012 : mode === 'bumper' ? 0.02 : 0;
    const targetLean = race.state === 'race' ? clamp(pSeg.curve * race.speedPct * leanK, -0.05, 0.05) : 0;
    this.lean += (targetLean - this.lean) * Math.min(1, dt * 6);
    if (this.shakeT > 0) this.shakeT = Math.max(0, this.shakeT - dt);
    const sh = this.shakeT / SHAKE_T;
    c.save();
    if (sh > 0) c.translate((Math.random() - 0.5) * 8 * sh, (Math.random() - 0.5) * 6 * sh);
    if (Math.abs(this.lean) > 0.0005) {
      c.translate(W / 2, H);
      c.rotate(this.lean);
      c.scale(1.02, 1.02);
      c.translate(-W / 2, -H);
    }

    // sky + parallax
    this.bgOffset += pSeg.curve * race.speedPct * 0.0025 * (race.state === 'race' ? 1 : 0);
    let skyDone = false;
    if (MOD.sky && this.skyCache && !this._skyFail) {
      try {
        MOD.sky.drawSky(this, this.skyCache, race, t, this.bgOffset);
        skyDone = true;
      } catch (e) {
        this._skyFail = true;
      }
    }
    if (!skyDone) {
      c.fillStyle = this.skyGrad;
      c.fillRect(-OVER, -OVER, W + OVER * 2, this.HZ + 2 + OVER);
      if (night) this.drawNightSky(t);
      else this.drawSun(race.courseId, t);
      const lw = this.bgLW;
      let off = ((this.bgOffset * lw) % lw + lw) % lw;
      const by = this.HZ - this.bgLH + 2 + clamp(-playerY * 0.02, -10, 10);
      c.drawImage(this.bgLayer, -off, by, lw, this.bgLH);
      if (off < OVER) c.drawImage(this.bgLayer, -off - lw, by, lw, this.bgLH);
      if (lw - off < W + OVER) c.drawImage(this.bgLayer, lw - off, by, lw, this.bgLH);
    }
    const fogCol = this.fogColor(pal, night);
    c.fillStyle = pal.grass[0];
    c.fillRect(-OVER, this.HZ, W + OVER * 2, H - this.HZ + OVER);

    // project & draw road from near to far
    let maxy = H;
    let x = 0;
    let dx = -(base.curve * CURVE_K * basePct);
    const drawn = this._drawn || (this._drawn = []);
    drawn.length = 0;
    for (let n = 0; n < DRAW; n++) {
      const i = baseI + n;
      if (i >= segs.length) break;
      const s = segs[i];
      if (!s.p1) {
        s.p1 = {};
        s.p2 = {};
      }
      const z1 = i * SEGMENT_LENGTH;
      this.project(s.p1, camX - x, camY, camZ, 0, s.y1, z1);
      this.project(s.p2, camX - x - dx, camY, camZ, 0, s.y2, z1 + SEGMENT_LENGTH);
      x += dx;
      dx += s.curve * CURVE_K;
      s.clip = maxy;
      s.frame = n; // projected this frame (used for rivals behind the player)
      if (s.p1.cz <= this.depth || s.p2.y >= s.p1.y || s.p2.y >= maxy) continue;
      const fk = n / DRAW;
      s.fog = fk <= FOG_START ? 0 : Math.pow((fk - FOG_START) / (1 - FOG_START), 1.4) * FOG_MAX;
      let roadDone = false;
      if (MOD.road && !this._roadFail) {
        try {
          MOD.road.drawRoadSegment(this, s, s.p1, s.p2, pal, roadId, s.fog);
          roadDone = true;
        } catch (e) {
          this._roadFail = true;
        }
      }
      if (!roadDone) {
        this.drawSegment(s, pal, roadId);
        if (s.fog > 0.01) {
          c.globalAlpha = s.fog;
          c.fillStyle = fogCol;
          c.fillRect(-OVER, s.p2.y, W + OVER * 2, s.p1.y - s.p2.y + 1);
          c.globalAlpha = 1;
        }
      }
      if (roadDone) this.drawSpecials(s);
      if (circuit && this.showLine && n < 75 && !this.replayMode) this.drawRacingLine(s, course, n);
      maxy = s.p2.y;
      drawn.push(s);
    }

    // sprites from far to near
    const jump = race.jump > 0 ? Math.abs(Math.sin(race.jump * Math.PI * 3)) * 0.35 * (race.jump / 0.9) : 0;
    const rivalsBySeg = new Map();
    const behind = [];
    const camNear = camZ + CAM_H * this.depth * 0.35; // closer than this to the camera: not drawn
    for (const r of race.rivals) {
      if (projPlayer) {
        // free cameras: every car ahead of the lens is drawn in depth order
        if (r.z < camNear) continue;
      } else {
        if (r.z < p.z - RIVAL_BEHIND) continue; // too far back to see
        if (r.z < p.z) {
          behind.push(r); // right behind us: drawn over the player, big
          continue;
        }
      }
      const ri = Math.floor(r.z / SEGMENT_LENGTH);
      if (ri >= baseI && ri < baseI + DRAW) rivalsBySeg.set(ri, (rivalsBySeg.get(ri) || []).concat(r));
    }
    if (projPlayer && mode !== 'bumper' && p.z >= camNear) {
      const pi = Math.floor(p.z / SEGMENT_LENGTH);
      if (pi >= baseI && pi < baseI + DRAW) rivalsBySeg.set(pi, (rivalsBySeg.get(pi) || []).concat(p));
    }
    const nearGoal = this.goalIndex * SEGMENT_LENGTH - p.z < 6000;
    // the ghost: last best run, drawn see-through
    let ghost = null;
    try {
      ghost = typeof race.ghostPos === 'function' ? race.ghostPos() : null;
    } catch (e) {
      ghost = null;
    }
    if (ghost && !(Number.isFinite(ghost.z) && Number.isFinite(ghost.x))) ghost = null;
    if (ghost && race.state === 'countdown') ghost = null;
    const ghostSeg = ghost ? Math.floor(ghost.z / SEGMENT_LENGTH) : -1;
    const ghostBehind = ghost && ghost.z < p.z && ghost.z >= p.z - RIVAL_BEHIND;
    this.ghostNear = ghost ? ghost.z - p.z : null;
    for (let k = drawn.length - 1; k >= 0; k--) {
      const s = drawn[k];
      const r = s.p1.r;
      const sx = s.p1.x;
      const sy = s.p1.y;
      const clip = s.clip;
      // distant things fade into the haze
      const spriteFog = s.fog > 0.02 ? 1 - s.fog * 0.7 : 1;
      c.globalAlpha = spriteFog;
      for (const d of s.deco) {
        let id = d.id;
        let frame = 0;
        let xx = d.x;
        let lift = 0;
        const def = SPRITES[id];
        if (!def) continue;
        if (d.event) {
          const ev = race.events[0];
          if (id === 'cow') {
            xx = ev && ev.fired ? race.cowX : -2.6;
            frame = ev && ev.fired && ev.t < 6 ? Math.floor(t * 4) % 2 : 0;
          } else if (id === 'whale') {
            frame = ev && ev.fired && ev.t < 5 ? (Math.floor(ev.t * 1.4) % 2 === 0 ? 1 : 0) : 0;
            lift = ev && ev.fired && ev.t < 5 ? Math.abs(Math.sin(ev.t * 1.2)) * r * this.SX * 0.25 : 0;
          } else if (id === 'snowmanBig') {
            frame = ev && ev.fired && ev.t < 6 ? Math.floor(ev.t * 2) % 2 : 0;
          }
        } else if (def.frames === 2) {
          // crowds and flag marshals wave all race long
          frame = Math.floor((t + (d.t || 0)) * 3) % 2;
        } else if (def.animal) {
          lift = jump * r * this.SX + (id === 'rabbit' ? Math.max(0, Math.sin(t * 3 + d.t)) * 0.12 * r * this.SX : 0);
        } else if (id === 'balloons') {
          lift = Math.sin(t * 2 + d.t) * 0.05 * r * this.SX;
        }
        this.sprite(id, frame, sx + r * xx * this.SX, sy, r, def.world, lift, clip);
        if (night && id === 'lamp') this.lampGlow(sx + r * xx * this.SX, sy, r, def, clip);
      }
      if (s.index === this.goalIndex && SPRITES.flagman) {
        // the marshal waves the chequered flag as the leaders come in
        this.sprite('flagman', nearGoal ? Math.floor(t * 4) % 2 : 0, sx + r * -2.15 * this.SX, sy, r, SPRITES.flagman.world, 0, clip);
      }
      for (const ob of s.obstacles) {
        if (!SPRITES[ob.id]) continue;
        const hop = (ob.hop > 0 ? Math.sin((1 - ob.hop / 0.6) * Math.PI) * 0.35 : 0) + jump * 0.6;
        this.sprite(ob.id, 0, sx + r * ob.x * this.SX, sy, r, SPRITES[ob.id].world, hop * r * this.SX, clip);
      }
      for (const it of s.items) {
        if (it.taken) continue;
        const bob = (0.28 + Math.sin(t * 4 + s.index) * 0.06) * r * this.SX;
        const pulse = 1 + Math.sin(t * 6 + s.index) * 0.07;
        this.sprite(it.id, 0, sx + r * it.x * this.SX, sy, r, SPRITES[it.id].world * pulse, bob, clip);
      }
      if (ghost && !ghostBehind && s.index === ghostSeg && ghost.z >= p.z) this.drawGhost(ghost, s, race, t);
      const rv = rivalsBySeg.get(s.index);
      if (rv) {
        // farther first inside the segment, so nearer karts overlap them
        if (rv.length > 1) rv.sort((a, b) => b.z - a.z);
        for (const ri of rv) {
          if (ri === p) {
            c.globalAlpha = 1;
            this.drawPlayerInWorld(s, race, t);
            c.globalAlpha = spriteFog;
          } else this.drawRival(ri, s, race, t);
        }
      }
      c.globalAlpha = 1;
    }

    if (!projPlayer) {
      if (night) this.drawHeadlights(race, t, camXRoad);
      this.drawPlayer(race, t, camXRoad);
    } else if (mode === 'bumper') this.drawBumperView(race, t);
    if (ghostBehind) {
      const s = segs[ghostSeg];
      if (s && s.p1 && s.p2 && s.frame !== undefined && ghostSeg >= baseI && ghostSeg < baseI + DRAW) this.drawGhost(ghost, s, race, t);
    }
    // rivals right behind the player appear larger and lower, over the player's car
    if (behind.length) {
      behind.sort((a, b) => b.z - a.z);
      for (const ri of behind) {
        const si = Math.floor(ri.z / SEGMENT_LENGTH);
        const s = segs[si];
        if (!s || !s.p1 || !s.p2 || s.frame === undefined || si < baseI || si >= baseI + DRAW) continue;
        this.drawRival(ri, s, race, t);
      }
    }
    this.drawParticles(race, t);
    if (MOD.fx && !this._fxFail) {
      try {
        MOD.fx.drawWeather(this, race, t, race.courseId, night);
        if (race.state === 'race') MOD.fx.drawSpeedBlur(this, race.speedPct, p.boost > 0, t);
      } catch (e) {
        this._fxFail = true;
      }
    } else this.drawSpeedLines(race, t);
    c.restore();
    if (MOD.fx && !this._fxFail && this.quality >= 1) safeCall(MOD.fx.drawVignette, this, night ? 1.15 : 0.85);

    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this.replayMode) return; // replays are full-screen; the page shows its own REPLAY badge
    let hudDone = false;
    if (circuit && MOD.simhud && !this._simFail) {
      try {
        MOD.simhud.drawSimHud(this, race, t);
        hudDone = true;
      } catch (e) {
        this._simFail = true;
      }
    }
    if (!hudDone) this.drawHud(race, t);
    drawPhotoFinish(this, race, t);
  }

  // ---------- circuit mode ----------
  /** The player's chosen sports car (falls back to a red coupe). */
  playerCar(race) {
    const c = race.car || race.playerCar || (race.player && race.player.car);
    return c && c.model ? c : { model: 'gt', color: 'red', number: 1 };
  }

  /** Sports car rendered once per model/view/colour/number/brake and size bucket. */
  carImage(car, view, brake, devW) {
    const gt = MOD.gt;
    if (!gt || !gt.drawSportsCar) return null;
    const box = (gt.CAR_BOX && gt.CAR_BOX[view]) || [200, 130];
    const bucket = devW < 56 ? 64 : devW < 120 ? 128 : devW < 240 ? 256 : devW < 480 ? 512 : 768;
    const key = `${car.model}|${view}|${car.color}|${car.number}|${brake ? 1 : 0}|${bucket}`;
    let img = this._carCache.get(key);
    if (img === undefined) {
      img = null;
      try {
        const k = bucket / box[0];
        const cv = document.createElement('canvas');
        cv.width = Math.ceil(box[0] * k);
        cv.height = Math.ceil(box[1] * k);
        const cx = cv.getContext('2d');
        cx.scale(k, k);
        gt.drawSportsCar(cx, car.model, view, car.color, car.number, { brake: !!brake });
        img = cv;
      } catch (e) {
        img = null;
      }
      if (this._carCache.size > 160) this._carCache.clear();
      this._carCache.set(key, img);
    }
    return img;
  }

  /**
   * Draw a sports car standing on the road at (x, y) with on-screen width dw.
   * Returns false when the art is not available (caller falls back to the kart sprite).
   */
  drawCar(car, x, y, dw, lift = 0, clip = 0, rot = 0, brake = false, view = 'rear') {
    const img = this.carImage(car, view, brake, dw * this.dpr);
    if (!img) return false;
    const dh = dw * (img.height / img.width);
    const c = this.c;
    const top = y - dh - lift;
    if (clip && top >= clip) return true;
    const cut = clip && top + dh > clip ? (top + dh - clip) / dh : 0;
    c.save();
    c.translate(x, y - lift);
    if (rot) c.rotate(rot);
    c.drawImage(img, 0, 0, img.width, img.height * (1 - cut), -dw / 2, -dh, dw, dh * (1 - cut));
    c.restore();
    if (brake && MOD.fx && !this._fxFail && this.quality >= 1) {
      for (const sd of [-1, 1]) safeCall(MOD.fx.drawBloom, this, x + sd * dw * 0.34, y - dh * 0.52 - lift, Math.max(5, dw * 0.16), 'rgba(255,40,40,1)', 0.7);
    }
    return true;
  }

  /** Player car placed in the world (far / heli / tv cameras). */
  drawPlayerInWorld(s, race, t) {
    const p = race.player;
    const f = (p.z % SEGMENT_LENGTH) / SEGMENT_LENGTH;
    const rx = s.p1.x + (s.p2.x - s.p1.x) * f;
    const ry = s.p1.y + (s.p2.y - s.p1.y) * f;
    const rr = s.p1.r + (s.p2.r - s.p1.r) * f;
    const x = rx + rr * p.x * this.SX;
    const clip = s.clip || 0;
    const circuit = isCircuit(race);
    const dw = (circuit ? CAR_WORLD : 0.8) * rr * this.SX;
    if (dw < 2) return;
    const air = airLift(p.air);
    const lift = air * dw * 0.55;
    if (MOD.fx && !this._fxFail && dw > 6) safeCall(MOD.fx.drawSoftShadow, this, x, ry - dw * 0.02, dw * 1.05, dw * 0.22, 0.55);
    const rot = -(p.steer || 0) * 0.04 * Math.min(1, race.speedPct * 1.5);
    let done = false;
    if (circuit) done = this.drawCar(this.playerCar(race), x, ry, dw, lift, clip, rot, !!race.braking);
    if (!done) {
      const id = 'rear-' + race.vehicle;
      if (SPRITES[id]) this.sprite(id, 0, x, ry, rr, 0.8, lift, clip, rot);
    }
    this.carX = x;
    this.carY = ry - dw * 0.4;
  }

  /** Bumper camera: no car on screen, just the tip of the bonnet and a little vibration. */
  drawBumperView(race, t) {
    const c = this.c;
    const { W, H } = this;
    const car = this.playerCar(race);
    let col = '#d3172b';
    const gt = MOD.gt;
    if (gt && gt.CAR_COLORS) {
      const hit = gt.CAR_COLORS.find((k) => k.id === car.color);
      if (hit) col = hit.hex;
      else if (typeof car.color === 'string' && car.color[0] === '#') col = car.color;
    }
    const shade = gt && gt.shade ? gt.shade : (h) => h;
    const top = H - Math.min(H * 0.16, 130);
    const sway = Math.sin(t * 23) * (race.state === 'race' ? 1.2 * Math.min(1, race.speedPct) : 0);
    c.save();
    c.translate(0, sway);
    // bonnet: a wide, gently curved panel
    c.beginPath();
    c.moveTo(-OVER, H + OVER);
    c.lineTo(-OVER, top + 40);
    c.quadraticCurveTo(W / 2, top - 24, W + OVER, top + 40);
    c.lineTo(W + OVER, H + OVER);
    c.closePath();
    const g = c.createLinearGradient(0, top - 20, 0, H);
    g.addColorStop(0, shade(col, 0.25));
    g.addColorStop(0.35, col);
    g.addColorStop(1, shade(col, -0.45));
    c.fillStyle = g;
    c.fill();
    // reflection of the sky and a racing stripe
    c.globalAlpha = 0.28;
    c.fillStyle = '#ffffff';
    c.beginPath();
    c.ellipse(W * 0.42, top + 26, W * 0.3, 7, -0.02, 0, Math.PI * 2);
    c.fill();
    c.globalAlpha = 0.85;
    c.fillStyle = car.color === 'white' || car.color === 'silver' || car.color === 'yellow' ? '#24262b' : '#ffffff';
    c.beginPath();
    c.moveTo(W / 2 - 14, top + 8);
    c.lineTo(W / 2 + 14, top + 8);
    c.lineTo(W / 2 + 34, H + OVER);
    c.lineTo(W / 2 - 34, H + OVER);
    c.closePath();
    c.fill();
    c.globalAlpha = 1;
    c.restore();
    this.carX = W / 2;
    this.carY = top;
  }

  /** Lateral position of the ideal line for every segment (cached on the course). */
  racingLine(course) {
    if (course._line) return course._line;
    const segs = course.segments;
    const n = segs.length;
    const raw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = 0; k < 14; k++) sum += (segs[Math.min(n - 1, i + k)].curve || 0) * (1 - k / 18);
      raw[i] = clamp((sum / 14) * 0.2, -0.6, 0.6);
    }
    const line = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      let cnt = 0;
      for (let k = -6; k <= 6; k++) {
        const j = i + k;
        if (j < 0 || j >= n) continue;
        sum += raw[j];
        cnt++;
      }
      line[i] = sum / cnt;
    }
    course._line = line;
    return line;
  }

  /** Driving-line guide painted on the tarmac: blue = full speed, yellow = lift, red = auto-brake. */
  drawRacingLine(s, course, n) {
    if (s.boost) return;
    const line = this.racingLine(course);
    const i = s.index;
    const j = Math.min(line.length - 1, i + 1);
    const v = course.brake ? course.brake[i] : 1;
    const key = v >= 0.93 ? 'go' : v >= 0.8 ? 'ease' : 'brake';
    const a = 0.5 * (1 - (s.fog || 0)) * (n < 3 ? n / 3 : 1);
    if (a <= 0.02) return;
    const hw = 0.085;
    const p1 = s.p1;
    const p2 = s.p2;
    const x1 = p1.x + line[i] * p1.w;
    const x2 = p2.x + line[j] * p2.w;
    this.poly(x1 - hw * p1.w, p1.y, x1 + hw * p1.w, p1.y, x2 + hw * p2.w, p2.y, x2 - hw * p2.w, p2.y, LINE_COLS[key] + a.toFixed(3) + ')');
    if (i % 4 === 0 && p1.w > 40) {
      // chevrons pointing down the track
      const c = this.c;
      const ym = (p1.y + p2.y) / 2;
      c.fillStyle = `rgba(255,255,255,${(a * 0.9).toFixed(3)})`;
      c.beginPath();
      c.moveTo(x1 - hw * 0.8 * p1.w, p1.y);
      c.lineTo((x1 + x2) / 2, ym);
      c.lineTo(x1 + hw * 0.8 * p1.w, p1.y);
      c.closePath();
      c.fill();
    }
  }

  /** One rival kart, interpolated inside its segment (works ahead of and behind the player). */
  drawRival(ri, s, race, t) {
    const cheer = ri.cheer > 0 || race.jump > 0;
    const wobble = ri.speed > 0 && !ri.finished ? Math.abs(Math.sin(t * 11 + ri.z * 0.013)) * 0.015 : 0;
    const air = airLift(ri.air);
    const hop = (ri.hop > 0 ? Math.sin((1 - ri.hop / 0.5) * Math.PI) * 0.4 : 0) + (cheer ? Math.abs(Math.sin(t * 8)) * 0.12 : 0) + wobble + air * 0.9;
    const f = (ri.z % SEGMENT_LENGTH) / SEGMENT_LENGTH;
    const rx = s.p1.x + (s.p2.x - s.p1.x) * f;
    const ry = s.p1.y + (s.p2.y - s.p1.y) * f;
    let rr = s.p1.r + (s.p2.r - s.p1.r) * f;
    const behindP = ri.z < race.player.z && this._mode === 'chase';
    if (this._mode !== 'chase') {
      // free cameras: a car right in front of the lens must not fill the whole screen
      const maxR = (this.W * 0.45) / (0.8 * this.SX);
      if (rr > maxR) rr = maxR;
    }
    if (behindP) {
      // a kart right behind us would fill the screen: keep it at most about our own size
      const maxR = (this.carW * 1.0) / (0.75 * this.SX);
      if (rr > maxR) rr = maxR;
    }
    const x = rx + (s.p1.r + (s.p2.r - s.p1.r) * f) * ri.x * this.SX;
    const rot = ri.bump > 0 ? Math.sin(ri.bump * 40) * 0.1 : 0;
    const clip = s.clip || 0;
    if (ri.boost > 0) {
      // short rainbow wake under the kart
      const c = this.c;
      const dw = 0.75 * rr * this.SX;
      const tw = dw * 0.7;
      const h = Math.min(dw * 0.45, (clip || this.H) - ry);
      if (h > 1) {
        c.globalAlpha = 0.65;
        for (let i = 0; i < RAINBOW.length; i++) {
          c.fillStyle = RAINBOW[i];
          c.fillRect(x - tw / 2 + (i * tw) / RAINBOW.length, ry - dw * 0.02, tw / RAINBOW.length + 1, h);
        }
        c.globalAlpha = 1;
      }
    }
    if (air > 0) this.groundShadow(x, ry, 0.75 * rr * this.SX, air, clip);
    else if (MOD.fx && !this._fxFail && (!clip || ry < clip)) {
      const sw = 0.75 * rr * this.SX;
      if (sw > 6) safeCall(MOD.fx.drawSoftShadow, this, x, ry - sw * 0.02, sw * 1.05, sw * 0.22, 0.55);
    }
    const prevA = this.c.globalAlpha;
    if (behindP && this._mode === 'chase') this.c.globalAlpha = prevA * 0.85;
    const circuit = isCircuit(race);
    let drawnCar = false;
    if (circuit && ri.car) {
      // sports car: no cartoon hop, a real lean in the bends, brake lights when slowing
      const lean = clamp((ri.laneTarget !== undefined ? ri.laneTarget - ri.x : 0) * 0.08, -0.05, 0.05) + rot * 0.5;
      drawnCar = this.drawCar(ri.car, x, ry, CAR_WORLD * rr * this.SX, air * 0.9 * rr * this.SX, clip, lean, !!ri.braking);
    }
    if (!drawnCar) this.sprite('kart-' + ri.animal + (cheer ? '-cheer' : ''), 0, x, ry, rr, 0.75, hop * rr * this.SX, clip, rot);
    this.c.globalAlpha = prevA;
    if (circuit) return; // circuits: no cartoon name tags or kart tail lights
    if (isNight(race) && (!clip || ry < clip)) {
      // tail lights so karts read at night
      const c = this.c;
      const dw = 0.75 * rr * this.SX;
      const ly = ry - dw * 0.32 - hop * rr * this.SX;
      c.save();
      c.globalCompositeOperation = 'lighter';
      c.fillStyle = 'rgba(255,70,90,0.55)';
      for (const sd of [-1, 1]) {
        c.beginPath();
        c.arc(x + sd * dw * 0.3, ly, Math.max(1.5, dw * 0.07), 0, Math.PI * 2);
        c.fill();
      }
      c.restore();
      if (MOD.fx && !this._fxFail && this.quality >= 1) {
        for (const sd of [-1, 1]) safeCall(MOD.fx.drawBloom, this, x + sd * dw * 0.3, ly, Math.max(4, dw * 0.22), 'rgba(255,70,90,1)', 0.5);
      }
    }
    // name tag over nearby karts, so the child knows who is who
    if (!behindP && Math.abs(ri.z - race.player.z) < 1600) {
      const dw = 0.75 * rr * this.SX;
      if (dw >= 24) {
        const dh = dw * 1.1;
        const lift = hop * rr * this.SX;
        this.nameTag(ri.animal, x, ry - dh - lift - dw * 0.08, dw);
      }
    }
  }

  /** Small white label ("くま 1") floating above a rival kart. */
  nameTag(animal, x, y, dw) {
    const c = this.c;
    const col = (ANIMAL_COLORS && ANIMAL_COLORS[animal]) || { kart: '#4aa8ff', number: 0 };
    const label = `${RIVAL_SHORT[animal] || animal} ${col.number || ''}`.trim();
    const size = Math.max(11, Math.min(20, dw * 0.13));
    c.save();
    c.font = `900 ${Math.round(size)}px "Hiragino Maru Gothic ProN", "M PLUS Rounded 1c", system-ui, sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const tw = c.measureText(label).width + size * 1.1;
    const th = size * 1.5;
    rrect(c, x - tw / 2, y - th / 2, tw, th, th / 2);
    c.fillStyle = 'rgba(255,255,255,0.92)';
    c.fill();
    c.lineWidth = Math.max(1.5, size * 0.14);
    c.strokeStyle = col.kart;
    c.stroke();
    c.fillStyle = '#3d2c3e';
    c.fillText(label, x, y + size * 0.05);
    // little pointer toward the kart
    c.beginPath();
    c.moveTo(x - size * 0.35, y + th / 2 - 1);
    c.lineTo(x, y + th / 2 + size * 0.4);
    c.lineTo(x + size * 0.35, y + th / 2 - 1);
    c.closePath();
    c.fillStyle = col.kart;
    c.fill();
    c.restore();
  }

  drawSun(courseId, t) {
    const c = this.c;
    const r = Math.min(this.W, this.H) * 0.07;
    const L = this.hudLayout();
    const x = this.W - r * 2.2 - this.safe.right;
    const y = Math.min(this.HZ - r * 2, L.countY + L.icon * 0.7 + r * 1.8);
    c.save();
    c.translate(x, y);
    c.rotate(t * 0.15);
    c.fillStyle = 'rgba(255,224,102,0.45)';
    for (let i = 0; i < 10; i++) {
      c.rotate(Math.PI / 5);
      c.beginPath();
      c.moveTo(r * 1.15, -r * 0.2);
      c.lineTo(r * 1.6, 0);
      c.lineTo(r * 1.15, r * 0.2);
      c.fill();
    }
    c.restore();
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fillStyle = '#ffe066';
    c.fill();
    c.fillStyle = '#5a3d2b';
    c.beginPath();
    c.arc(x - r * 0.35, y - r * 0.1, r * 0.11, 0, Math.PI * 2);
    c.arc(x + r * 0.35, y - r * 0.1, r * 0.11, 0, Math.PI * 2);
    c.fill();
    c.beginPath();
    c.arc(x, y + r * 0.12, r * 0.4, 0.2, Math.PI - 0.2);
    c.lineWidth = Math.max(1.5, r * 0.09);
    c.strokeStyle = '#5a3d2b';
    c.lineCap = 'round';
    c.stroke();
    c.fillStyle = 'rgba(255,120,120,0.45)';
    c.beginPath();
    c.ellipse(x - r * 0.6, y + r * 0.25, r * 0.16, r * 0.1, 0, 0, Math.PI * 2);
    c.ellipse(x + r * 0.6, y + r * 0.25, r * 0.16, r * 0.1, 0, 0, Math.PI * 2);
    c.fill();
  }

  drawSegment(s, pal, courseId) {
    const c = this.c;
    const { W } = this;
    const p1 = s.p1;
    const p2 = s.p2;
    const alt = Math.floor(s.index / 3) % 2;
    c.fillStyle = pal.grass[alt];
    c.fillRect(-OVER, p2.y, W + OVER * 2, p1.y - p2.y + 1);
    if (courseId === 'sea') {
      const e1 = p1.x + p1.w * 1.7;
      const e2 = p2.x + p2.w * 1.7;
      this.poly(e1, p1.y + 1, W + OVER, p1.y + 1, W + OVER, p2.y, e2, p2.y, pal.water[alt]);
      if (alt) this.poly(e1, p1.y + 1, e1 + p1.w * 0.12, p1.y + 1, e2 + p2.w * 0.12, p2.y, e2, p2.y, '#ffffff');
    }
    const rw1 = p1.w * 1.14;
    const rw2 = p2.w * 1.14;
    const rc = pal.rumble[alt];
    this.poly(p1.x - rw1, p1.y + 1, p1.x - p1.w, p1.y + 1, p2.x - p2.w, p2.y, p2.x - rw2, p2.y, rc);
    this.poly(p1.x + rw1, p1.y + 1, p1.x + p1.w, p1.y + 1, p2.x + p2.w, p2.y, p2.x + rw2, p2.y, rc);
    this.poly(p1.x - p1.w, p1.y + 1, p1.x + p1.w, p1.y + 1, p2.x + p2.w, p2.y, p2.x - p2.w, p2.y, pal.road[alt]);
    this.drawSpecials(s);
    if (s.boost || s.ramp || s.index === START_LINE || s.index === this.goalIndex) {
      // lanes are not painted over pads, ramps and the chequered lines
    } else if (alt) {
      const lw1 = p1.w * 0.035;
      const lw2 = p2.w * 0.035;
      for (const f of [-0.33, 0.33]) {
        const a1 = p1.x + f * p1.w;
        const a2 = p2.x + f * p2.w;
        this.poly(a1 - lw1, p1.y + 1, a1 + lw1, p1.y + 1, a2 + lw2, p2.y, a2 - lw2, p2.y, pal.lane);
      }
    }
  }

  /** Boost pads, chequered start/goal lines and jump ramps, painted over any road surface. */
  drawSpecials(s) {
    const c = this.c;
    const p1 = s.p1;
    const p2 = s.p2;
    if (s.boost) {
      const b = s.boost;
      const col = BOOST_COLS[b.part % 3];
      const l1 = p1.x + (b.x - b.w / 2) * p1.w;
      const r1 = p1.x + (b.x + b.w / 2) * p1.w;
      const l2 = p2.x + (b.x - b.w / 2) * p2.w;
      const r2 = p2.x + (b.x + b.w / 2) * p2.w;
      this.poly(l1, p1.y + 1, r1, p1.y + 1, r2, p2.y, l2, p2.y, col);
      // chevron arrow
      const m1 = p1.x + b.x * p1.w;
      const m2 = p2.x + b.x * p2.w;
      const aw1 = Math.min(b.w, 0.7) * 0.35 * p1.w;
      const ym = (p1.y + p2.y) / 2;
      c.fillStyle = 'rgba(255,255,255,0.9)';
      c.beginPath();
      c.moveTo(m1 - aw1, p1.y);
      c.lineTo((m1 + m2) / 2, ym);
      c.lineTo(m1 + aw1, p1.y);
      c.lineTo(m1 + aw1 * 0.5, p1.y);
      c.lineTo(m2, p2.y + (p1.y - p2.y) * 0.1);
      c.lineTo(m1 - aw1 * 0.5, p1.y);
      c.closePath();
      c.fill();
    } else if (s.index === START_LINE || s.index === this.goalIndex || (this._lapLines && this._lapLines.has(s.index))) {
      this.checker(p1, p2);
    }
    if (s.ramp) this.drawRamp(s);
  }

  /** Haze colour for distant road/sprites. */
  fogColor(pal, night) {
    if (MOD.road && MOD.road.roadFogColor) {
      const v = safeCall(MOD.road.roadFogColor, pal, night);
      if (v) return v;
    }
    return night ? '#1f2a5c' : pal.sky[2];
  }

  /** Moon and twinkling stars for night courses. */
  drawNightSky(t) {
    const c = this.c;
    const W = this.W;
    for (const st of this.stars || []) {
      const a = 0.45 + 0.45 * Math.sin(t * 2 + st.ph);
      c.fillStyle = `rgba(255,255,240,${a.toFixed(2)})`;
      c.beginPath();
      c.arc(st.x * W, st.y * this.HZ, st.r, 0, Math.PI * 2);
      c.fill();
    }
    const r = Math.min(this.W, this.H) * 0.06;
    const L = this.hudLayout();
    const x = this.W - r * 2.4 - this.safe.right;
    const y = Math.min(this.HZ - r * 2, L.countY + L.icon * 0.7 + r * 1.8);
    const g = c.createRadialGradient(x, y, r * 0.8, x, y, r * 2.6);
    g.addColorStop(0, 'rgba(255,246,200,0.35)');
    g.addColorStop(1, 'rgba(255,246,200,0)');
    c.fillStyle = g;
    c.beginPath();
    c.arc(x, y, r * 2.6, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#fff3c4';
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
    // sleepy smiling moon face
    c.strokeStyle = '#8a6a3c';
    c.lineWidth = Math.max(1.5, r * 0.08);
    c.lineCap = 'round';
    for (const sd of [-1, 1]) {
      c.beginPath();
      c.arc(x + sd * r * 0.35, y - r * 0.08, r * 0.13, 0.15 * Math.PI, 0.85 * Math.PI);
      c.stroke();
    }
    c.beginPath();
    c.arc(x, y + r * 0.15, r * 0.3, 0.2, Math.PI - 0.2);
    c.stroke();
  }

  /** Warm light around a street lamp head plus a pool of light on the ground. */
  lampGlow(x, y, r, def, clip) {
    const dw = def.world * r * this.SX;
    if (dw < 3) return;
    const dh = dw * (def.box[1] / def.box[0]);
    const hy = y - dh * 0.92;
    if (clip && hy > clip) return;
    const c = this.c;
    c.save();
    c.globalCompositeOperation = 'lighter';
    const rad = Math.max(6, dw * 0.9);
    if (MOD.fx && !this._fxFail) {
      safeCall(MOD.fx.drawBloom, this, x, hy, rad * (this.quality >= 1 ? 1.25 : 1), 'rgba(255,230,150,1)', 0.6);
    } else {
      const g = c.createRadialGradient(x, hy, 0, x, hy, rad);
      g.addColorStop(0, 'rgba(255,230,150,0.55)');
      g.addColorStop(1, 'rgba(255,230,150,0)');
      c.fillStyle = g;
      c.beginPath();
      c.arc(x, hy, rad, 0, Math.PI * 2);
      c.fill();
    }
    if (!clip || y < clip) {
      c.fillStyle = 'rgba(255,225,140,0.12)';
      c.beginPath();
      c.ellipse(x, y, dw * 1.6, dw * 0.35, 0, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }

  /** Two soft headlight beams from the player's car toward the road ahead. */
  drawHeadlights(race, t, camXRoad) {
    const c = this.c;
    const p = race.player;
    const x = this.W / 2 + (p.x - camXRoad) * this.SX;
    const y = this.HZ + this.SY - this.carW * 0.25;
    const top = this.HZ + (this.SY * 0.18);
    const spread = this.carW * 1.4;
    c.save();
    c.globalCompositeOperation = 'lighter';
    const g = c.createLinearGradient(0, y, 0, top);
    g.addColorStop(0, 'rgba(255,240,180,0.32)');
    g.addColorStop(1, 'rgba(255,240,180,0)');
    c.fillStyle = g;
    const tip = x + (this.W / 2 - x) * 0.6;
    c.beginPath();
    c.moveTo(x - this.carW * 0.32, y);
    c.lineTo(tip - spread, top);
    c.lineTo(tip + spread, top);
    c.lineTo(x + this.carW * 0.32, y);
    c.closePath();
    c.fill();
    c.restore();
  }

  /** Dark ellipse left on the road while a car is in the air (smaller the higher it is). */
  groundShadow(x, y, w, air, clip) {
    if (clip && y > clip) return;
    const c = this.c;
    const k = 1 - air * 0.35;
    c.save();
    c.fillStyle = `rgba(30,20,40,${(0.32 * k).toFixed(2)})`;
    c.beginPath();
    c.ellipse(x, y - 2, w * 0.42 * k, w * 0.09 * k, 0, 0, Math.PI * 2);
    c.fill();
    c.restore();
  }

  /** Yellow/black jump ramp painted across the road, with a white "up" arrow. */
  drawRamp(s) {
    const c = this.c;
    const { p1, p2 } = s;
    const b = s.ramp;
    const w = b.w || 2.4;
    const bx = b.x || 0;
    const l1 = p1.x + (bx - w / 2) * p1.w;
    const r1 = p1.x + (bx + w / 2) * p1.w;
    const l2 = p2.x + (bx - w / 2) * p2.w;
    const r2 = p2.x + (bx + w / 2) * p2.w;
    // lip: the far edge stands up a little, like a real kicker
    const lip = Math.max(2, (p1.y - p2.y) * 0.9);
    this.poly(l1, p1.y + 1, r1, p1.y + 1, r2, p2.y - lip, l2, p2.y - lip, '#ffd23f');
    const n = 8;
    for (let k = 0; k < n; k += 2) {
      const f0 = k / n;
      const f1 = (k + 1) / n;
      const a1 = l1 + (r1 - l1) * f0;
      const b1 = l1 + (r1 - l1) * f1;
      const a2 = l2 + (r2 - l2) * (f0 + 0.06);
      const b2 = l2 + (r2 - l2) * (f1 + 0.06);
      this.poly(a1, p1.y + 1, b1, p1.y + 1, Math.min(b2, r2), p2.y - lip, Math.min(a2, r2), p2.y - lip, '#3d2c3e');
    }
    this.poly(l2, p2.y - lip, r2, p2.y - lip, r2, p2.y, l2, p2.y, '#e0a800');
    // arrow
    const m1 = (l1 + r1) / 2;
    const m2 = (l2 + r2) / 2;
    const aw = (r1 - l1) * 0.08;
    if (aw > 2) {
      c.fillStyle = '#ffffff';
      c.beginPath();
      c.moveTo(m1 - aw, p1.y - 1);
      c.lineTo(m2, p2.y - lip + 1);
      c.lineTo(m1 + aw, p1.y - 1);
      c.closePath();
      c.fill();
    }
  }

  /** The see-through "ghost" of the best run, with a soft white haze and a label when close. */
  drawGhost(g, s, race, t) {
    const c = this.c;
    const f = (g.z % SEGMENT_LENGTH) / SEGMENT_LENGTH;
    const gx = s.p1.x + (s.p2.x - s.p1.x) * f;
    const gy = s.p1.y + (s.p2.y - s.p1.y) * f;
    const gr = s.p1.r + (s.p2.r - s.p1.r) * f;
    const x = gx + gr * g.x * this.SX;
    const clip = g.z >= race.player.z ? s.clip || 0 : 0;
    const dw = 0.78 * gr * this.SX;
    if (dw < 3) return;
    const bob = Math.sin(t * 3) * dw * 0.04 + airLift(g.air) * dw * 0.55;
    const id = 'rear-' + race.vehicle;
    c.save();
    // haze
    const hg = c.createRadialGradient(x, gy - dw * 0.45, 0, x, gy - dw * 0.45, dw * 0.85);
    hg.addColorStop(0, 'rgba(255,255,255,0.35)');
    hg.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = hg;
    c.beginPath();
    c.arc(x, gy - dw * 0.45, dw * 0.85, 0, Math.PI * 2);
    c.fill();
    c.globalAlpha = 0.45;
    this.sprite(SPRITES[id] ? id : 'rear-car', 0, x, gy, gr, 0.78, Math.max(0, bob), clip);
    c.restore();
    if (Math.abs(g.z - race.player.z) < 1600 && dw >= 24) this.ghostTag(x, gy - dw * 1.05 - Math.max(0, bob), dw);
  }

  ghostTag(x, y, dw) {
    const c = this.c;
    const size = Math.max(11, Math.min(20, dw * 0.13));
    c.save();
    c.font = `900 ${Math.round(size)}px "Hiragino Maru Gothic ProN", "M PLUS Rounded 1c", system-ui, sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const label = 'おばけ';
    const tw = c.measureText(label).width + size * 1.1;
    const th = size * 1.5;
    rrect(c, x - tw / 2, y - th / 2, tw, th, th / 2);
    c.fillStyle = 'rgba(255,255,255,0.75)';
    c.fill();
    c.setLineDash([size * 0.3, size * 0.25]);
    c.lineWidth = Math.max(1.5, size * 0.12);
    c.strokeStyle = '#9b8fb0';
    c.stroke();
    c.setLineDash([]);
    c.fillStyle = '#6b5f80';
    c.fillText(label, x, y + size * 0.05);
    c.restore();
  }

  checker(p1, p2) {
    const n = 10;
    for (let row = 0; row < 2; row++) {
      const ya = p1.y + (p2.y - p1.y) * (row / 2);
      const yb = p1.y + (p2.y - p1.y) * ((row + 1) / 2);
      const xa = p1.x + (p2.x - p1.x) * (row / 2);
      const xb = p1.x + (p2.x - p1.x) * ((row + 1) / 2);
      const wa = p1.w + (p2.w - p1.w) * (row / 2);
      const wb = p1.w + (p2.w - p1.w) * ((row + 1) / 2);
      for (let k = 0; k < n; k++) {
        const col = (k + row) % 2 ? '#ffffff' : '#3d2c3e';
        const f0 = -1 + (2 * k) / n;
        const f1 = -1 + (2 * (k + 1)) / n;
        this.poly(xa + f0 * wa, ya + 1, xa + f1 * wa, ya + 1, xb + f1 * wb, yb, xb + f0 * wb, yb, col);
      }
    }
  }

  drawPlayer(race, t, camXRoad) {
    const p = race.player;
    const c = this.c;
    const x = this.W / 2 + (p.x - camXRoad) * this.SX;
    const y = this.HZ + this.SY;
    const w = this.carW;
    let lift = 0;
    let rot = 0;
    if (p.bump > 0) {
      const k = p.bump / 0.6;
      lift = Math.abs(Math.sin(k * Math.PI * 2)) * w * 0.18 * k;
      rot = Math.sin(k * Math.PI * 4) * 0.12 * k;
    } else if (race.state !== 'countdown') {
      // Travel distance, not wall clock, drives the road texture under the wheels.
      const pace = Math.min(1, race.speedPct);
      const ripple = p.offroad ? Math.sin(p.z * .009) * Math.cos(p.z * .015) * .024 :
        p.curb ? Math.sin(p.z * .014) * .019 : Math.sin(p.z * .003) * .006;
      lift = Math.abs(ripple) * w * pace;
      rot += Math.sign(p.x) * ripple * pace;
    }
    const steer = typeof p.steer === 'number' ? p.steer : this.steer || 0;
    rot -= steer * Math.min(1, race.speedPct * 1.5) * (p.drift ? 0.10 : 0.052);
    if (race.state === 'goal') lift = Math.abs(Math.sin(race.stateTime * 5)) * w * 0.12;
    const air = airLift(p.air);
    if (air > 0) {
      lift += air * w * 0.55;
      rot += Math.sin(air * Math.PI) * 0.04;
      this.groundShadow(x, y, w, air, 0);
    }
    // boost rainbow trail
    if (p.boost > 0) {
      const tw = w * 0.85;
      for (let i = 0; i < RAINBOW.length; i++) {
        c.fillStyle = RAINBOW[i];
        c.globalAlpha = 0.75;
        const bx = x - tw / 2 + (i * tw) / RAINBOW.length;
        c.fillRect(bx, y - w * 0.05, tw / RAINBOW.length + 1, this.H - y + w * 0.05 + OVER);
      }
      c.globalAlpha = 1;
    }
    const fx = MOD.fx && !this._fxFail ? MOD.fx : null;
    if (fx && air <= 0) safeCall(fx.drawSoftShadow, this, x, y - w * 0.03, w * 1.05, w * 0.24, 0.6);
    const frame = race.vehicle === 'dino' ? Math.floor(t * 6) % 4 : 0;
    const id = 'rear-' + race.vehicle + (frame ? '-' + frame : '');
    const circuitCar = isCircuit(race) && this.drawCar(this.playerCar(race), x, y, w * 1.08, lift, 0, rot * 0.6, !!race.braking);
    if (!circuitCar) this.sprite(id, 0, x, y, 1, 0, lift, 0, rot, w);
    if (fx && race.vehicle !== 'dino' && race.state !== 'countdown' || fx && p.boost > 0) {
      // exhaust haze (blue flame while boosting) from the pipes under the bumper
      for (const sd of [-1, 1]) safeCall(fx.drawExhaust, this, x + sd * w * 0.24, y - w * 0.1 - lift, w / 100, p.boost > 0, t);
    }
    if (fx && this.quality >= 1 && (isNight(race) || p.boost > 0)) {
      // glowing tail lights
      for (const sd of [-1, 1]) {
        safeCall(fx.drawBloom, this, x + sd * w * 0.31, y - w * 0.42 - lift, w * 0.2, 'rgba(255,70,90,1)', isNight(race) ? 0.65 : 0.35);
      }
    }
    this.carX = x;
    this.carY = y - w * 0.5;
    if (p.boost > 0) this.bubble(x, y - w * 1.15 - lift, 'びゅーん!', t);
    // dust when off road
    if (p.offroad && race.state === 'race' && Math.random() < 0.4) {
      const dust = race.courseId === 'snow' ? '#ffffff' : race.courseId === 'sea' ? '#ffe9b0' : '#c9f0a8';
      this.addParticle(x + (Math.random() - 0.5) * w * 0.8, y - 4, (Math.random() - 0.5) * 40, -40 - Math.random() * 40, dust, 6 + Math.random() * 5, 0.6, 'dot');
    }
    // tyre smoke when drifting through a bend
    if (p.drift && race.state === 'race') {
      for (const side of [-1, 1]) {
        if (Math.random() < 0.7) {
          this.addParticle(
            x + side * w * 0.34 + (Math.random() - 0.5) * 8, y - 2,
            side * (10 + Math.random() * 25) - steer * 30, -15 - Math.random() * 25,
            'rgba(255,255,255,0.85)', 7 + Math.random() * 8, 0.45 + Math.random() * 0.25, 'dot', -30,
          );
        }
      }
    }
  }

  /** Thin anime-style speed lines rushing in from the edges while boosting. */
  drawSpeedLines(race, t) {
    const p = race.player;
    if (!(p.boost > 0) || race.state !== 'race') return;
    const c = this.c;
    const { W, H } = this;
    c.save();
    c.strokeStyle = 'rgba(255,255,255,0.6)';
    c.lineCap = 'round';
    for (let i = 0; i < 8; i++) {
      const side = i % 2 ? 1 : -1;
      const y = H * (0.06 + (((i * 0.137) + t * 0.9) % 1) * 0.86);
      const len = W * (0.1 + Math.random() * 0.14);
      const x0 = side < 0 ? 0 : W;
      const ang = Math.atan2(this.HZ - y, W / 2 - x0);
      c.lineWidth = 1.5 + Math.random() * 2;
      c.beginPath();
      c.moveTo(x0, y);
      c.lineTo(x0 + Math.cos(ang) * len, y + Math.sin(ang) * len);
      c.stroke();
    }
    c.restore();
  }

  bubble(x, y, text, t) {
    const c = this.c;
    const size = Math.max(22, Math.min(this.W, this.H) * 0.08);
    c.save();
    c.translate(x, y);
    c.rotate(Math.sin(t * 6) * 0.05);
    c.font = `900 ${size}px "Hiragino Maru Gothic ProN", "M PLUS Rounded 1c", "Kosugi Maru", system-ui, sans-serif`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.lineJoin = 'round';
    c.lineWidth = size * 0.3;
    c.strokeStyle = '#ffffff';
    c.strokeText(text, 0, 0);
    c.lineWidth = size * 0.12;
    c.strokeStyle = '#ff5a8a';
    c.strokeText(text, 0, 0);
    c.fillStyle = '#ffd23f';
    c.fillText(text, 0, 0);
    c.restore();
  }

  // ---------- particles ----------
  addParticle(x, y, vx, vy, color, size, life, kind = 'dot', g = 120) {
    if (this.particles.length > 320) return;
    this.particles.push({ x, y, vx, vy, color, size, life, max: life, kind, g, rot: Math.random() * 6 });
  }

  burst(x, y, n, colors, speed = 220, kind = 'star') {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = speed * (0.4 + Math.random() * 0.6);
      this.addParticle(x, y, Math.cos(a) * s, Math.sin(a) * s - 60, colors[i % colors.length], 5 + Math.random() * 6, 0.7 + Math.random() * 0.4, kind);
    }
  }

  flyTo(id, fromX, fromY, slot) {
    this.flyers.push({ id, x0: fromX, y0: fromY, slot, t: 0 });
  }

  confetti(n = 80) {
    const cols = ['#ff5a6e', '#ffd23f', '#5cc75c', '#4aa8ff', '#a77bff', '#ff9f1c'];
    for (let i = 0; i < n; i++) {
      this.addParticle(Math.random() * this.W, -20 - Math.random() * this.H * 0.4, (Math.random() - 0.5) * 60, 60 + Math.random() * 80, cols[i % cols.length], 7 + Math.random() * 6, 4 + Math.random() * 2, 'paper', 30);
    }
  }

  firework() {
    const cols = [['#ff5a6e', '#ffd23f'], ['#4aa8ff', '#ffffff'], ['#a77bff', '#ff9fd1'], ['#5cc75c', '#ffd23f']][Math.floor(Math.random() * 4)];
    const x = this.W * (0.15 + Math.random() * 0.7);
    const y = this.H * (0.12 + Math.random() * 0.25);
    for (let i = 0; i < 26; i++) {
      const a = (i / 26) * Math.PI * 2;
      const s = 120 + Math.random() * 30;
      this.addParticle(x, y, Math.cos(a) * s, Math.sin(a) * s, cols[i % 2], 5, 1.4, 'star', 50);
    }
  }

  drawParticles(race, t) {
    const c = this.c;
    const dt = this.dt || 1 / 60;
    // snow flakes
    if (this.flakes.length && !(MOD.fx && !this._fxFail)) {
      c.fillStyle = 'rgba(255,255,255,0.9)';
      for (const f of this.flakes) {
        f.y += f.s * dt;
        f.x += Math.sin(t + f.r * 3) * 12 * dt;
        if (f.y > this.H) {
          f.y = -5;
          f.x = Math.random() * this.W;
        }
        c.beginPath();
        c.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        c.fill();
      }
    }
    const ps = this.particles;
    for (let i = ps.length - 1; i >= 0; i--) {
      const q = ps[i];
      q.life -= dt;
      if (q.life <= 0 || q.y > this.H + 40) {
        ps.splice(i, 1);
        continue;
      }
      q.vy += q.g * dt;
      q.x += q.vx * dt;
      q.y += q.vy * dt;
      q.rot += dt * 4;
      c.globalAlpha = Math.min(1, (q.life / q.max) * 2);
      c.fillStyle = q.color;
      if (q.kind === 'paper') {
        c.save();
        c.translate(q.x + Math.sin(q.rot) * 8, q.y);
        c.rotate(q.rot);
        c.fillRect(-q.size / 2, -q.size / 4, q.size, q.size / 2);
        c.restore();
      } else if (q.kind === 'star') {
        this.starPath(q.x, q.y, q.size, q.rot);
        c.fill();
      } else {
        c.beginPath();
        c.arc(q.x, q.y, q.size, 0, Math.PI * 2);
        c.fill();
      }
    }
    c.globalAlpha = 1;
  }

  starPath(x, y, r, rot) {
    const c = this.c;
    c.beginPath();
    for (let i = 0; i < 10; i++) {
      const rr = i % 2 ? r * 0.45 : r;
      const a = rot + (i * Math.PI) / 5;
      c.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
    }
    c.closePath();
  }

  // ---------- HUD ----------
  hudLayout() {
    const top = this.safe.top + 10;
    const left = this.safe.left + 14;
    const right = this.W - this.safe.right - 96;
    const icon = Math.max(30, Math.min(48, Math.min(this.W, this.H) * 0.1));
    return { top, left, right, icon, barY: top + 18, countY: top + 44 + icon / 2 };
  }

  slotPos(slot) {
    const L = this.hudLayout();
    return { x: L.left + L.icon / 2 + slot * (L.icon * 2.6), y: L.countY };
  }

  drawHud(race, t) {
    const c = this.c;
    const L = this.hudLayout();
    // progress track
    const x0 = L.left + 8;
    const x1 = Math.max(x0 + 100, L.right - 30);
    const y = L.barY;
    rrect(c, x0 - 6, y - 12, x1 - x0 + 12, 24, 12);
    c.fillStyle = 'rgba(255,255,255,0.9)';
    c.fill();
    c.lineWidth = 3;
    c.strokeStyle = '#3d2c3e';
    c.stroke();
    const pr = race.progress;
    if (pr > 0.01) {
      const g = c.createLinearGradient(x0, 0, x1, 0);
      ['#ff5a6e', '#ff9f1c', '#ffd23f', '#5cc75c', '#4aa8ff', '#a77bff'].forEach((col, i) => g.addColorStop(i / 5, col));
      rrect(c, x0, y - 6, (x1 - x0) * pr, 12, 6);
      c.fillStyle = g;
      c.fill();
    }
    const hv = this;
    // everyone else on the track, as little dots
    drawPositionBar(hv, race, t, x0, x1, y);
    // flag at the end
    this.flag(x1 + 12, y + 4, 26, t);
    // the player's vehicle on the track
    const iw = 46;
    this.sprite('front-' + race.vehicle, 0, x0 + (x1 - x0) * pr, y + iw * 0.45, 1, 0, Math.abs(Math.sin(t * 6)) * 3, 0, 0, iw);

    // counters: star + fruit icons with numbers
    const fruitsDef = race.course.def.fruits;
    const items = [['star', race.stars]];
    for (const f of fruitsDef) items.push([f, race.fruits[f] || 0]);
    items.forEach(([id, n], slot) => {
      const pos = this.slotPos(slot);
      const flash = this.hudPulse && this.hudPulse[id] > 0 ? 1 + this.hudPulse[id] * 0.5 : 1;
      rrect(c, pos.x - L.icon * 0.65, pos.y - L.icon * 0.62, L.icon * 2.3, L.icon * 1.24, L.icon * 0.62);
      c.fillStyle = 'rgba(255,255,255,0.92)';
      c.fill();
      this.sprite(id, 0, pos.x, pos.y + L.icon * 0.5 * flash, 1, 0, 0, 0, 0, L.icon * flash);
      c.font = `900 ${Math.round(L.icon * 0.72)}px "Hiragino Maru Gothic ProN", system-ui, sans-serif`;
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.lineJoin = 'round';
      c.lineWidth = 5;
      c.strokeStyle = '#ffffff';
      c.strokeText(String(n), pos.x + L.icon * 0.6, pos.y + 2);
      c.fillStyle = '#3d2c3e';
      c.fillText(String(n), pos.x + L.icon * 0.6, pos.y + 2);
    });
    if (this.hudPulse) for (const k in this.hudPulse) this.hudPulse[k] = Math.max(0, this.hudPulse[k] - (this.dt || 0.016) * 3);

    // current position: big badge in the middle
    drawRankBadge(hv, race, t);

    // flying collected items
    const dt = this.dt || 1 / 60;
    for (let i = this.flyers.length - 1; i >= 0; i--) {
      const f = this.flyers[i];
      f.t += dt / 0.6;
      if (f.t >= 1) {
        this.flyers.splice(i, 1);
        this.hudPulse = this.hudPulse || {};
        this.hudPulse[f.id] = 1;
        continue;
      }
      const to = this.slotPos(f.slot);
      const e = 1 - Math.pow(1 - f.t, 3);
      const fx = f.x0 + (to.x - f.x0) * e;
      const fy = f.y0 + (to.y - f.y0) * e - Math.sin(f.t * Math.PI) * 60;
      const size = L.icon * (1.6 - 0.6 * e);
      this.sprite(f.id, 0, fx, fy + size / 2, 1, 0, 0, 0, 0, size);
    }

    // start lights
    if (race.state === 'countdown') drawStartLights(hv, race.stateTime, t);
    else if (race.state === 'race' && race.stateTime < 0.8) drawStartLights(hv, 3 + race.stateTime, t);

    // steering hint hands for the first seconds
    if (race.state === 'countdown' || (race.state === 'race' && race.stateTime < 5)) {
      const a = race.state === 'countdown' ? 0.85 : 0.85 * (1 - race.stateTime / 5);
      const wob = Math.sin(t * 5) * 8;
      c.globalAlpha = a;
      // Point at the actual bottom controls instead of obscuring the road.
      this.arrow(this.safe.left + 56 + wob * -1, this.H - this.safe.bottom - 135, -1);
      this.arrow(this.W - this.safe.right - 56 + wob, this.H - this.safe.bottom - 135, 1);
      c.globalAlpha = 1;
    }

    // course map, speedometer and pop-up words on top of everything
    try {
      drawMinimap(hv, race, t);
    } catch (e) {
      /* the map is optional */
    }
    drawSpeedo(hv, race, t);
    drawFlash(hv, t);
  }

  arrow(x, y, dir) {
    const c = this.c;
    const s = Math.min(46, this.W * 0.11);
    c.save();
    c.translate(x, y);
    c.scale(dir, 1);
    c.beginPath();
    c.arc(0, 0, s, 0, Math.PI * 2);
    c.fillStyle = 'rgba(255,255,255,0.8)';
    c.fill();
    c.lineWidth = 4;
    c.strokeStyle = '#ff5a8a';
    c.stroke();
    c.beginPath();
    c.moveTo(s * 0.5, 0);
    c.lineTo(-s * 0.1, -s * 0.5);
    c.lineTo(-s * 0.1, -s * 0.2);
    c.lineTo(-s * 0.55, -s * 0.2);
    c.lineTo(-s * 0.55, s * 0.2);
    c.lineTo(-s * 0.1, s * 0.2);
    c.lineTo(-s * 0.1, s * 0.5);
    c.closePath();
    c.fillStyle = '#ff5a8a';
    c.fill();
    c.restore();
  }

  flag(x, y, s, t) {
    const c = this.c;
    c.strokeStyle = '#3d2c3e';
    c.lineWidth = 3;
    c.beginPath();
    c.moveTo(x - s * 0.5, y + s * 0.6);
    c.lineTo(x - s * 0.5, y - s);
    c.stroke();
    const wave = Math.sin(t * 4) * 2;
    const cell = s / 4;
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 3; j++) {
        c.fillStyle = (i + j) % 2 ? '#ffffff' : '#3d2c3e';
        c.fillRect(x - s * 0.5 + i * cell, y - s + j * cell + (i % 2 ? wave : 0), cell + 0.5, cell + 0.5);
      }
    }
    c.strokeRect(x - s * 0.5, y - s, s, cell * 3);
  }
}
