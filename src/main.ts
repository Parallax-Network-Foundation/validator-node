import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { tower } from "./tower";

type StartResult = { qr: string; qr_svg: string; code: string; expires_in: number };
type PollResult = { status: "pending" | "approved" | "expired"; username: string | null };
type PingEntry = { dir: "sent" | "recv"; label: string; detail: string; ok: boolean; ts: number; rtt_ms?: number; seq?: number; network_height?: number; server_time?: number; genesis?: number; node_cycles?: number; uptime_epoch?: number };

const HIDE_TUTORIAL_KEY = "parallax.hideTutorial";
const NODE_ENABLED_KEY = "parallax.nodeEnabled";
const AUTOSTART_KEY = "parallax.autostartConfigured";
const PING_LOG_KEY = "parallax.pingLog";
const PING_LOG_CAP = 50;
const ANIM_KEY = "parallax.animEnabled";
const TOTAL_KEY = "parallax.totalAttestations";
const TUT_PAGES = 3;

let tutPage = 0;

let pollTimer: number | undefined;
let cycleTimer: number | undefined;
let expiryTimer: number | undefined;
let animFrame: number | undefined;
let lastRefreshMs = 0;
let nodeOnSince = 0;
let netMode = false;
let netTick = 60;
let netHeightValue = 0;
let nodeCyclesValue = 0;
let haveCycles = false;
let nodeEpoch = -1;

const $ = (id: string) => document.getElementById(id)!;

function readFlag(key: string): boolean {
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}
function writeFlag(key: string, on: boolean) {
  try { localStorage.setItem(key, on ? "1" : "0"); } catch {}
}

function showScreen(screen: "tutorial" | "login" | "app") {
  $("screen-tutorial").classList.toggle("hidden", screen !== "tutorial");
  $("screen-login").classList.toggle("hidden", screen !== "login");
  $("screen-app").classList.toggle("hidden", screen !== "app");
}

function renderTutorial() {
  document.querySelectorAll<HTMLElement>(".tut-page").forEach((el, i) => {
    el.classList.toggle("hidden", i !== tutPage);
  });
  document.querySelectorAll<HTMLElement>(".pg-dot").forEach((el, i) => {
    el.classList.toggle("active", i === tutPage);
  });
  const last = tutPage === TUT_PAGES - 1;
  $("tut-back").classList.toggle("invisible", tutPage === 0);
  $("tut-next").textContent = last ? "All set" : "Next";
  $("hide-tutorial-wrap").classList.toggle("invisible", !last);
}

function tutNext() {
  if (tutPage < TUT_PAGES - 1) {
    tutPage++;
    renderTutorial();
    return;
  }
  if (($("hide-tutorial") as HTMLInputElement).checked) writeFlag(HIDE_TUTORIAL_KEY, true);
  startLogin();
}

function tutBack() {
  if (tutPage > 0) {
    tutPage--;
    renderTutorial();
  }
}

function stopLoginTimers() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; }
  if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = undefined; }
}

async function startLogin() {
  stopLoginTimers();
  showScreen("login");
  $("refresh-qr").classList.add("hidden");
  $("qr").innerHTML = "";
  $("pair-code").textContent = "- - -";
  $("login-status").textContent = "Generating code...";
  try {
    const r = await invoke<StartResult>("start_login");
    $("qr").innerHTML = r.qr_svg;
    $("pair-code").textContent = r.code;
    $("login-status").textContent = "Waiting for approval on your phone...";
    pollTimer = window.setInterval(pollOnce, 3000);
    const refreshInMs = Math.max(10, r.expires_in - 3) * 1000;
    expiryTimer = window.setTimeout(startLogin, refreshInMs);
  } catch (e) {
    console.error("[login] error:", e);
    $("login-status").textContent = "Failed to generate code: " + e;
    $("refresh-qr").classList.remove("hidden");
  }
}

async function pollOnce() {
  try {
    const r = await invoke<PollResult>("poll_login");
    if (r.status === "approved") {
      stopLoginTimers();
      enterApp(r.username ?? "-", true);
    } else if (r.status === "expired") {
      startLogin();
    }
  } catch (e) {
    console.error("[poll] error:", e);
    $("login-status").textContent = "Reconnecting... (" + e + ")";
  }
}

function enterApp(username: string, fresh = false) {
  $("username").textContent = username;
  showScreen("app");
  setTab("mining");
  loadState();
  loadNodeInfo();
  if (fresh) writeFlag(NODE_ENABLED_KEY, false);
  initNodeTab();
  ensureAutostartDefault();
}

