import "./theme";
import "./styles.css";
import React from "react";
import { BrowserRouter } from "react-router";
import { createRoot } from "react-dom/client";
import App from "./App";
import { parseView } from "./routing";

// Restore an internal deep link after a same-tab OIDC redirect. No external
// URLs or API routes are accepted, including when tab storage is modified.
try {
  const stored = sessionStorage.getItem("omnichat.signInView");
  sessionStorage.removeItem("omnichat.signInView");
  if (stored && location.pathname === "/" && !location.search) {
    const { path, time } = JSON.parse(stored);
    const target = new URL(path, location.origin);
    if (
      target.origin === location.origin &&
      parseView(target.pathname) &&
      Date.now() - time < 10 * 60_000
    )
      history.replaceState(null, "", target.href);
  }
} catch {
  /* Fall back to the home view. */
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);
