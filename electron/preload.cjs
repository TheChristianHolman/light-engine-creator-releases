const { contextBridge, ipcRenderer } = require("electron");
const arg = (name) => (process.argv.find((a) => a.startsWith(`--le-${name}=`)) || "").split("=").slice(1).join("=");
contextBridge.exposeInMainWorld("le", {
  desktop: true, site: arg("site"), version: arg("version"),
  /** send one DMX universe over the network as Art-Net. host is an IPv4 address; universe is 1-based */
  artnet: (host, universe, data, risky) => ipcRenderer.send("le-artnet", String(host), Number(universe), data, risky || []),
  /** this version has the watchdog that switches fog and lasers off if the app freezes */
  guard: true,
  /** keep this computer awake while a night runs */
  awake: (on) => ipcRenderer.send("le-awake", !!on),
  /** a night that starts by itself needs a computer that is not asleep. The screen may switch off */
  stayUp: (on) => ipcRenderer.send("le-stay-up", !!on),
  /** open with the computer: ask, or set. null where that is not possible */
  atLogin: (on) => ipcRenderer.invoke("le-at-login", on),
  /** the screen died and is open again: ready to carry the night on */
  back: () => ipcRenderer.send("le-back"),
  /** the phone remote: a code and PIN for one phone, what the phones show, and what they press */
  remote: { invite: () => ipcRenderer.invoke("le-remote-invite"), stopInvite: () => ipcRenderer.send("le-remote-stop-invite"), state: (s) => ipcRenderer.send("le-remote-state", s), drop: (id) => ipcRenderer.send("le-remote-drop", id), close: () => ipcRenderer.send("le-remote-close"),
    on: (cb) => { ipcRenderer.removeAllListeners("le-remote"); ipcRenderer.on("le-remote", (_e, m) => cb(m)); } },
  /** the video wall: Resolume, spoken to by its own small program */
  wall: { connect: (host, port) => ipcRenderer.send("le-wall", { type: "connect", host: String(host), port: Number(port) }), close: () => ipcRenderer.send("le-wall", { type: "close" }), do: (a) => ipcRenderer.send("le-wall", { type: "do", a }),
    find: (port) => ipcRenderer.invoke("le-wall-ask", { what: "find", port: Number(port) || 8080 }), thumb: (id, last) => ipcRenderer.invoke("le-wall-ask", { what: "thumb", id: String(id), last: String(last) }),
    on: (cb) => { ipcRenderer.removeAllListeners("le-wall"); ipcRenderer.on("le-wall", (_e, s) => cb(s)); } },
  /** ShowXpress over the network: its buttons by name */
  sx: { save: (name, files) => ipcRenderer.invoke("le-save-show", { name: String(name), files }), find: () => ipcRenderer.invoke("le-sx-find"), connect: (host, port) => ipcRenderer.send("le-sx", { type: "connect", host: String(host), port: Number(port) }), password: (p) => ipcRenderer.send("le-sx", { type: "password", password: String(p) }), close: () => ipcRenderer.send("le-sx", { type: "close" }),
    do: (name, on, wait, others) => ipcRenderer.send("le-sx", { type: "do", name: String(name), on: !!on, wait: Number(wait) || 0, others: (others || []).map(String) }), on: (cb) => { ipcRenderer.removeAllListeners("le-sx"); ipcRenderer.on("le-sx", (_e, s) => cb(s)); },
    watch: (on) => ipcRenderer.send("le-sx", { type: "watch", on: !!on }), hand: (cb) => { ipcRenderer.removeAllListeners("le-sx-hand"); ipcRenderer.on("le-sx-hand", (_e, h) => cb(h)); } },
  /** the live colours of the wall: watch a screen of this computer, or ask the wall computer */
  eye: { screens: () => ipcRenderer.invoke("le-eye-screens"), watch: (screen) => ipcRenderer.send("le-eye", { screen }), ask: (host) => ipcRenderer.send("le-eye", { host: String(host) }), stop: () => ipcRenderer.send("le-eye", {}),
    on: (rgb, state) => { ipcRenderer.removeAllListeners("le-eye-rgb"); ipcRenderer.removeAllListeners("le-eye-state"); ipcRenderer.on("le-eye-rgb", (_e, d) => rgb(d)); ipcRenderer.on("le-eye-state", (_e, s) => state(s)); } },
  /** a wall on an HDMI cable: the screens of this computer, and filling one with the app's own visuals */
  hdmi: { list: () => ipcRenderer.invoke("le-hdmi-list"), open: (s) => ipcRenderer.send("le-hdmi", s), close: () => ipcRenderer.send("le-hdmi", null), now: (n) => ipcRenderer.send("le-hdmi-now", n),
    add: () => ipcRenderer.invoke("le-clips-add"), remove: (id) => ipcRenderer.send("le-clips-remove", String(id)),
    pic: (cb) => { ipcRenderer.removeAllListeners("le-hdmi-pic"); ipcRenderer.on("le-hdmi-pic", (_e, d) => cb(d)); },
    on: (state, changed) => { ipcRenderer.removeAllListeners("le-hdmi-state"); ipcRenderer.removeAllListeners("le-hdmi-changed"); ipcRenderer.on("le-hdmi-state", (_e, s) => state(s)); ipcRenderer.on("le-hdmi-changed", () => changed()); } },
  /** make this computer the one that runs the video wall. The app opens again as that */
  wallComputer: () => ipcRenderer.send("le-wall-computer"),
  /** switch the pretend lighting box on or off. cb gets each universe exactly as it arrived over the network */
  virtual: (on) => ipcRenderer.invoke("le-virtual", !!on),
  onVirtual: (cb) => { ipcRenderer.removeAllListeners("le-virtual-dmx"); ipcRenderer.on("le-virtual-dmx", (_e, universe, data) => cb(universe, data)); },
  /** look for lighting boxes on the network */
  find: () => ipcRenderer.invoke("le-find"),
  /** is this box still answering? null when this computer cannot tell */
  alive: (host) => ipcRenderer.invoke("le-alive", String(host)),
  /** the page is on the screen: a new version that says this is kept */
  ready: () => ipcRenderer.send("le-ready"),
  /** is there an update this app can take by itself? */
  updateCheck: () => ipcRenderer.invoke("le-update-check").catch(() => null),
  /** fetch it, check it, and open again on it */
  updateInstall: () => ipcRenderer.invoke("le-update-install"),
  systemAudio: true,
  /** macOS: "granted", "denied", "not-determined" ... for hearing this computer's own sound */
  soundAccess: () => ipcRenderer.invoke("le-sound-access"),
  openSoundSettings: () => ipcRenderer.invoke("le-sound-settings"),
});
