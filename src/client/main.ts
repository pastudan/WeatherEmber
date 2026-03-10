import uPlot from "uplot";
import { InertiaController } from "./lib/inertia.js";
import { fetchBinary, unpackBuffer } from "./lib/binary.js";
import {
  buildTempChartOptions,
  buildTempData,
  buildPrecipChartOptions,
  buildWindChartOptions,
  buildDaylightChartOptions,
  buildDaylightData,
  updateXAxisFormatter,
  makeMidnightLabelHook,
  type SmoothedDailyData,
} from "./charts/index.js";
import { smoothFloat32 } from "./lib/smooth.js";
import { COL } from "../shared/types.js";
import type { GeoLocation } from "../shared/types.js";
import type { UnpackedBuffer } from "./lib/binary.js";
import "uplot/dist/uPlot.min.css";
import "./styles/main.css";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface AppState {
  location: GeoLocation | null;
  dailyData: UnpackedBuffer | null;
  climateData: UnpackedBuffer | null;
  hourlyData: UnpackedBuffer | null;       // loaded on demand
  hourlyRange: [string, string] | null;   // which window is cached
  loading: boolean;
  isHourlyActive: boolean;               // whether charts are showing hourly
}

const state: AppState = {
  location: null,
  dailyData: null,
  climateData: null,
  hourlyData: null,
  hourlyRange: null,
  loading: false,
  isHourlyActive: false,
};

// uPlot instances
let plots: uPlot[] = [];
let inertia: InertiaController | null = null;

// Current visible range in seconds (updated by onRangeChange, read by midnight label hook)
let currentRangeSecs = 7 * 86400;

// Smoothing sigma: ~3 day radius for daily data
const DAILY_SMOOTH_SIGMA = 2.5;
// Zoom threshold (seconds) for hourly switch
// Switch to hourly when days are spaced at least this many px apart
const HOURLY_PX_PER_DAY = 60;

function isHourlyZoom(rangeSecs: number): boolean {
  const chartW = getChartWidth();
  const pxPerDay = chartW / (rangeSecs / 86400);
  return pxPerDay >= HOURLY_PX_PER_DAY;
}

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------

const searchInput = document.getElementById("search-input") as HTMLInputElement;
const searchBtn = document.getElementById("search-btn") as HTMLButtonElement;
const searchLoading = document.getElementById("search-loading") as HTMLElement;
const locationName = document.getElementById("location-name")!;
const suggestionBox = document.getElementById("suggestions")!;
const statusBar = document.getElementById("status-bar")!;
const chartsContainer = document.getElementById("charts-container")!;
const loadingOverlay = document.getElementById("loading-overlay") as HTMLElement;
const tempEl = document.getElementById("chart-temp")!;
const precipEl = document.getElementById("chart-precip")!;
const windEl = document.getElementById("chart-wind")!;
const daylightEl = document.getElementById("chart-daylight")!;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setSearchLoading(on: boolean) {
  searchLoading.style.display = on ? "block" : "none";
  searchBtn.style.display = on ? "none" : "flex";
}

function setStatus(msg: string, isError = false) {
  statusBar.textContent = msg;
  statusBar.style.color = isError ? "#e07070" : "#888";
}

// ---------------------------------------------------------------------------
// Build smoothed daily uPlot data arrays
// ---------------------------------------------------------------------------

function buildSmoothedDailyData(daily: UnpackedBuffer): SmoothedDailyData {
  const timesRaw = daily.cols.get(COL.TIME);
  if (!timesRaw) throw new Error(`Missing TIME column (${COL.TIME}) in daily buffer. ColIds: [${[...daily.cols.keys()]}]`);
  const tmaxRaw = daily.cols.get(COL.TMAX);
  if (!tmaxRaw) throw new Error(`Missing TMAX column (${COL.TMAX}) in daily buffer. ColIds: [${[...daily.cols.keys()]}]`);
  const tminRaw = daily.cols.get(COL.TMIN);
  if (!tminRaw) throw new Error(`Missing TMIN column (${COL.TMIN}) in daily buffer`);
  const precipRaw = daily.cols.get(COL.PRECIP);
  if (!precipRaw) throw new Error(`Missing PRECIP column (${COL.PRECIP}) in daily buffer`);
  const windRaw = daily.cols.get(COL.WIND);
  if (!windRaw) throw new Error(`Missing WIND column (${COL.WIND}) in daily buffer`);
  const daylightRaw = daily.cols.get(COL.DAYLIGHT);
  if (!daylightRaw) throw new Error(`Missing DAYLIGHT column (${COL.DAYLIGHT}) in daily buffer`);

  const times = Array.from(timesRaw);
  return {
    times,
    tmax: smoothFloat32(tmaxRaw, DAILY_SMOOTH_SIGMA),
    tmin: smoothFloat32(tminRaw, DAILY_SMOOTH_SIGMA),
    precip: smoothFloat32(precipRaw, DAILY_SMOOTH_SIGMA),
    wind:   smoothFloat32(windRaw, DAILY_SMOOTH_SIGMA),
    daylight: smoothFloat32(daylightRaw, 1.5),
  };
}

