window.USCORE_BUILD = Object.assign(window.USCORE_BUILD || {}, { stamp: "2026-12-18b", app: true });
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
  currentSeason: null,  // newest season in pitch_metrics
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
  // Match every word typed, in any order, so "Paul Skenes" finds the stored
  // "Skenes, Paul" (a single %phrase% match only works for "Skenes, Pa...").
  const tokens = query.replace(/,/g, " ").split(/\s+/).filter(Boolean)
    .map((t) => t.replace(/[%_\\]/g, "\\$&"));
  let q = client.from("pitchers").select("player_id, pitcher_name");
  tokens.forEach((t) => { q = q.ilike("pitcher_name", `%${t}%`); });
  const { data, error } = await q.order("pitcher_name").limit(8);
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


// --------------------------------------------------------------------------
// Past-season overlay for the movement chart. Earlier seasons come from static
// files (history/<player_id>.json, built by pipeline/build_history_json.py), so
// the live Supabase tables are not involved. Each past row is scored against
// its own season's league, same as the live score.
// --------------------------------------------------------------------------

// Earlier seasons come from static files in the site: one bundled history.json
// (every pitcher), with the per-pitcher history/<id>.json files as a fallback.
let historyBundlePromise = null;
function loadHistoryBundle() {
  if (!historyBundlePromise) {
    historyBundlePromise = fetch("history.json")
      .then((resp) => (resp.ok ? resp.json() : null))
      .catch(() => null);
  }
  return historyBundlePromise;
}

async function fetchPlayerHistory(playerId) {
  if (state.historyCache[playerId]) return state.historyCache[playerId];
  let raw = null;
  const bundle = await loadHistoryBundle();
  if (bundle) {
    window.USCORE_BUILD.history = "bundle";
    raw = bundle[String(playerId)] || [];
  } else {
    try {
      const resp = await fetch(`history/${encodeURIComponent(playerId)}.json`);
      if (resp.ok) {
        window.USCORE_BUILD.history = window.USCORE_BUILD.history || "per-pitcher files";
        raw = (await resp.json()).rows || [];
      } else if (!window.USCORE_BUILD.history) {
        window.USCORE_BUILD.history = "missing";
      }
    } catch (err) {
      console.warn("history fetch failed for", playerId, err);
    }
  }
  const rows = (raw || []).map((r) => ({
    season: r.s, pitch_type: r.t, velo: r.v, ivb_in: r.i, horizontal_in: r.h,
    spin_rpm: r.sp, usage_rate: r.u, display_score: r.sc,
  }));
  state.historyCache[playerId] = rows;
  updateBuildStamp();
  return rows;
}

// A small line in the footer showing which site files are live, so a stale or
// missing file is obvious at a glance.
function updateBuildStamp() {
  const b = window.USCORE_BUILD || {};
  let el = document.getElementById("build-stamp");
  if (!el) {
    const foot = document.querySelector("footer");
    if (!foot) return;
    el = document.createElement("p");
    el.id = "build-stamp";
    el.className = "build-stamp";
    foot.appendChild(el);
  }
  const ok = (v) => (v ? "\u2713" : "\u2717 missing");
  el.textContent = `Build ${b.stamp} \u00b7 app ${ok(b.app)} \u00b7 pitcher card ${ok(b.card)} \u00b7 tabs ${ok(b.nav)} \u00b7 history ${b.history ? "\u2713 " + b.history : "not loaded yet"}`;
}

// showProfileLink is only true when this panel is opened from the
// per-pitch-type leaderboard, where the person hasn't navigated to this
// pitcher's own profile yet. When it's opened from the player (arsenal)
// view, they're already looking at that pitcher's full profile, so the
// link would be a no-op and is left off.
function buildDetailPanel(row, cloud, pitchType, { showProfileLink = false } = {}) {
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
        <div class="move-chart"></div>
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
      try {
        initHistoryControls(td, r, state.rows, state.pitchType);
      } catch (err) {
        console.error(err); // a stale pitcher-card.js must never take the table down with it
        const slot = td.querySelector(".move-chart");
        if (slot) slot.innerHTML = '<p class="chart-caption">Chart unavailable: pitcher-card.js is out of date.</p>';
      }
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

function setPitchControlsHidden(hidden) {
  document.getElementById("pitch-select").hidden = hidden;
  const label = document.querySelector("label[for=pitch-select]");
  if (label) label.hidden = hidden;
}

function renderPlayerView() {
  setPitchControlsHidden(true);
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
  setPitchControlsHidden(false);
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
  // "Show all" lives in the top toolbar, next to "Show pitch metrics" (moved here
  // so it holds even if an older leaderboard.html still has it at the bottom).
  const lf = document.getElementById("leaderboard-footer");
  const toolbar = document.querySelector(".table-toolbar");
  const metricsBtn = document.getElementById("toggle-metrics-btn");
  if (lf && toolbar && metricsBtn && !toolbar.contains(lf)) toolbar.insertBefore(lf, metricsBtn);
  updateBuildStamp();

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
