import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import "@astryxdesign/theme-neutral/fonts.css";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-neutral/theme.css";
import { App } from "./App";
import { isDesktop } from "./platform/desktop";
import "./styles.css";

// A reload of the page discards each change that is not saved, so the keys and the menu that reload do nothing.
window.addEventListener(
  "keydown",
  (e) => {
    const key = e.key.toLowerCase();
    if (key === "f5" || ((e.ctrlKey || e.metaKey) && key === "r")) e.preventDefault();
  },
  true,
);
// The menu of the web view has a reload row. Text fields keep their menu, which has none.
if (isDesktop) {
  window.addEventListener("contextmenu", (e) => {
    const on = e.target instanceof Element ? e.target.closest("input, textarea, [contenteditable]") : null;
    if (!on) e.preventDefault();
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Theme theme={neutralTheme} mode="dark">
      <App />
    </Theme>
  </StrictMode>,
);