function buildHourlyData(hourly: UnpackedBuffer): {
  times: number[];
  temp: (number | null)[];
  precip: (number | null)[];
  wind: (number | null)[];
} {
  const times = Array.from(hourly.cols.get(COL.TIME)!);
  return {
    times,
    temp:   smoothFloat32(hourly.cols.get(COL.TAVG)!, 1.5),
    precip: Array.from(hourly.cols.get(COL.PRECIP)!).map(v => isNaN(v) ? 0 : v),
    wind:   smoothFloat32(hourly.cols.get(COL.WIND)!, 1.5),
  };
}

// ---------------------------------------------------------------------------
// Chart creation
// ---------------------------------------------------------------------------

function getChartWidth(): number {
  return chartsContainer.clientWidth - 4;
}

function destroyPlots() {
  for (const p of plots) p.destroy();
  plots = [];
  inertia?.destroy();
  inertia = null;
}

function buildPlots(preserveRange?: [number, number]) {
  const { dailyData, climateData } = state;
  if (!dailyData) return;

  destroyPlots();

  const w = getChartWidth();
  const totalH = chartsContainer.clientHeight - 4;

  // Guard: if container isn't laid out yet, retry after a frame
  if (w < 10 || totalH < 10) {
    requestAnimationFrame(() => buildPlots(preserveRange));
    return;
  }
  const tempH = Math.floor(totalH * 0.50);
  const smallH = Math.floor(totalH * 0.165);
  const lastH = totalH - tempH - smallH * 2;

  const smoothed = buildSmoothedDailyData(dailyData);

  // Temperature chart
  const tempOpts = buildTempChartOptions(w, tempH);
  const tempData = buildTempData(smoothed, climateData);
  const tempPlot = new uPlot(tempOpts, tempData as any, tempEl);

  const precipData = smoothed.precip.map(v => v === null ? NaN : v);
  const windData = smoothed.wind.map(v => v === null ? NaN : v);

  // Precipitation chart
  const precipOpts = buildPrecipChartOptions(w, smallH);
  const precipPlot = new uPlot(precipOpts, [smoothed.times, precipData] as any, precipEl);

  // Wind chart
  const windOpts = buildWindChartOptions(w, smallH);
  const windPlot = new uPlot(windOpts, [smoothed.times, windData] as any, windEl);

  // Daylight chart (bottom, shows x-axis + midnight label overdraw)
  const midnightHook = makeMidnightLabelHook(() => currentRangeSecs, () => state.isHourlyActive);
  const daylightOpts = buildDaylightChartOptions(w, lastH, { drawAxes: [midnightHook] });
  const daylightData = buildDaylightData(smoothed);
  const daylightPlot = new uPlot(daylightOpts, daylightData as any, daylightEl);

  plots = [tempPlot, precipPlot, windPlot, daylightPlot];

  const now = Date.now() / 1000;
  const defaultMin = preserveRange ? preserveRange[0] : now - 2 * 86400;
  const defaultMax = preserveRange ? preserveRange[1] : now + 5 * 86400;

  inertia = new InertiaController(chartsContainer, {
    zoomSpeed: 0.003,
    friction: 0.88,
    minRange: 3600 * 2,
    maxRange: 3600 * 24 * 365 * 120,
  });

  for (const plot of plots) inertia.register(plot);
  inertia.setRange(defaultMin, defaultMax);
  inertia.onRangeChange = onRangeChange;
  state.isHourlyActive = false;
}