async function ensureAutostartDefault() {
  if (readFlag(AUTOSTART_KEY)) return;
  try {
    await invoke("autostart_set", { enabled: true });
    writeFlag(AUTOSTART_KEY, true);
  } catch (e) {
    console.error("[autostart] default:", e);
  }
}

function openSettings() {
  $("settings-overlay").classList.remove("hidden");
  refreshAutostartToggle();
  refreshFullscreenToggle();
  ($("anim-switch") as HTMLInputElement).checked = animEnabled();
  resetUnlink();
}

function closeSettings() {
  $("settings-overlay").classList.add("hidden");
  resetUnlink();
}

function openLog() {
  renderPingLog();
  $("log-overlay").classList.remove("hidden");
}

function closeLog() {
  $("log-overlay").classList.add("hidden");
}

function animEnabled(): boolean {
  try {
    const v = localStorage.getItem(ANIM_KEY);
    return v === null ? true : v === "1";
  } catch { return true; }
}

function onAnimToggle(on: boolean) {
  writeFlag(ANIM_KEY, on);
  tower.setEnabled(on);
}

function showUnlinkConfirm() {
  $("unlink-btn").classList.add("hidden");
  $("unlink-confirm").classList.remove("hidden");
  $("unlink-cancel").classList.remove("hidden");
}

function resetUnlink() {
  $("unlink-btn").classList.remove("hidden");
  $("unlink-confirm").classList.add("hidden");
  $("unlink-cancel").classList.add("hidden");
}

async function onUnlink() {
  try {
    await invoke("unlink");
  } catch (e) {
    console.error("[unlink]", e);
  }
  writeFlag(NODE_ENABLED_KEY, false);
  nodeOnSince = 0;
  tower.setNodeActive(false);
  tower.setEnabled(false);
  resetUnlink();
  closeSettings();
  startLogin();
}

async function refreshAutostartToggle() {
  try {
    const on = await invoke<boolean>("autostart_status");
    ($("autostart-switch") as HTMLInputElement).checked = on;
  } catch (e) {
    console.error("[autostart] status:", e);
  }
}

async function onAutostartToggle(on: boolean) {
  try {
    await invoke("autostart_set", { enabled: on });
    writeFlag(AUTOSTART_KEY, true);
  } catch (e) {
    console.error("[autostart] set:", e);
    refreshAutostartToggle();
  }
}

async function refreshFullscreenToggle() {
  try {
    const on = await invoke<boolean>("fullscreen_status");
    ($("fullscreen-switch") as HTMLInputElement).checked = on;
  } catch (e) {
    console.error("[fullscreen] status:", e);
  }
}

async function onFullscreenToggle(on: boolean) {
  try {
    await invoke("fullscreen_set", { enabled: on });
  } catch (e) {
    console.error("[fullscreen] set:", e);
    refreshFullscreenToggle();
  }
}

type NodeInfo = {
  pubkey: string;
  device_id: string;
  version: string;
  network: string;
  endpoint: string;
  protocol: string;
};

let nodeInfo: NodeInfo | null = null;

function shortId(s: string): string {
  if (!s) return "-";
  return s.length <= 18 ? s : s.slice(0, 10) + "\\u2026" + s.slice(-6);
}

async function loadNodeInfo() {
  try {
    nodeInfo = await invoke<NodeInfo>("node_info");
  } catch (e) {
    console.error("[node_info]", e);
    return;
  }
  $("node-id-short").textContent = shortId(nodeInfo.pubkey);
  $("node-id-short").setAttribute("title", nodeInfo.pubkey);
  $("app-version").textContent = "v" + nodeInfo.version + " \\u00b7 " + nodeInfo.network;
}

function setValidationActive(on: boolean) {
  $("val-dot").classList.toggle("on", on);
  $("val-status").textContent = on
    ? "Connectivity attestation \\u00b7 Phase 1 \\u00b7 active"
    : "Connectivity attestation \\u00b7 Phase 1 \\u00b7 idle";
}

function openAbout() {
  if (nodeInfo) {
    $("about-node-id").textContent = nodeInfo.pubkey;
    $("about-device-id").textContent = nodeInfo.device_id || "-";
    $("about-version").textContent = nodeInfo.version;
    $("about-network").textContent = nodeInfo.network;
    $("about-endpoint").textContent = nodeInfo.endpoint;
    $("about-protocol").textContent = nodeInfo.protocol;
  }
  $("about-overlay").classList.remove("hidden");
}

