// Light Engine Creator desktop shell. Shows the launcher, starts the app's own local server
// (this computer only), then opens the instrument. Runs the same on Windows, macOS and Linux.
const { powerSaveBlocker, app, BrowserWindow, desktopCapturer, dialog, ipcMain, session, shell, systemPreferences } = require("electron");
const dgram = require("node:dgram");
const os = require("node:os");
const { fork } = require("node:child_process");
const path = require("node:path");
const pkg = require("../package.json");

const SITE = process.env.LE_SITE || pkg.leSite || "";
const net = require("node:net");
// The app must open at the same address every launch: the licence, settings and saved nights are stored
// against it. So it takes the first free port from this short fixed list, which in practice is the first.
const PORTS = [47815, 47816, 47817, 47818];
const free = (port) => new Promise((resolve) => { const s = net.createServer(); s.once("error", () => resolve(false)); s.listen(port, "127.0.0.1", () => s.close(() => resolve(true))); });
async function pickPort() {
  // straight after an update the version before it may still be letting go of the address
  if (process.argv.includes("--le-again")) for (let i = 0; i < 40 && !(await free(PORTS[0])); i++) await new Promise((r) => setTimeout(r, 125));
  for (const p of PORTS) if (await free(p)) return p; return 0; }
let server = null;

async function startServer() {
  const want = await pickPort();
  return new Promise((resolve, reject) => {
    server = fork(path.join(__dirname, "server.cjs"), [], {
      env: { ...process.env, LOCAL_APP: "1", PORT: String(want), NODE_ENV: "production", DATA_DIR: path.join(app.getPath("userData"), "data"), APP_DIST: path.join(__dirname, "..", "dist") },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    server.on("message", (m) => { if (m && m.type === "listening") resolve(m.port); });
    server.on("exit", (code) => reject(new Error(`engine server stopped (${code})`)));
    setTimeout(() => reject(new Error("engine server did not start")), 20000);
  });
}

// DMX over the network. One socket on the Art-Net port does everything: sends to nodes, hears their replies
// when the app looks for them, and receives the app's own data when the virtual lights are switched on.
// Only plain IPv4 addresses on the local network are accepted, and only DMX-sized data.
let udp = null, udpReady = null, artSeq = 0, virtualOn = false, mainWin = null;
const found = new Map();
const LOCAL_V4 = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|2\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|127\.0\.0\.1|255\.255\.255\.255)$/;
const str = (b, from, len) => { const end = b.indexOf(0, from); return b.toString("latin1", from, Math.min(end < 0 ? from + len : end, from + len)).replace(/[^\x20-\x7e]/g, "").trim(); };
function socket() {
  if (udpReady) return udpReady;
  udpReady = new Promise((resolve) => {
    const s = dgram.createSocket({ type: "udp4", reuseAddr: true });
    s.on("error", () => { if (!udp) { // the port is taken by another lighting program: fall back to send-only
      const out = dgram.createSocket("udp4"); out.on("error", () => {}); out.bind(() => { try { out.setBroadcast(true); } catch {} udp = out; udp.sendOnly = true; resolve(udp); });
    } });
    s.on("message", (msg, from) => {
      if (msg.length < 12 || msg.toString("latin1", 0, 7) !== "Art-Net") return;
      const op = msg.readUInt16LE(8);
      if (op === 0x2100 && msg.length >= 108) found.set(from.address, { address: from.address, name: str(msg, 44, 64) || str(msg, 26, 18) || "lighting box", outputs: msg.length > 173 ? msg[173] : 0 });
      else if (op === 0x5000 && virtualOn && from.address === "127.0.0.1" && msg.length >= 20 && mainWin && !mainWin.isDestroyed()) {
        const len = Math.min(msg.readUInt16BE(16), msg.length - 18, 512);
        mainWin.webContents.send("le-virtual-dmx", msg.readUInt16LE(14) + 1, new Uint8Array(msg.subarray(18, 18 + len)));
      }
    });
    s.bind(6454, () => { try { s.setBroadcast(true); } catch {} udp = s; resolve(udp); });
  });
  return udpReady;
}
// ---- the phone remote. Nothing listens on the network until someone presses "connect a phone" ----
const { Remote } = require("./remote.cjs");
const remote = new Remote((m) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("le-remote", m); });
ipcMain.handle("le-remote-invite", async () => { try { await remote.open(); return remote.invite(); } catch (e) { return { error: e && e.code === "EADDRINUSE" ? "busy" : "failed" }; } });
ipcMain.on("le-remote-state", (_e, s) => remote.push(s));
ipcMain.on("le-remote-stop-invite", () => remote.stopInvite());
ipcMain.on("le-remote-drop", (_e, id) => remote.drop(String(id)));
ipcMain.on("le-remote-close", () => remote.close());