// Swap the active charts to hourly data (called when zoomed in past threshold)
function activateHourly(hourly: UnpackedBuffer) {
  const hd = buildHourlyData(hourly);

  // Update temp chart: series 5 = tmin, 6 = tmax → hourly has single "temp"
  // We reuse the same series structure but feed the hourly temp into both tmin/tmax
  // so the band collapses to a line — that's the correct hourly behavior.
  const tempPlot = plots[0]!;
  const precipPlot = plots[1]!;
  const windPlot = plots[2]!;
  const daylightPlot = plots[3]!;

  // Temp chart: index [0]=time, [1..4]=climate, [5]=tmin, [6]=tmax
  const curTempData = tempPlot.data;
  tempPlot.setData([
    hd.times,
    curTempData[1],  // keep climate bands (they're still daily/DOY-based)
    curTempData[2],
    curTempData[3],
    curTempData[4],
    hd.temp,         // tmin = hourly temp
    hd.temp,         // tmax = hourly temp (band collapses to line at hourly res)
  ] as any);

  // Precip: [0]=time, [1]=precip
  precipPlot.setData([hd.times, hd.precip] as any);

  // Wind: [0]=time, [1]=wind
  windPlot.setData([hd.times, hd.wind] as any);

  // Daylight doesn't change at hourly resolution — keep daily
  // (daylight is a daily value, no hourly equivalent)

  state.isHourlyActive = true;
}

// Revert charts back to smoothed daily data
function revertToDaily() {
  if (!state.dailyData || !state.isHourlyActive) return;
  const smoothed = buildSmoothedDailyData(state.dailyData);

  const tempPlot = plots[0]!;
  const precipPlot = plots[1]!;
  const windPlot = plots[2]!;

  const tempData = buildTempData(smoothed, state.climateData);
  tempPlot.setData(tempData as any);
  precipPlot.setData([smoothed.times, smoothed.precip] as any);
  windPlot.setData([smoothed.times, smoothed.wind] as any);

  state.isHourlyActive = false;
}

// ---------------------------------------------------------------------------
// Dynamic resolution switching + x-axis label format
// ---------------------------------------------------------------------------

let hourlyPending = false;

// Called every time the visible range changes
function onRangeChange(minTs: number, maxTs: number) {
  const rangeSecs = maxTs - minTs;
  currentRangeSecs = rangeSecs;

  // Only update the axis formatter on the bottom (daylight) chart
  const daylightPlot = plots[3];
  if (daylightPlot) {
    updateXAxisFormatter(daylightPlot, rangeSecs, state.isHourlyActive);
  }

  if (isHourlyZoom(rangeSecs)) {
    tryActivateHourly(minTs, maxTs);
  } else if (state.isHourlyActive) {
    revertToDaily();
  }
}

