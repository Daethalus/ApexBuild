import "./lib/insecure-context";
import "./globals.css";

import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";

import { setSessionLostHandler } from "./lib/api-client";
import { closeOnBack } from "./lib/mobile";
import { setAppRouter } from "./router/instance";
import { routes } from "./routes";

const router = createBrowserRouter(routes);
setAppRouter(router);

// The loaders read who is signed in and send a signed-out visitor to /login.
setSessionLostHandler(() => {
  if (router.state.revalidation === "idle" && router.state.navigation.state === "idle") {
    void router.revalidate();
  }
});

closeOnBack();

createRoot(document.getElementById("root")!).render(<RouterProvider router={router} />);