// ---- the video wall. Its own program, started the first time a room needs it, and started again if it ever stops ----
let wall = null, wallAt = null, askN = 0; const asks = new Map();
function wallProgram() {
  if (wall || app.isQuitting) return wall;
  const w = fork(path.join(__dirname, "wall.cjs"), [], { stdio: ["ignore", "ignore", "ignore", "ipc"] }); wall = w;
  w.on("message", (m) => { if (!m) return; if (m.type === "state" && mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("le-wall", m.state); if (m.type === "answer" && asks.has(m.n)) { asks.get(m.n)(m.v); asks.delete(m.n); } });
  w.on("error", () => {}); w.on("exit", () => { if (wall !== w) return; wall = null; for (const f of asks.values()) f(null); asks.clear(); if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("le-wall", { on: false }); if (wallAt && !app.isQuitting) setTimeout(() => toWall(wallAt), 1000); });
  return w;
}
function toWall(m) { const w = wallProgram(); if (w) try { w.send(m); } catch { /* it is about to be started again */ } }
ipcMain.on("le-wall", (_e, m) => {
  if (!m || !["connect", "close", "do"].includes(m.type)) return;
  if (m.type === "connect") { if (!LOCAL_V4.test(m.host) || m.host.startsWith("255.")) return; wallAt = m; } else if (m.type === "close") { wallAt = null; if (!wall) return; } else if (!wallAt) return;
  toWall(m);
});
ipcMain.handle("le-wall-ask", (_e, q) => new Promise((done) => { const n = ++askN, t = setTimeout(() => { asks.delete(n); done(null); }, 25000); asks.set(n, (v) => { clearTimeout(t); done(v); }); toWall({ type: "ask", n, what: q && q.what, port: q && q.port, id: q && q.id, last: q && q.last }); }));

// ---- ShowXpress on the network. The password stays on this computer, out of the room file and the reports ----
const { ShowXpress, findSx } = require("./sx.cjs"); let sxLook = null;
ipcMain.handle("le-sx-find", () => (sxLook = sxLook || findSx().catch(() => []).finally(() => { sxLook = null; })));
const SX = () => path.join(app.getPath("userData"), "showxpress.json"), sxPassword = () => { try { return String(JSON.parse(require("node:fs").readFileSync(SX(), "utf8")).password || ""); } catch { return ""; } };
// A new show for ShowXpress, saved as a new folder in Downloads. Never over anything that is there, and never inside ShowXpress's own folder.
ipcMain.handle("le-save-show", async (_e, m) => {
  const fsp = require("node:fs/promises"); try {
    const name = String((m && m.name) || "").replace(/[^\p{L}\p{N} _-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60), files = Object.entries((m && m.files) || {}); if (!name || !files.length || files.length > 5000) return { error: "empty" };
    for (const [p, t] of files) if (typeof t !== "string" || t.length > 4e6 || !/\.(ini|txt|scex)$/.test(p) || p.split("/").some((x) => !x || /^\.+$|[<>:"\\|?*\x00-\x1f]/.test(x))) return { error: "name" };
    const base = app.getPath("downloads"); let dir = "", made = false; for (let n = 1; n < 100 && !made; n++) { dir = path.join(base, n === 1 ? name : `${name} ${n}`); try { await fsp.mkdir(dir); made = true; } catch (e) { if (e.code !== "EEXIST") throw e; } } if (!made) return { error: "full" };
    for (const [p, t] of files) { const to = path.join(dir, ...p.split("/")); await fsp.mkdir(path.dirname(to), { recursive: true }); await fsp.writeFile(to, t, { flag: "wx" }); }
    return { folder: path.basename(dir) };
  } catch { return { error: "write" }; }
});
let sx = null, sxState = null, sxWatch = false; const sxTell = (s) => { sxState = s; if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("le-sx", s); };
ipcMain.on("le-sx", (_e, m) => {
  if (!m) return;
  if (m.type === "password") { try { require("node:fs").writeFileSync(SX(), JSON.stringify({ password: String(m.password || "").replace(/[|\r\n]/g, "").slice(0, 80) }), { mode: 0o600 }); } catch { /* asked again next time */ } if (sx && sx.at) sx.connect({ ...sx.at, password: sxPassword() }); }
  else if (m.type === "connect") { const port = Number(m.port) || 7348; if (!LOCAL_V4.test(m.host) || m.host.startsWith("255.") || port < 1 || port > 65535) return; if (!sx) { sx = new ShowXpress(sxTell); sx.watching = sxWatch; sx.onHand = (name, on) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("le-sx-hand", { name, on }); }; } if (sx.at && sx.at.host === m.host && sx.at.port === port) { if (sxState) sxTell(sxState); return; } sx.connect({ host: m.host, port, password: sxPassword() }); }
  else if (m.type === "watch") { sxWatch = !!m.on; if (sx) sx.watch(sxWatch); }
  else if (m.type === "close") { if (sx) sx.close(); }
  else if (m.type === "do" && sx) sx.do(String(m.name).slice(0, 200), !!m.on, Number(m.wait) || 0, Array.isArray(m.others) ? m.others.slice(0, 200).map((x) => String(x).slice(0, 200)) : []);
});

// ---- the live picture on the wall, as colours only (eye.cjs) ----
const { Eye, Teller, Asker, screens } = require("./eye.cjs");
const toMain = (ch, v) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, v); };
let eye = null, asker = null; const eyeFrame = (d) => toMain("le-eye-rgb", new Uint8Array(d)), eyeState = (s) => toMain("le-eye-state", s);
const screenOf = (s) => (s && typeof s === "object" ? { id: String(s.id).slice(0, 80), name: String(s.name).slice(0, 80), display: String(s.display || "").slice(0, 40), kind: s.kind === "window" ? "window" : "screen" } : null);
ipcMain.handle("le-eye-screens", () => screens());
ipcMain.on("le-eye", (_e, m) => {
  if (!m) return; const s = screenOf(m.screen);
  if (s) { if (asker) asker.stop(); eye = eye || new Eye(eyeFrame, eyeState); void eye.watch(s); }
  else if (m.host) { if (eye) eye.stop(); asker = asker || new Asker(eyeFrame, eyeState); asker.ask(String(m.host)); }
  else { if (eye) eye.stop(); if (asker) asker.stop(); }
});
// ---- a wall on an HDMI cable, filled by the app itself (hdmi.cjs) ----
const { Hdmi } = require("./hdmi.cjs"); let hdmi = null;
const hdmiOn = () => (hdmi = hdmi || new Hdmi(() => mainWin, (s) => toMain("le-hdmi-state", s), eyeFrame, () => toMain("le-hdmi-changed"), (d) => toMain("le-hdmi-pic", new Uint8Array(d))));
const num = (v, a, b, or) => (Number.isFinite(Number(v)) ? Math.max(a, Math.min(b, Number(v))) : or);
ipcMain.handle("le-hdmi-list", () => hdmiOn().list());
ipcMain.on("le-hdmi", (_e, m) => { if (m && m.id) hdmiOn().open({ id: String(m.id).slice(0, 40), name: String(m.name).slice(0, 80), w: num(m.w, 0, 1e5, 0), h: num(m.h, 0, 1e5, 0) }); else if (hdmi) hdmi.close(); });
const playOf = (p) => (p && typeof p === "object" ? { n: num(p.n, 0, 1e9, 0), id: String(p.id).slice(0, 60), kind: ["scene", "video", "image", "words"].includes(p.kind) ? p.kind : "scene", scene: String(p.scene || "").slice(0, 30), src: /^[a-f0-9]{16}$/.test(p.src) ? p.src : "", words: String(p.words || "").slice(0, 80), beats: num(p.beats, 0, 512, 0), font: /^[a-z0-9-]{1,24}$/.test(p.font) ? p.font : "" } : null);
ipcMain.on("le-hdmi-now", (e, n) => { if (!hdmi || !n || !mainWin || e.sender !== mainWin.webContents) return; const rgb = (c) => [0, 1, 2].map((i) => num(c && c[i], 0, 255, 0)); hdmi.show({ part: String(n.part).slice(0, 12), bpm: num(n.bpm, 0, 300, 0), next: num(n.next, -2000, 5000, 0), at: num(n.at, 0, 1e7, 0), energy: num(n.energy, 0, 1, 0), build: num(n.build, -1, 1, -1), fade: num(n.fade, 0, 5, 0.6), play: playOf(n.play), soon: playOf(n.soon), colours: (Array.isArray(n.colours) && n.colours.length ? n.colours : [[60, 90, 255]]).slice(0, 2).map(rgb), light: num(n.light, 0, 1, 1), black: !!n.black, still: !!n.still, pic: !!n.pic }); });
const clips = require("./clips.cjs");
ipcMain.handle("le-clips-add", (e) => (mainWin && e.sender === mainWin.webContents ? clips.add(mainWin) : { got: [], failed: [] }));
ipcMain.on("le-clips-remove", (e, id) => { if (mainWin && e.sender === mainWin.webContents) clips.remove(id); });
// ---- "this computer runs the video wall": the app opens as the eye and nothing else ----
const fs = require("node:fs"), ROLE = () => path.join(app.getPath("userData"), "wall-computer.json");
const role = () => { try { return JSON.parse(fs.readFileSync(ROLE(), "utf8")); } catch { return null; } };
const reopen = () => { const args = process.argv.slice(1).filter((a) => a !== "--le-again").concat("--le-again"); app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE, args } : { args }); app.exit(0); };
ipcMain.on("le-wall-computer", () => { try { fs.writeFileSync(ROLE(), "{}"); } catch { return; } reopen(); });
function watcher(cfg) {
  const save = () => { try { fs.writeFileSync(ROLE(), JSON.stringify(cfg)); } catch { /* chosen again next time */ } };
  const win = new BrowserWindow({ width: 900, height: 720, minWidth: 720, minHeight: 520, backgroundColor: "#dcdcd6", title: "Light Engine Creator, wall computer", webPreferences: { preload: path.join(__dirname, "watcher-preload.cjs"), backgroundThrottling: false } }); win.setMenuBarVisibility(false);
  let st = { ok: false, why: "" }, shown = 0; const mine = Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === "IPv4" && !a.internal && LOCAL_V4.test(a.address)).map((a) => a.address);
  const tell = () => { if (!win.isDestroyed()) win.webContents.send("le-w", { ...st, screen: cfg.screen || null, askers: [...new Set([...teller.askers.values()].map((a) => a.address))], busy: teller.busy, mine, login: canLogin && app.getLoginItemSettings().openAtLogin, mac: process.platform === "darwin" }); }, canLogin = process.platform !== "linux";
  const teller = new Teller(() => tell()), look = new Eye((d) => { teller.send(d); if (Date.now() - shown > 120 && !win.isDestroyed()) { shown = Date.now(); win.webContents.send("le-w", { rgb: new Uint8Array(d) }); } }, (s) => { st = s; tell(); });
  ipcMain.handle("le-w-screens", () => screens()); ipcMain.on("le-w-hello", tell); ipcMain.on("le-w-choose", (_e, s) => { cfg.screen = screenOf(s); save(); st = { ok: false, why: "" }; void look.watch(cfg.screen); tell(); });
  ipcMain.on("le-w-login", (_e, on) => { if (canLogin) app.setLoginItemSettings({ openAtLogin: !!on }); tell(); }); ipcMain.on("le-w-leave", () => { try { fs.unlinkSync(ROLE()); } catch { /* already gone */ } if (canLogin) app.setLoginItemSettings({ openAtLogin: false }); reopen(); });
  win.on("closed", () => app.quit()); void win.loadFile(path.join(__dirname, "watcher.html")); if (cfg.screen) void look.watch(cfg.screen);
}

