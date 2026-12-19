window.USCORE_BUILD = Object.assign(window.USCORE_BUILD || {}, { card: true });
// uScore+ pitcher card: the full-arsenal view shown when you search a pitcher.
//
// Layout (mirrors the shareable pitcher cards): a header band with the
// pitcher's name and Arsenal uScore+, an arsenal table with a bar per pitch
// (tick = league average), callouts for his most extreme traits, and one
// movement chart showing every pitch at once. The chart can also overlay
// earlier seasons so a pitcher's change from year to year is visible on the
// same axes.
//
// Loaded before app.js; uses app.js's helpers (client, state, formatScore,
// escapeHtml, fetchPlayerHistory, ...) at call time only.

const CARD_PITCH_NAME = {
  FF: "Four-seamer", SI: "Sinker", FC: "Cutter", CH: "Changeup", FS: "Splitter", FO: "Forkball",
  CU: "Curveball", KC: "Knuckle curve", CS: "Slow curve", SL: "Slider", ST: "Sweeper", SV: "Slurve",
};

// One color per pitch type, used in the table, callouts and chart.
const CARD_PITCH_COLOR = {
  FF: "#c23a43", SI: "#dd8a2a", FC: "#7a5aa6", CH: "#3f9b5f", FS: "#1f9c9a", FO: "#2d6f8e",
  CU: "#2f6db5", KC: "#4b4fb0", CS: "#6f86b8", SL: "#b8860b", ST: "#c0509a", SV: "#8c6a4a",
};

// The score bars run 80-135 with the tick at 100 (league average).
const BAR_MIN = 80, BAR_MAX = 135;
const ARSENAL_WEIGHTS = [0.5, 0.3, 0.2]; // best, second-best, third-best pitch
const ARSENAL_PITCH_CAP = 135;           // one outlier pitch can't swamp the composite
const DEFAULT_PAST_SEASONS = 2;          // earlier seasons shown before anyone touches the chips

// --------------------------------------------------------------------------
// League data: every qualifying pitch, fetched once (a few pages) and indexed
// --------------------------------------------------------------------------

async function fetchLeagueAll() {
  if (state.leagueAll) return state.leagueAll;
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await client
      .from("pitch_metrics")
      .select("id, player_id, season, pitch_type, quotient, display_score, usage_rate, velo, ivb_in, horizontal_in, spin_rpm")
      .not("quotient", "is", null)
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  state.leagueAll = indexLeague(rows);
  const seasons = rows.map((r) => r.season).filter((v) => v != null);
  if (seasons.length) state.currentSeason = Math.max(...seasons);
  return state.leagueAll;
}

