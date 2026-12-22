// Loaded before the page paints, so there is no flash of the wrong theme. Dark unless the person chose otherwise.
(() => {
  let t = "dark"; try { t = JSON.parse(localStorage.getItem("gpushare.prefs"))?.theme ?? t; } catch { /* first visit */ }
  if (t === "system") t = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  // First visit: explain the site before anything else. If storage is blocked we could never remember that, so skip it.
  try {
    if (/^\/(rooms(\.html)?|index\.html)?$/.test(location.pathname) && !localStorage.getItem("gpushare.welcomed")) { localStorage.setItem("gpushare.probe", "1"); localStorage.removeItem("gpushare.probe"); location.replace("/welcome" + location.search + location.hash); }
  } catch { /* blocked */ }
})();