// Fog and lasers only leave this computer while the watchdog (guard.cjs, a separate program) is up and watching.
let guard = null, guardOk = false; const risky = new Set();
/** outputs the watchdog had to switch off. Each stays off until it has been let go of, so nothing comes back by itself when a frozen app wakes up */
const latched = new Set();
let seenAt = 0;
const trip = () => { for (const k of risky) latched.add(k); risky.clear(); };
function startGuard() {
  if (app.isQuitting) return;
  const g = fork(path.join(__dirname, "guard.cjs"), [], { stdio: ["ignore", "ignore", "ignore", "ipc"] }); guard = g;
  g.on("message", (m) => { if (m && m.type === "ready") guardOk = true; if (m && m.type === "tripped") trip(); });
  g.on("error", () => {}); g.on("exit", () => { guardOk = false; trip(); if (guard === g) setTimeout(startGuard, 1000); });
}
/** data with the risky channels put out, unless the watchdog has just been told about them */
function guarded(host, universe, data, channels) {
  const list = Array.isArray(channels) ? channels.filter((c) => Number.isInteger(c) && c >= 0 && c < data.length) : [], key = `${host} ${universe}`;
  if (!list.length) { latched.delete(key); if (risky.delete(key) && guardOk) try { guard.send({ type: "off", universe }); } catch {} return data; }
  const safe = Buffer.alloc(512); Buffer.from(data).copy(safe); for (const c of list) safe[c] = 0;
  // this process may be the one that froze: then the watchdog has already acted, whatever order the messages arrive in
  if (risky.has(key) && Date.now() - seenAt > 400) trip();
  seenAt = Date.now();
  if (!guardOk || latched.has(key)) return safe.subarray(0, data.length); // after a trip, everything has to be let go of first
  try { guard.send({ type: "on", host, universe, safe: safe.toString("base64") }); } catch { return safe.subarray(0, data.length); }
  risky.add(key); return data;
}
ipcMain.on("le-artnet", async (_e, host, universe, raw, channels) => {
  if (!LOCAL_V4.test(host) || !(universe >= 1 && universe <= 16) || !raw || raw.length > 512) return;
  const s = await socket(), data = guarded(host, universe, raw, channels);
  const len = Math.max(2, data.length + (data.length % 2));
  const p = Buffer.alloc(18 + len);
  p.write("Art-Net\0", 0, "latin1"); p.writeUInt16LE(0x5000, 8); p.writeUInt16BE(14, 10);
  p[12] = (artSeq = (artSeq % 255) + 1); p[13] = 0; p.writeUInt16LE(universe - 1, 14); p.writeUInt16BE(len, 16);
  Buffer.from(data).copy(p, 18);
  s.send(p, 6454, host, () => {});
});
// virtual lights: a pretend lighting box inside the app. It only ever hears this computer.
ipcMain.handle("le-virtual", async (_e, on) => { const s = await socket(); virtualOn = !!on && !s.sendOnly; return { on: virtualOn, blocked: !!s.sendOnly }; });
// Whether macOS will let this app hear the computer's own sound, and a shortcut to the setting that decides it.
// macOS ties that permission to the exact build, so it has to be given again after an update.
ipcMain.handle("le-sound-access", () => (process.platform === "darwin" ? systemPreferences.getMediaAccessStatus("screen") : "granted"));
ipcMain.handle("le-sound-settings", () => shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"));
const pollPacket = () => { const p = Buffer.alloc(14); p.write("Art-Net\0", 0, "latin1"); p.writeUInt16LE(0x2000, 8); p.writeUInt16BE(14, 10); return p; };
// Every network this computer is on, by its own "everyone" address. The general one only leaves through one of
// them, usually Wi-Fi, so a box on the network cable would never be asked.
const everyone = () => {
  const out = new Set(["255.255.255.255", "2.255.255.255", "10.255.255.255"]);
  for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) {
    if (i.internal || (i.family !== "IPv4" && i.family !== 4)) continue;
    const a = i.address.split(".").map(Number), m = i.netmask.split(".").map(Number);
    out.add(a.map((x, k) => (x & m[k]) | (~m[k] & 255)).join("."));
  }
  return [...out];
};
// is one box still there? true, false, or null when this computer cannot hear replies
ipcMain.handle("le-alive", async (_e, host) => {
  if (!LOCAL_V4.test(String(host))) return null;
  const s = await socket();
  if (s.sendOnly) return null;
  found.delete(host);
  s.send(pollPacket(), 6454, host, () => {});
  for (let i = 0; i < 15 && !found.has(host); i++) await new Promise((r) => setTimeout(r, 100));
  return found.has(host);
});
// look for lighting boxes on the network: ask everyone, wait a moment, report who answered
ipcMain.handle("le-find", async () => {
  const s = await socket();
  if (s.sendOnly) return { blocked: true, boxes: [] };
  found.clear();
  for (const to of everyone()) s.send(pollPacket(), 6454, to, () => {});
  await new Promise((r) => setTimeout(r, 1800));
  return { blocked: false, boxes: [...found.values()] };
});

