const { contextBridge, ipcRenderer } = require("electron");
const arg = (name) => (process.argv.find((a) => a.startsWith(`--le-${name}=`)) || "").split("=").slice(1).join("=");
contextBridge.exposeInMainWorld("le", {
  desktop: true, site: arg("site"), version: arg("version"),
  /** send one DMX universe over the network as Art-Net. host is an IPv4 address; universe is 1-based */
  artnet: (host, universe, data) => ipcRenderer.send("le-artnet", String(host), Number(universe), data),
});
