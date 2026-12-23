// The watchdog. A separate program whose only job is to switch fog and lasers off if the app stops talking.
// While one of them is running, the app tells it so with every frame, together with the same frame made safe.
// If the app freezes, crashes or is killed, the messages stop, and this sends the safe frame to the lighting box itself.
const dgram = require("node:dgram");
const QUIET_MS = 500;
let armed = null, last = 0;
const out = dgram.createSocket("udp4"); out.on("error", () => {});
function packet(universe, data) {
  const p = Buffer.alloc(18 + 512); p.write("Art-Net\0", 0, "latin1"); p.writeUInt16LE(0x5000, 8); p.writeUInt16BE(14, 10);
  p[12] = 0; p[13] = 0; p.writeUInt16LE(universe - 1, 14); p.writeUInt16BE(512, 16); Buffer.from(data, "base64").copy(p, 18, 0, 512); return p; // sequence 0: take this whatever came before
}
function makeSafe(done) {
  const a = armed; armed = null; if (!a) { if (done) done(); return; }
  let n = 0; const go = () => { for (const [u, d] of Object.entries(a.safe)) out.send(packet(Number(u), d), 6454, a.host, () => {}); if (++n < 6) setTimeout(go, 60); else if (done) done(); }; go();
}
process.on("message", (m) => {
  if (!m) return;
  if (m.type === "on") { last = Date.now(); armed = { host: m.host, safe: { ...(armed && armed.host === m.host ? armed.safe : {}), [m.universe]: m.safe } }; }
  else if (m.type === "off") { if (armed) { delete armed.safe[m.universe]; if (!Object.keys(armed.safe).length) armed = null; } }
});
setInterval(() => { if (armed && Date.now() - last > QUIET_MS) { makeSafe(); try { process.send({ type: "tripped" }); } catch { /* the app is gone */ } } }, 50);
process.on("disconnect", () => makeSafe(() => process.exit(0)));
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => makeSafe(() => process.exit(0)));
try { process.send({ type: "ready" }); } catch { /* started by hand */ }
