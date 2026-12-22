const { contextBridge } = require("electron");
const arg = (name) => (process.argv.find((a) => a.startsWith(`--le-${name}=`)) || "").split("=").slice(1).join("=");
contextBridge.exposeInMainWorld("le", { desktop: true, site: arg("site"), version: arg("version") });