function closeAbout() {
  $("about-overlay").classList.add("hidden");
}

async function copyText(text: string, btn: HTMLElement) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = old; }, 1200);
  } catch (e) {
    console.error("[copy]", e);
  }
}

function exportHistory(btn: HTMLElement) {
  let data = "[]";
  try { data = localStorage.getItem(PING_LOG_KEY) || "[]"; } catch {}
  copyText(data, btn);
}

function setTab(tab: "mining" | "node") {
  $("tab-mining").classList.toggle("hidden", tab !== "mining");
  $("tab-node").classList.toggle("hidden", tab !== "node");
  $("tab-btn-mining").classList.toggle("active", tab === "mining");
  $("tab-btn-node").classList.toggle("active", tab === "node");
  if (tab === "node") mountTower();
}

function mountTower() {
  const c = $("tower") as HTMLCanvasElement;
  tower.mount(c);
  tower.setEnabled(animEnabled());
  renderNodeStats();
}

type Mining = {
  active: boolean;
  baseTotal: number;
  confirmedBase: number;
  rate: number;
  startMs: number;
  endMs: number;
};
let mining: Mining = {
  active: false, baseTotal: 0, confirmedBase: 0, rate: 0, startMs: 0, endMs: 0,
};

const FIELDS: [string, string][] = [
  ["streak_days", "Streak days"],
  ["total_cycles", "Completed cycles"],
  ["trust_score", "Trust score"],
  ["current_epoch", "Current epoch"],
  ["epoch_base_rate", "Epoch base rate"],
  ["total_pax_mined", "Total PAX mined"],
];

async function loadState() {
  clearCycleTimer();
  try {
    const v = await invoke<Record<string, unknown>>("get_state");
    render(v);
    $("data-status").textContent = "Updated at " + new Date().toLocaleTimeString("en-US");
    if (miningActiveFrom(v)) {
      showMiningOffline(false);
      scheduleCycleCheck(v);
    } else {
      showMiningOffline(true);
    }
  } catch (e) {
    console.error("[state] error:", e);
    if (String(e).includes("unauthorized")) {
      stopAnimation();
      startLogin();
      return;
    }
    $("data-status").textContent = "Update failed: " + e;
    if (!$("mining-offline").classList.contains("hidden")) {
      $("offline-error").classList.remove("hidden");
    }
  }
}

function miningActiveFrom(v: Record<string, unknown>): boolean {
  if (typeof v.mining_active === "boolean") return v.mining_active;
  const start = parseUtc(v.last_cycle_start);
  const end = parseUtc(v.last_cycle_end);
  const rate = num(v.mining_rate);
  return !!(start && end && Date.now() < end.getTime() && rate > 0);
}

function scheduleCycleCheck(v: Record<string, unknown>) {
  clearCycleTimer();
  let secs = 0;
  if (typeof v.cycle_seconds_left === "number" && v.cycle_seconds_left > 0) {
    secs = v.cycle_seconds_left;
  } else {
    const end = parseUtc(v.last_cycle_end);
    if (end) secs = Math.max(0, (end.getTime() - Date.now()) / 1000);
  }
  if (secs <= 0) return;
  cycleTimer = window.setTimeout(loadState, (secs + 5) * 1000);
}

function clearCycleTimer() {
  if (cycleTimer) { clearTimeout(cycleTimer); cycleTimer = undefined; }
}

function showMiningOffline(show: boolean) {
  $("mining-offline").classList.toggle("hidden", !show);
  if (show) $("offline-error").classList.add("hidden");
}

async function offlineRefresh() {
  const btn = $("offline-refresh") as HTMLButtonElement;
  if (btn.disabled) return;
  if (Date.now() - lastRefreshMs < 10000) return;
  lastRefreshMs = Date.now();
  btn.disabled = true;
  btn.textContent = "Refreshing...";
  $("offline-error").classList.add("hidden");
  await loadState();
  window.setTimeout(() => {
    btn.disabled = false;
    btn.textContent = "Refresh";
  }, 10000);
}

