const FOOT = 5;
const CELLS = FOOT * FOOT;
const CENTER = 2;
const TILE = 42;
const T2 = TILE / 2;
const T4 = TILE / 4;
const CUBE_H = 26;
const MAX_DEPTH = 7;
const FADE_START = 3;
const FADE_SPAN = 3;
const FALL_MS = 520;
const STEP_MS = 230;
const FAIL_FLASH_MS = 900;
const SINK_MS = 650;
const LOCK_MS = 720;
const DEFAULT_CYCLE = 60000;
const MIN_CYCLE = 20000;
const MAX_CYCLE = 150000;
const HALF_PI = Math.PI / 2;
const VD = (2 * T4) / CUBE_H;

type Shade = { top: string; left: string; right: string };
type Cell = [number, number];
type Pt = [number, number, number];

const GRAY: Shade = { top: "#cfd6df", left: "#9aa6b4", right: "#6b7686" };
const FAIL: Shade = { top: "#fda4a4", left: "#ef4444", right: "#b01e1e" };

const CORNERS: Pt[] = [
  [0, 0, 0],
  [0, 0, 1],
  [0, 1, 0],
  [0, 1, 1],
  [1, 0, 0],
  [1, 0, 1],
  [1, 1, 0],
  [1, 1, 1],
];

const FACES: { idx: number[]; role: number }[] = [
  { idx: [4, 5, 7, 6], role: 2 },
  { idx: [0, 1, 3, 2], role: 1 },
  { idx: [2, 3, 7, 6], role: 1 },
  { idx: [0, 4, 5, 1], role: 2 },
  { idx: [1, 5, 7, 3], role: 0 },
  { idx: [0, 2, 6, 4], role: 3 },
];

type Block = {
  gx: number;
  gy: number;
  gz: number;
  born: number;
  active: boolean;
  failUntil: number;
  path: Cell[];
};

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function ckey(x: number, y: number): string {
  return x + "," + y;
}

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function easeOut(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

type FloorPlan = { order: Cell[]; paths: Map<string, Cell[]> };

function planFloor(): FloorPlan {
  const parent = new Map<string, Cell | null>();
  const depth = new Map<string, number>();
  parent.set(ckey(CENTER, CENTER), null);
  depth.set(ckey(CENTER, CENTER), 0);
  const q: Cell[] = [[CENTER, CENTER]];
  while (q.length) {
    const [cx, cy] = q.shift() as Cell;
    const dirs = shuffle<Cell>([
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]);
    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || nx >= FOOT || ny < 0 || ny >= FOOT) continue;
      const k = ckey(nx, ny);
      if (depth.has(k)) continue;
      depth.set(k, (depth.get(ckey(cx, cy)) as number) + 1);
      parent.set(k, [cx, cy]);
      q.push([nx, ny]);
    }
  }
  const paths = new Map<string, Cell[]>();
  const cells: Cell[] = [];
  for (let y = 0; y < FOOT; y++) {
    for (let x = 0; x < FOOT; x++) {
      cells.push([x, y]);
      const path: Cell[] = [];
      let cur: Cell | null = [x, y];
      while (cur) {
        path.push(cur);
        cur = parent.get(ckey(cur[0], cur[1])) || null;
      }
      path.reverse();
      paths.set(ckey(x, y), path);
    }
  }
  const rank = new Map<string, number>();
  for (const [x, y] of cells) rank.set(ckey(x, y), Math.random());
  cells.sort((a, b) => {
    const da = depth.get(ckey(a[0], a[1])) as number;
    const db = depth.get(ckey(b[0], b[1])) as number;
    if (db !== da) return db - da;
    return (rank.get(ckey(a[0], a[1])) as number) - (rank.get(ckey(b[0], b[1])) as number);
  });
  return { order: cells, paths };
}