function meanOf(vals) {
  const v = vals.filter((x) => x != null && !Number.isNaN(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

// Top-weighted composite of a pitcher's best three pitch scores. Pitches are
// capped, and the weights renormalize when he throws fewer than three.
function arsenalScore(scores) {
  const top = [...scores].filter((s) => s != null).sort((a, b) => b - a).slice(0, ARSENAL_WEIGHTS.length);
  if (!top.length) return null;
  let num = 0, den = 0;
  top.forEach((s, i) => { num += ARSENAL_WEIGHTS[i] * Math.min(s, ARSENAL_PITCH_CAP); den += ARSENAL_WEIGHTS[i]; });
  return num / den;
}

function indexLeague(rows) {
  const byType = {};
  rows.forEach((r) => { (byType[r.pitch_type] = byType[r.pitch_type] || []).push(r); });

  const types = {};
  Object.keys(byType).forEach((pt) => {
    const list = byType[pt];
    // Same math as the pipeline: z-score of the quotient within the pitch type
    // (population std), mapped to 100 +/- 10. Unrounded, so the arsenal
    // composite doesn't inherit whole-number rounding.
    const qs = list.map((r) => r.quotient);
    const m = meanOf(qs);
    const sd = Math.sqrt(meanOf(qs.map((q) => (q - m) ** 2))) || 1;
    list.forEach((r) => { r.score = 100 + 10 * (r.quotient - m) / sd; });
    types[pt] = {
      n: list.length,
      list,
      avg: {
        velo: meanOf(list.map((r) => r.velo)),
        ivb_in: meanOf(list.map((r) => r.ivb_in)),
        horizontal_in: meanOf(list.map((r) => r.horizontal_in)),
      },
      sorted: {
        velo: list.map((r) => r.velo).filter((v) => v != null).sort((a, b) => a - b),
        spin_rpm: list.map((r) => r.spin_rpm).filter((v) => v != null).sort((a, b) => a - b),
        ivb_in: list.map((r) => r.ivb_in).filter((v) => v != null).sort((a, b) => a - b),
      },
    };
  });

  const byPlayer = {};
  rows.forEach((r) => { (byPlayer[r.player_id] = byPlayer[r.player_id] || []).push(r); });
  const arsenal = Object.keys(byPlayer).map((id) => ({ id: Number(id), score: arsenalScore(byPlayer[id].map((r) => r.score)) }))
    .filter((a) => a.score != null);
  const arsenalSorted = arsenal.map((a) => a.score).sort((a, b) => b - a);

  return { types, byPlayer, arsenalSorted, arsenalCount: arsenalSorted.length };
}

function ordinal(n) {
  const v = n % 100;
  if (v >= 11 && v <= 13) return n + "th";
  return n + ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th");
}

// Rank (1 = highest) of `value` in an ascending-sorted array, and its percentile.
function rankInSorted(sortedAsc, value) {
  let above = 0;
  for (let i = sortedAsc.length - 1; i >= 0 && sortedAsc[i] > value; i--) above++;
  return above + 1;
}
function percentileInSorted(sortedAsc, value) {
  let below = 0;
  while (below < sortedAsc.length && sortedAsc[below] < value) below++;
  return Math.max(1, Math.min(99, Math.floor((100 * below) / sortedAsc.length)));
}

// --------------------------------------------------------------------------
// Formatting
// --------------------------------------------------------------------------

function fmtSigned(v, d = 1) {
  if (v == null || Number.isNaN(v)) return "-";
  return (v < 0 ? "\u2212" : "") + Math.abs(v).toFixed(d);
}
function fmtHorizText(v) {
  if (v == null || Number.isNaN(v)) return "-";
  return `${Math.abs(v).toFixed(1)} in ${v >= 0 ? "A" : "G"}`;
}
function fmtHoriz(v) {
  if (v == null || Number.isNaN(v)) return "-";
  return `${Math.abs(v).toFixed(1)}<span class="pc-horiz-unit"> in</span> ${v >= 0 ? "A" : "G"}`;
}
function barPct(score) {
  return Math.max(2, Math.min(100, ((score - BAR_MIN) / (BAR_MAX - BAR_MIN)) * 100));
}
const BAR_TICK_PCT = ((100 - BAR_MIN) / (BAR_MAX - BAR_MIN)) * 100;

function pitchPlural(pt) {
  const n = (CARD_PITCH_NAME[pt] || pt).toLowerCase();
  return n.endsWith("s") ? n : n + "s";
}

// --------------------------------------------------------------------------
// Card model: this pitcher's pitches joined to league context
// --------------------------------------------------------------------------

function buildCardModel(playerId, league) {
  const mine = (league.byPlayer[playerId] || []).slice().sort((a, b) => (b.usage_rate || 0) - (a.usage_rate || 0));
  if (!mine.length) return null;

  const pitches = mine.map((r) => {
    const t = league.types[r.pitch_type];
    return { ...r, league: t, ring: t ? { x: t.avg.horizontal_in, y: t.avg.ivb_in } : null };
  });

  const myArsenal = arsenalScore(pitches.map((p) => p.score));
  const total = league.arsenalCount;
  const rank = rankInSorted([...league.arsenalSorted].reverse(), myArsenal);
  const percentile = Math.max(1, Math.min(99, Math.round((100 * (total - rank)) / total)));

  // Callouts: his most extreme high-end traits (one per pitch).
  const traits = [
    { key: "velo", label: (v) => `${v.toFixed(1)} mph`, ok: () => true },
    { key: "spin_rpm", label: (v) => `${Math.round(v).toLocaleString("en-US")} rpm`, ok: () => true },
    { key: "ivb_in", label: (v) => `${v.toFixed(1)} in of rise`, ok: (v) => v > 0 },
  ];
  const callouts = [];
  pitches.forEach((p) => {
    let best = null;
    traits.forEach((tr) => {
      const v = p[tr.key];
      if (v == null || !tr.ok(v) || !p.league) return;
      const sorted = p.league.sorted[tr.key];
      const pct = percentileInSorted(sorted, v);
      if (!best || pct > best.pct) best = { pitch: p, text: tr.label(v), pct, rank: rankInSorted(sorted, v), of: sorted.length };
    });
    if (best && best.pct >= 75) callouts.push(best);
  });
  callouts.sort((a, b) => b.pct - a.pct);

  return { pitches, arsenal: myArsenal, rank, total, percentile, callouts: callouts.slice(0, 2) };
}

// --------------------------------------------------------------------------
// Rendering
// --------------------------------------------------------------------------

function buildArsenalTable(model) {
  const rows = model.pitches.map((p) => {
    const focus = state.card.focus === p.pitch_type;
    const color = CARD_PITCH_COLOR[p.pitch_type] || "#666";
    const score = Math.round(p.score);
    return `
      <tr class="pc-row${focus ? " is-focus" : ""}" data-pitch="${p.pitch_type}" tabindex="0" title="Show this pitch's season history">
        <td class="pc-pitch"><span class="pc-dot" style="background:${color}"></span>${escapeHtml(CARD_PITCH_NAME[p.pitch_type] || p.pitch_type)}</td>
        <td>${p.usage_rate == null ? "-" : Math.round(p.usage_rate * 100) + "%"}</td>
        <td>${formatStat(p.velo, 1)}</td>
        <td>${fmtSigned(p.ivb_in)}<span class="pc-vert-unit"> in</span></td>
        <td>${fmtHoriz(p.horizontal_in)}</td>
        <td class="pc-score-cell">
          <span class="pc-score">${score}</span>
          <span class="pc-bar" aria-hidden="true"><i style="width:${barPct(p.score).toFixed(1)}%"></i><b style="left:${BAR_TICK_PCT.toFixed(1)}%"></b></span>
        </td>
      </tr>`;
  }).join("");
  return `
    <table class="pc-table">
      <thead><tr><th>Pitch</th><th>Usage</th><th>Velo</th><th>Vert. break</th><th>Horiz. break</th><th>uScore+</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildCallouts(model) {
  if (!model.callouts.length) return "";
  return `<div class="pc-callouts">${model.callouts.map((c) => `
    <div class="pc-callout" style="--pc: ${CARD_PITCH_COLOR[c.pitch.pitch_type] || "var(--accent)"}">
      <div class="pc-callout-label">${escapeHtml(CARD_PITCH_NAME[c.pitch.pitch_type] || c.pitch.pitch_type)}</div>
      <div class="pc-callout-main">${c.text} &middot; ${ordinal(c.pct)} pct</div>
      <div class="pc-callout-sub">ranks ${ordinal(c.rank)} of ${c.of} ${pitchPlural(c.pitch.pitch_type)}</div>
    </div>`).join("")}</div>`;
}

// --------------------------------------------------------------------------
// Movement profile chart (shared by the pitcher card and leaderboard rows)
// --------------------------------------------------------------------------

const DOT_R = 7;       // every current pitch is the same size, regardless of usage
const PAST_DOT_R = 5.5;
const RING_R = 6;

function currentSeasonLabel() {
  if (state.currentSeason) return state.currentSeason;
  return state.updatedIso ? new Date(state.updatedIso).getFullYear() : "Now";
}

// current: [{pitch_type, horizontal_in, ivb_in, velo, score, ring}]
// past:    [{pitch_type, season, horizontal_in, ivb_in, velo, display_score}]
// cloud:   optional [{horizontal_in, ivb_in}] drawn faint behind everything
// Every dot carries data-key ("FF-now", "FF-2024") so the season tables can
// light a dot up on hover; a final "hot" layer draws that dot on top of
// everything else, so a dot buried behind another one is still visible.
function buildMovementProfile({ current, past = [], cloud = [] }) {
  const W = 600, H = 470, L = 46, Rt = 584, T = 24, B = 414;
  const pw = Rt - L, ph = B - T;

  let maxAbs = 0;
  current.forEach((p) => {
    maxAbs = Math.max(maxAbs, Math.abs(p.horizontal_in), Math.abs(p.ivb_in));
    if (p.ring) maxAbs = Math.max(maxAbs, Math.abs(p.ring.x), Math.abs(p.ring.y));
  });
  past.forEach((p) => { maxAbs = Math.max(maxAbs, Math.abs(p.horizontal_in), Math.abs(p.ivb_in)); });
  const R = Math.max(20, Math.ceil((maxAbs + 3) / 5) * 5);
  const sx = (x) => L + ((x + R) / (2 * R)) * pw;
  const sy = (y) => B - ((y + R) / (2 * R)) * ph;
  const f = (v) => v.toFixed(1);

  const ticks = [];
  for (let v = -Math.floor(R / 10) * 10; v <= R; v += 10) ticks.push(v);
  const grid = ticks.map((v) => `
    <line x1="${sx(v)}" y1="${T}" x2="${sx(v)}" y2="${B}" class="pc-grid${v === 0 ? " pc-axis" : ""}" />
    <line x1="${L}" y1="${sy(v)}" x2="${Rt}" y2="${sy(v)}" class="pc-grid${v === 0 ? " pc-axis" : ""}" />
    <text x="${sx(v)}" y="${B + 16}" text-anchor="middle" class="pc-tick">${v}</text>
    <text x="${L - 8}" y="${sy(v) + 4}" text-anchor="end" class="pc-tick">${v}</text>`).join("");

  const parts = [];
  const hotData = [];

  // League cloud (leaderboard rows): small, faint, and out of the way.
  cloud.forEach((c) => {
    if (c.horizontal_in == null || c.ivb_in == null) return;
    if (Math.abs(c.horizontal_in) > R || Math.abs(c.ivb_in) > R) return;
    parts.push(`<circle cx="${f(sx(c.horizontal_in))}" cy="${f(sy(c.ivb_in))}" r="2.3" class="pc-cloud" />`);
  });

  const types = [...new Set(current.map((p) => p.pitch_type))];
  types.forEach((pt) => {
    const color = CARD_PITCH_COLOR[pt] || "#666";
    const pastPts = past.filter((h) => h.pitch_type === pt).sort((a, b) => a.season - b.season);
    const now = current.find((p) => p.pitch_type === pt);
    if (pastPts.length) {
      const trail = pastPts.concat(now ? [{ horizontal_in: now.horizontal_in, ivb_in: now.ivb_in }] : []);
      parts.push(`<polyline class="pc-trail" fill="none" stroke="${color}" points="${trail.map((p) => `${f(sx(p.horizontal_in))},${f(sy(p.ivb_in))}`).join(" ")}" />`);
    }
  });
  types.forEach((pt) => {
    const color = CARD_PITCH_COLOR[pt] || "#666";
    const pastPts = past.filter((h) => h.pitch_type === pt).sort((a, b) => a.season - b.season);
    pastPts.forEach((h, i) => {
      const cx = sx(h.horizontal_in), cy = sy(h.ivb_in);
      const fade = 0.35 + 0.5 * (pastPts.length > 1 ? i / (pastPts.length - 1) : 1);
      const key = `${pt}-${h.season}`;
      const tip = escapeHtml(`${CARD_PITCH_NAME[pt] || pt} ${h.season}: ${formatStat(h.velo, 1, " mph")}, ${fmtSigned(h.ivb_in)} in vert., ${fmtHorizText(h.horizontal_in)}` +
        (h.display_score != null ? `, uScore+ ${formatScore(h.display_score)}` : ""));
      hotData.push({ key, cx, cy, color, label: String(h.season) });
      parts.push(`<g><circle cx="${f(cx)}" cy="${f(cy)}" r="${PAST_DOT_R}" fill="${color}" fill-opacity="${fade.toFixed(2)}" stroke="#fff" stroke-width="1.2" data-key="${key}"><title>${tip}</title></circle>` +
        `<text x="${f(cx + 5)}" y="${f(cy - 5)}" class="pc-year">'${String(h.season).slice(2)}</text></g>`);
    });
  });

  // League-average ring, a dotted line to the pitch, then the pitch itself.
  current.forEach((p) => {
    const color = CARD_PITCH_COLOR[p.pitch_type] || "#666";
    const name = CARD_PITCH_NAME[p.pitch_type] || p.pitch_type;
    const cx = sx(p.horizontal_in), cy = sy(p.ivb_in);
    if (p.ring && p.ring.x != null && p.ring.y != null) {
      const rx = sx(p.ring.x), ry = sy(p.ring.y);
      parts.push(`<line x1="${f(rx)}" y1="${f(ry)}" x2="${f(cx)}" y2="${f(cy)}" stroke="${color}" class="pc-link" />`);
      parts.push(`<circle cx="${f(rx)}" cy="${f(ry)}" r="${RING_R}" fill="#fff" stroke="${color}" stroke-width="2"><title>${escapeHtml(name)}: league average</title></circle>`);
    }
    const key = `${p.pitch_type}-now`;
    const tip = escapeHtml(`${name} ${currentSeasonLabel()}: ${formatStat(p.velo, 1, " mph")}, ${fmtSigned(p.ivb_in)} in vert., ${fmtHorizText(p.horizontal_in)}, uScore+ ${Math.round(p.score)}`);
    hotData.push({ key, cx, cy, color, label: String(currentSeasonLabel()) });
    parts.push(`<circle cx="${f(cx)}" cy="${f(cy)}" r="${DOT_R}" fill="${color}" stroke="#fff" stroke-width="1.5" data-key="${key}"><title>${tip}</title></circle>`);
    const leftSide = cx > Rt - 120;
    parts.push(`<text x="${f(leftSide ? cx - DOT_R - 6 : cx + DOT_R + 6)}" y="${f(cy + 4.5)}" text-anchor="${leftSide ? "end" : "start"}" class="pc-label">${escapeHtml(name)}</text>`);
  });

  const registry = encodeURIComponent(JSON.stringify(hotData.map((d) => ({ ...d, cx: +d.cx.toFixed(1), cy: +d.cy.toFixed(1) }))));
  return `
    <svg viewBox="0 0 ${W} ${H}" class="pc-chart" data-hot="${registry}" data-right="${Rt}" role="img" aria-label="Movement profile, vertical break against horizontal break">
      <text x="${L}" y="${T - 10}" class="pc-axis-cap">\u2191 Vertical break (in)</text>
      ${grid}
      <text x="${L}" y="${B + 36}" class="pc-axis-cap">\u2190 Glove side (in)</text>
      <text x="${Rt}" y="${B + 36}" text-anchor="end" class="pc-axis-cap">Arm side (in) \u2192</text>
      ${parts.join("")}
      <g class="pc-hot" pointer-events="none"></g>
    </svg>`;
}