function render(v: Record<string, unknown>) {
  if (v.username) $("username").textContent = String(v.username);

  const verified = num(v.balance_verified);
  const cached = num(v.balance_cached);
  const baseTotal = verified + cached;
  const rate = num(v.mining_rate);
  const start = parseUtc(v.last_cycle_start);
  const end = parseUtc(v.last_cycle_end);
  const now = Date.now();

  const active = !!(start && end && now < end.getTime() && rate > 0);

  stopAnimation();
  if (active) {
    const cycleHours = (end!.getTime() - start!.getTime()) / 3_600_000;
    const totalCycleValue = Math.max(0, rate * cycleHours);
    mining = {
      active: true,
      baseTotal,
      confirmedBase: Math.max(0, baseTotal - totalCycleValue),
      rate,
      startMs: start!.getTime(),
      endMs: end!.getTime(),
    };
    setPill(true, rate);
    tick();
  } else {
    mining.active = false;
    renderBalance(baseTotal);
    setPill(false, 0);
  }

  const cards = FIELDS.filter(([k]) => v[k] !== undefined && v[k] !== null)
    .map(
      ([k, label]) =>
        `<div class="card"><div class="card-label">${esc(label)}</div>` +
        `<div class="card-value">${esc(fmt(v[k]))}</div></div>`,
    )
    .join("");
  $("cards").innerHTML = cards;

  applyNetwork(v.network_height, v.genesis, v.server_time, v.tick_seconds);
  applyCycles(v.node_cycles);
  applyEpoch(v.uptime_epoch);
}

function tick() {
  if (!mining.active) return;
  const now = Date.now();
  if (now >= mining.endMs) {
    renderBalance(mining.baseTotal);
    setPill(false, 0);
    mining.active = false;
    loadState();
    return;
  }
  const elapsedSec = Math.max(0, (now - mining.startMs) / 1000);
  const cap = mining.baseTotal - mining.confirmedBase;
  const profit = Math.min(cap, (mining.rate / 3600) * elapsedSec);
  renderBalance(mining.confirmedBase + profit);
  animFrame = requestAnimationFrame(tick);
}

function stopAnimation() {
  if (animFrame) { cancelAnimationFrame(animFrame); animFrame = undefined; }
}

function renderBalance(value: number) {
  const s = value.toLocaleString("en-US", {
    minimumFractionDigits: 6,
    maximumFractionDigits: 6,
  });
  const dot = s.lastIndexOf(".");
  $("bal-int").textContent = s.slice(0, dot);
  $("bal-frac").textContent = s.slice(dot);
}

function setPill(active: boolean, rate: number) {
  const pill = $("status-pill");
  pill.classList.toggle("mining", active);
  pill.classList.toggle("idle", !active);
  if (active) {
    const r = rate.toLocaleString("en-US", { maximumFractionDigits: 6 });
    $("pill-text").textContent = `MINING ${r} PAX/h`;
  } else {
    $("pill-text").textContent = "INACTIVE";
  }
}

function loadPings(): PingEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PING_LOG_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
function savePings(list: PingEntry[]) {
  try { localStorage.setItem(PING_LOG_KEY, JSON.stringify(list.slice(0, PING_LOG_CAP))); } catch {}
}
function clearPings() {
  savePings([]);
  renderPingLog();
}

function applyNetwork(height: unknown, genesis: unknown, serverTime: unknown, tick?: unknown) {
  if (typeof tick === "number" && tick > 0) netTick = tick;
  if (typeof height !== "number" || typeof genesis !== "number" || typeof serverTime !== "number") return;
  netMode = true;
  netHeightValue = height;
  tower.setNetwork(genesis, netTick, serverTime);
  $("height-value").textContent = height.toLocaleString("en-US");
}

function applyCycles(c: unknown) {
  if (typeof c === "number" && c >= 0) {
    nodeCyclesValue = c;
    haveCycles = true;
  }
}

function applyEpoch(e: unknown) {
  if (typeof e !== "number") return;
  if (nodeEpoch >= 0 && e !== nodeEpoch) {
    try { localStorage.setItem(TOTAL_KEY, "0"); } catch {}
  }
  nodeEpoch = e;
}

function recordPing(entry: PingEntry) {
  const list = loadPings();
  list.unshift(entry);
  savePings(list);
  renderPingLog();
  if (entry.ok) bumpTotal();
  applyNetwork(entry.network_height, entry.genesis, entry.server_time);
  applyCycles(entry.node_cycles);
  applyEpoch(entry.uptime_epoch);
  tower.onPing(entry.ok);
  renderNodeStats();
}

