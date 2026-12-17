//uScore+ leaderboard front end.
//
// Two views, both driven straight off Supabase (no build step, no pipeline
// changes needed for anything in this file):
//   - Leaderboard view: every qualifying pitcher for one Statcast pitch
//     type, ranked by uScore+ (its underlying quotient). Click a row to
//     expand a detail panel with that pitch's raw characteristics and a
//     movement-profile chart (horizontal break vs. induced vertical break)
//     plotted against every other pitcher's dot for that same pitch type.
//   - Player view: search a pitcher's name to see every pitch type THEY
//     throw, each with its own quotient and rank (e.g. "#12 of 187"),
//     computed live against the full table -- not just whatever happened
//     to be loaded on screen already.
//
// The composite "overall pitcher" uScore+ is still computed and stored by
// the pipeline every day; it's just not surfaced in this UI for now.
// (Internally, the database and pipeline still use the shorter "uscore"
// name for columns/variables -- "uScore+" is purely the display name.)

const { createClient } = supabase;
const client = createClient(window.USCORE_CONFIG.SUPABASE_URL, window.USCORE_CONFIG.SUPABASE_ANON_KEY);

const PITCH_LABELS = {
  FF: "4-Seam Fastball", SI: "Sinker", FC: "Cutter",
  CH: "Changeup", FS: "Splitter", FO: "Forkball",
  CU: "Curveball", KC: "Knuckle Curve", CS: "Slow Curve",
  SL: "Slider", ST: "Sweeper", SV: "Slurve",
};

const LEADERBOARD_LIMIT = 250;

// Sortable columns on the per-pitch-type leaderboard table. uScore+ (field
// "value") is first and is the default sort. "base: true" columns are always
// shown; the rest (the raw characteristics) are hidden behind the "Show
// pitch metrics" toggle so the default table stays uncluttered, but once
// expanded they're sortable just like uScore+ and Usage -- a way to see how
// uScore+'s ranking compares to sorting straight on velocity/movement/spin.
const LEADERBOARD_COLUMNS = [
  { field: "value", label: "uScore+", base: true, title: "100 = league average for this pitch type. Reflects how far this pitch's velocity, movement, spin, and active spin deviate from average, weighted by how often it's thrown -- higher means more unique.", format: (v) => formatScore(v) },
  { field: "usage_rate", label: "Usage", base: true, title: "Share of this pitcher's tracked pitches this season that were this pitch type", format: (v) => formatPercent(v) },
  { field: "velo", label: "Velo", base: false, title: "Velocity", format: (v) => formatStat(v, 1, " mph") },
  { field: "ivb_in", label: "IVB", base: false, title: "Induced vertical break", format: (v) => formatStat(v, 1, "\"") },
  { field: "horizontal_in", label: "Horiz", base: false, title: "Horizontal break; positive = arm-side, negative = glove-side", format: (v) => formatStat(v, 1, "\"") },
  { field: "active_spin_pct", label: "Active Spin%", base: false, title: "Share of total spin rate that actually contributes to movement", format: (v) => formatStat(v, 1, "%") },
];

const state = {
  view: "leaderboard", // "leaderboard" | "player"
  pitchType: "FF",
  rows: [],            // current leaderboard rows (extended with raw metrics)
  sortField: "value",   // any LEADERBOARD_COLUMNS field
  sortDir: "desc",       // "desc" | "asc"
  showMetrics: false,    // whether the raw-characteristic columns are expanded into view
  expandedKey: null,    // player_id (leaderboard) or pitch_type (player view) currently expanded
  playerId: null,
  playerName: "",
  suggestions: [],
  chartCache: {},       // pitch_type -> cloud rows, cached per session to avoid refetching
  totalCount: null,     // how many pitchers qualify for the current pitch type, total (not just what's loaded)
  showingAll: false,    // false = capped at LEADERBOARD_LIMIT (the default view); true = every qualifying pitcher
  historyCache: {},     // player_id -> earlier-season rows (static history/<id>.json), cached per session
  historySeasons: null, // Set of earlier seasons shown on the movement chart; null = all available
  historyZoom: true,    // movement chart framed on the pitcher's own seasons (true) or the whole league (false)
  leagueAll: null,      // every qualifying pitch, indexed (pitcher-card.js)
  updatedIso: null,     // last successful refresh time
  updatedPromise: null,
  card: null,           // pitcher card UI state: seasons shown, hidden pitches, focused pitch
};

let searchDebounceTimer = null;

// --------------------------------------------------------------------------
// Data fetching
// --------------------------------------------------------------------------