class Tower {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private dpr = 1;
  private width = 0;
  private height = 0;
  private raf = 0;
  private enabled = true;
  private blocks: Block[] = [];
  private floor = 0;
  private plan: FloorPlan = planFloor();
  private slotIndex = 0;
  private cycleMs = DEFAULT_CYCLE;
  private lastPingAt = 0;
  private sinkFrom = 0;
  private sinkStart = 0;
  private active: Shade = { top: "#8af3ff", left: "#00e5ff", right: "#0094ad" };
  private activeDark = "#036";
  private grayDark = "#3a424c";
  private lock: Shade = { top: "#ffc58a", left: "#f27d26", right: "#b9560f" };
  private lockDark = "#7a3608";
  private lockFloor = -1;
  private lockStart = 0;
  private bg = "#050608";
  private netOn = false;
  private nodeActive = false;
  private syncPending = false;
  private netGenesis = 0;
  private netTick = 60;
  private netOffsetMs = 0;
  onHeight: ((h: number) => void) | null = null;

  mount(canvas: HTMLCanvasElement) {
    if (this.canvas === canvas) return;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    const cyan = cssVar("--cyan", "#00e5ff");
    this.active = { top: shade(cyan, 0.5), left: cyan, right: shade(cyan, -0.42) };
    this.activeDark = shade(cyan, -0.62);
    this.grayDark = shade(GRAY.right, -0.35);
    const orange = cssVar("--orange", "#f27d26");
    this.lock = { top: shade(orange, 0.5), left: orange, right: shade(orange, -0.42) };
    this.lockDark = shade(orange, -0.64);
    this.bg = cssVar("--bg", "#050608");
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(canvas);
    this.resize();
    if (!this.netOn && this.blocks.length === 0) this.seedBase();
    if (this.enabled) this.loop();
  }

  setEnabled(on: boolean) {
    this.enabled = on;
    if (on) {
      if (!this.raf) this.loop();
    } else {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.drawStatic();
    }
  }

  onPing(ok: boolean) {
    const now = performance.now();
    if (!ok) {
      let flashed = false;
      for (const b of this.blocks) {
        if (b.active) {
          b.failUntil = now + FAIL_FLASH_MS;
          flashed = true;
        }
      }
      if (!flashed && this.nodeActive) {
        const miss = this.makeBlock(CENTER, CENTER, this.floor, now, true);
        miss.failUntil = now + FAIL_FLASH_MS;
        this.blocks.push(miss);
      }
      return;
    }
    if (this.netOn) return;
    this.advanceFloor(now);
    if (this.lastPingAt > 0) {
      const d = now - this.lastPingAt;
      this.cycleMs = Math.max(MIN_CYCLE, Math.min(MAX_CYCLE, d));
    }
    this.lastPingAt = now;
  }

  setNetwork(genesisSec: number, tickSec: number, serverSec: number) {
    const tick = Math.max(1, Math.floor(tickSec));
    this.netOffsetMs = serverSec * 1000 - Date.now();
    this.netTick = tick;
    this.cycleMs = tick * 1000;
    const fresh = !this.netOn || this.netGenesis !== genesisSec;
    this.netGenesis = genesisSec;
    this.netOn = true;
    if (fresh || this.syncPending) {
      this.syncToHeight(this.netHeightNow(), performance.now());
      this.syncPending = false;
    }
  }

  setNodeActive(on: boolean) {
    if (on === this.nodeActive) return;
    this.nodeActive = on;
    this.syncPending = on;
    this.freezeStatic();
  }

  private freezeStatic() {
    this.blocks = this.blocks.filter((b) => !b.active);
    for (const b of this.blocks) b.failUntil = 0;
    this.slotIndex = 0;
    this.lastPingAt = 0;
    this.lockFloor = -1;
    this.sinkFrom = 0;
    this.sinkStart = 0;
  }

  private serverSecNow(): number {
    return (Date.now() + this.netOffsetMs) / 1000;
  }

  private netHeightNow(): number {
    return Math.max(0, Math.floor((this.serverSecNow() - this.netGenesis) / this.netTick));
  }

  private alignSpawn(now: number) {
    const intoTick = this.serverSecNow() - (this.netGenesis + this.floor * this.netTick);
    this.lastPingAt = now - Math.max(0, intoTick) * 1000;
  }

