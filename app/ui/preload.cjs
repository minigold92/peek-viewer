const { contextBridge, ipcRenderer, webUtils } = require('electron');

const CHANNELS = new Set([
  'state', 'select', 'back', 'forward', 'open-rev', 'compare', 'compare-off', 'split', 'focus-pane', 'swap-panes',
  'pin', 'remove', 'clear', 'open-external', 'reveal', 'copy-path', 'reload', 'note', 'toggle-top', 'toggle-lock',
  'draft', 'open-paths', 'open-dialog', 'setup', 'bounds', 'overlay', 'context-menu',
]);
const EVENTS = new Set(['state', 'command', 'mru']);

contextBridge.exposeInMainWorld('peek', {
  invoke: (channel, ...args) => (CHANNELS.has(channel) ? ipcRenderer.invoke(channel, ...args) : Promise.reject(new Error(`unknown channel ${channel}`))),
  on: (name, cb) => {
    if (EVENTS.has(name)) ipcRenderer.on(name, (_e, payload) => cb(payload));
  },
  pathForFile: (file) => webUtils.getPathForFile(file),
  platform: process.platform,
});