async function fetchPitchTypeLeaderboard(pitchType, { limit = LEADERBOARD_LIMIT } = {}) {
  let query = client
    .from("pitch_metrics")
    .select("player_id, display_score, usage_rate, velo, ivb_in, horizontal_in, spin_rpm, active_spin_pct, delivery_modifier, pitchers(pitcher_name)")
    .eq("pitch_type", pitchType)
    .not("display_score", "is", null)
    // Postgres sorts NULLs FIRST by default on a descending order, so
    // without this any row still missing a display_score would bubble to
    // the TOP of the leaderboard as a blank "-" and bury real, ranked
    // scores below it. The .not() filter above already excludes nulls
    // entirely; nullsFirst: false is a second, independent guard against
    // the same failure mode.
    .order("display_score", { ascending: false, nullsFirst: false });
  // limit: null means "every qualifying pitcher" (the "show all" expansion)
  // -- omit .limit() entirely rather than passing a huge number, so this
  // stays correct even if a pitch type someday has more qualifiers than
  // whatever number we might have guessed as "big enough".
  if (limit != null) query = query.limit(limit);
  const { data, error } = await query;
  if (error) throw error;
  // The query above already orders by display_score (uScore+) descending,
  // so each row's position in this array IS its true uScore+ rank for this
  // pitch type -- captured here, once, as uscore_rank, so the "#" column can
  // keep showing it even after the table is re-sorted by a different column
  // client-side (sortedRows() reorders the array but never touches this
  // field).
  return data.map((r, i) => ({
    player_id: r.player_id,
    pitcher_name: formatPitcherName(r.pitchers ? r.pitchers.pitcher_name : "(unknown)"),
    uscore_rank: i + 1,
    value: r.display_score,
    usage_rate: r.usage_rate,
    velo: r.velo,
    ivb_in: r.ivb_in,
    horizontal_in: r.horizontal_in,
    spin_rpm: r.spin_rpm,
    active_spin_pct: r.active_spin_pct,
    delivery_modifier: r.delivery_modifier,
  }));
}

// A cheap count-only query (no rows fetched) so the "showing top 250 of N"
// footer can report the true total even before anyone clicks "show all".
async function fetchQualifyingCount(pitchType) {
  const { count, error } = await client
    .from("pitch_metrics")
    .select("player_id", { count: "exact", head: true })
    .eq("pitch_type", pitchType)
    .not("display_score", "is", null);
  if (error) throw error;
  return count || 0;
}

async function fetchCloud(pitchType) {
  if (state.chartCache[pitchType]) return state.chartCache[pitchType];
  const cloud = await fetchPitchTypeLeaderboard(pitchType);
  state.chartCache[pitchType] = cloud;
  return cloud;
}

async function searchPitchers(query) {
  const { data, error } = await client
    .from("pitchers")
    .select("player_id, pitcher_name")
    .ilike("pitcher_name", `%${query}%`)
    .order("pitcher_name")
    .limit(8);
  if (error) throw error;
  // The DB stores "Last, First" (straight from Baseball Savant); the search
  // itself and the alphabetical .order() above stay on that raw form (so
  // it's still sorted by last name), but everything shown to a person uses
  // the "First Last" display form.
  return data.map((p) => ({ ...p, pitcher_name: formatPitcherName(p.pitcher_name) }));
}

async function fetchLastUpdated() {
  const { data, error } = await client
    .from("refresh_log")
    .select("finished_at, status")
    .eq("status", "success")
    .order("finished_at", { ascending: false })
    .limit(1);
  if (error || !data || !data.length) return null;
  return data[0].finished_at;
}

// --------------------------------------------------------------------------
// Small formatters
// --------------------------------------------------------------------------

// display_score is already rounded to a whole number server-side (100 =
// league average for that pitch type, like Stuff+) -- this just guards
// against it coming back as e.g. "103.0" and strips the decimal.
function formatScore(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return "-";
  return String(Math.round(Number(v)));
}

function formatPercent(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return "-";
  return (Number(v) * 100).toFixed(1) + "%";
}

function formatStat(v, decimals, suffix) {
  if (v === null || v === undefined || Number.isNaN(v)) return "-";
  return Number(v).toFixed(decimals) + (suffix || "");
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

// The DB stores names straight from Baseball Savant as "Last, First" (and
// "Last Jr., First" etc.) -- this flips that to the "First Last" form
// people actually expect to read. Names with no comma (or a malformed one)
// are returned unchanged rather than mangled.
function formatPitcherName(name) {
  if (!name) return name;
  const idx = name.indexOf(",");
  if (idx === -1) return name;
  const last = name.slice(0, idx).trim();
  const first = name.slice(idx + 1).trim();
  if (!last || !first) return name;
  return `${first} ${last}`;
}

function mean(values) {
  const nums = values.filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
  if (!nums.length) return null;
  return nums.reduce((sum, v) => sum + v, 0) / nums.length;
}

// Quick-scan color tier for a quotient value, relative to the rest of the
// currently loaded set (so it adapts per pitch type rather than using one
// fixed global scale).
function tierClass(value, allValues) {
  if (value === null || value === undefined || Number.isNaN(value) || !allValues.length) return "";
  const sorted = [...allValues].sort((a, b) => b - a);
  const rankIdx = sorted.findIndex((v) => v <= value);
  const percentile = 1 - rankIdx / sorted.length;
  if (percentile >= 0.9) return "tier-elite";
  if (percentile >= 0.7) return "tier-strong";
  if (percentile >= 0.4) return "tier-good";
  return "";
}

// --------------------------------------------------------------------------
// Movement chart -- plain inline SVG scatter, no charting library needed.
// Horizontal break (in) on the x-axis, induced vertical break (in) on the y.
// --------------------------------------------------------------------------


// A few round-number tick positions between lo and hi, for the axes of the zoomed view.
function niceTicks(lo, hi, target = 5) {
  const span = hi - lo;
  if (!(span > 0)) return [];
  const raw = span / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((st) => st >= raw) || raw;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v * 1000) / 1000);
  return out;
}