  private seedFloors(topFloor: number) {
    const depthCount = Math.min(MAX_DEPTH, topFloor);
    for (let d = 1; d <= depthCount; d++) {
      const gz = topFloor - d;
      for (let y = 0; y < FOOT; y++) {
        for (let x = 0; x < FOOT; x++) {
          this.blocks.push(this.makeBlock(x, y, gz, 0, false));
        }
      }
    }
  }

  private seedBase() {
    this.floor = MAX_DEPTH;
    this.blocks = [];
    this.seedFloors(this.floor);
    this.plan = planFloor();
    this.slotIndex = 0;
  }

  private syncToHeight(h: number, now: number) {
    this.floor = h;
    this.blocks = [];
    this.seedFloors(h);
    this.plan = planFloor();
    this.slotIndex = 0;
    this.sinkFrom = 0;
    this.sinkStart = 0;
    this.lockFloor = -1;
    this.alignSpawn(now);
    if (this.onHeight) this.onHeight(h);
  }

  private advanceFloor(now: number) {
    for (const b of this.blocks) b.active = false;
    while (this.slotIndex < CELLS) {
      const [gx, gy] = this.plan.order[this.slotIndex++];
      this.blocks.push(this.makeBlock(gx, gy, this.floor, 0, false));
    }
    this.lockFloor = this.floor;
    this.lockStart = now;
    this.floor += 1;
    this.plan = planFloor();
    this.slotIndex = 0;
    this.sinkFrom = -CUBE_H;
    this.sinkStart = now;
    this.trim();
  }

  private netTickCheck(now: number) {
    const h = this.netHeightNow();
    if (h === this.floor) return;
    if (h < this.floor || h - this.floor > 2) {
      this.syncToHeight(h, now);
      return;
    }
    const jump = h - this.floor;
    for (let k = 0; k < jump; k++) this.advanceFloor(now);
    this.alignSpawn(now);
    if (this.onHeight) this.onHeight(this.floor);
  }

  private makeBlock(gx: number, gy: number, gz: number, born: number, active: boolean): Block {
    return {
      gx,
      gy,
      gz,
      born,
      active,
      failUntil: 0,
      path: active ? this.plan.paths.get(ckey(gx, gy)) || [[gx, gy]] : [],
    };
  }

  private spawnGap(): number {
    return this.cycleMs / CELLS;
  }

  private trim() {
    const min = this.floor - MAX_DEPTH;
    if (min <= 0) return;
    this.blocks = this.blocks.filter((b) => b.gz >= min);
  }