// Hover a season row in a table and its dot lights up (drawn on top of
// everything, so it is visible even when buried behind another dot); hover a
// dot and its table row lights up.
function wireChartHover(root) {
  const svg = root.querySelector(".pc-chart");
  if (!svg) return;
  const hot = svg.querySelector(".pc-hot");
  let reg = [];
  try { reg = JSON.parse(decodeURIComponent(svg.dataset.hot || "%5B%5D")); } catch (e) { reg = []; }
  const byKey = {};
  reg.forEach((d) => { byKey[d.key] = d; });
  const right = Number(svg.dataset.right) || 584;

  const rows = () => root.querySelectorAll("tr[data-key]");
  const clear = () => {
    hot.innerHTML = "";
    rows().forEach((tr) => tr.classList.remove("is-hot"));
  };
  const show = (key) => {
    clear();
    const d = byKey[key];
    if (!d) return;
    const left = d.cx > right - 90;
    hot.innerHTML =
      `<circle cx="${d.cx}" cy="${d.cy}" r="${DOT_R + 5}" fill="none" stroke="${d.color}" stroke-width="2" opacity="0.5" />` +
      `<circle cx="${d.cx}" cy="${d.cy}" r="${DOT_R + 1}" fill="${d.color}" stroke="#14181c" stroke-width="2.5" />` +
      `<text x="${left ? d.cx - DOT_R - 9 : d.cx + DOT_R + 9}" y="${d.cy - DOT_R - 4}" text-anchor="${left ? "end" : "start"}" class="pc-hot-label">${escapeHtml(d.label)}</text>`;
    rows().forEach((tr) => { if (tr.dataset.key === key) tr.classList.add("is-hot"); });
  };

  rows().forEach((tr) => {
    tr.addEventListener("mouseenter", () => show(tr.dataset.key));
    tr.addEventListener("mouseleave", clear);
  });
  svg.querySelectorAll("circle[data-key]").forEach((c) => {
    c.addEventListener("mouseenter", () => show(c.dataset.key));
    c.addEventListener("mouseleave", clear);
  });
}

