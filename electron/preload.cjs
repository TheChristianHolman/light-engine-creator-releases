const { contextBridge, ipcRenderer } = require("electron");
const arg = (name) => (process.argv.find((a) => a.startsWith(`--le-${name}=`)) || "").split("=").slice(1).join("=");
contextBridge.exposeInMainWorld("le", {
  desktop: true, site: arg("site"), version: arg("version"),
  /** send one DMX universe over the network as Art-Net. host is an IPv4 address; universe is 1-based */
  artnet: (host, universe, data) => ipcRenderer.send("le-artnet", String(host), Number(universe), data),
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