function allowHardware(ses) {
  const ok = new Set(["media", "display-capture", "midi", "midiSysex", "serial", "clipboard-sanitized-write", "fullscreen", "screen-wake-lock"]);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(ok.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ok.has(permission));
  ses.setDevicePermissionHandler(() => true);
  // The app asks for "the DMX box": prefer an FTDI-based box (ENTTEC and compatibles), else any USB port. Never a
  // Bluetooth or built-in port, which would open happily with nothing on the end of it.
  ses.on("select-serial-port", (event, ports, _wc, callback) => {
    event.preventDefault();
    const pick = ports.find((p) => p.vendorId === "1027") || ports.find((p) => p.vendorId);
    callback(pick ? pick.portId : "");
  });
}

async function main() {
  const wallOnly = role(); if (wallOnly) return watcher(wallOnly);
  const splash = new BrowserWindow({ width: 560, height: 380, frame: false, transparent: true, resizable: false, show: false, alwaysOnTop: true, skipTaskbar: true });
  splash.loadFile(path.join(__dirname, "launcher.html"), { query: { v: pkg.version } });
  splash.once("ready-to-show", () => splash.show());
  allowHardware(session.defaultSession); clips.start();
  const started = Date.now();
  let port;
  try { port = await startServer(); } catch (e) { console.error(e); app.quit(); return; }
  const win = new BrowserWindow({
    width: 1500, height: 980, minWidth: 1024, minHeight: 700, show: false, backgroundColor: "#1f1f1e", title: "Light Engine Creator",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), additionalArguments: [`--le-site=${SITE}`, `--le-version=${pkg.version}`], backgroundThrottling: false },
  });
  mainWin = win; win.on("closed", () => app.quit()); // the eye has a window of its own, which nobody can see to close
  // "listen to this computer": hand the page the sound this computer is playing, for the in-app demo
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ["screen"] }).then((sources) => (sources.length ? callback({ video: sources[0], audio: "loopback" }) : callback({}))).catch(() => callback({}));
  });
  win.setMenuBarVisibility(false);
  // While a night runs the page asks not to be closed, so a stray click cannot end a show. Without this
  // handler that request silently blocks the window from ever closing. Ask the person instead.
  let ending = false;
  win.webContents.on("will-prevent-unload", (event) => {
    const choice = process.env.LE_TEST_CLOSE ? 1 : dialog.showMessageBoxSync(win, {
      type: "question", buttons: ["Keep the night running", "End the night and close"], defaultId: 0, cancelId: 0,
      message: "A night is running", detail: "Closing now ends the night. If the lights are live they go to the house look, and everything recorded is saved.",
    });
    if (choice !== 1) { app.isQuitting = false; return; }
    // end it the way the end button does, then close. A page that does not answer is closed anyway
    if (ending) return; ending = true; const bye = () => { if (!win.isDestroyed()) win.destroy(); };
    const late = setTimeout(bye, 12000); win.webContents.executeJavaScript("window.leEnd ? window.leEnd() : undefined").catch(() => {}).then(() => setTimeout(() => { clearTimeout(late); bye(); }, 1500)); // a moment for the report to leave
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith(`http://127.0.0.1:${port}/`)) e.preventDefault(); });
  // The screen of the app can die while the rest lives on, for instance when the graphics driver gives up. Open it again and let a running night carry on.
  let falls = [];
  win.webContents.on("render-process-gone", (_e, d) => {
    if (app.isQuitting || d.reason === "clean-exit" || win.isDestroyed()) return; const now = Date.now(); falls = falls.filter((t) => now - t < 600000); falls.push(now);
    if (falls.length > 4) { dialog.showMessageBox(win, { type: "error", message: "The app keeps stopping", detail: "Restart this computer, then open Light Engine Creator again. Your room and nights are kept." }); return; }
    setTimeout(async () => { if (win.isDestroyed()) return; try { await win.loadURL(`http://127.0.0.1:${port}/?back`); } catch (e) { console.error(e); } }, 150 * falls.length);
  });
  // some ways of hearing this computer only open when a person asked. Someone did, before the screen died
  ipcMain.on("le-back", (e) => { if (e.sender === win.webContents && falls.length) win.webContents.executeJavaScript("window.leBack && window.leBack()", true).catch(() => {}); });
  await win.loadURL(`http://127.0.0.1:${port}/`);
  setTimeout(() => { win.show(); if (!splash.isDestroyed()) splash.close(); }, Math.max(0, 1400 - (Date.now() - started)));
}