// Season table for one pitch: the current season first, then the chosen earlier ones.
function buildSeasonTable(pt, cur, histRows, seasons) {
  if (!cur) return "";
  const rows = histRows.filter((h) => h.pitch_type === pt && seasons.has(h.season)).sort((a, b) => b.season - a.season);
  const line = (r, label, key, now) => `
    <tr data-key="${key}"${now ? " class=\"is-now\"" : ""}>
      <td>${label}</td><td>${formatStat(r.velo, 1)}</td><td>${fmtSigned(r.ivb_in)}</td><td>${fmtSigned(r.horizontal_in)}</td>
      <td>${r.usage_rate == null ? "-" : (r.usage_rate * 100).toFixed(1) + "%"}</td>
      <td>${formatScore(now ? Math.round(r.score != null ? r.score : r.display_score) : r.display_score)}</td>
    </tr>`;
  return `
    <div class="pc-section-head"><span>Season history &middot; ${escapeHtml(CARD_PITCH_NAME[pt] || pt)}</span></div>
    <table class="pc-history">
      <thead><tr><th>Season</th><th>Velo</th><th>Vert.</th><th>Horiz.</th><th>Usage</th><th>uScore+</th></tr></thead>
      <tbody>${line(cur, currentSeasonLabel(), `${pt}-now`, true)}${rows.map((r) => line(r, r.season, `${pt}-${r.season}`, false)).join("")}</tbody>
    </table>
    ${rows.length ? "" : "<p class=\"pc-note\">Pick earlier seasons to compare.</p>"}
    <p class="pc-note">Horizontal break: positive = arm side. Each season's uScore+ is measured against that season's own league (100 = average). 2020 was a shortened season.</p>`;
}

