// Loaded into Electron before the app (`electron -r`). Keeps the tray icon and
// its menu for the tests: Electron has no way to ask for them.
const { Tray } = require("electron");

const { setContextMenu } = Tray.prototype;
Tray.prototype.setContextMenu = function (menu) {
  globalThis.tray = { icon: this, menu };
  return setContextMenu.call(this, menu);
};
