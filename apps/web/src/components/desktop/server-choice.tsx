import { LaptopIcon, ServerIcon } from "lucide-react";

import { DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { desktopApp } from "@/lib/desktop";

/** In the desktop app, which server its window shows. Nothing in a browser. */
export function ServerChoiceItems() {
  const app = desktopApp();
  if (!app) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem
        checked={app.local}
        className="py-2"
        closeOnClick
        onCheckedChange={() => void app.useLocal()}
      >
        <LaptopIcon />
        Use this computer
      </DropdownMenuCheckboxItem>
      <DropdownMenuItem className="py-2" onClick={() => void app.connect()}>
        <ServerIcon />
        Connect to a server…
      </DropdownMenuItem>
    </>
  );
}

/**
 * The same for pages without the user menu. Someone who has no account on the
 * server they connected to has no other way back.
 */
export function ServerChoice() {
  const app = desktopApp();
  if (!app) return null;
  const link = "underline underline-offset-4 hover:text-foreground";
  return (
    <p className="text-center text-muted-foreground text-xs">
      {!app.local && (
        <>
          <button className={link} onClick={() => void app.useLocal()} type="button">
            Use this computer
          </button>
          {" · "}
        </>
      )}
      <button className={link} onClick={() => void app.connect()} type="button">
        {app.local ? "Connect to a server" : "Connect to another server"}
      </button>
    </p>
  );
}
