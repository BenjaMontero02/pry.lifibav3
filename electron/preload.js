const { contextBridge, ipcRenderer } = require("electron");

const INVOKE_CHANNELS = new Set([
  "config:get-source-path",
  "config:set-source-path",
  "config:pick-source-path",
  "config:list-source-photos",
  "config:get-index-settings",
  "config:set-index-settings",
  "sourcepad:get-watch-status",
  "sourcepad:rescan",
  "index:get-status",
  "index:clear",
  "photos:open-external",
  "photos:import-from-folder",
  "photos:cancel-import",
  "player:set-preview-photos",
  "player:get-preview-photos",
  "player:navigate",
  "player:get-screensaver",
  "player:set-screensaver",
  "player:get-screensaver-photos",
  "player:set-scan-prompt",
  "print:list-printers",
  "print:get-printer-options",
  "print:set-printers",
  "print:enqueue",
  "print:get-queue",
  "print:cancel-job",
  "print:cancel-queued",
  "print:retry-job",
  "print:move-job",
  "print:clear-finished",
  "print:test-page",
  "print:test-queue",
  "print:printer-command",
  "print:get-job-state",
  "phone-camera:start",
  "phone-camera:stop",
  "phone-camera:answer",
  "phone-camera:relay-state",
  "phone-camera:open-network-settings"
]);
const EVENT_CHANNELS = new Set([
  "python:progress",
  "player:preview-photos",
  "player:active-index",
  "player:screensaver",
  "player:scan-prompt",
  "sourcepad:changed",
  "sourcepad:watch-error",
  "sourcepad:thumbnail-progress",
  "photos:import-progress",
  "print:queue-changed",
  "phone-camera:offer",
  "phone-camera:changed",
  "phone-camera:frame",
  "phone-camera:command"
]);
const PYTHON_ACTIONS = new Set(["ping", "index_photos", "find_player", "preview_face"]);

function assertAllowed(value, allowed, type) {
  if (!allowed.has(value)) {
    throw new Error(`Unsupported ${type}: ${String(value)}`);
  }
}

contextBridge.exposeInMainWorld("desktopApi", {
  ping: () => ipcRenderer.invoke("python:request", { action: "ping", data: {} }),
  sendToPython: (action, data = {}) => {
    assertAllowed(action, PYTHON_ACTIONS, "Python action");
    return ipcRenderer.invoke("python:request", { action, data });
  },
  invoke: (channel, payload) => {
    assertAllowed(channel, INVOKE_CHANNELS, "IPC channel");
    return ipcRenderer.invoke(channel, payload);
  },
  on: (channel, listener) => {
    assertAllowed(channel, EVENT_CHANNELS, "IPC event");
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  }
});