  private resize() {
    if (!this.canvas) return;
    this.dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const pw = Math.round(w * this.dpr);
    const ph = Math.round(h * this.dpr);
    if (pw === this.canvas.width && ph === this.canvas.height) return;
    this.width = w;
    this.height = h;
    this.canvas.width = pw;
    this.canvas.height = ph;
    if (this.ctx) this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this.enabled) this.draw(performance.now());
    else this.drawStatic();
  }

  private spawn(now: number) {
    if (this.lastPingAt <= 0 && !this.netOn) return;
    if (this.slotIndex >= CELLS) return;
    const gap = this.spawnGap();
    const due = Math.min(CELLS, Math.floor((now - this.lastPingAt) / gap) + 1);
    while (this.slotIndex < due) {
      const i = this.slotIndex++;
      const [gx, gy] = this.plan.order[i];
      const born = this.lastPingAt + i * gap;
      this.blocks.push(this.makeBlock(gx, gy, this.floor, born, true));
    }
  }

  private loop = () => {
    const now = performance.now();
    if (this.nodeActive && !this.syncPending) {
      if (this.netOn) this.netTickCheck(now);
      this.spawn(now);
    }
    this.draw(now);
    this.raf = requestAnimationFrame(this.loop);
  };

  private anchor(): [number, number, number] {
    const ax = this.width / 2;
    const ay = this.height * 0.26;
    const drop = Math.min(this.height * 0.3, 150);
    return [ax, ay, drop];
  }

  private sinkNow(now: number): number {
    if (this.sinkStart === 0) return 0;
    const t = Math.min(1, (now - this.sinkStart) / SINK_MS);
    return this.sinkFrom * (1 - easeOut(t));
  }

  private alphaAt(depth: number): number {
    if (depth <= FADE_START) return 1;
    return Math.max(0, 1 - (depth - FADE_START) / FADE_SPAN);
  }

  private groundPos(b: Block, now: number): [number, number, number] | null {
    if (!b.active || b.born === 0) return null;
    const e = now - b.born;
    if (e < FALL_MS) {
      const t = e / FALL_MS;
      return [CENTER, CENTER, 0.05 + 0.17 * easeOut(t)];
    }
    const steps = b.path.length - 1;
    const w = e - FALL_MS;
    if (steps <= 0 || w >= steps * STEP_MS) return [b.gx, b.gy, 0.22];
    const i = Math.floor(w / STEP_MS);
    const tt = smooth((w - i * STEP_MS) / STEP_MS);
    const [c0x, c0y] = b.path[i];
    const [c1x, c1y] = b.path[i + 1];
    return [c0x + (c1x - c0x) * tt, c0y + (c1y - c0y) * tt, 0.2];
  }

  private modelPts(b: Block, now: number, drop: number): Pt[] {
    const base = (ox: number, oy: number, oz: number): Pt[] =>
      CORNERS.map(([ix, iy, iz]) => [ox - 0.5 + ix, oy - 0.5 + iy, iz + oz] as Pt);

    if (!b.active || b.born === 0) return base(b.gx, b.gy, 0);

    const e = now - b.born;
    if (e < FALL_MS) {
      const t = e / FALL_MS;
      const lift = (drop / CUBE_H) * (1 - easeOut(t));
      return base(CENTER, CENTER, lift);
    }

    const steps = b.path.length - 1;
    const w = e - FALL_MS;
    if (steps <= 0 || w >= steps * STEP_MS) return base(b.gx, b.gy, 0);

    const i = Math.floor(w / STEP_MS);
    const tt = smooth((w - i * STEP_MS) / STEP_MS);
    const [c0x, c0y] = b.path[i];
    const [c1x, c1y] = b.path[i + 1];
    const dx = c1x - c0x;
    const dy = c1y - c0y;
    const pts = base(c0x, c0y, 0);
    return pts.map((p) => this.roll(p, c0x, c0y, dx, dy, tt));
  }

  private roll(p: Pt, cx: number, cy: number, dx: number, dy: number, tt: number): Pt {
    const [x, y, z] = p;
    if (dx !== 0) {
      const px = cx + dx * 0.5;
      const a = -dx * HALF_PI * tt;
      const rx = x - px;
      const nx = px + rx * Math.cos(a) - z * Math.sin(a);
      const nz = rx * Math.sin(a) + z * Math.cos(a);
      return [nx, y, nz];
    }
    const py = cy + dy * 0.5;
    const a = -dy * HALF_PI * tt;
    const ry = y - py;
    const ny = py + ry * Math.cos(a) - z * Math.sin(a);
    const nz = ry * Math.sin(a) + z * Math.cos(a);
    return [x, ny, nz];
  }

  private faceColor(sh: Shade, dark: string, role: number): string {
    if (role === 0) return sh.top;
    if (role === 1) return sh.left;
    if (role === 2) return sh.right;
    return dark;
  }

  private draw(now: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, this.width, this.height);
    const [ax, ay, drop] = this.anchor();
    const sink = this.sinkNow(now);
    const lockP =
      this.lockFloor >= 0 && now < this.lockStart + LOCK_MS
        ? (now - this.lockStart) / LOCK_MS
        : -1;

    type Item = { b: Block; m: Pt[]; depth: number; alpha: number; key: number };
    const items: Item[] = [];
    for (const b of this.blocks) {
      const depth = this.floor - b.gz;
      const alpha = this.alphaAt(depth);
      if (alpha <= 0) continue;
      const m = this.modelPts(b, now, drop);
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (const [X, Y, Z] of m) {
        sx += X;
        sy += Y;
        sz += Z;
      }
      const key = (sx + sy) / 8 + (b.gz + sz / 8) * VD;
      items.push({ b, m, depth, alpha, key });
    }
    items.sort((p, q) => p.key - q.key);

    for (const it of items) {
      const b = it.b;
      const active = b.active && b.failUntil <= now;
      if (active || b.failUntil > now) {
        const g = this.groundPos(b, now);
        if (g) this.drawShadow(ctx, g[0], g[1], ax, ay, sink, g[2]);
      }
      let sh = GRAY;
      let dark = this.grayDark;
      if (b.failUntil > now) {
        sh = FAIL;
        dark = shade(FAIL.right, -0.35);
      } else if (active) {
        sh = this.active;
        dark = this.activeDark;
      } else if (lockP >= 0 && b.gz === this.lockFloor) {
        const glow = (1 - lockP) * (0.55 + 0.45 * Math.cos(lockP * Math.PI * 4));
        const t = Math.max(0, Math.min(1, glow));
        sh = {
          top: mixHex(GRAY.top, this.lock.top, t),
          left: mixHex(GRAY.left, this.lock.left, t),
          right: mixHex(GRAY.right, this.lock.right, t),
        };
        dark = mixHex(this.grayDark, this.lockDark, t);
      }
      this.drawCube(ctx, it.m, ax, ay, it.depth, sink, sh, dark, it.alpha);
    }
    this.drawClouds(ctx);
  }

  private drawStatic() {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, this.width, this.height);
    const [ax, ay] = this.anchor();
    const sorted = [...this.blocks].sort(
      (a, b) => a.gz - b.gz || a.gx + a.gy - (b.gx + b.gy),
    );
    for (const b of sorted) {
      const depth = this.floor - b.gz;
      const alpha = this.alphaAt(depth);
      if (alpha <= 0) continue;
      const m = CORNERS.map(
        ([ix, iy, iz]) => [b.gx - 0.5 + ix, b.gy - 0.5 + iy, iz] as Pt,
      );
      const sh = b.active ? this.active : GRAY;
      const dark = b.active ? this.activeDark : this.grayDark;
      this.drawCube(ctx, m, ax, ay, depth, 0, sh, dark, alpha);
    }
    this.drawClouds(ctx);
  }

  private drawCube(
    ctx: CanvasRenderingContext2D,
    m: Pt[],
    ax: number,
    ay: number,
    depth: number,
    sink: number,
    sh: Shade,
    dark: string,
    alpha: number,
  ) {
    const p: [number, number][] = m.map(([X, Y, Z]) => [
      ax + (X - Y) * T2,
      ay + (X + Y) * T4 + depth * CUBE_H + sink - Z * CUBE_H,
    ]);
    let ccx = 0;
    let ccy = 0;
    let ccz = 0;
    for (const [X, Y, Z] of m) {
      ccx += X;
      ccy += Y;
      ccz += Z;
    }
    ccx /= 8;
    ccy /= 8;
    ccz /= 8;

    ctx.globalAlpha = alpha;
    for (const f of FACES) {
      const a0 = m[f.idx[0]];
      const a1 = m[f.idx[1]];
      const a2 = m[f.idx[2]];
      const e1: Pt = [a1[0] - a0[0], a1[1] - a0[1], a1[2] - a0[2]];
      const e2: Pt = [a2[0] - a0[0], a2[1] - a0[1], a2[2] - a0[2]];
      let nx = e1[1] * e2[2] - e1[2] * e2[1];
      let ny = e1[2] * e2[0] - e1[0] * e2[2];
      let nz = e1[0] * e2[1] - e1[1] * e2[0];
      let fcx = 0;
      let fcy = 0;
      let fcz = 0;
      for (const idx of f.idx) {
        fcx += m[idx][0];
        fcy += m[idx][1];
        fcz += m[idx][2];
      }
      fcx = fcx / 4 - ccx;
      fcy = fcy / 4 - ccy;
      fcz = fcz / 4 - ccz;
      if (nx * fcx + ny * fcy + nz * fcz < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      if (nx + ny + nz * VD <= 0) continue;

      let ys = p[f.idx[0]][1];
      let ye = ys;
      for (const idx of f.idx) {
        const y = p[idx][1];
        if (y < ys) ys = y;
        if (y > ye) ye = y;
      }
      const col = this.faceColor(sh, dark, f.role);
      let fill: string | CanvasGradient = col;
      if (ye - ys > 0.75) {
        const g = ctx.createLinearGradient(0, ys, 0, ye);
        if (f.role === 0) {
          g.addColorStop(0, shade(col, 0.1));
          g.addColorStop(1, shade(col, -0.16));
        } else {
          g.addColorStop(0, shade(col, 0.18));
          g.addColorStop(0.16, col);
          g.addColorStop(1, shade(col, -0.46));
        }
        fill = g;
      }
      ctx.beginPath();
      ctx.moveTo(p[f.idx[0]][0], p[f.idx[0]][1]);
      for (let k = 1; k < f.idx.length; k++) ctx.lineTo(p[f.idx[k]][0], p[f.idx[k]][1]);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = fill;
      ctx.lineWidth = 0.75;
      ctx.lineJoin = "round";
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  private drawShadow(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    ax: number,
    ay: number,
    sink: number,
    intensity: number,
  ) {
    const corners: [number, number][] = [
      [cx - 0.5, cy - 0.5],
      [cx + 0.5, cy - 0.5],
      [cx + 0.5, cy + 0.5],
      [cx - 0.5, cy + 0.5],
    ].map(([X, Y]) => [ax + (X - Y) * T2, ay + (X + Y) * T4 + sink]);
    const mx = ax + (cx - cy) * T2;
    const my = ay + (cx + cy) * T4 + sink;
    const g = ctx.createRadialGradient(mx, my, 1, mx, my, TILE * 0.72);
    g.addColorStop(0, rgba("#000000", intensity));
    g.addColorStop(1, rgba("#000000", 0));
    ctx.beginPath();
    ctx.moveTo(corners[0][0], corners[0][1]);
    for (let k = 1; k < corners.length; k++) ctx.lineTo(corners[k][0], corners[k][1]);
    ctx.closePath();
    ctx.fillStyle = g;
    ctx.fill();
  }

  private drawClouds(ctx: CanvasRenderingContext2D) {
    const top = this.height * 0.5;
    const g = ctx.createLinearGradient(0, top, 0, this.height);
    g.addColorStop(0, rgba(this.bg, 0));
    g.addColorStop(0.55, rgba(this.bg, 0.65));
    g.addColorStop(1, rgba(this.bg, 1));
    ctx.fillStyle = g;
    ctx.fillRect(0, top, this.width, this.height - top);
  }
}

function mixHex(a: string, b: string, t: number): string {
  const ca = a.replace("#", "");
  const cb = b.replace("#", "");
  if (ca.length !== 6 || cb.length !== 6) return a;
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  const r = lerp(parseInt(ca.slice(0, 2), 16), parseInt(cb.slice(0, 2), 16), t);
  const g = lerp(parseInt(ca.slice(2, 4), 16), parseInt(cb.slice(2, 4), 16), t);
  const bl = lerp(parseInt(ca.slice(4, 6), 16), parseInt(cb.slice(4, 6), 16), t);
  return "#" + h(r) + h(g) + h(bl);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function rgba(hex: string, a: number): string {
  const c = hex.replace("#", "");
  if (c.length !== 6) return `rgba(5,6,8,${a})`;
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${a})`;
}

function shade(hex: string, amount: number): string {
  const c = hex.replace("#", "");
  if (c.length !== 6) return hex;
  let r = parseInt(c.slice(0, 2), 16);
  let g = parseInt(c.slice(2, 4), 16);
  let b = parseInt(c.slice(4, 6), 16);
  if (amount >= 0) {
    r = r + (255 - r) * amount;
    g = g + (255 - g) * amount;
    b = b + (255 - b) * amount;
  } else {
    r = r * (1 + amount);
    g = g * (1 + amount);
    b = b * (1 + amount);
  }
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return "#" + h(r) + h(g) + h(b);
}

export const tower = new Tower();