function renderPingLog() {
  const list = loadPings();
  const el = $("ping-log");
  if (list.length === 0) {
    el.innerHTML = `<div class="ping-empty muted">No signatures yet.</div>`;
    return;
  }
  el.innerHTML = list
    .map((p) => {
      const arrow = p.dir === "sent" ? "&#8599;" : "&#8601;";
      const cls = p.ok ? "ok" : "fail";
      const time = new Date(p.ts).toLocaleTimeString("en-US");
      return (
        `<div class="ping-item ${cls}"><span class="ping-dir">${arrow}</span>` +
        `<span class="ping-label">${esc(p.label)}</span>` +
        `<span class="ping-detail muted">${esc(p.detail)}</span>` +
        `<span class="ping-time muted">${esc(time)}</span></div>`
      );
    })
    .join("");
}

function getTotal(): number {
  try { return parseInt(localStorage.getItem(TOTAL_KEY) || "0", 10) || 0; } catch { return 0; }
}
function bumpTotal() {
  try { localStorage.setItem(TOTAL_KEY, String(getTotal() + 1)); } catch {}
}

function statOf(list: PingEntry[]) {
  const rtts = list
    .filter((p) => p.ok && typeof p.rtt_ms === "number")
    .map((p) => p.rtt_ms as number);
  const okCount = list.filter((p) => p.ok).length;
  const total = list.length;
  const avg = rtts.length ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null;
  const min = rtts.length ? Math.min(...rtts) : null;
  const max = rtts.length ? Math.max(...rtts) : null;
  const last = rtts.length ? rtts[0] : null;
  const rate = total ? Math.round((okCount / total) * 100) : null;
  return { avg, min, max, last, rate };
}

function msText(v: number | null): string {
  return v === null ? "--" : v + " ms";
}

