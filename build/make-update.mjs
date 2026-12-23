// Makes the small update that installed apps can take without a new installer: out/update.json and out/update.pack.
// The private key comes from the UPDATE_KEY secret and is only ever used here. usage: node build/make-update.mjs <app folder> <out folder>
import crypto from "node:crypto"; import fs from "node:fs"; import path from "node:path"; import { createRequire } from "node:module"; import zlib from "node:zlib";
const [root, out] = process.argv.slice(2), pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
if (!process.env.UPDATE_KEY) { console.log("::warning::No UPDATE_KEY secret, so this release has installers only and no small update"); process.exit(0); }
const SHELL = new Set(["electron/boot.cjs", "electron/updates.cjs", "electron/update-key.pem"]), files = [];
const walk = (d) => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (!SHELL.has(p) && !p.endsWith(".map")) files.push([p, fs.readFileSync(path.join(root, p))]); } };
files.push(["package.json", Buffer.from(JSON.stringify({ name: pkg.name, version: pkg.version, private: true, leSite: pkg.leSite, leShell: pkg.leShell }))]);
walk("electron"); walk("dist");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex"), pack = zlib.gzipSync(Buffer.concat(files.map((f) => f[1])), { level: 9 });
const list = JSON.stringify({ version: pkg.version, shell: pkg.leShell, pack: { size: pack.length, sha256: sha(pack) }, files: files.map(([p, b]) => ({ path: p, size: b.length, sha256: sha(b) })) });
const text = JSON.stringify({ list, sig: crypto.sign(null, Buffer.from(list), process.env.UPDATE_KEY.trim() + "\n").toString("base64") });
// an installed app must accept it, or it must not go out
const { readList } = createRequire(import.meta.url)(path.resolve(root, "electron/updates.cjs"));
if (!readList(text, fs.readFileSync(path.join(root, "electron/update-key.pem"), "utf8"))) { console.error("::error::The UPDATE_KEY secret does not match the key inside the app"); process.exit(1); }
fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, "update.json"), text); fs.writeFileSync(path.join(out, "update.pack"), pack);
console.log(`small update ${pkg.version}: ${files.length} files, ${(pack.length / 1e6).toFixed(2)} MB`);