// A laptop that goes to sleep takes the lights with it, so it is kept awake while a night runs, whatever window is in front.
let awake = null; ipcMain.on("le-awake", (_e, on) => { if (on && awake === null) awake = powerSaveBlocker.start("prevent-display-sleep"); if (!on && awake !== null) { powerSaveBlocker.stop(awake); awake = null; } });
let up = null; ipcMain.on("le-stay-up", (_e, on) => { if (on && up === null) up = powerSaveBlocker.start("prevent-app-suspension"); if (!on && up !== null) { powerSaveBlocker.stop(up); up = null; } });
ipcMain.handle("le-at-login", (_e, on) => { if (process.platform === "linux") return null; if (typeof on === "boolean") app.setLoginItemSettings({ openAtLogin: on }); return app.getLoginItemSettings().openAtLogin; });
app.setName("Light Engine Creator");
// lets macOS hand over the sound the computer is playing (needs macOS 13 or newer and screen recording permission)
app.commandLine.appendSwitch("enable-features", "MacLoopbackAudioForScreenShare");
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.whenReady().then(main);
  app.on("window-all-closed", () => app.quit());
  startGuard();
  app.on("before-quit", () => { app.isQuitting = true; });
  // only once the windows are really gone: quitting can still be answered with "keep the night running"
  app.on("will-quit", () => { try { remote.close(); } catch {} try { server && server.kill(); } catch {} try { guard && guard.disconnect(); } catch {} try { wall && wall.disconnect(); } catch {} try { sx && sx.close(); } catch {} });
}
