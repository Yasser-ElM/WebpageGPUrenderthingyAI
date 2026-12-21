// Loaded before the page paints, so there is no flash of the wrong theme. Dark unless the person chose otherwise.
(() => {
  let t = "dark"; try { t = JSON.parse(localStorage.getItem("gpushare.prefs"))?.theme ?? t; } catch { /* first visit */ }
  if (t === "system") t = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.dataset.theme = t;
})();
