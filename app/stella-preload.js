const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("pilot", {
  transcript: (fn) => ipcRenderer.on("stella:transcript", (_, text) => fn(text)),
  send: (op, data) => ipcRenderer.invoke("stella:action", op, data),
  watch: (fn) => ipcRenderer.on("stella:event", (_, data) => fn(data)),
});