function buildSeasonChips(histRows, pitchTypes, selected) {
  const seasonSet = [...new Set(histRows.filter((h) => pitchTypes.includes(h.pitch_type)).map((h) => h.season))].sort((a, b) => a - b);
  if (!seasonSet.length) return { html: `<p class="pc-note">No earlier seasons on file for this pitcher.</p>`, seasonSet };
  return {
    seasonSet,
    html: `
    <div class="pc-chips" role="group" aria-label="Earlier seasons to show">
      <span class="pc-chips-label">Compare seasons</span>
      ${seasonSet.map((yr) => `<button type="button" class="pc-chip" data-season="${yr}" aria-pressed="${selected.has(yr)}"${yr === 2020 ? " title=\"Shortened season\"" : ""}>${yr}${yr === 2020 ? "*" : ""}</button>`).join("")}
      <button type="button" class="pc-chip pc-chip-action" data-action="all">All</button>
      <button type="button" class="pc-chip pc-chip-action" data-action="none">None</button>
    </div>`,
  };
}

// Applies a chip click to a season set; returns true if it handled it.
function applySeasonChip(btn, selected, seasonSet) {
  if (btn.dataset.action === "all") { seasonSet.forEach((y) => selected.add(y)); return true; }
  if (btn.dataset.action === "none") { selected.clear(); return true; }
  if (btn.dataset.season) {
    const yr = Number(btn.dataset.season);
    if (selected.has(yr)) selected.delete(yr); else selected.add(yr);
    return true;
  }
  return false;
}