// `past` is an optional list of this pitcher's earlier-season rows for the same
// pitch type ({season, horizontal_in, ivb_in, ...}); they are drawn as labeled
// dots joined oldest -> now by a dashed trail.
function buildMovementChartSvg(cloud, highlightPlayerId, pitchType, past = [], { zoom = false } = {}) {
  const points = cloud.filter((r) => r.horizontal_in != null && r.ivb_in != null);
  if (!points.length) {
    return "<p class=\"chart-caption\">No movement data available for this pitch type yet.</p>";
  }
  const pastPts = past
    .filter((r) => r.horizontal_in != null && r.ivb_in != null)
    .sort((a, b) => a.season - b.season);

  const width = 320, height = 220, pad = 30;
  const nowPt = points.find((p) => p.player_id === highlightPlayerId);
  // Zoomed: frame just this pitcher's own seasons (plus a margin) so dots that
  // sit inside the dense league cloud are still told apart. Otherwise the
  // frame covers the whole league, as before.
  const zoomed = zoom && pastPts.length > 0;
  let xs, ys;
  if (zoomed) {
    const own = pastPts.concat(nowPt ? [nowPt] : []);
    xs = own.map((p) => p.horizontal_in);
    ys = own.map((p) => p.ivb_in);
  } else {
    xs = points.map((p) => p.horizontal_in).concat(pastPts.map((p) => p.horizontal_in));
    ys = points.map((p) => p.ivb_in).concat(pastPts.map((p) => p.ivb_in));
  }
  let xMin = Math.min(...xs), xMax = Math.max(...xs);
  let yMin = Math.min(...ys), yMax = Math.max(...ys);
  if (zoomed) {
    const grow = (lo, hi) => {
      const margin = Math.max((hi - lo) * 0.3, 1.5);
      return [lo - margin, hi + margin];
    };
    [xMin, xMax] = grow(xMin, xMax);
    [yMin, yMax] = grow(yMin, yMax);
  }
  const xSpan = xMax - xMin || 1;
  const ySpan = yMax - yMin || 1;

  const sx = (x) => pad + ((x - xMin) / xSpan) * (width - 2 * pad);
  // SVG y grows downward, so flip: higher break drawn higher on screen.
  const sy = (y) => height - pad - ((y - yMin) / ySpan) * (height - 2 * pad);

  const dots = points.map((p) => {
    const isHighlight = p.player_id === highlightPlayerId;
    if (isHighlight && pastPts.length) return ""; // drawn last, on top of the trail
    if (zoomed && (p.horizontal_in < xMin || p.horizontal_in > xMax || p.ivb_in < yMin || p.ivb_in > yMax)) return "";
    const r = isHighlight ? 5.5 : 2.6;
    const fill = isHighlight ? "#14532d" : "#b7c9bb";
    const opacity = isHighlight ? 1 : (pastPts.length ? 0.35 : 0.55);
    const title = escapeHtml(`${p.pitcher_name || ""}: ${formatStat(p.horizontal_in, 1, "\" horiz")}, ${formatStat(p.ivb_in, 1, "\" IVB")}`);
    return `<circle cx="${sx(p.horizontal_in).toFixed(1)}" cy="${sy(p.ivb_in).toFixed(1)}" r="${r}" fill="${fill}" fill-opacity="${opacity}"><title>${title}</title></circle>`;
  }).join("");

  let overlay = "";
  if (pastPts.length) {
    const now = nowPt;
    const trailPts = pastPts.concat(now ? [now] : []);
    const trail = trailPts.length > 1
      ? `<polyline points="${trailPts.map((p) => `${sx(p.horizontal_in).toFixed(1)},${sy(p.ivb_in).toFixed(1)}`).join(" ")}" fill="none" stroke="#5f8f6e" stroke-width="1.2" stroke-dasharray="3 2" stroke-opacity="0.8" />`
      : "";
    // Older seasons lighter, newer darker, so direction of travel reads at a glance.
    const shade = (i) => {
      const t = pastPts.length > 1 ? i / (pastPts.length - 1) : 1;
      const mix = (a, b) => Math.round(a + (b - a) * t);
      return `rgb(${mix(158, 47)}, ${mix(197, 125)}, ${mix(168, 74)})`;
    };
    const pastDots = pastPts.map((p, i) => {
      const cx = sx(p.horizontal_in), cy = sy(p.ivb_in);
      const title = escapeHtml(
        `${p.season}: ${formatStat(p.velo, 1, " mph")}, ${formatStat(p.horizontal_in, 1, "\" horiz")}, ${formatStat(p.ivb_in, 1, "\" IVB")}` +
        (p.display_score != null ? `, uScore+ ${formatScore(p.display_score)}` : "")
      );
      return `<g><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="${shade(i)}" stroke="#fff" stroke-width="1"><title>${title}</title></circle>` +
        `<text x="${(cx + 6).toFixed(1)}" y="${(cy - 5).toFixed(1)}" font-size="8" fill="#3d5a46" paint-order="stroke" stroke="#fff" stroke-width="2">'${String(p.season).slice(2)}</text></g>`;
    }).join("");
    let nowDot = "";
    if (now) {
      const cx = sx(now.horizontal_in), cy = sy(now.ivb_in);
      const title = escapeHtml(`Current season: ${formatStat(now.velo, 1, " mph")}, ${formatStat(now.horizontal_in, 1, "\" horiz")}, ${formatStat(now.ivb_in, 1, "\" IVB")}`);
      nowDot = `<g><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5.8" fill="#14532d" stroke="#fff" stroke-width="1.2"><title>${title}</title></circle>` +
        `<text x="${(cx + 7).toFixed(1)}" y="${(cy - 6).toFixed(1)}" font-size="8.5" font-weight="700" fill="#14532d" paint-order="stroke" stroke="#fff" stroke-width="2">Now</text></g>`;
    }
    overlay = trail + pastDots + nowDot;
  }

  // Numbered axes whenever the overlay is on, so the zoomed frame can be read.
  let ticks = "";
  if (pastPts.length) {
    const fmt = (v) => (Math.abs(v - Math.round(v)) < 1e-6 ? String(Math.round(v)) : v.toFixed(1));
    ticks = niceTicks(xMin, xMax).map((v) =>
      `<line x1="${sx(v).toFixed(1)}" y1="${pad}" x2="${sx(v).toFixed(1)}" y2="${height - pad}" stroke="#f0f0f0" />` +
      `<text x="${sx(v).toFixed(1)}" y="${height - pad + 11}" text-anchor="middle" font-size="8" fill="#8a8a8a">${fmt(v)}</text>`).join("") +
      niceTicks(yMin, yMax).map((v) =>
      `<line x1="${pad}" y1="${sy(v).toFixed(1)}" x2="${width - pad}" y2="${sy(v).toFixed(1)}" stroke="#f0f0f0" />` +
      `<text x="${pad - 4}" y="${(sy(v) + 3).toFixed(1)}" text-anchor="end" font-size="8" fill="#8a8a8a">${fmt(v)}</text>`).join("");
  }

  const caption = pastPts.length
    ? `Every qualifying ${escapeHtml(PITCH_LABELS[pitchType] || pitchType)} this season (${points.length} pitchers). Joined dots are this pitcher's earlier seasons, oldest to now${zoomed ? " (zoomed in; faded dots are the rest of the league)" : ""}.`
    : `Every qualifying ${escapeHtml(PITCH_LABELS[pitchType] || pitchType)} this season (${points.length} pitchers); the highlighted dot is this pitcher's.`;

  return `
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Movement profile scatter plot">
      <line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="#e3e3e3" />
      <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${height - pad}" stroke="#e3e3e3" />
      <text x="${width / 2}" y="${height - 6}" text-anchor="middle" font-size="9" fill="#6b6b6b">Horizontal break (in, arm-side +)</text>
      <text x="10" y="${height / 2}" text-anchor="middle" font-size="9" fill="#6b6b6b" transform="rotate(-90 10 ${height / 2})">Induced vertical break (in)</text>
      ${ticks}
      ${dots}
      ${overlay}
    </svg>
    <p class="chart-caption">${caption}</p>
  `;
}

