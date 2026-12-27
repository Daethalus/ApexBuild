import { createContext, useContext } from "react";

/**
 * How the server runs (docs/architecture.md §2). `local` is the desktop app's:
 * one owner account that is signed in automatically, so everything about
 * signing in and out is hidden.
 */
export type AppMode = "local" | "server";

export const AppModeContext = createContext<AppMode>("server");

export const useAppMode = (): AppMode => useContext(AppModeContext);