// --------------------------------------------------------------------------
// Pitcher card
// --------------------------------------------------------------------------

function buildArsenalTable(model) {
  const rows = model.pitches.map((p) => {
    const focus = state.card.focus === p.pitch_type;
    const color = CARD_PITCH_COLOR[p.pitch_type] || "#666";
    const score = Math.round(p.score);
    return `
      <tr class="pc-row${focus ? " is-focus" : ""}" data-pitch="${p.pitch_type}" tabindex="0" title="Show this pitch's season history">
        <td class="pc-pitch"><span class="pc-dot" style="background:${color}"></span>${escapeHtml(CARD_PITCH_NAME[p.pitch_type] || p.pitch_type)}</td>
        <td>${p.usage_rate == null ? "-" : Math.round(p.usage_rate * 100) + "%"}</td>
        <td>${formatStat(p.velo, 1)}</td>
        <td>${fmtSigned(p.ivb_in)}<span class="pc-vert-unit"> in</span></td>
        <td>${fmtHoriz(p.horizontal_in)}</td>
        <td class="pc-score-cell">
          <span class="pc-score">${score}</span>
          <span class="pc-bar" aria-hidden="true"><i style="width:${barPct(p.score).toFixed(1)}%"></i><b style="left:${BAR_TICK_PCT.toFixed(1)}%"></b></span>
        </td>
      </tr>`;
  }).join("");
  return `
    <table class="pc-table">
      <thead><tr><th>Pitch</th><th>Usage</th><th>Velo</th><th>Vert. break</th><th>Horiz. break</th><th>uScore+</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function buildCallouts(model) {
  if (!model.callouts.length) return "";
  return `<div class="pc-callouts">${model.callouts.map((c) => `
    <div class="pc-callout" style="--pc: ${CARD_PITCH_COLOR[c.pitch.pitch_type] || "var(--accent)"}">
      <div class="pc-callout-label">${escapeHtml(CARD_PITCH_NAME[c.pitch.pitch_type] || c.pitch.pitch_type)}</div>
      <div class="pc-callout-main">${c.text} &middot; ${ordinal(c.pct)} pct</div>
      <div class="pc-callout-sub">ranks ${ordinal(c.rank)} of ${c.of} ${pitchPlural(c.pitch.pitch_type)}</div>
    </div>`).join("")}</div>`;
}

function buildCardControls(model, history) {
  const types = model.pitches.map((p) => p.pitch_type);
  const chips = buildSeasonChips(history, types, state.card.seasons).html;
  const legend = `
    <div class="pc-chips" role="group" aria-label="Pitches to show">
      <span class="pc-chips-label">Pitches</span>
      ${model.pitches.map((p) => {
        const on = !state.card.hidden.has(p.pitch_type);
        const focus = state.card.focus === p.pitch_type;
        return `<button type="button" class="pc-chip pc-pitch-chip${focus ? " is-focus" : ""}" data-pitch="${p.pitch_type}" style="--pc:${CARD_PITCH_COLOR[p.pitch_type] || "#666"}" aria-pressed="${on}">${escapeHtml(CARD_PITCH_NAME[p.pitch_type] || p.pitch_type)}</button>`;
      }).join("")}
    </div>
    <p class="pc-note pc-chip-hint">Click a pitch to show it and open its season history; click the highlighted pitch again to hide it.</p>`;
  return legend + chips;
}

function cardChartPoints(model, history) {
  const hidden = state.card.hidden;
  const current = model.pitches.filter((p) => !hidden.has(p.pitch_type) && p.horizontal_in != null && p.ivb_in != null);
  const past = history.filter((h) => state.card.seasons.has(h.season) && !hidden.has(h.pitch_type) && h.horizontal_in != null && h.ivb_in != null
    && model.pitches.some((p) => p.pitch_type === h.pitch_type));
  return { current, past };
}

async function renderPitcherCard() {
  const host = document.getElementById("pitcher-card");
  host.hidden = false;
  host.innerHTML = "<div class=\"detail-loading\">Loading pitcher card...</div>";
  let league, history;
  try {
    [league, history] = await Promise.all([fetchLeagueAll(), fetchPlayerHistory(state.playerId), state.updatedPromise]);
  } catch (err) {
    console.error(err);
    host.innerHTML = "<div class=\"detail-loading\">Couldn't load that pitcher's data.</div>";
    return;
  }
  // The person may have navigated away while the data loaded.
  if (state.view !== "player" || !document.body.contains(host)) return;

  const model = buildCardModel(state.playerId, league);
  if (!model) {
    host.innerHTML = `<div class="detail-loading">${escapeHtml(state.playerName)} has no qualifying pitches this season.</div>`;
    return;
  }

  // First view: the two most recent earlier seasons, and the first pitch in focus.
  const histSeasons = [...new Set(history.filter((h) => model.pitches.some((p) => p.pitch_type === h.pitch_type)).map((h) => h.season))].sort((a, b) => b - a);
  state.card = {
    seasons: new Set(histSeasons.slice(0, DEFAULT_PAST_SEASONS)),
    hidden: new Set(),
    focus: model.pitches[0].pitch_type,
  };

  const through = state.updatedIso
    ? new Date(state.updatedIso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : "";

  host.innerHTML = `
    <header class="pc-hero">
      <div class="pc-hero-left">
        <button type="button" class="pc-back" id="pc-back">\u2190 Leaderboard</button>
        <div class="pc-eyebrow">uScore+ &middot; Pitcher profile</div>
        <h2 class="pc-name">${escapeHtml(state.playerName)}</h2>
        <p class="pc-sub">${currentSeasonLabel()} season &middot; ${model.pitches.length} pitch type${model.pitches.length === 1 ? "" : "s"}</p>
        <a class="pc-link-btn" href="delivery.html?player_id=${encodeURIComponent(state.playerId)}">View release point in 3-D &rarr;</a>
        <a class="pc-link-btn" href="compare.html?a=${encodeURIComponent(state.playerId)}">Compare with&hellip;</a>
      </div>
      <div class="pc-hero-right">
        <div class="pc-eyebrow" title="Top-weighted blend of his three best pitch scores: 50% best, 30% second, 20% third (each capped at 135)">Arsenal uScore+</div>
        <div class="pc-big">${model.arsenal.toFixed(1)}</div>
        <p class="pc-sub">ranks ${ordinal(model.rank)} of ${model.total} &middot; ${ordinal(model.percentile)} percentile</p>
      </div>
    </header>
    <div class="pc-body">
      <div class="pc-section-head"><span>Arsenal</span><em>click a pitch to see its season history</em></div>
      <div id="pc-arsenal"></div>
      <div id="pc-callouts"></div>
      <div class="pc-lower">
        <div class="pc-right">
          <div class="pc-section-head"><span>Movement profile</span><em>ring = league avg &middot; hover a season to find its dot</em></div>
          <div id="pc-chart"></div>
          <div id="pc-controls"></div>
        </div>
        <div class="pc-left">
          <div id="pc-history"></div>
        </div>
      </div>
      <p class="pc-note">G = glove side &middot; A = arm side &middot; tick on each bar = league average (100)</p>
    </div>
    <footer class="pc-foot"><span>100 = league average for each pitch type${through ? " &middot; league data through " + through : ""}</span></footer>
  `;

  const focusPitch = (pt) => { state.card.focus = pt; state.card.hidden.delete(pt); };

  const redraw = () => {
    const { current, past } = cardChartPoints(model, history);
    const focusCur = model.pitches.find((p) => p.pitch_type === state.card.focus && !state.card.hidden.has(p.pitch_type));
    host.querySelector("#pc-arsenal").innerHTML = buildArsenalTable(model);
    host.querySelector("#pc-callouts").innerHTML = buildCallouts(model);
    host.querySelector("#pc-history").innerHTML = focusCur
      ? buildSeasonTable(state.card.focus, focusCur, history, state.card.seasons)
      : "<p class=\"pc-note\">Click a pitch to see its season history.</p>";
    host.querySelector("#pc-chart").innerHTML = buildMovementProfile({ current, past });
    host.querySelector("#pc-controls").innerHTML = buildCardControls(model, history);
    wire();
    wireChartHover(host);
  };

  const wire = () => {
    host.querySelectorAll(".pc-row").forEach((tr) => {
      const pick = () => { focusPitch(tr.dataset.pitch); redraw(); };
      tr.addEventListener("click", pick);
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
    });
    host.querySelectorAll("#pc-controls .pc-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.pitch) {
          const pt = btn.dataset.pitch;
          const visible = !state.card.hidden.has(pt);
          if (visible && state.card.focus === pt) {
            // Clicking the focused pitch again hides it; focus moves to another visible pitch.
            state.card.hidden.add(pt);
            const next = model.pitches.find((p) => !state.card.hidden.has(p.pitch_type));
            state.card.focus = next ? next.pitch_type : null;
          } else {
            focusPitch(pt);
          }
        } else {
          const seasonSet = [...new Set(history.map((h) => h.season))];
          applySeasonChip(btn, state.card.seasons, seasonSet);
        }
        redraw();
      });
    });
  };

  host.querySelector("#pc-back").addEventListener("click", backToLeaderboard);
  redraw();
}

// --------------------------------------------------------------------------
// Leaderboard-row panel: the same chart as the card, one pitch, plus a faint
// cloud of every other qualifying pitch of that type.
// --------------------------------------------------------------------------

async function initHistoryControls(container, row, _cloud, pitchType) {
  const controls = container.querySelector(".history-controls");
  const chartEl = container.querySelector(".move-chart");
  if (!controls || !chartEl) return;
  chartEl.innerHTML = "<p class=\"chart-caption\">Loading chart...</p>";

  let league, all;
  try {
    [league, all] = await Promise.all([fetchLeagueAll(), fetchPlayerHistory(row.player_id)]);
  } catch (err) {
    console.error(err);
    chartEl.innerHTML = "<p class=\"chart-caption\">Couldn't load the movement chart.</p>";
    return;
  }
  if (!controls.isConnected) return; // panel was re-rendered or closed while loading

  const t = league.types[pitchType];
  const mine = (league.byPlayer[row.player_id] || []).find((r) => r.pitch_type === pitchType) || {
    ...row, score: row.value != null ? row.value : row.display_score,
  };
  const ring = t ? { x: t.avg.horizontal_in, y: t.avg.ivb_in } : null;
  const hist = all.filter((r) => r.pitch_type === pitchType).sort((a, b) => a.season - b.season);
  const seasons = hist.map((r) => r.season);
  if (!state.historySeasons) state.historySeasons = new Set(seasons.slice(-DEFAULT_PAST_SEASONS));

  const draw = () => {
    const selected = new Set([...state.historySeasons].filter((y) => seasons.includes(y)));
    const past = hist.filter((r) => selected.has(r.season) && r.horizontal_in != null && r.ivb_in != null);
    const current = mine.horizontal_in != null && mine.ivb_in != null ? [{ ...mine, pitch_type: pitchType, ring }] : [];
    const label = escapeHtml(PITCH_LABELS[pitchType] || pitchType);
    chartEl.innerHTML = buildMovementProfile({ current, past, cloud: t ? t.list : [] }) +
      `<p class="chart-caption">Ring = league average ${label}; faint dots = every qualifying ${label} this season (${t ? t.n : 0} pitchers). Dashed line joins earlier seasons to this one.</p>`;
    const chips = buildSeasonChips(all, [pitchType], selected);
    controls.innerHTML = chips.html + buildSeasonTable(pitchType, mine, hist, selected);
    controls.querySelectorAll(".pc-chip").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation(); // the panel sits inside a clickable table row
        applySeasonChip(btn, state.historySeasons, seasons);
        draw();
      });
    });
    wireChartHover(container);
  };
  draw();
}