// --------------------------------------------------------------------------
// Past-season overlay for the movement chart. Earlier seasons come from static
// files (history/<player_id>.json, built by pipeline/build_history_json.py), so
// the live Supabase tables are not involved. Each past row is scored against
// its own season's league, same as the live score.
// --------------------------------------------------------------------------

async function fetchPlayerHistory(playerId) {
  if (state.historyCache[playerId]) return state.historyCache[playerId];
  let rows = [];
  try {
    const resp = await fetch(`history/${encodeURIComponent(playerId)}.json`);
    if (resp.ok) {
      const data = await resp.json();
      rows = (data.rows || []).map((r) => ({
        season: r.s, pitch_type: r.t, velo: r.v, ivb_in: r.i, horizontal_in: r.h,
        spin_rpm: r.sp, usage_rate: r.u, display_score: r.sc,
      }));
    }
  } catch (err) {
    console.warn("history fetch failed for", playerId, err);
  }
  state.historyCache[playerId] = rows;
  return rows;
}

function buildHistoryTable(row, selected) {
  const cells = (r, label) => `
    <tr${label === "Now" ? " class=\"history-now\"" : ""}>
      <td>${label}</td>
      <td>${formatStat(r.velo, 1)}</td>
      <td>${formatStat(r.ivb_in, 1)}</td>
      <td>${formatStat(r.horizontal_in, 1)}</td>
      <td>${formatStat(r.spin_rpm, 0)}</td>
      <td>${formatPercent(r.usage_rate)}</td>
      <td>${formatScore(r.display_score != null ? r.display_score : r.value)}</td>
    </tr>`;
  const body = [...selected].sort((a, b) => b.season - a.season).map((r) => cells(r, r.season)).join("");
  return `
    <table class="history-table">
      <thead><tr><th>Season</th><th>Velo</th><th>IVB</th><th>Horiz</th><th>Spin</th><th>Usage</th><th>uScore+</th></tr></thead>
      <tbody>${cells(row, "Now")}${body}</tbody>
    </table>
    <p class=\"chart-caption\">Each season's uScore+ is measured against that season's own league (100 = average). 2020 was a shortened season.</p>`;
}

