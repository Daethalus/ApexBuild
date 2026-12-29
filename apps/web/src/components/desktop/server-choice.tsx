import { LaptopIcon, ServerIcon } from "lucide-react";

import { DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { desktopApp } from "@/lib/desktop";
import { mobileApp } from "@/lib/mobile";

/** In the desktop and the mobile app, which server they show. Nothing in a browser. */
export function ServerChoiceItems() {
  const desktop = desktopApp();
  const app = desktop ?? mobileApp();
  if (!app) return null;
  return (
    <>
      <DropdownMenuSeparator />
      {desktop && (
        <DropdownMenuCheckboxItem
          checked={desktop.local}
          className="py-2"
          closeOnClick
          onCheckedChange={() => void desktop.useLocal()}
        >
          <LaptopIcon />
          Use this computer
        </DropdownMenuCheckboxItem>
      )}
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
  const desktop = desktopApp();
  const app = desktop ?? mobileApp();
  if (!app) return null;
  const link = "underline underline-offset-4 hover:text-foreground";
  return (
    <p className="text-center text-muted-foreground text-xs">
      {desktop && !desktop.local && (
        <>
          <button className={link} onClick={() => void desktop.useLocal()} type="button">
            Use this computer
          </button>
          {" · "}
        </>
      )}
      <button className={link} onClick={() => void app.connect()} type="button">
        {desktop?.local ? "Connect to a server" : "Connect to another server"}
      </button>
    </p>
  );
}
