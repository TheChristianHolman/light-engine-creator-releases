// The venue's own clips and pictures for the wall. A chosen file is copied into the app's folder, so the wall still has it
// when the USB stick it came on has gone home. Pages reach a clip by a number only, never by a path.
const { app, dialog, protocol } = require("electron");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");

const SCHEME = "le-clip", TYPES = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
const PICTURE = /^(png|jpe?g|webp|gif)$/, ID = /^[a-f0-9]{16}$/;
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);
const folder = () => { const d = path.join(app.getPath("userData"), "wall-clips"); fs.mkdirSync(d, { recursive: true }); return d; };
const files = () => { try { return fs.readdirSync(folder()).filter((f) => ID.test(f.split(".")[0]) && TYPES[f.split(".")[1]]); } catch { return []; } };
const where = (id) => { if (!ID.test(id)) return null; const f = files().find((x) => x.startsWith(`${id}.`)); return f ? path.join(folder(), f) : null; };

/** hand out one file, or the piece of it a player asks for */
async function serve(req) {
  const head = { "Access-Control-Allow-Origin": "*", "Accept-Ranges": "bytes", "Cache-Control": "no-store" }, file = where(new URL(req.url).pathname.slice(1)); if (!file) return new Response("", { status: 404, headers: head });
  let size; try { size = (await fs.promises.stat(file)).size; } catch { return new Response("", { status: 404, headers: head }); }
  const want = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") || ""), last = want && !want[1] ? size - 1 : want && want[2] ? Math.min(size - 1, Number(want[2])) : size - 1, from = !want ? 0 : want[1] ? Number(want[1]) : Math.max(0, size - Number(want[2]));
  if (from > last || from >= size) return new Response("", { status: 416, headers: { ...head, "Content-Range": `bytes */${size}` } });
  return new Response(Readable.toWeb(fs.createReadStream(file, { start: from, end: last })), { status: want ? 206 : 200, headers: { ...head, "Content-Type": TYPES[path.extname(file).slice(1)], "Content-Length": String(last - from + 1), ...(want ? { "Content-Range": `bytes ${from}-${last}/${size}` } : {}) } });
}
const start = () => protocol.handle(SCHEME, serve);

/** ask for files and keep a copy of each. Tests hand in the paths, because nobody is there to answer the dialog */
async function add(win) {
  let paths = (process.env.LE_WALL_FILES || "").split(path.delimiter).filter(Boolean);
  if (!paths.length) { const r = await dialog.showOpenDialog(win, { title: "Clips and pictures for the wall", properties: ["openFile", "multiSelections"], filters: [{ name: "Video and pictures", extensions: Object.keys(TYPES) }] }); paths = r.canceled ? [] : r.filePaths; }
  const got = [], failed = [];
  for (const p of paths.slice(0, 60)) {
    const ext = path.extname(p).slice(1).toLowerCase(), name = path.basename(p, path.extname(p)).slice(0, 80); if (!TYPES[ext]) { failed.push({ name, why: "kind" }); continue; }
    const id = crypto.randomBytes(8).toString("hex"), to = path.join(folder(), `${id}.${ext}`);
    try { await fs.promises.copyFile(p, `${to}.part`); await fs.promises.rename(`${to}.part`, to); got.push({ id, name, kind: PICTURE.test(ext) ? "image" : "video" }); } catch (e) { fs.rm(`${to}.part`, { force: true }, () => {}); failed.push({ name, why: e && e.code === "ENOSPC" ? "full" : "read" }); }
  }
  return { got, failed };
}
function remove(id) { const f = where(String(id)); if (f) fs.rm(f, { force: true }, () => {}); }
module.exports = { start, add, remove, serve, where };
