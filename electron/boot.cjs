// The part of the app that only a new installer can change. It opens the newest version that passes its checks: the one
// inside the installer, or a small update that arrived since. A version that does not open is dropped for good and the
// app comes back on the last one that worked. If this file, updates.cjs, the key, Electron or the packaging changes,
// raise leShell in package.json: older installs are then sent to the full download.
const { app, ipcMain, net } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { Updates, MAX } = require("./updates.cjs");
const pkg = require("../package.json");

app.setName("Light Engine Creator");
const FROM = process.env.LE_UPDATES || "https://github.com/TheChristianHolman/light-engine-creator-releases/releases/latest/download";
let key = ""; try { key = fs.readFileSync(path.join(__dirname, "update-key.pem"), "utf8"); } catch {}
const ups = new Updates({ dir: path.join(app.getPath("userData"), "updates"), builtIn: pkg.version, shell: pkg.leShell, key });

function again() {
  const args = process.argv.slice(1).filter((a) => a !== "--le-again").concat("--le-again");
  app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE, args } : { args });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  let run = null; try { run = ups.choose(); } catch (e) { console.error("updates:", e); }
  const current = run ? run.version : pkg.version;
  let opened = false, giveUp = null;
  const failed = (why) => {
    if (opened || !run || !run.trial) return;
    opened = true; clearTimeout(giveUp);
    console.error(`version ${run.version} did not open (${why}); going back`);
    try { ups.markBad(run.version); } catch {}
    again(); app.exit(0);
  };
  // the page says so itself, once it is really on the screen
  ipcMain.on("le-ready", () => { if (opened) return; opened = true; clearTimeout(giveUp); if (run) try { ups.markGood(run.version); } catch {} });

  const get = async (name, limit) => {
    const r = await net.fetch(`${FROM}/${name}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`the update could not be downloaded (${r.status})`);
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > limit) throw new Error("the download is damaged");
    return b;
  };
  ipcMain.handle("le-update-check", async () => { try { return ups.offer((await get("update.json", 2e6)).toString("utf8"), current); } catch { return null; } });
  let busy = false;
  ipcMain.handle("le-update-install", async () => {
    if (busy) return { ok: false, error: "already updating" };
    busy = true;
    try {
      const list = (await get("update.json", 2e6)).toString("utf8");
      if (!ups.offer(list, current)?.small) throw new Error("this update needs the full download");
      ups.install(list, await get("update.pack", MAX), current);
      again(); setTimeout(() => app.quit(), 150);
      return { ok: true };
    } catch (e) { busy = false; return { ok: false, error: String(e?.message ?? e) }; }
  });

  if (run && run.trial) {
    ups.markTry(run.version);
    giveUp = setTimeout(() => failed("nothing on screen after a minute"), 60000);
    app.on("before-quit", () => failed("it closed before it opened"));
    process.on("uncaughtException", (e) => { console.error(e); failed("it crashed"); });
  }
  try { require(run ? path.join(run.dir, "electron", "main.cjs") : "./main.cjs"); }
  catch (e) { if (!run || !run.trial) throw e; console.error(e); failed("it could not be loaded"); }
}