function uptimeText(): string {
  if (!nodeOnSince) return "--";
  const s = Math.floor((Date.now() - nodeOnSince) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? h + "h " + m + "m" : m + "m";
}

function renderNodeStats() {
  const list = loadPings();
  const s = statOf(list);
  const cards: [string, string][] = [
    ["Average response", msText(s.avg)],
    ["Fastest", msText(s.min)],
    ["Slowest", msText(s.max)],
    ["Last response", msText(s.last)],
    ["Success rate", s.rate === null ? "--" : s.rate + "%"],
    ["Session uptime", uptimeText()],
    ["Total cycles", haveCycles ? nodeCyclesValue.toLocaleString("en-US") : "--"],
  ];
  $("node-metrics").innerHTML = cards
    .map(
      ([k, v]) =>
        `<div class="metric"><div class="metric-label muted">${esc(k)}</div>` +
        `<div class="metric-value">${esc(v)}</div></div>`,
    )
    .join("");
  $("height-value").textContent = (netMode ? netHeightValue : getTotal()).toLocaleString("en-US");
}

function initNodeTab() {
  const sw = $("node-switch") as HTMLInputElement;
  const on = readFlag(NODE_ENABLED_KEY);
  sw.checked = on;
  $("node-state").textContent = on ? "On" : "Off";
  $("node-state").classList.toggle("on", on);
  nodeOnSince = on ? Date.now() : 0;
  tower.setNodeActive(on);
  setValidationActive(on);
  renderPingLog();
  renderNodeStats();
  if (on) startNodePings();
}

function setNodeEnabled(on: boolean) {
  writeFlag(NODE_ENABLED_KEY, on);
  $("node-state").textContent = on ? "On" : "Off";
  $("node-state").classList.toggle("on", on);
  nodeOnSince = on ? Date.now() : 0;
  tower.setNodeActive(on);
  setValidationActive(on);
  if (on) {
    sendPresence(true);
    startNodePings();
  } else {
    sendPresence(false);
    stopNodePings();
  }
  renderNodeStats();
}

function sendPresence(online: boolean) {
  invoke("node_presence", { online }).catch((e) =>
    console.error("[node] presence:", e),
  );
}

function startNodePings() {
  invoke("node_start").catch((e) => console.error("[node] start:", e));
}

function stopNodePings() {
  invoke("node_stop").catch((e) => console.error("[node] stop:", e));
}

function num(x: unknown): number {
  const n = typeof x === "number" ? x : parseFloat(String(x));
  return Number.isFinite(n) ? n : 0;
}

function parseUtc(x: unknown): Date | null {
  if (!x) return null;
  let t = String(x).trim().replace(" ", "T");
  t = t.replace(/(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/, "");
  const d = new Date(t + "Z");
  return isNaN(d.getTime()) ? null : d;
}

function fmt(x: unknown): string {
  if (typeof x === "number") return x.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return String(x);
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

async function checkForUpdates() {
  try {
    const update = await check();
    if (!update) return;
    const banner = $("update-banner");
    const text = $("update-text");
    const now = $("update-now") as HTMLButtonElement;
    text.textContent = `New version available (${update.version}). Update now?`;
    banner.classList.remove("hidden");

    $("update-later").onclick = () => banner.classList.add("hidden");
    now.onclick = async () => {
      now.disabled = true;
      try {
        await update.downloadAndInstall((ev) => {
          if (ev.event === "Started") text.textContent = "Downloading update...";
          else if (ev.event === "Finished") text.textContent = "Restarting...";
        });
        await relaunch();
      } catch (e) {
        console.error("[update] install failed:", e);
        text.textContent = "Update failed: " + e;
        now.disabled = false;
      }
    };
  } catch (e) {
    console.error("[update] check failed:", e);
  }
}

window.addEventListener("DOMContentLoaded", async () => {
  $("refresh-qr").addEventListener("click", startLogin);
  $("tab-btn-mining").addEventListener("click", () => setTab("mining"));
  $("tab-btn-node").addEventListener("click", () => setTab("node"));
  $("ping-clear").addEventListener("click", clearPings);
  $("log-open").addEventListener("click", openLog);
  $("log-close").addEventListener("click", closeLog);
  $("log-overlay").addEventListener("click", (e) => {
    if (e.target === $("log-overlay")) closeLog();
  });
  $("offline-refresh").addEventListener("click", offlineRefresh);
  $("settings-open").addEventListener("click", openSettings);
  $("settings-close").addEventListener("click", closeSettings);
  $("settings-overlay").addEventListener("click", (e) => {
    if (e.target === $("settings-overlay")) closeSettings();
  });
  $("autostart-switch").addEventListener("change", (e) =>
    onAutostartToggle((e.target as HTMLInputElement).checked),
  );
  $("anim-switch").addEventListener("change", (e) =>
    onAnimToggle((e.target as HTMLInputElement).checked),
  );
  $("fullscreen-switch").addEventListener("change", (e) =>
    onFullscreenToggle((e.target as HTMLInputElement).checked),
  );
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      invoke("fullscreen_set", { enabled: false }).catch(() => {});
    }
  });
  $("app-version").addEventListener("click", openAbout);
  $("about-close").addEventListener("click", closeAbout);
  $("about-overlay").addEventListener("click", (e) => {
    if (e.target === $("about-overlay")) closeAbout();
  });
  $("copy-node-id").addEventListener("click", (e) => {
    if (nodeInfo) copyText(nodeInfo.pubkey, e.currentTarget as HTMLElement);
  });
  $("about-copy").addEventListener("click", (e) => {
    if (nodeInfo) copyText(nodeInfo.pubkey, e.currentTarget as HTMLElement);
  });
  $("about-export").addEventListener("click", (e) =>
    exportHistory(e.currentTarget as HTMLElement),
  );
  $("node-switch").addEventListener("change", (e) =>
    setNodeEnabled((e.target as HTMLInputElement).checked),
  );
  $("unlink-btn").addEventListener("click", showUnlinkConfirm);
  $("unlink-cancel").addEventListener("click", resetUnlink);
  $("unlink-confirm").addEventListener("click", onUnlink);
  $("tut-next").addEventListener("click", tutNext);
  $("tut-back").addEventListener("click", tutBack);
  tutPage = 0;
  renderTutorial();

  try {
    const username = await invoke<string | null>("restore_session");
    if (username !== null) enterApp(username || "-");
    else if (readFlag(HIDE_TUTORIAL_KEY)) startLogin();
    else showScreen("tutorial");
  } catch {
    if (readFlag(HIDE_TUTORIAL_KEY)) startLogin();
    else showScreen("tutorial");
  }
  listen<PingEntry>("ping-log", (e) => recordPing(e.payload));
  listen("node-reauth", () => {
    clearCycleTimer();
    stopAnimation();
    startLogin();
  });
  listen("node-key-warning", () => {
    $("node-key-warn").classList.remove("hidden");
  });
  tower.onHeight = (h: number) => {
    netHeightValue = h;
    if (netMode) $("height-value").textContent = h.toLocaleString("en-US");
  };
  checkForUpdates();
});
