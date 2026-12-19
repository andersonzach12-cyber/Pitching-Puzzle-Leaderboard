window.USCORE_BUILD = Object.assign(window.USCORE_BUILD || {}, { compare: true });
// uScore+ comparison: two pitchers on one movement chart (crosshair axes, one dot per pitch,
// every dot the same size), an optional arm-action overlay, and a pitch-by-pitch metric table.
// Self-contained: it loads its own data (Supabase for the current season, history.json for
// earlier ones, delivery.json for release points) and does not depend on app.js.

(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const PITCH_NAME = {
    FF: "Four-seamer", SI: "Sinker", FC: "Cutter", CH: "Changeup", FS: "Splitter", FO: "Forkball",
    CU: "Curveball", KC: "Knuckle curve", CS: "Slow curve", SL: "Slider", ST: "Sweeper", SV: "Slurve",
  };
  const PITCH_COLOR = {
    FF: "#c23a43", SI: "#dd8a2a", FC: "#7a5aa6", CH: "#3f9b5f", FS: "#1f9c9a", FO: "#2d6f8e",
    CU: "#2f6db5", KC: "#4b4fb0", CS: "#6f86b8", SL: "#b8860b", ST: "#c0509a", SV: "#8c6a4a",
  };
  const PITCH_ORDER = ["FF", "SI", "FC", "SL", "ST", "SV", "CU", "KC", "CS", "CH", "FS", "FO"];
  const SLOT_COLOR = { a: "#0f3d2b", b: "#7a1f3d" };           // pitcher identity: arm overlay, glyphs
  const ARSENAL_WEIGHTS = [0.5, 0.3, 0.2];
  const ARSENAL_CAP = 135;
  const BAR_MIN = 80, BAR_MAX = 135;
  const ARM_LEN = 2.35;                                         // shoulder-to-hand, ft (matches the visualizer)

  const state = {
    ready: false,
    delivery: null,                // delivery.json
    league: {},                    // season -> [rows]
    currentSeason: null,
    slots: { a: null, b: null },   // { id, season }
    hiddenTypes: new Set(),
    arm: false,
    cloud: true,
    rings: true,
  };

  // ------------------------------------------------------------------------
  // Data
  // ------------------------------------------------------------------------

  function norm(s) { return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(); }
  function displayName(n) { const p = String(n || "").split(","); return p.length > 1 ? `${p[1].trim()} ${p[0].trim()}` : String(n || ""); }
  function lastName(n) { return String(n || "").split(",")[0].trim(); }

  async function fetchCurrent() {
    const cfg = window.USCORE_CONFIG;
    const client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
    const PAGE = 1000, rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await client
        .from("pitch_metrics")
        .select("id, player_id, season, pitch_type, display_score, usage_rate, velo, ivb_in, horizontal_in, spin_rpm, active_spin_pct")
        .not("quotient", "is", null)
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...data);
      if (data.length < PAGE) break;
    }
    return rows;
  }

  function fetchJson(url) {
    return fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }

  async function loadAll() {
    const [delivery, bundle, current] = await Promise.all([
      fetchJson("delivery.json?v=1"),
      fetchJson("history.json"),
      fetchCurrent().catch((e) => { console.warn("current season fetch failed", e); return []; }),
    ]);
    if (!delivery) throw new Error("delivery.json is missing");
    state.delivery = delivery;

    const seasonsInCurrent = current.map((r) => r.season).filter((v) => v != null);
    state.currentSeason = seasonsInCurrent.length ? Math.max(...seasonsInCurrent) : delivery.seasons[delivery.seasons.length - 1];

    const add = (season, row) => { (state.league[season] = state.league[season] || []).push(row); };
    // Earlier seasons from the history bundle. The current season always comes from the live table.
    if (bundle) {
      Object.keys(bundle).forEach((pid) => bundle[pid].forEach((r) => {
        if (r.s >= state.currentSeason) return;
        add(r.s, { player_id: Number(pid), season: r.s, pitch_type: r.t, velo: r.v, ivb_in: r.i, horizontal_in: r.h, spin_rpm: r.sp, usage_rate: r.u, display_score: r.sc, active_spin_pct: null });
      }));
    }
    current.forEach((r) => add(state.currentSeason, { ...r, season: state.currentSeason }));

    // Index: pitcher -> season -> rows; ring averages per season/type
    state.byPlayer = {};
    state.avg = {};
    Object.keys(state.league).forEach((season) => {
      const sums = {};
      state.league[season].forEach((r) => {
        const pm = (state.byPlayer[r.player_id] = state.byPlayer[r.player_id] || {});
        (pm[season] = pm[season] || []).push(r);
        if (r.horizontal_in != null && r.ivb_in != null) {
          const s = (sums[r.pitch_type] = sums[r.pitch_type] || { h: 0, i: 0, n: 0 });
          s.h += r.horizontal_in; s.i += r.ivb_in; s.n += 1;
        }
      });
      state.avg[season] = {};
      Object.keys(sums).forEach((t) => { state.avg[season][t] = { x: sums[t].h / sums[t].n, y: sums[t].i / sums[t].n }; });
    });

    state.names = Object.keys(state.delivery.pitchers)
      .filter((id) => state.byPlayer[id])
      .map((id) => ({ id, name: state.delivery.pitchers[id].n, key: norm(state.delivery.pitchers[id].n.replace(",", " ")) }));
    state.ready = true;
  }

  function seasonsOf(id) {
    return Object.keys(state.byPlayer[id] || {}).map(Number).sort((a, b) => b - a);
  }

  function slotData(key) {
    const s = state.slots[key];
    if (!s) return null;
    const p = state.delivery.pitchers[s.id];
    const rows = ((state.byPlayer[s.id] || {})[s.season] || []).slice().sort((a, b) => (b.usage_rate || 0) - (a.usage_rate || 0));
    const del = p && p.s[String(s.season)] || null;
    return { key, id: s.id, season: s.season, name: p ? p.n : s.id, hand: p ? p.h : "", rows, del, color: SLOT_COLOR[key] };
  }

  function arsenalScore(rows) {
    const top = rows.map((r) => r.display_score).filter((v) => v != null).sort((a, b) => b - a).slice(0, 3);
    if (!top.length) return null;
    let num = 0, den = 0;
    top.forEach((s, i) => { num += ARSENAL_WEIGHTS[i] * Math.min(s, ARSENAL_CAP); den += ARSENAL_WEIGHTS[i]; });
    return num / den;
  }

  // ------------------------------------------------------------------------
  // Pickers
  // ------------------------------------------------------------------------

  function renderPickers() {
    const host = $("cmp-pickers");
    host.innerHTML = ["a", "b"].map((k) => {
      const sd = slotData(k);
      const glyph = k === "a" ? "is-circle" : "is-diamond";
      const picked = sd ? (() => {
        const yrs = seasonsOf(sd.id);
        return `<div class="cmp-picked"><span><strong>${esc(displayName(sd.name))}</strong><small>${sd.hand}HP</small></span>` +
          `<span><select data-slot="${k}" aria-label="Season for pitcher ${k.toUpperCase()}">${yrs.map((y) => `<option value="${y}"${y === sd.season ? " selected" : ""}>${y}</option>`).join("")}</select> ` +
          `<button type="button" class="cmp-clear" data-clear="${k}" aria-label="Remove pitcher">\u00d7</button></span></div>`;
      })() : "";
      return `<div class="cmp-slot" style="--slot:${SLOT_COLOR[k]}" data-slot="${k}">` +
        `<h3><i class="cmp-glyph ${glyph}"></i>Pitcher ${k.toUpperCase()}</h3>` +
        `<input type="search" data-search="${k}" placeholder="${sd ? "Change pitcher\u2026" : "Search a pitcher\u2026"}" autocomplete="off" aria-label="Search pitcher ${k.toUpperCase()}" />` +
        `<ul class="cmp-suggest" data-suggest="${k}" hidden></ul>${picked}</div>`;
    }).join("");

    host.querySelectorAll("input[data-search]").forEach((inp) => {
      const k = inp.dataset.search, ul = host.querySelector(`[data-suggest="${k}"]`);
      inp.addEventListener("input", () => {
        const toks = norm(inp.value).split(/[\s,]+/).filter(Boolean);
        if (!toks.length) { ul.hidden = true; return; }
        const hits = state.names.filter((n) => toks.every((t) => n.key.includes(t))).slice(0, 8);
        ul.innerHTML = hits.map((h) => {
          const yrs = seasonsOf(h.id);
          return `<li><button type="button" data-pick="${h.id}">${esc(displayName(h.name))}<em>${yrs[yrs.length - 1]}\u2013${yrs[0]}</em></button></li>`;
        }).join("") || `<li><button type="button" disabled>No match</button></li>`;
        ul.hidden = false;
      });
      ul.addEventListener("click", (ev) => {
        const b = ev.target.closest("[data-pick]");
        if (b) pickPitcher(k, b.dataset.pick);
      });
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { const b = ul.querySelector("[data-pick]"); if (b) pickPitcher(k, b.dataset.pick); }
        if (ev.key === "Escape") ul.hidden = true;
      });
    });
    host.querySelectorAll("select[data-slot]").forEach((sel) => sel.addEventListener("change", () => {
      state.slots[sel.dataset.slot].season = Number(sel.value);
      refresh();
    }));
    host.querySelectorAll("[data-clear]").forEach((b) => b.addEventListener("click", () => { state.slots[b.dataset.clear] = null; refresh(); }));
  }

  document.addEventListener("click", (ev) => {
    if (!ev.target.closest(".cmp-slot")) document.querySelectorAll(".cmp-suggest").forEach((u) => { u.hidden = true; });
  });

  function pickPitcher(k, id) {
    const yrs = seasonsOf(id);
    if (!yrs.length) return;
    const keep = state.slots[k === "a" ? "b" : "a"];
    // Match the other pitcher's season when this one has it: it makes the cloud and rings agree.
    const season = keep && yrs.includes(keep.season) ? keep.season : yrs[0];
    state.slots[k] = { id, season };
    refresh();
  }

  // ------------------------------------------------------------------------
  // Chart
  // ------------------------------------------------------------------------

  const DOT_R = 7;
  const RING_R = 6;

  function fmt(v, d = 1) { return v == null || Number.isNaN(v) ? "\u2014" : Number(v).toFixed(d); }
  function fmtSigned(v, d = 1) { return v == null ? "\u2014" : (v > 0 ? "+" : v < 0 ? "\u2212" : "") + Math.abs(v).toFixed(d); }
  function f1(v) { return v.toFixed(1); }

  function pointsFor(slots) {
    const pts = [];
    slots.forEach((sd) => sd.rows.forEach((r) => {
      if (r.horizontal_in == null || r.ivb_in == null) return;
      pts.push({ key: `${sd.key}-${r.pitch_type}`, slot: sd.key, sd, r, type: r.pitch_type });
    }));
    return pts;
  }

  function buildChart(slots) {
    const W = 600, H = 470, L = 46, Rt = 584, T = 24, B = 414;
    const pw = Rt - L, ph = B - T;
    const allPts = pointsFor(slots);
    const shown = allPts.filter((p) => !state.hiddenTypes.has(p.type));
    const typesShown = [...new Set(shown.map((p) => p.type))];
    const seasons = [...new Set(slots.map((s) => s.season))];

    const rings = [];
    seasons.forEach((yr) => typesShown.forEach((t) => {
      const a = state.avg[yr] && state.avg[yr][t];
      if (a) rings.push({ season: yr, type: t, x: a.x, y: a.y });
    }));

    let maxAbs = 0;
    shown.forEach((p) => { maxAbs = Math.max(maxAbs, Math.abs(p.r.horizontal_in), Math.abs(p.r.ivb_in)); });
    if (state.rings) rings.forEach((g) => { maxAbs = Math.max(maxAbs, Math.abs(g.x), Math.abs(g.y)); });
    const R = Math.max(20, Math.ceil((maxAbs + 3) / 5) * 5);
    const sx = (x) => L + ((x + R) / (2 * R)) * pw;
    const sy = (y) => B - ((y + R) / (2 * R)) * ph;

    const ticks = [];
    for (let v = -Math.floor(R / 10) * 10; v <= R; v += 10) ticks.push(v);
    const grid = ticks.map((v) => `
      <line x1="${sx(v)}" y1="${T}" x2="${sx(v)}" y2="${B}" class="pc-grid${v === 0 ? " pc-axis" : ""}" />
      <line x1="${L}" y1="${sy(v)}" x2="${Rt}" y2="${sy(v)}" class="pc-grid${v === 0 ? " pc-axis" : ""}" />
      <text x="${sx(v)}" y="${B + 16}" text-anchor="middle" class="pc-tick">${v}</text>
      <text x="${L - 8}" y="${sy(v) + 4}" text-anchor="end" class="pc-tick">${v}</text>`).join("");

    const parts = [];

    // Faint league cloud: every league pitch of these types, for each season shown.
    if (state.cloud) {
      const typeSet = new Set(typesShown);
      seasons.forEach((yr) => (state.league[yr] || []).forEach((c) => {
        if (!typeSet.has(c.pitch_type) || c.horizontal_in == null || c.ivb_in == null) return;
        if (Math.abs(c.horizontal_in) > R || Math.abs(c.ivb_in) > R) return;
        parts.push(`<circle cx="${f1(sx(c.horizontal_in))}" cy="${f1(sy(c.ivb_in))}" r="2.3" class="pc-cloud" />`);
      }));
    }

    // League-average rings
    if (state.rings) rings.forEach((g) => {
      const color = PITCH_COLOR[g.type] || "#666";
      parts.push(`<circle cx="${f1(sx(g.x))}" cy="${f1(sy(g.y))}" r="${RING_R}" fill="#fff" stroke="${color}" stroke-width="2"><title>${esc(PITCH_NAME[g.type] || g.type)}: ${g.season} league average</title></circle>`);
    });

    // A dotted link between the two pitchers' versions of the same pitch
    typesShown.forEach((t) => {
      const pa = shown.find((p) => p.slot === "a" && p.type === t), pb = shown.find((p) => p.slot === "b" && p.type === t);
      if (!pa || !pb) return;
      parts.push(`<line x1="${f1(sx(pa.r.horizontal_in))}" y1="${f1(sy(pa.r.ivb_in))}" x2="${f1(sx(pb.r.horizontal_in))}" y2="${f1(sy(pb.r.ivb_in))}" stroke="${PITCH_COLOR[t] || "#666"}" class="pc-link" />`);
    });

    // Arm action overlay (under the pitches so they stay legible)
    if (state.arm) parts.push(buildArmOverlay(slots, sx, sy, R, L, T, B, Rt));

    // The pitches: circle = pitcher A, diamond = pitcher B, colored by pitch type, one size.
    shown.forEach((p) => {
      const color = PITCH_COLOR[p.type] || "#666";
      const cx = sx(p.r.horizontal_in), cy = sy(p.r.ivb_in);
      const tip = esc(`${displayName(p.sd.name)} ${p.sd.season} \u00b7 ${PITCH_NAME[p.type] || p.type}: ${fmt(p.r.velo)} mph, ${fmtSigned(p.r.ivb_in)} in vert., ${fmtSigned(p.r.horizontal_in)} in horiz.` +
        (p.r.display_score != null ? `, uScore+ ${Math.round(p.r.display_score)}` : ""));
      const shape = p.slot === "a"
        ? `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${DOT_R}" fill="${color}" stroke="#fff" stroke-width="1.5" class="cmp-pt" data-key="${p.key}" data-cx="${f1(cx)}" data-cy="${f1(cy)}"><title>${tip}</title></circle>`
        : `<polygon points="${f1(cx)},${f1(cy - DOT_R - 2)} ${f1(cx + DOT_R + 2)},${f1(cy)} ${f1(cx)},${f1(cy + DOT_R + 2)} ${f1(cx - DOT_R - 2)},${f1(cy)}" fill="${color}" stroke="#fff" stroke-width="1.5" class="cmp-pt" data-key="${p.key}" data-cx="${f1(cx)}" data-cy="${f1(cy)}"><title>${tip}</title></polygon>`;
      parts.push(shape);
    });
    shown.forEach((p) => {
      const cx = sx(p.r.horizontal_in), cy = sy(p.r.ivb_in);
      const leftSide = cx > Rt - 70;
      parts.push(`<text x="${f1(leftSide ? cx - DOT_R - 6 : cx + DOT_R + 6)}" y="${f1(cy + 4)}" text-anchor="${leftSide ? "end" : "start"}" class="pc-label" pointer-events="none">${p.type}</text>`);
    });

    if (state.arm) parts.push(buildInset(slots, L, T, B, Rt, shown.map((p) => [sx(p.r.horizontal_in), sy(p.r.ivb_in)]).concat((state.rings ? rings : []).map((g) => [sx(g.x), sy(g.y)]))));

    return `<svg viewBox="0 0 ${W} ${H}" class="pc-chart" role="img" aria-label="Movement profile comparing two pitchers">
      <text x="${L}" y="${T - 10}" class="pc-axis-cap">\u2191 Vertical break (in)</text>
      ${grid}
      <text x="${L}" y="${B + 36}" class="pc-axis-cap">\u2190 Glove side (in)</text>
      <text x="${Rt}" y="${B + 36}" text-anchor="end" class="pc-axis-cap">Arm side (in) \u2192</text>
      ${parts.join("")}
      <g class="cmp-hot" pointer-events="none"></g>
    </svg>`;
  }

  // Each pitcher's arm slot drawn as a ray from the crosshair at his arm angle toward the arm
  // side (the movement chart's +x), with an arc and the angle labelled.
  function buildArmOverlay(slots, sx, sy, R, L, T, B, Rt) {
    const out = [];
    slots.forEach((sd) => {
      if (!sd.del || sd.del.a == null) return;
      const a = THREE_rad(sd.del.a);
      const ox = sx(0), oy = sy(0);
      const tMax = Math.min((R * 0.97) / Math.max(Math.cos(a), 0.01), (R * 0.97) / Math.max(Math.sin(a), 0.01));
      const ex = sx(tMax * Math.cos(a)), ey = sy(tMax * Math.sin(a));
      const dash = sd.key === "b" ? ' stroke-dasharray="7 5"' : "";
      out.push(`<line x1="${f1(ox)}" y1="${f1(oy)}" x2="${f1(ex)}" y2="${f1(ey)}" stroke="${sd.color}" stroke-width="2.4" stroke-opacity="0.8"${dash} stroke-linecap="round" />`);
      const rr = sd.key === "a" ? 44 : 56;
      out.push(`<path d="M ${f1(ox + rr)} ${f1(oy)} A ${rr} ${rr} 0 0 0 ${f1(ox + rr * Math.cos(a))} ${f1(oy - rr * Math.sin(a))}" fill="none" stroke="${sd.color}" stroke-width="1.6" stroke-opacity="0.8"${dash} />`);
      const above = sd.key === "b";
      out.push(`<text x="${f1(ex - 9)}" y="${f1(above ? ey - 9 : ey + 17)}" text-anchor="end" class="cmp-arm-label" fill="${sd.color}">${sd.key.toUpperCase()} ${Math.round(sd.del.a)}\u00b0</text>`);
      out.push(`<circle cx="${f1(ex)}" cy="${f1(ey)}" r="5" fill="#fff" stroke="${sd.color}" stroke-width="2.2"><title>${esc(displayName(sd.name))} arm angle ${fmt(sd.del.a)}\u00b0</title></circle>`);
    });
    return out.join("");
  }
  function THREE_rad(d) { return (d * Math.PI) / 180; }

  // Catcher's-view inset: each pitcher's release point and arm, in feet (top-left corner, where
  // movement charts are almost always empty).
  function buildInset(slots, L, T, B, Rt, dots) {
    const iw = 150, ih = 128;
    const corners = [[L + 6, T + 4], [Rt - iw - 6, T + 4], [L + 6, B - ih - 4], [Rt - iw - 6, B - ih - 4]];
    const crowd = (c) => dots.filter(([x, y]) => x > c[0] - 14 && x < c[0] + iw + 14 && y > c[1] - 14 && y < c[1] + ih + 14).length;
    const [ix, iy] = corners.map((c) => [c, crowd(c)]).sort((p, q) => p[1] - q[1])[0][0];
    const X0 = -4.6, X1 = 4.6, Z1 = 7.8, capH = 14;
    const px = (x) => ix + ((x - X0) / (X1 - X0)) * iw;
    const py = (z) => iy + ih - (z / Z1) * (ih - capH);
    const o = [`<rect x="${ix}" y="${iy}" width="${iw}" height="${ih}" rx="4" fill="#fff" fill-opacity="0.93" stroke="#cfd6d1" />`,
      `<text x="${ix + 7}" y="${iy + 11}" class="cmp-inset-cap">Release \u00b7 catcher\u2019s view</text>`,
      `<line x1="${ix + 4}" y1="${py(0)}" x2="${ix + iw - 4}" y2="${py(0)}" stroke="#9aa59d" />`,
      `<line x1="${px(-1)}" y1="${py(0.83)}" x2="${px(1)}" y2="${py(0.83)}" stroke="#9aa59d" stroke-width="2.5" />`,
      `<line x1="${px(0)}" y1="${py(0)}" x2="${px(0)}" y2="${py(0.83)}" stroke="#cfd6d1" />`];
    [2, 4, 6].forEach((z) => {
      o.push(`<line x1="${ix + 4}" y1="${py(z)}" x2="${ix + iw - 4}" y2="${py(z)}" stroke="#eef1ee" />`,
        `<text x="${ix + iw - 6}" y="${py(z) - 2}" text-anchor="end" class="cmp-inset-cap" style="letter-spacing:0">${z} ft</text>`);
    });
    slots.forEach((sd) => {
      const d = sd.del;
      if (!d || d.x == null || d.z == null) return;
      const side = d.x < 0 ? -1 : 1;                           // the throwing-arm side
      const ang = THREE_rad(d.a != null ? d.a : 40);
      const hand = { x: d.x, z: d.z };
      const sh = { x: hand.x - side * Math.cos(ang) * ARM_LEN, z: hand.z - Math.sin(ang) * ARM_LEN };
      const sh2 = { x: sh.x - side * 1.3, z: sh.z - 0.3 };
      const mid = { x: (sh.x + sh2.x) / 2, z: (sh.z + sh2.z) / 2 };
      const hip = { x: mid.x + side * 0.15, z: Math.max(2.0, mid.z - 1.8) };
      const c = sd.color, dash = sd.key === "b" ? ' stroke-dasharray="4 3"' : "";
      o.push(`<g stroke="${c}" stroke-width="2" fill="none" stroke-linecap="round" stroke-opacity="0.85"${dash}>` +
        `<line x1="${px(sh2.x)}" y1="${py(sh2.z)}" x2="${px(sh.x)}" y2="${py(sh.z)}" />` +
        `<line x1="${px(mid.x)}" y1="${py(mid.z)}" x2="${px(hip.x)}" y2="${py(hip.z)}" />` +
        `<line x1="${px(sh.x)}" y1="${py(sh.z)}" x2="${px(hand.x)}" y2="${py(hand.z)}" stroke-width="2.8" /></g>`,
        `<circle cx="${px(mid.x)}" cy="${py(mid.z + 0.78)}" r="${(0.36 / (X1 - X0)) * iw}" fill="${c}" fill-opacity="0.85" />`,
        `<circle cx="${px(hand.x)}" cy="${py(hand.z)}" r="4" fill="${c}" stroke="#fff" stroke-width="1.2"><title>${esc(displayName(sd.name))} release: ${fmt(d.z, 2)} ft high, ${fmt(Math.abs(d.x), 2)} ft ${side < 0 ? "third-base" : "first-base"} side</title></circle>`);
    });
    return o.join("");
  }

  // Hover: a table row lights its dot, and a dot lights its row. The lit dot is a bigger clone on a
  // top layer so it is visible even when another dot sits on it.
  function wireHover() {
    const svg = document.querySelector("#cmp-chart .pc-chart");
    if (!svg) return;
    const layer = svg.querySelector(".cmp-hot");
    const setHot = (key) => {
      layer.innerHTML = "";
      document.querySelectorAll("#cmp-metrics tr[data-key]").forEach((tr) => tr.classList.toggle("is-hot", tr.dataset.key === key));
      if (!key) return;
      const el = svg.querySelector(`.cmp-pt[data-key="${key}"]`);
      if (!el) return;
      const c = el.cloneNode(true);
      c.removeAttribute("class");
      c.querySelectorAll("title").forEach((t) => t.remove());
      const cx = el.dataset.cx, cy = el.dataset.cy;
      c.setAttribute("transform", `translate(${cx} ${cy}) scale(1.6) translate(-${cx} -${cy})`);
      c.setAttribute("stroke", "#14171c");
      c.setAttribute("stroke-width", "1.6");
      layer.appendChild(c);
    };
    svg.querySelectorAll(".cmp-pt").forEach((el) => {
      el.addEventListener("mouseenter", () => setHot(el.dataset.key));
      el.addEventListener("mouseleave", () => setHot(null));
    });
    document.querySelectorAll("#cmp-metrics tr[data-key]").forEach((tr) => {
      tr.addEventListener("mouseenter", () => setHot(tr.dataset.key));
      tr.addEventListener("mouseleave", () => setHot(null));
    });
  }

  // ------------------------------------------------------------------------
  // Tables
  // ------------------------------------------------------------------------

  function barHtml(score) {
    if (score == null) return "";
    const pct = Math.max(2, Math.min(100, ((score - BAR_MIN) / (BAR_MAX - BAR_MIN)) * 100));
    const tick = ((100 - BAR_MIN) / (BAR_MAX - BAR_MIN)) * 100;
    return `<span class="pc-bar"><i style="width:${pct.toFixed(1)}%"></i><b style="left:${tick.toFixed(1)}%"></b></span>`;
  }

  function glyph(k) { return `<i class="cmp-glyph ${k === "a" ? "is-circle" : "is-diamond"}" style="--slot:${SLOT_COLOR[k]}"></i>`; }

  function sideText(d) {
    if (!d || d.x == null) return "\u2014";
    const arm = d.x < 0 ? -d.x : d.x;   // distance from the center of the rubber
    return `${arm.toFixed(2)} ft ${d.x < 0 ? "3B" : "1B"} side`;
  }

  function buildSummary(slots) {
    const [A, B] = slots;
    const cell = (v) => `<td class="num">${v}</td>`;
    const rowOf = (label, fa, fb, better) => {
      const va = fa(A), vb = fb(B);
      return `<tr><th scope="row">${label}</th>${cell(va)}${cell(vb)}</tr>`;
    };
    const rel = (sd, k) => (sd && sd.del && sd.del[k] != null ? sd.del[k] : null);
    const pitchesN = (sd) => sd.del ? sd.del.p : null;
    const typesOf = (sd) => sd.rows.map((r) => r.pitch_type).sort((x, y) => PITCH_ORDER.indexOf(x) - PITCH_ORDER.indexOf(y)).join(" \u00b7 ");
    const head = `<thead><tr><th></th>${slots.map((sd) => `<th class="num"><span class="cmp-who">${glyph(sd.key)}${esc(displayName(sd.name))} \u00b7 ${sd.season}</span></th>`).join("")}</tr></thead>`;
    const arsA = arsenalScore(A.rows), arsB = arsenalScore(B.rows);
    const win = (x, y) => (x != null && y != null && x > y ? " cmp-win" : "");
    const body = [
      `<tr><th scope="row">Throws</th>${cell(A.hand === "L" ? "Left" : "Right")}${cell(B.hand === "L" ? "Left" : "Right")}</tr>`,
      `<tr><th scope="row">Arsenal uScore+</th><td class="num${win(arsA, arsB)}">${arsA == null ? "\u2014" : arsA.toFixed(1)}${barHtml(arsA)}</td><td class="num${win(arsB, arsA)}">${arsB == null ? "\u2014" : arsB.toFixed(1)}${barHtml(arsB)}</td></tr>`,
      `<tr><th scope="row">Pitch types</th>${cell(typesOf(A) || "\u2014")}${cell(typesOf(B) || "\u2014")}</tr>`,
      `<tr><th scope="row">Release height</th>${cell(fmt(rel(A, "z"), 2) + (rel(A, "z") != null ? " ft" : ""))}${cell(fmt(rel(B, "z"), 2) + (rel(B, "z") != null ? " ft" : ""))}</tr>`,
      `<tr><th scope="row">Release side</th>${cell(sideText(A.del))}${cell(sideText(B.del))}</tr>`,
      `<tr><th scope="row">Extension</th>${cell(fmt(rel(A, "e"), 2) + (rel(A, "e") != null ? " ft" : ""))}${cell(fmt(rel(B, "e"), 2) + (rel(B, "e") != null ? " ft" : ""))}</tr>`,
      `<tr><th scope="row">Arm angle</th>${cell(fmt(rel(A, "a"), 1) + (rel(A, "a") != null ? "\u00b0" : ""))}${cell(fmt(rel(B, "a"), 1) + (rel(B, "a") != null ? "\u00b0" : ""))}</tr>`,
      `<tr><th scope="row">Pitches tracked</th>${cell(pitchesN(A) != null ? pitchesN(A).toLocaleString("en-US") : "\u2014")}${cell(pitchesN(B) != null ? pitchesN(B).toLocaleString("en-US") : "\u2014")}</tr>`,
    ].join("");
    return head + `<tbody>${body}</tbody>`;
  }

  const METRICS = [
    { k: "usage_rate", label: "Usage", fmt: (v) => (v == null ? "\u2014" : (v * 100).toFixed(1) + "%"), delta: (d) => (d * 100).toFixed(1) + " pts", better: null },
    { k: "velo", label: "Velo", fmt: (v) => fmt(v, 1), delta: (d) => d.toFixed(1), better: 1 },
    { k: "ivb_in", label: "Vert. (in)", fmt: (v) => fmtSigned(v, 1), delta: (d) => d.toFixed(1), better: null },
    { k: "horizontal_in", label: "Horiz. (in)", fmt: (v) => fmtSigned(v, 1), delta: (d) => d.toFixed(1), better: null },
    { k: "spin_rpm", label: "Spin (rpm)", fmt: (v) => (v == null ? "\u2014" : Math.round(v).toLocaleString("en-US")), delta: (d) => Math.round(d).toLocaleString("en-US"), better: null },
    { k: "active_spin_pct", label: "Active spin", fmt: (v) => (v == null ? "\u2014" : (v <= 1.5 ? v * 100 : v).toFixed(0) + "%"), delta: (d) => ((Math.abs(d) <= 1.5 ? d * 100 : d)).toFixed(0) + " pts", better: null },
    { k: "display_score", label: "uScore+", fmt: (v) => (v == null ? "\u2014" : String(Math.round(v))), delta: (d) => Math.round(d).toString(), better: 1, bar: true },
  ];

  function buildMetricsTable(slots) {
    const types = [...new Set(slots.flatMap((sd) => sd.rows.map((r) => r.pitch_type)))]
      .sort((x, y) => {
        const u = (t) => Math.max(...slots.map((sd) => (sd.rows.find((r) => r.pitch_type === t) || {}).usage_rate || 0));
        return u(y) - u(x);
      });
    const head = `<thead><tr><th>Pitch</th><th>Pitcher</th>${METRICS.map((m) => `<th class="num">${m.label}</th>`).join("")}</tr></thead>`;
    const body = types.map((t) => {
      const color = PITCH_COLOR[t] || "#666";
      const rows = slots.map((sd) => ({ sd, r: sd.rows.find((r) => r.pitch_type === t) || null }));
      const lead = (i) => (i === 0 ? `<td rowspan="${rows.length === 2 && rows[0].r && rows[1].r ? 3 : 2}" class="cmp-pitch-name"><span style="color:${color}">\u25cf</span> ${esc(PITCH_NAME[t] || t)}</td>` : "");
      let html = rows.map(({ sd, r }, i) => {
        const other = rows[1 - i].r;
        const cells = METRICS.map((m) => {
          const v = r ? r[m.k] : null;
          const best = m.better && r && other && v != null && other[m.k] != null && v > other[m.k];
          return `<td class="num${best ? " cmp-win" : ""}">${m.fmt(v)}${m.bar && r ? barHtml(v) : ""}</td>`;
        }).join("");
        const attr = r ? ` data-key="${sd.key}-${t}"` : "";
        return `<tr class="${i === 0 ? "cmp-group" : ""}"${attr}>${lead(i)}<td><span class="cmp-who">${glyph(sd.key)}${esc(lastName(sd.name))}</span></td>${r ? cells : `<td class="num" colspan="${METRICS.length}" style="color:var(--muted)">Doesn\u2019t throw this pitch</td>`}</tr>`;
      }).join("");
      if (rows[0].r && rows[1].r) {
        const cells = METRICS.map((m) => {
          const a = rows[0].r[m.k], b = rows[1].r[m.k];
          if (a == null || b == null) return `<td class="num">\u2014</td>`;
          const d = b - a;
          const cls = m.better ? (d > 0 ? "up" : d < 0 ? "down" : "") : "";
          const sign = d > 0 ? "+" : d < 0 ? "\u2212" : "";
          return `<td class="num"><span class="${cls}">${sign}${m.delta(Math.abs(d))}</span></td>`;
        }).join("");
        html += `<tr class="cmp-delta"><td>\u0394 B \u2212 A</td>${cells}</tr>`;
      }
      return html;
    }).join("");
    return head + `<tbody>${body}</tbody>`;
  }

  // ------------------------------------------------------------------------
  // Controls, legend, refresh
  // ------------------------------------------------------------------------

  function renderTypeChips(slots) {
    const types = [...new Set(slots.flatMap((sd) => sd.rows.map((r) => r.pitch_type)))]
      .sort((x, y) => PITCH_ORDER.indexOf(x) - PITCH_ORDER.indexOf(y));
    const el = $("cmp-types");
    el.innerHTML = types.map((t) => `<button type="button" class="pc-chip" data-type="${t}" aria-pressed="${!state.hiddenTypes.has(t)}"><i style="--c:${PITCH_COLOR[t] || "#666"}"></i>${esc(PITCH_NAME[t] || t)}</button>`).join("");
    el.querySelectorAll(".pc-chip").forEach((b) => b.addEventListener("click", () => {
      const t = b.dataset.type;
      if (state.hiddenTypes.has(t)) state.hiddenTypes.delete(t); else state.hiddenTypes.add(t);
      draw();
    }));
  }

  function renderLegend(slots) {
    $("cmp-legend").innerHTML = slots.map((sd) =>
      `<span>${glyph(sd.key)}<b>${esc(displayName(sd.name))}</b> ${sd.season}${state.arm ? ` \u00b7 <em style="color:${sd.color}">${sd.key === "a" ? "solid" : "dashed"} arm line</em>` : ""}</span>`).join("");
  }

  function syncUrl() {
    const q = new URLSearchParams();
    ["a", "b"].forEach((k) => { if (state.slots[k]) { q.set(k, state.slots[k].id); q.set("s" + k, state.slots[k].season); } });
    if (state.arm) q.set("arm", "1");
    try { history.replaceState(null, "", q.toString() ? "?" + q.toString() : location.pathname); } catch (e) { /* ignore */ }
  }

  function draw() {
    const sa = slotData("a"), sb = slotData("b");
    const ready = sa && sb;
    $("cmp-chart-card").hidden = !ready;
    $("cmp-tables").hidden = !ready;
    const msg = $("cmp-msg");
    if (!ready) {
      msg.hidden = false;
      msg.textContent = "Pick two pitchers to compare their movement, delivery and pitch metrics.";
      return;
    }
    msg.hidden = true;
    const slots = [sa, sb];
    if (slots.some((s) => !s.rows.length)) {
      msg.hidden = false;
      msg.textContent = "One of the selected pitchers has no pitch data for that season.";
    }
    $("cmp-chart").innerHTML = buildChart(slots);
    renderLegend(slots);
    $("cmp-summary").innerHTML = buildSummary(slots);
    $("cmp-metrics").innerHTML = buildMetricsTable(slots);
    const note = $("cmp-chart-note");
    const noDel = state.arm && slots.filter((s) => !s.del || s.del.a == null).map((s) => displayName(s.name));
    note.textContent = noDel && noDel.length
      ? `No arm angle on file for ${noDel.join(" and ")} that season (Statcast only tracks it from 2020, and it needs 50+ pitches), so that arm line is left off.`
      : state.arm
        ? "Arm action: each line runs from the crosshair at the pitcher\u2019s arm angle toward the arm side, so you can see how his movement lines up with his slot. The inset shows his average release point and arm, in feet."
        : "Every pitch is the same size, whatever its usage. Circles are the first pitcher, diamonds the second. The faint cloud is every league pitch of the same types that season, and each white ring marks the league average for that pitch (the rings can be switched off).";
    wireHover();
  }

  function refresh() {
    renderPickers();
    const sa = slotData("a"), sb = slotData("b");
    if (sa && sb) renderTypeChips([sa, sb]);
    draw();
    syncUrl();
  }

  async function init() {
    const msg = $("cmp-msg");
    msg.hidden = false;
    msg.textContent = "Loading pitch data\u2026";
    try {
      await loadAll();
    } catch (err) {
      console.error(err);
      msg.textContent = "Couldn\u2019t load the comparison data. Make sure delivery.json is uploaded next to this page.";
      return;
    }
    const q = new URLSearchParams(location.search);
    ["a", "b"].forEach((k, i) => {
      let id = q.get(k);
      // Opened from a pitcher with just one side given: leave the other empty to be searched.
      const oneGiven = q.get("a") || q.get("b");
      if ((!id || !state.byPlayer[id]) && !oneGiven) id = ["694973", "691587"][i];   // defaults
      if (!id || !state.byPlayer[id]) return;
      const yrs = seasonsOf(id);
      const want = Number(q.get("s" + k));
      state.slots[k] = { id, season: yrs.includes(want) ? want : yrs[0] };
    });
    state.arm = q.get("arm") === "1";
    $("cmp-arm").checked = state.arm;
    $("cmp-arm").addEventListener("change", (e) => { state.arm = e.target.checked; draw(); syncUrl(); });
    $("cmp-cloud").addEventListener("change", (e) => { state.cloud = e.target.checked; draw(); });
    $("cmp-rings").addEventListener("change", (e) => { state.rings = e.target.checked; draw(); });
    refresh();
    if (!state.slots.a || !state.slots.b) {
      const empty = document.querySelector(`input[data-search="${state.slots.a ? "b" : "a"}"]`);
      if (empty) empty.focus();
    }
  }

  init();
  window.cmpState = state;
})();