async function initHistoryControls(container, row, cloud, pitchType) {
  const controls = container.querySelector(".history-controls");
  const chartEl = container.querySelector(".move-chart");
  if (!controls || !chartEl) return;

  const all = await fetchPlayerHistory(row.player_id);
  if (!controls.isConnected) return; // panel was re-rendered or closed while loading
  const avail = all.filter((r) => r.pitch_type === pitchType).sort((a, b) => a.season - b.season);
  if (!avail.length) {
    controls.innerHTML = "<p class=\"chart-caption\">No earlier-season data for this pitch type.</p>";
    return;
  }
  const seasons = avail.map((r) => r.season);

  const draw = () => {
    const chosen = state.historySeasons ? state.historySeasons : new Set(seasons);
    const selected = avail.filter((r) => chosen.has(r.season));
    chartEl.innerHTML = buildMovementChartSvg(cloud, row.player_id, pitchType, selected, { zoom: state.historyZoom });
    controls.innerHTML = `
      <div class="history-chips" role="group" aria-label="Earlier seasons to show">
        <span class="history-label">Compare seasons</span>
        ${seasons.map((yr) => `<button type="button" class="history-chip" data-season="${yr}" aria-pressed="${chosen.has(yr)}"${yr === 2020 ? " title=\"Shortened season\"" : ""}>${yr}${yr === 2020 ? "*" : ""}</button>`).join("")}
        <button type="button" class="history-chip history-chip-action" data-action="all">All</button>
        <button type="button" class="history-chip history-chip-action" data-action="none">None</button>
        <button type="button" class="history-chip history-chip-action" data-action="zoom" aria-pressed="${state.historyZoom}" title="Frame the chart on this pitcher's own seasons, or the whole league">Zoom in</button>
      </div>
      ${selected.length ? buildHistoryTable(row, selected) : ""}
    `;
    controls.querySelectorAll(".history-chip").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation(); // the panel sits inside a clickable table row
        const cur = new Set(state.historySeasons ? state.historySeasons : seasons);
        if (btn.dataset.action === "zoom") { state.historyZoom = !state.historyZoom; draw(); return; }
        if (btn.dataset.action === "all") state.historySeasons = new Set(seasons);
        else if (btn.dataset.action === "none") state.historySeasons = new Set();
        else {
          const yr = Number(btn.dataset.season);
          if (cur.has(yr)) cur.delete(yr); else cur.add(yr);
          state.historySeasons = cur;
        }
        draw();
      });
    });
  };
  draw();
}

