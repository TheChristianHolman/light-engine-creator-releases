const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("eye", { rgb: (d) => ipcRenderer.send("le-eye-rgb", d) });
