const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("pi", {
  send: (index, op, value) => ipcRenderer.invoke("control", index, op, value),
  listen: (fn) => ipcRenderer.on("update", (_, index, data) => fn(index, data)),
});
