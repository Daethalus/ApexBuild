// The icon in the tray (macOS: the menu bar), where the app stays while its window is closed.
import { app, Menu, nativeImage, Tray } from "electron";

export type TrayActions = { open: () => void; quit: () => void };

const mac = process.platform === "darwin";

function trayImage(file: string) {
  const source = nativeImage.createFromPath(file);
  const sized = (size: number) => source.resize({ width: size, height: size, quality: "best" });
  // Windows and Linux scale the icon to their tray; macOS shows it in the size it has.
  if (!mac) return sized(32);
  const image = sized(18);
  image.addRepresentation({ scaleFactor: 2, width: 36, height: 36, dataURL: sized(36).toDataURL() });
  return image;
}

/** The caller keeps the result: an icon that is garbage collected disappears. */
export function createTray(icon: string, actions: TrayActions): Tray {
  const tray = new Tray(trayImage(icon));
  tray.setToolTip(app.name);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { id: "open", label: `Open ${app.name}`, click: actions.open },
      { type: "separator" },
      { id: "quit", label: "Quit", click: actions.quit },
    ]),
  );
  // On macOS a click opens the menu.
  if (!mac) tray.on("click", actions.open);
  return tray;
}
