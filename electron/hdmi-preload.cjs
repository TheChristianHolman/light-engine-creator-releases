const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("wall", { on: (cb) => ipcRenderer.on("le-hdmi-now", (_e, n) => cb(n)), rgb: (d) => ipcRenderer.send("le-hdmi-rgb", d), pic: (d) => ipcRenderer.send("le-hdmi-pic", d), say: (w) => ipcRenderer.send("le-hdmi-say", w) });
