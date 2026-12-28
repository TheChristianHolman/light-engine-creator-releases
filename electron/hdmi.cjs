// A video wall on a cable: the wall's box is plugged into this computer by HDMI, so the computer sees it as one more
// screen. This fills that screen with the app's own visuals. It never covers the screen the app itself is on.
const { BrowserWindow, ipcMain, screen } = require("electron");
const path = require("node:path");
const TEST = process.env.LE_WALL_TEST === "1"; // test computers have one screen
const label = (d, i) => String(d.label || (d.internal ? "this computer's screen" : `screen ${i + 1}`)).slice(0, 80);
const size = (d) => ({ w: Math.round(d.size.width * d.scaleFactor), h: Math.round(d.size.height * d.scaleFactor) });

class Hdmi {
  /** state({ ok, why }), rgb(16 by 6 colours of what is on the wall), changed() when a screen comes or goes */
  constructor(main, state, rgb, changed, pic = () => {}) {
    this.main = main; this.state = state; this.win = null; this.want = null; this.said = "";
    ipcMain.on("le-hdmi-rgb", (e, d) => { if (this.win && e.sender === this.win.webContents && d && d.length === 288) rgb(Buffer.from(d)); });
    ipcMain.on("le-hdmi-pic", (e, d) => { if (this.win && e.sender === this.win.webContents && d && d.length < 400000) pic(Buffer.from(d)); });
    ipcMain.on("le-hdmi-say", (e, w) => { if (this.win && e.sender === this.win.webContents) { if (w === "fast" || w === "slow") this.fast = w === "fast"; else this.card = w === "card"; this.settle(); } }); // the graphics card cannot draw this
    const moved = () => { this.settle(); changed(); }; for (const ev of ["display-added", "display-removed", "display-metrics-changed"]) screen.on(ev, moved);
  }
  /** the screen the app is on is never the wall */
  home() { const m = this.main(); return m && !m.isDestroyed() ? screen.getDisplayMatching(m.getBounds()).id : screen.getPrimaryDisplay().id; }
  list() { const home = this.home(); return screen.getAllDisplays().map((d, i) => ({ id: String(d.id), name: label(d, i), ...size(d), home: d.id === home && !TEST })); }
  /** numbers given to screens can change when a cable is pulled, so it is found again by its name and size */
  find(want) { const all = screen.getAllDisplays(), at = all.findIndex((d) => String(d.id) === want.id); if (at >= 0) return all[at]; const like = all.filter((d, i) => label(d, i) === want.name && size(d).w === want.w && size(d).h === want.h); return like.length === 1 ? like[0] : null; }
  tell(ok, why) { const fast = ok && (!!this.fast || process.env.LE_WALL_FAST === "1"), s = `${ok} ${why} ${fast}`; if (s !== this.said) { this.said = s; this.state({ ok, why, fast }); } }
  open(want) { this.want = want; this.card = false; this.said = ""; clearInterval(this.t); this.t = setInterval(() => this.settle(), 1000); this.settle(); }
  close() { this.want = null; clearInterval(this.t); this.shut(); }
  shut() { const w = this.win; this.win = null; this.up = false; this.fast = false; if (w && !w.isDestroyed()) w.destroy(); }
  /** put the picture where it belongs, or take it away. When the cable goes, the computer moves windows to the screen that is left: never on top of the app */
  settle() {
    if (!this.want) return; const d = this.find(this.want), why = !d ? "gone" : d.id === this.home() && !TEST ? "home" : ""; if (why) { this.shut(); this.tell(false, why); return; }
    const w = this.win, b = d.bounds;
    if (w && !w.isDestroyed()) { const n = w.getBounds(); if (n.x !== b.x || n.y !== b.y || n.width !== b.width || n.height !== b.height) { w.setFullScreen(false); w.setBounds(b); w.setFullScreen(true); } if (this.up) this.tell(!this.card, this.card ? "card" : ""); return; }
    const n = new BrowserWindow({ ...b, show: false, frame: false, focusable: false, skipTaskbar: true, resizable: true, movable: true, hasShadow: false, backgroundColor: "#000000", title: "Video wall", webPreferences: { preload: path.join(__dirname, "hdmi-preload.cjs"), backgroundThrottling: false } });
    this.win = n; n.setMenuBarVisibility(false); n.setIgnoreMouseEvents(true); n.webContents.on("render-process-gone", () => { if (this.win === n) this.shut(); });
    n.loadFile(path.join(__dirname, "hdmi.html"), { query: { hz: String(Math.round(d.displayFrequency || 60)) } }).then(() => { if (this.win !== n) return; n.setBounds(b); n.showInactive(); n.setFullScreen(true); n.setAlwaysOnTop(true, "screen-saver"); this.up = true; if (this.now) n.webContents.send("le-hdmi-now", this.now); this.tell(true, ""); }).catch(() => { if (this.win === n) this.shut(); });
  }
  show(now) { this.now = now; if (this.win && this.up && !this.win.isDestroyed()) this.win.webContents.send("le-hdmi-now", now); }
}
module.exports = { Hdmi };
