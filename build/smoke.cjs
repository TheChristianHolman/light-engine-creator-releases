// Opens the packaged app the way a customer would, and checks its engine answers. Run by the build on
// Windows, macOS and Linux, so an installer that cannot start never gets published.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

function findApp() {
  const rel = path.join(__dirname, "..", "release");
  for (const d of fs.readdirSync(rel)) {
    const dir = path.join(rel, d);
    if (!fs.statSync(dir).isDirectory()) continue;
    if (process.platform === "darwin" && d.startsWith("mac")) {
      const app = fs.readdirSync(dir).find((f) => f.endsWith(".app"));
      if (app) return path.join(dir, app, "Contents", "MacOS", app.replace(/\.app$/, ""));
    }
    if (process.platform === "win32" && d === "win-unpacked") return path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".exe") && !/uninstall/i.test(f)));
    if (process.platform === "linux" && d === "linux-unpacked") return path.join(dir, fs.readdirSync(dir).find((f) => { try { return !f.includes(".") && fs.statSync(path.join(dir, f)).isFile() && (fs.statSync(path.join(dir, f)).mode & 0o111) && !/chrome|crashpad/.test(f); } catch { return false; } }));
  }
  throw new Error("no packaged app found in release/");
}
const get = (p) => new Promise((resolve) => { const r = http.get({ host: "127.0.0.1", port: 47815, path: p, timeout: 2000 }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b })); }); r.on("error", () => resolve(null)); r.on("timeout", () => { r.destroy(); resolve(null); }); });

(async () => {
  const exe = findApp();
  console.log("opening", exe);
  const args = process.platform === "linux" ? ["--no-sandbox"] : [];
  const child = spawn(exe, args, { stdio: "inherit" });
  let exited = null; child.on("exit", (c) => { exited = c; });
  let ok = false;
  for (let i = 0; i < 45 && exited === null && !ok; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const h = await get("/api/health");
    const page = h && h.status === 200 ? await get("/") : null;
    ok = !!page && page.status === 200 && /<div id="root"/.test(page.body);
  }
  try { child.kill(); } catch {}
  if (!ok) { console.error(exited !== null ? `the app closed by itself (code ${exited})` : "the app's engine never answered"); process.exit(1); }
  console.log("the packaged app opened and its engine answered");
  process.exit(0);
})();
