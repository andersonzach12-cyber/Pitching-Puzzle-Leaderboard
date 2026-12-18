// Site-wide tab bar, injected at the bottom of each page's header band so the
// tabs live in one place: Pitch Leaderboards (hover for the pitch types),
// Delivery Visualizer, Comparison.
(function () {
  window.USCORE_BUILD = Object.assign(window.USCORE_BUILD || {}, { nav: true });
  const header = document.querySelector("header.page-header");
  if (!header) return;

  const PITCHES = [
    ["FF", "4-Seam Fastball"], ["SI", "Sinker"], ["FC", "Cutter"], ["CH", "Changeup"],
    ["FS", "Splitter"], ["FO", "Forkball"], ["CU", "Curveball"], ["KC", "Knuckle Curve"],
    ["CS", "Slow Curve"], ["SL", "Slider"], ["ST", "Sweeper"], ["SV", "Slurve"],
  ];
  const path = location.pathname.split("/").pop() || "index.html";
  const params = new URLSearchParams(location.search);
  const current = path === "leaderboard.html" && !params.get("player_id") ? params.get("pitch") || "FF" : null;
  const active = path === "leaderboard.html" ? "leaderboard" : path === "delivery.html" ? "delivery" : path === "compare.html" ? "compare" : "";

  const nav = document.createElement("nav");
  nav.className = "site-nav";
  nav.setAttribute("aria-label", "Main");
  nav.innerHTML = `
    <div class="nav-item nav-drop">
      <a class="nav-link${active === "leaderboard" ? " is-active" : ""}" href="leaderboard.html">Pitch Leaderboards</a>
      <button type="button" class="nav-caret" aria-label="Show pitch types" aria-haspopup="true" aria-expanded="false">\u25be</button>
      <div class="nav-menu" role="menu">
        ${PITCHES.map(([code, name]) =>
          `<a role="menuitem" href="leaderboard.html?pitch=${code}"${current === code ? " class=\"is-current\"" : ""}>${name}</a>`).join("")}
      </div>
    </div>
    <a class="nav-link${active === "delivery" ? " is-active" : ""}" href="delivery.html">Delivery Visualizer</a>
    <a class="nav-link${active === "compare" ? " is-active" : ""}" href="compare.html">Comparison</a>
  `;
  header.appendChild(nav);

  // Touch and keyboard: the caret opens and closes the menu (hover and focus
  // do it too, via CSS).
  const drop = nav.querySelector(".nav-drop");
  const caret = nav.querySelector(".nav-caret");
  caret.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = drop.classList.toggle("open");
    caret.setAttribute("aria-expanded", String(open));
  });
  document.addEventListener("click", (e) => {
    if (!drop.contains(e.target)) { drop.classList.remove("open"); caret.setAttribute("aria-expanded", "false"); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { drop.classList.remove("open"); caret.setAttribute("aria-expanded", "false"); }
  });
})();
