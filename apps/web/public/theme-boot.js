// Apply the saved theme before React/CSS so the first paint is correct.
// An external file (not inline) so the browser build's strict CSP needs no
// script hash and no 'unsafe-inline'.
(function () {
  var dark = false;
  try {
    var saved = window.localStorage.getItem("gumply:theme");
    dark =
      saved === "dark" ||
      (saved !== "light" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);
  } catch (error) {
    dark = false;
  }
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
})();
