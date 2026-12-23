// Small updates. The installed app is a shell that rarely changes; the part that does (engine, models, screens) is a
// few megabytes and can be swapped without a new installer. This file decides what may run. It has no Electron in it.
//
// An update is two files: update.json, a list of every file with its hash, signed with a key only the release has, and
// update.pack, the files themselves. Nothing is used unless the signature and every hash are right, both when it is
// installed and again each time the app opens.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const MAX = 60 * 1024 * 1024;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const V = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const OK_PATH = /^(package\.json|(electron|dist)\/[A-Za-z0-9_\-./]+)$/;
const cmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

/** The list inside a signed update.json, or null if anything about it is wrong. */
function readList(text, publicKey) {
  try {
    const o = JSON.parse(text);
    if (typeof o.list !== "string" || typeof o.sig !== "string") return null;
    if (!crypto.verify(null, Buffer.from(o.list), publicKey, Buffer.from(o.sig, "base64"))) return null;
    const m = JSON.parse(o.list);
    if (!V.test(m.version) || !Number.isInteger(m.shell) || !Array.isArray(m.files) || !m.files.length || !/^[0-9a-f]{64}$/.test(m.pack?.sha256) || !(m.pack.size > 0 && m.pack.size < MAX)) return null;
    for (const f of m.files) if (!OK_PATH.test(f.path) || f.path.split("/").some((p) => p === ".." || p === "." || p === "") || !Number.isInteger(f.size) || f.size < 0 || !/^[0-9a-f]{64}$/.test(f.sha256)) return null;
    if (m.files.reduce((s, f) => s + f.size, 0) > MAX) return null;
    for (const need of ["package.json", "electron/main.cjs", "electron/preload.cjs", "electron/server.cjs", "dist/index.html"]) if (!m.files.some((f) => f.path === need)) return null;
    return m;
  } catch { return null; }
}

/** Are the files in this folder exactly the ones on the list? */
function intact(dir, m) {
  try { return m.files.every((f) => { const b = fs.readFileSync(path.join(dir, f.path)); return b.length === f.size && sha(b) === f.sha256; }); } catch { return false; }
}

class Updates {
  /** @param o {dir, builtIn, shell, key} where updates are kept, the version inside the installer, the shell number, the public key */
  constructor(o) { Object.assign(this, o); }
  get stateFile() { return path.join(this.dir, "state.json"); }
  state() { try { const s = JSON.parse(fs.readFileSync(this.stateFile, "utf8")); return { good: s.good ?? [], bad: s.bad ?? [], tries: s.tries ?? {} }; } catch { return { good: [], bad: [], tries: {} }; } }
  save(s) { fs.mkdirSync(this.dir, { recursive: true }); const t = this.stateFile + ".new"; fs.writeFileSync(t, JSON.stringify(s)); fs.renameSync(t, this.stateFile); }

  /** The newest version that may run, or null for the one inside the installer. */
  choose() {
    let names = []; try { names = fs.readdirSync(this.dir).filter((n) => V.test(n)); } catch { return null; }
    const s = this.state();
    for (const v of names.sort(cmp).reverse()) {
      if (cmp(v, this.builtIn) <= 0) break;
      if (s.bad.includes(v)) continue;
      if (!s.good.includes(v) && (s.tries[v] ?? 0) >= 2) { this.markBad(v); continue; }
      const dir = path.join(this.dir, v);
      let m = null; try { m = readList(fs.readFileSync(path.join(dir, "update.json"), "utf8"), this.key); } catch {}
      if (!m || m.version !== v || m.shell !== this.shell || !intact(dir, m)) continue;
      return { version: v, dir, trial: !s.good.includes(v) };
    }
    return null;
  }
  markTry(v) { const s = this.state(); s.tries[v] = (s.tries[v] ?? 0) + 1; this.save(s); }
  markBad(v) { const s = this.state(); if (!s.bad.includes(v)) s.bad.push(v); s.good = s.good.filter((x) => x !== v); this.save(s); }
  /** It opened. Keep it and the good one before it; older ones go. */
  markGood(v) {
    const s = this.state(); if (!s.good.includes(v)) s.good.push(v); delete s.tries[v]; s.good.sort(cmp); const keep = s.good.slice(-2);
    try { for (const n of fs.readdirSync(this.dir)) if ((V.test(n) && !keep.includes(n) && cmp(n, v) < 0) || n.startsWith(".new-")) fs.rmSync(path.join(this.dir, n), { recursive: true, force: true }); } catch {}
    s.good = keep; this.save(s);
  }

  /** What a signed list offers this computer: small, or needing the full installer. */
  offer(text, current) {
    const m = readList(text, this.key);
    if (!m || cmp(m.version, current) <= 0) return null;
    if (this.state().bad.includes(m.version)) return { version: m.version, small: false, failed: true };
    return { version: m.version, small: m.shell === this.shell, size: m.pack.size };
  }
  /** Check everything, then put it in place in one move, so a power cut leaves the old version or the new one, never half. */
  install(text, pack, current) {
    const m = readList(text, this.key);
    if (!m) throw new Error("the update is not signed by us");
    if (m.shell !== this.shell) throw new Error("this update needs the full download");
    if (cmp(m.version, current) <= 0) throw new Error("this update is not newer");
    if (pack.length !== m.pack.size || sha(pack) !== m.pack.sha256) throw new Error("the download is damaged");
    const all = zlib.gunzipSync(pack, { maxOutputLength: MAX }), tmp = path.join(this.dir, `.new-${process.pid}-${Date.now()}`), to = path.join(this.dir, m.version);
    try {
      let at = 0;
      for (const f of m.files) { const b = all.subarray(at, at + f.size); at += f.size; const p = path.join(tmp, f.path); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, b); }
      if (at !== all.length || !intact(tmp, m)) throw new Error("the download is damaged");
      fs.writeFileSync(path.join(tmp, "update.json"), text);
      fs.rmSync(to, { recursive: true, force: true }); fs.renameSync(tmp, to);
    } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    const s = this.state(); delete s.tries[m.version]; this.save(s);
    return m.version;
  }
}
module.exports = { Updates, readList, cmp, MAX };
