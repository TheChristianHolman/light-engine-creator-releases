// Light Engine Creator desktop shell. Shows the launcher, starts the app's own local server
// (this computer only), then opens the instrument. Runs the same on Windows, macOS and Linux.
const { app, BrowserWindow, dialog, session, shell } = require("electron");
const { fork } = require("node:child_process");
const path = require("node:path");
const pkg = require("../package.json");

const SITE = process.env.LE_SITE || pkg.leSite || "";
const net = require("node:net");
// The app must open at the same address every launch: the licence, settings and saved nights are stored
// against it. So it takes the first free port from this short fixed list, which in practice is the first.
const PORTS = [47815, 47816, 47817, 47818];
const free = (port) => new Promise((resolve) => { const s = net.createServer(); s.once("error", () => resolve(false)); s.listen(port, "127.0.0.1", () => s.close(() => resolve(true))); });
async function pickPort() { for (const p of PORTS) if (await free(p)) return p; return 0; }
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

function allowHardware(ses) {
  const ok = new Set(["media", "midi", "midiSysex", "serial", "clipboard-sanitized-write", "fullscreen"]);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(ok.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ok.has(permission));
  ses.setDevicePermissionHandler(() => true);
  // The app asks for "the DMX box": prefer an FTDI-based box (ENTTEC and compatibles), else the first port.
  ses.on("select-serial-port", (event, ports, _wc, callback) => {
    event.preventDefault();
    const pick = ports.find((p) => p.vendorId === "1027") || ports[0];
    callback(pick ? pick.portId : "");
  });
}

async function main() {
  const splash = new BrowserWindow({ width: 560, height: 380, frame: false, transparent: true, resizable: false, show: false, alwaysOnTop: true, skipTaskbar: true });
  splash.loadFile(path.join(__dirname, "launcher.html"), { query: { v: pkg.version } });
  splash.once("ready-to-show", () => splash.show());
  allowHardware(session.defaultSession);
  const started = Date.now();
  let port;
  try { port = await startServer(); } catch (e) { console.error(e); app.quit(); return; }
  const win = new BrowserWindow({
    width: 1500, height: 980, minWidth: 1024, minHeight: 700, show: false, backgroundColor: "#86867f", title: "Light Engine Creator",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), additionalArguments: [`--le-site=${SITE}`, `--le-version=${pkg.version}`], backgroundThrottling: false },
  });
  win.setMenuBarVisibility(false);
  // While a night runs the page asks not to be closed, so a stray click cannot end a show. Without this
  // handler that request silently blocks the window from ever closing. Ask the person instead.
  win.webContents.on("will-prevent-unload", (event) => {
    const choice = process.env.LE_TEST_CLOSE ? 1 : dialog.showMessageBoxSync(win, {
      type: "question", buttons: ["Keep the night running", "End the night and close"], defaultId: 0, cancelId: 0,
      message: "A night is running", detail: "Closing now ends the night. Everything recorded so far is kept, and the app will offer to close it out next time it opens.",
    });
    if (choice === 1) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: "deny" }; });
  await win.loadURL(`http://127.0.0.1:${port}/`);
  setTimeout(() => { win.show(); if (!splash.isDestroyed()) splash.close(); }, Math.max(0, 1400 - (Date.now() - started)));
}

app.setName("Light Engine Creator");
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.whenReady().then(main);
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => { try { server && server.kill(); } catch {} });
}