// showProfileLink is only true when this panel is opened from the
// per-pitch-type leaderboard, where the person hasn't navigated to this
// pitcher's own profile yet. When it's opened from the player (arsenal)
// view, they're already looking at that pitcher's full profile, so the
// link would be a no-op and is left off.
function buildDetailPanel(row, cloud, pitchType, { showProfileLink = false } = {}) {
  const chart = buildMovementChartSvg(cloud, row.player_id, pitchType);
  const profileLink = showProfileLink
    ? `<button type="button" class="view-profile-btn">View full profile &rarr;</button>`
    : "";
  return `
    <div class="detail-panel">
      <div class="detail-stats">
        <dl>
          <dt>Velocity</dt><dd>${formatStat(row.velo, 1, " mph")}</dd>
          <dt>Induced vertical break</dt><dd>${formatStat(row.ivb_in, 1, " in")}</dd>
          <dt>Horizontal break</dt><dd title="Positive = breaks toward the pitcher's arm side; negative = glove side. Normalized so lefties and righties are directly comparable.">${formatStat(row.horizontal_in, 1, " in")}</dd>
          <dt>Spin rate</dt><dd>${formatStat(row.spin_rpm, 0, " rpm")}</dd>
          <dt>Active spin</dt><dd>${row.active_spin_pct == null ? "n/a" : formatStat(row.active_spin_pct, 1, "%")}</dd>
          <dt>Usage</dt><dd>${formatPercent(row.usage_rate)}</dd>
          <dt>Delivery modifier</dt><dd title="How unusual this pitcher's release point is league-wide -- 1.00 is a perfectly average delivery">${formatStat(row.delivery_modifier, 2, "&times;")}</dd>
          <dt title="100 = league average for this pitch type; higher = more unique">uScore+</dt><dd>${formatScore(row.value != null ? row.value : row.display_score)}</dd>
        </dl>
        ${profileLink}
      </div>
      <div class="detail-chart">
        <div class="move-chart">${chart}</div>
        <div class="history-controls"></div>
      </div>
    </div>
  `;
}

// --------------------------------------------------------------------------
// Leaderboard view
// --------------------------------------------------------------------------

function visibleColumns() {
  return state.showMetrics ? LEADERBOARD_COLUMNS : LEADERBOARD_COLUMNS.filter((c) => c.base);
}

function sortedRows() {
  const field = state.sortField;
  const dir = state.sortDir === "asc" ? 1 : -1;
  // Nulls always sort to the bottom of the table regardless of direction --
  // "unknown" shouldn't read as "highest" just because ascending flips the
  // comparator.
  const withValue = state.rows.filter((r) => r[field] != null);
  const withoutValue = state.rows.filter((r) => r[field] == null);
  withValue.sort((a, b) => (a[field] - b[field]) * dir);
  return [...withValue, ...withoutValue];
}

function setSort(field) {
  if (state.sortField === field) {
    state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
  } else {
    state.sortField = field;
    state.sortDir = "desc";
  }
  renderLeaderboard();
}

function renderLeaderboard() {
  const head = document.getElementById("leaderboard-head");
  const body = document.getElementById("leaderboard-body");
  const columns = visibleColumns();
  const rows = sortedRows();
  const allValues = state.rows.map((r) => r.value);

  const arrow = (field) => {
    if (state.sortField !== field) return "";
    const glyph = state.sortDir === "asc" ? "&#9650;" : "&#9660;";
    return ` <span class="sort-arrow">${glyph}</span>`;
  };

  const metricsBtn = document.getElementById("toggle-metrics-btn");
  if (metricsBtn) {
    metricsBtn.textContent = state.showMetrics ? "Hide pitch metrics" : "Show pitch metrics";
  }

  head.innerHTML = `
    <tr>
      <th title="This pitcher's uScore+ rank for this pitch type -- stays fixed when you sort by a different column">#</th>
      <th>Pitcher</th>
      ${columns.map((c) => `<th class="sortable" data-field="${c.field}" title="${escapeHtml(c.title)}">${escapeHtml(c.label)}${arrow(c.field)}</th>`).join("")}
    </tr>
  `;
  head.querySelectorAll("th.sortable").forEach((th) => {
    th.addEventListener("click", () => setSort(th.dataset.field));
  });

  body.innerHTML = "";
  rows.forEach((r, i) => {
    const tr = document.createElement("tr");
    tr.className = "data-row" + (state.expandedKey === r.player_id ? " expanded" : "");
    const cells = columns.map((c) => {
      if (c.field === "value") {
        // Number plus a bar on the card's 80-135 scale; the tick is league average (100).
        const w = r.value == null ? 0 : Math.max(2, Math.min(100, ((r.value - 80) / 55) * 100));
        return `<td class="value score-cell"><span class="pc-score">${c.format(r.value)}</span>` +
          `<span class="pc-bar" aria-hidden="true"><i style="width:${w.toFixed(1)}%"></i><b style="left:36.4%"></b></span></td>`;
      }
      const cls = c.base ? "value" : "value metric";
      return `<td class="${cls}">${c.format(r[c.field])}</td>`;
    }).join("");
    tr.innerHTML = `
      <td class="rank">${r.uscore_rank}</td>
      <td>${escapeHtml(r.pitcher_name || "")}</td>
      ${cells}
    `;
    tr.addEventListener("click", () => toggleLeaderboardDetail(r.player_id));
    body.appendChild(tr);

    if (state.expandedKey === r.player_id) {
      const detailTr = document.createElement("tr");
      detailTr.className = "detail-row";
      const td = document.createElement("td");
      td.colSpan = columns.length + 2;
      td.innerHTML = buildDetailPanel(r, state.rows, state.pitchType, { showProfileLink: true });
      initHistoryControls(td, r, state.rows, state.pitchType);
      const profileBtn = td.querySelector(".view-profile-btn");
      if (profileBtn) {
        profileBtn.addEventListener("click", (e) => {
          e.stopPropagation(); // don't also re-toggle this row's own detail panel
          selectPlayer(r.player_id, r.pitcher_name);
        });
      }
      detailTr.appendChild(td);
      body.appendChild(detailTr);
    }
  });

  renderLeaderboardFooter();
}