async function tryActivateHourly(minTs: number, maxTs: number) {
  if (!state.location) return;

  // Add a 2-day buffer on each side
  const startDt = new Date((minTs - 2 * 86400) * 1000);
  const endDt   = new Date((maxTs + 2 * 86400) * 1000);
  const startDate = startDt.toISOString().slice(0, 10);
  const endDate   = endDt.toISOString().slice(0, 10);

  const alreadyCovered =
    state.hourlyRange &&
    state.hourlyRange[0] <= startDate &&
    state.hourlyRange[1] >= endDate;

  if (alreadyCovered && state.hourlyData) {
    if (!state.isHourlyActive) activateHourly(state.hourlyData);
    return;
  }

  if (hourlyPending) return;
  hourlyPending = true;

  const { id: locationId, latitude: lat, longitude: lon } = state.location;

  try {
    const res = await fetch(
      `/api/history/${locationId}/hourly?lat=${lat}&lon=${lon}&start=${startDate}&end=${endDate}`,
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    const hourly = unpackBuffer(buf);

    state.hourlyData = hourly;
    state.hourlyRange = [startDate, endDate];

    // Only activate if we're still zoomed in
    const [curMin, curMax] = inertia?.getRange() ?? [0, 0];
    if (isHourlyZoom(curMax - curMin)) {
      activateHourly(hourly);
    }

    setStatus(`Hourly data loaded — zoomed to ${startDate} – ${endDate}`);
  } catch (e: any) {
    console.warn("[hourly]", e.message);
  } finally {
    hourlyPending = false;
  }
}

// ---------------------------------------------------------------------------
// Location search
// ---------------------------------------------------------------------------

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let geocodeResults: GeoLocation[] = [];

async function loadLocation(loc: GeoLocation) {
  if (state.loading) return;

  state.location = loc;
  state.loading = true;
  state.error = null;
  state.hourlyData = null;
  state.hourlyRange = null;
  locationName.textContent = `${loc.name}${loc.region ? ", " + loc.region : ""}, ${loc.country}`;
  setStatus("Loading weather data… (first load may take 30–60s while fetching 80 years of history)");
  loadingOverlay.style.display = "flex";

  try {
    const [dailyBuf, climateBuf] = await Promise.all([
      fetchBinary(`/api/history/${loc.id}/daily?lat=${loc.latitude}&lon=${loc.longitude}`),
      fetchBinary(`/api/climate/${loc.id}?lat=${loc.latitude}&lon=${loc.longitude}`).catch(() => null),
    ]);

    state.dailyData = dailyBuf;
    state.climateData = climateBuf;
    buildPlots();
    setStatus(
      `${loc.name} — ${dailyBuf.numRows.toLocaleString()} days loaded` +
        (climateBuf ? "" : " · climate data loading…"),
    );

    if (!climateBuf) {
      setTimeout(async () => {
        try {
          const cb = await fetchBinary(`/api/climate/${loc.id}?lat=${loc.latitude}&lon=${loc.longitude}`);
          state.climateData = cb;
          const curRange = inertia?.getRange();
          buildPlots(curRange);
          setStatus(`${loc.name} — climate percentiles loaded`);
        } catch { /* ignore */ }
      }, 3000);
    }
  } catch (e: any) {
    (state as any).error = e.message;
    setStatus(`Error: ${e.message}`, true);
  } finally {
    state.loading = false;
    loadingOverlay.style.display = "none";
  }
}

async function runSearch(q: string) {
  if (!q.trim()) return;
  setSearchLoading(true);
  try {
    const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`);
    geocodeResults = await res.json();
    renderSuggestions();
  } catch (e: any) {
    setStatus(`Search error: ${e.message}`, true);
  } finally {
    setSearchLoading(false);
  }
}

function renderSuggestions() {
  suggestionBox.innerHTML = "";
  if (!geocodeResults.length) {
    const li = document.createElement("li");
    li.textContent = "No results";
    li.className = "suggestion-none";
    suggestionBox.appendChild(li);
    suggestionBox.style.display = "block";
    return;
  }
  for (const loc of geocodeResults) {
    const li = document.createElement("li");
    li.textContent = `${loc.name}${loc.region ? ", " + loc.region : ""}, ${loc.country}`;
    li.addEventListener("click", () => {
      searchInput.value = li.textContent ?? "";
      suggestionBox.style.display = "none";
      loadLocation(loc);
    });
    suggestionBox.appendChild(li);
  }
  suggestionBox.style.display = "block";
}

searchInput.addEventListener("input", () => {
  const q = searchInput.value.trim();
  if (!q) { suggestionBox.style.display = "none"; return; }
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => runSearch(q), 300);
});

searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    if (debounceTimer) clearTimeout(debounceTimer);
    runSearch(searchInput.value.trim());
  }
  if (e.key === "Escape") { suggestionBox.style.display = "none"; }
});

searchBtn.addEventListener("click", () => {
  if (debounceTimer) clearTimeout(debounceTimer);
  runSearch(searchInput.value.trim());
});

document.addEventListener("click", (e) => {
  if (!searchInput.contains(e.target as Node) && !suggestionBox.contains(e.target as Node)) {
    suggestionBox.style.display = "none";
  }
});

// ---------------------------------------------------------------------------
// Resize
// ---------------------------------------------------------------------------

let resizeTimer: ReturnType<typeof setTimeout> | null = null;
window.addEventListener("resize", () => {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.dailyData) {
      const curRange = inertia?.getRange();
      buildPlots(curRange);
    }
  }, 100);
});

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function bootstrap() {
  setStatus("Loading San Francisco…");
  setSearchLoading(true);
  try {
    const res = await fetch("/api/geocode?q=San+Francisco");
    const results: GeoLocation[] = await res.json();
    if (results[0]) {
      searchInput.value = `${results[0].name}, ${results[0].region}, ${results[0].country}`;
      await loadLocation(results[0]);
    }
  } catch {
    setStatus("Search for a location above to get started.");
  } finally {
    setSearchLoading(false);
  }
}

bootstrap();