function toggleMetricsColumns() {
  state.showMetrics = !state.showMetrics;
  // If the table was sorted on a metric column that's about to be hidden,
  // fall back to the uScore+ default rather than leaving an invisible sort
  // field in place (confusing: row order would keep changing with no
  // visible column to explain why).
  if (!state.showMetrics) {
    const stillVisible = LEADERBOARD_COLUMNS.some((c) => c.base && c.field === state.sortField);
    if (!stillVisible) {
      state.sortField = "value";
      state.sortDir = "desc";
    }
  }
  renderLeaderboard();
}

// Below the table: by default the leaderboard caps at LEADERBOARD_LIMIT so
// the page stays fast and the table stays a manageable length -- but capping
// at, say, 250 out of a pitch type with 700+ qualifying pitchers means only
// the top slice (all comfortably above the 100 average) is ever visible,
// which reads as if uScore+ skews high when it's really just showing the
// best of the best. This footer makes the cap visible and gives a way past
// it, so the full, honest distribution -- including everything below 100 --
// is always one click away.
function renderLeaderboardFooter() {
  const el = document.getElementById("leaderboard-footer");
  if (!el) return;
  if (state.totalCount == null || state.totalCount <= state.rows.length) {
    el.innerHTML = "";
    return;
  }
  if (state.showingAll) {
    el.innerHTML = `
      <span class="leaderboard-footer-note">Showing all ${state.totalCount} qualifying pitchers</span>
      <button type="button" id="show-top-btn">Show top ${LEADERBOARD_LIMIT} only</button>
    `;
    document.getElementById("show-top-btn").addEventListener("click", () => {
      state.showingAll = false;
      loadLeaderboard();
    });
  } else {
    el.innerHTML = `
      <span class="leaderboard-footer-note">Showing top ${state.rows.length} of ${state.totalCount} qualifying pitchers</span>
      <button type="button" id="show-all-btn">Show all ${state.totalCount} &darr;</button>
    `;
    document.getElementById("show-all-btn").addEventListener("click", expandLeaderboard);
  }
}

async function expandLeaderboard() {
  document.getElementById("status").textContent = "Loading full leaderboard...";
  try {
    const rows = await fetchPitchTypeLeaderboard(state.pitchType, { limit: null });
    state.rows = rows;
    state.chartCache[state.pitchType] = rows;
    state.showingAll = true;
    state.expandedKey = null;
    renderLeaderboard();
    renderLeagueStrip();
    document.getElementById("status").textContent = "";
  } catch (err) {
    console.error(err);
    document.getElementById("status").textContent = "Couldn't load the full leaderboard.";
  }
}

function toggleLeaderboardDetail(playerId) {
  state.expandedKey = state.expandedKey === playerId ? null : playerId;
  renderLeaderboard();
}

// A quick reference strip so a raw number like "88.7 mph" has something to
// be compared against without clicking into any individual row -- built
// from whatever's already loaded for the current pitch type, no extra query.
function renderLeagueStrip() {
  const el = document.getElementById("league-strip");
  if (!state.rows.length) {
    el.hidden = true;
    return;
  }
  const avgVelo = mean(state.rows.map((r) => r.velo));
  const avgIvb = mean(state.rows.map((r) => r.ivb_in));
  const avgHoriz = mean(state.rows.map((r) => r.horizontal_in));
  const avgSpin = mean(state.rows.map((r) => r.spin_rpm));

  el.innerHTML = `
    <span class="league-strip-title">League avg ${escapeHtml(PITCH_LABELS[state.pitchType] || state.pitchType)}:</span>
    <span class="stat"><span class="stat-label">Velo</span><span class="stat-value">${formatStat(avgVelo, 1, " mph")}</span></span>
    <span class="stat"><span class="stat-label">IVB</span><span class="stat-value">${formatStat(avgIvb, 1, " in")}</span></span>
    <span class="stat"><span class="stat-label" title="Positive = arm-side, negative = glove-side">Horiz</span><span class="stat-value">${formatStat(avgHoriz, 1, " in")}</span></span>
    <span class="stat"><span class="stat-label">Spin</span><span class="stat-value">${formatStat(avgSpin, 0, " rpm")}</span></span>
    <span class="stat"><span class="stat-label">Pitchers</span><span class="stat-value">${state.rows.length}</span></span>
  `;
  el.hidden = false;
}

async function loadLeaderboard() {
  document.getElementById("player-header").hidden = true;
  document.getElementById("status").textContent = "Loading...";
  state.showingAll = false;
  try {
    const [rows, totalCount] = await Promise.all([
      fetchPitchTypeLeaderboard(state.pitchType, { limit: LEADERBOARD_LIMIT }),
      fetchQualifyingCount(state.pitchType),
    ]);
    state.rows = rows;
    state.chartCache[state.pitchType] = rows;
    state.totalCount = totalCount;
    state.expandedKey = null;
    renderLeaderboard();
    renderLeagueStrip();
    document.getElementById("status").textContent = "";
  } catch (err) {
    console.error(err);
    document.getElementById("status").textContent =
      "Couldn't load data. Check that config.js has your Supabase project's URL and anon key, and that the daily refresh has run at least once.";
  }
}

// --------------------------------------------------------------------------
// Player (arsenal) view
// --------------------------------------------------------------------------

function renderPlayerView() {
  document.getElementById("player-header").hidden = true;
  document.getElementById("league-strip").hidden = true;
  document.querySelector(".table-toolbar").hidden = true;
  document.querySelector(".table-scroll").hidden = true;
  document.getElementById("leaderboard-footer").hidden = true;
  renderPitcherCard(); // pitcher-card.js
}

async function selectPlayer(playerId, pitcherName) {
  document.getElementById("suggestions").hidden = true;
  document.getElementById("status").textContent = "";
  state.playerId = playerId;
  state.playerName = pitcherName;
  state.view = "player";
  state.expandedKey = null;
  renderPlayerView();
  window.scrollTo({ top: 0 });
}

function backToLeaderboard() {
  state.view = "leaderboard";
  state.expandedKey = null;
  state.playerId = null;
  state.playerName = "";
  document.getElementById("search").value = "";
  document.getElementById("player-header").hidden = true;
  document.getElementById("pitcher-card").hidden = true;
  document.querySelector(".table-toolbar").hidden = false;
  document.querySelector(".table-scroll").hidden = false;
  document.getElementById("leaderboard-footer").hidden = false;
  renderLeaderboard();
  renderLeagueStrip();
}

// --------------------------------------------------------------------------
// Search / autocomplete
// --------------------------------------------------------------------------

function renderSuggestions(list) {
  const box = document.getElementById("suggestions");
  if (!list.length) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.innerHTML = list.map((p) =>
    `<button type="button" data-player-id="${p.player_id}">${escapeHtml(p.pitcher_name)}</button>`
  ).join("");
  box.hidden = false;
  Array.from(box.querySelectorAll("button")).forEach((btn, i) => {
    btn.addEventListener("click", () => selectPlayer(list[i].player_id, list[i].pitcher_name));
  });
}

document.getElementById("search").addEventListener("input", (e) => {
  const q = e.target.value.trim();
  clearTimeout(searchDebounceTimer);
  if (q.length < 2) {
    renderSuggestions([]);
    return;
  }
  searchDebounceTimer = setTimeout(async () => {
    try {
      const results = await searchPitchers(q);
      renderSuggestions(results);
    } catch (err) {
      console.error(err);
    }
  }, 250);
});

document.addEventListener("click", (e) => {
  const box = document.getElementById("suggestions");
  const search = document.getElementById("search");
  if (!box.contains(e.target) && e.target !== search) box.hidden = true;
});

document.getElementById("back-to-leaderboard").addEventListener("click", backToLeaderboard);

document.getElementById("toggle-metrics-btn").addEventListener("click", toggleMetricsColumns);

document.getElementById("pitch-select").addEventListener("change", (e) => {
  state.pitchType = e.target.value;
  if (state.view === "player") backToLeaderboard();
  loadLeaderboard();
});

// --------------------------------------------------------------------------
// Init
// --------------------------------------------------------------------------

(async function init() {
  const el = document.getElementById("updated-at");
  state.updatedPromise = fetchLastUpdated().then((iso) => {
    state.updatedIso = iso;
    if (!iso) { el.textContent = ""; return iso; }
    el.textContent = "Data last refreshed " + new Date(iso).toLocaleString();
    return iso;
  });

  // Support linking straight into a specific pitch type's leaderboard (e.g.
  // from the home page's top-pitchers cards): leaderboard.html?pitch=SL
  const params = new URLSearchParams(window.location.search);
  const requestedPitch = params.get("pitch");
  const pitchSelect = document.getElementById("pitch-select");
  if (requestedPitch && PITCH_LABELS[requestedPitch]) {
    state.pitchType = requestedPitch;
    pitchSelect.value = requestedPitch;
  }

  // Support linking straight into a specific pitcher's arsenal view (e.g.
  // from the home page's top-right search box):
  // leaderboard.html?player_id=123&name=Jane+Doe
  const requestedPlayerId = params.get("player_id");
  const requestedName = params.get("name");
  if (requestedPlayerId) {
    selectPlayer(Number(requestedPlayerId), requestedName || "");
  } else {
    loadLeaderboard();
  }
})();
