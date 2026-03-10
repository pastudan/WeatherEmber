import uPlot from "uplot";
import { buildTempGradient, tempToColor } from "../lib/colors.js";
import { CLIM_COL } from "../../shared/types.js";
import type { UnpackedBuffer } from "../lib/binary.js";

// ---------------------------------------------------------------------------
// X-axis tick placement — stable, UTC-aligned ticks at clean intervals
// ---------------------------------------------------------------------------

// Threshold (in seconds) for switching to hourly labels on x-axis
// Matches ~60px/day at typical screen widths (1920px ≈ 32 days, use 21 as buffer)
const HOURLY_LABEL_THRESHOLD = 21 * 86400;

// Choose a clean tick interval (in seconds) that gives ~5–10 ticks across the range.
// All intervals align to UTC boundaries so ticks never jump during pan.
function pickInterval(rangeSecs: number): { secs: number; type: "hour" | "day" | "month" } {
  if (rangeSecs <=  1 * 86400)  return { secs:  3600,       type: "hour"  }; // ≤1d  → every 1h
  if (rangeSecs <=  3 * 86400)  return { secs:  3 * 3600,   type: "hour"  }; // ≤3d  → every 3h
  if (rangeSecs <=  7 * 86400)  return { secs:  6 * 3600,   type: "hour"  }; // ≤7d  → every 6h
  if (rangeSecs <= 14 * 86400)  return { secs: 12 * 3600,   type: "hour"  }; // ≤14d → every 12h
  if (rangeSecs <= 21 * 86400)  return { secs:  86400,      type: "day"   }; // ≤21d → every day
  if (rangeSecs <= 60 * 86400)  return { secs:  7 * 86400,  type: "day"   }; // ≤60d → every 7d
  if (rangeSecs <= 200 * 86400) return { secs:  30 * 86400, type: "month" }; // ≤200d→ monthly
  if (rangeSecs <= 500 * 86400) return { secs:  60 * 86400, type: "month" }; // ≤500d→ bi-monthly
  return                               { secs: 120 * 86400, type: "month" }; // else → quarterly
}

// Generate UTC-aligned tick timestamps for [min, max] at the given interval.
function makeSplits(_u: uPlot, _axisIdx: number, min: number, max: number): number[] {
  const rangeSecs = max - min;
  const { secs, type } = pickInterval(rangeSecs);
  const ticks: number[] = [];

  if (type === "month") {
    // Step by N months, always landing on the 1st at UTC midnight
    const monthStep = Math.round(secs / (30 * 86400));
    const d = new Date(min * 1000);
    // Rewind to 1st of current month
    d.setUTCDate(1);
    d.setUTCHours(0, 0, 0, 0);
    // Snap start month to a clean multiple if stepping > 1 month
    if (monthStep > 1) {
      const m = d.getUTCMonth();
      d.setUTCMonth(Math.floor(m / monthStep) * monthStep);
    }
    while (d.getTime() / 1000 <= max + secs) {
      const ts = d.getTime() / 1000;
      if (ts >= min) ticks.push(ts);
      d.setUTCMonth(d.getUTCMonth() + monthStep);
      if (ticks.length > 30) break; // safety
    }
  } else {
    // Hour/day: find first UTC-aligned boundary >= min
    const first = Math.ceil(min / secs) * secs;
    for (let t = first; t <= max; t += secs) {
      ticks.push(t);
      if (ticks.length > 50) break; // safety
    }
  }

  return ticks;
}

// Format a single tick value given the current range
function formatTick(v: number, rangeSecs: number, hourlyMode: boolean): string {
  const d = new Date(v * 1000);

  if (hourlyMode || rangeSecs < HOURLY_LABEL_THRESHOLD) {
    const h = d.getUTCHours();
    if (h === 0) {
      return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    }
    const ampm = h < 12 ? "am" : "pm";
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    return `${hour12}${ampm}`;
  }

  // Daily / weekly / monthly: "Mar 9"
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function makeTimeAxisValues(rangeSecs: number, hourlyMode = false) {
  return (_u: uPlot, vals: number[]) => vals.map((v) => formatTick(v, rangeSecs, hourlyMode));
}

// Returns true if a Unix timestamp (seconds) is at UTC midnight
function isMidnight(v: number): boolean {
  return v % 86400 === 0;
}

// Hook that repaints midnight tick labels in a brighter, bolder style.
// Attach to the bottom (daylight) chart's drawAxes hook.
export function makeMidnightLabelHook(getRangeSecs: () => number, getHourlyActive: () => boolean): (u: uPlot) => void {
  return (u: uPlot) => {
    if (!getHourlyActive() && getRangeSecs() >= HOURLY_LABEL_THRESHOLD) return;

    const axis = u.axes[0];
    if (!axis || !axis.show) return;

    const splits = (axis as any)._splits as number[] | undefined;
    if (!splits || splits.length === 0) return;

    const ctx = u.ctx;
    const { left, top, width: w, height: h } = u.bbox;
    const axisH = (axis as any)._size as number || 30;
    const plotBottom = top + h;
    const labelY = plotBottom + axisH * 0.55;

    ctx.save();
    ctx.font = "bold 11px system-ui, sans-serif";
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (const v of splits) {
      if (!isMidnight(v)) continue;
      const px = u.valToPos(v, "x", true);
      if (px < left || px > left + w) continue;

      const label = new Date(v * 1000).toLocaleDateString("en-US", {
        month: "short", day: "numeric", timeZone: "UTC",
      });

      ctx.clearRect(px - 32, labelY - 9, 64, 18);
      ctx.fillText(label, px, labelY);
    }
    ctx.restore();
  };
}

// Called on every range change — updates splits function + label formatter.
// The inertia layer's setScale redraws every frame, so no manual redraw needed.
export function updateXAxisFormatter(plot: uPlot, rangeSecs: number, hourlyMode: boolean) {
  const axis = plot.axes[0];
  if (!axis) return;
  axis.splits = makeSplits;
  axis.values = makeTimeAxisValues(rangeSecs, hourlyMode);
}

// ---------------------------------------------------------------------------
// Shared axis builders
// ---------------------------------------------------------------------------

function timeAxis(show = true, rangeSecs = 7 * 86400): uPlot.Axis {
  return {
    show,
    scale: "x",
    stroke: "#888",
    grid: { stroke: "#2a2a2a", width: 1 },
    ticks: { stroke: "#444", size: 4 },
    splits: makeSplits,
    values: makeTimeAxisValues(rangeSecs),
  };
}

function leftAxis(label: string, unit: string): uPlot.Axis {
  return {
    label,
    scale: "y",
    side: 3,
    stroke: "#aaa",
    grid: { stroke: "#1e1e1e", width: 1 },
    ticks: { stroke: "#333", size: 4 },
    values: (_, vals) => vals.map((v) => `${Math.round(v)}${unit}`),
    size: 52,
  };
}

function noDots(): uPlot.Series["points"] {
  return { show: false };
}

// ---------------------------------------------------------------------------
// Smoothed data interface (already processed by main.ts)
// ---------------------------------------------------------------------------

export interface SmoothedDailyData {
  times: number[];
  tmax: (number | null)[];
  tmin: (number | null)[];
  precip: (number | null)[];
  wind: (number | null)[];
  daylight: (number | null)[];
}

// ---------------------------------------------------------------------------
// Temperature chart
// ---------------------------------------------------------------------------

export function buildTempChartOptions(width: number, height: number): uPlot.Options {
  return {
    width,
    height,
    cursor: {
      sync: { key: "main" },
      drag: { x: false, y: false },
    },
    select: { show: false },
    legend: { show: false },
    padding: [8, 0, 0, 0],
    scales: {
      x: { time: true },
      y: { auto: true },
    },
    axes: [
      timeAxis(false),
      leftAxis("Temp", "°F"),
    ],
    series: [
      {},
      // 1: tmax_p10 climate lower outer
      { label: "p10", stroke: "transparent", fill: "transparent", width: 0, points: noDots() },
      // 2: tmax_p90 climate upper outer — teal tint matching the cold-zone palette
      { label: "p90", stroke: "transparent", fill: "rgba(78,152,184,0.09)", width: 0,
        paths: uPlot.paths.linear!(), points: noDots() },
      // 3: tmax_p25 climate lower inner
      { label: "p25", stroke: "transparent", fill: "transparent", width: 0, points: noDots() },
      // 4: tmax_p75 climate upper inner
      { label: "p75", stroke: "transparent", fill: "rgba(78,152,184,0.15)", width: 0,
        paths: uPlot.paths.linear!(), points: noDots() },
      // 5: tmin actual — color from palette at ~40°F (freezing-cold zone)
      { label: "Low", stroke: tempToColor(40, 0.9), fill: "transparent", width: 2,
        paths: uPlot.paths.linear!(), points: { show: false } },
      // 6: tmax actual — color from palette at ~72°F (comfortable zone)
      { label: "High", stroke: tempToColor(72, 0.9), fill: "transparent", width: 2,
        paths: uPlot.paths.linear!(), points: { show: false } },
    ],
    bands: [
      { series: [1, 2] },
      { series: [3, 4] },
    ],
    hooks: {
      draw: [
        (u) => {
          const now = Date.now() / 1000;
          const { left, top, width: w, height: h } = u.bbox;
          const ctx = u.ctx;
          const x = u.valToPos(now, "x", true);
          if (x >= left && x <= left + w) {
            ctx.save();
            ctx.strokeStyle = "rgba(255,255,255,0.18)";
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(x, top);
            ctx.lineTo(x, top + h);
            ctx.stroke();
            ctx.restore();
            ctx.save();
            ctx.fillStyle = "rgba(255,255,255,0.025)";
            ctx.fillRect(x, top, left + w - x, h);
            ctx.restore();
          }
        },
      ],
      drawSeries: [
        (u, seriesIdx) => {
          if (seriesIdx !== 6) return;
          const ctx = u.ctx;
          const { left, top, width: w, height: h } = u.bbox;
          const tAtTop = u.posToVal(top, "y");
          const tAtBot = u.posToVal(top + h, "y");

          ctx.save();
          ctx.beginPath();
          ctx.rect(left, top, w, h);
          ctx.clip();

          const grad = buildTempGradient(ctx, top + h, top, tAtBot, tAtTop, 0.55);
          const data = u.data;
          const ts = data[0] as number[];
          const tmaxArr = data[6] as (number | null)[];
          const tminArr = data[5] as (number | null)[];

          if (!ts.length) { ctx.restore(); return; }

          ctx.beginPath();
          let started = false;
          for (let i = 0; i < ts.length; i++) {
            const tmax = tmaxArr[i];
            if (tmax === null || tmax === undefined || isNaN(tmax as number)) continue;
            const cx = Math.round(u.valToPos(ts[i]!, "x", true));
            const cy = Math.round(u.valToPos(tmax, "y", true));
            if (!started) { ctx.moveTo(cx, cy); started = true; }
            else ctx.lineTo(cx, cy);
          }
          for (let i = ts.length - 1; i >= 0; i--) {
            const tmin = tminArr[i];
            if (tmin === null || tmin === undefined || isNaN(tmin as number)) continue;
            const cx = Math.round(u.valToPos(ts[i]!, "x", true));
            const cy = Math.round(u.valToPos(tmin, "y", true));
            ctx.lineTo(cx, cy);
          }
          ctx.closePath();
          ctx.fillStyle = grad;
          ctx.fill();
          ctx.restore();
        },
      ],
    },
  };
}

// Map daily timestamps to climate percentile values (DOY lookup)
export function buildTempData(
  smoothed: SmoothedDailyData,
  climate: UnpackedBuffer | null,
): uPlot.AlignedData {
  const { times, tmax, tmin } = smoothed;
  // uPlot expects NaN (not null) as the missing value sentinel
  const tmaxF = tmax.map(v => v === null ? NaN : v);
  const tminF = tmin.map(v => v === null ? NaN : v);

  if (!climate) {
    const empty = new Array(times.length).fill(null);
    return [times, empty, empty, empty, empty, tminF, tmaxF] as uPlot.AlignedData;
  }

  const climDoy = Array.from(climate.cols.get(CLIM_COL.DOY)!);
  const p10 = climate.cols.get(CLIM_COL.TMAX_P10)!;
  const p25 = climate.cols.get(CLIM_COL.TMAX_P25)!;
  const p75 = climate.cols.get(CLIM_COL.TMAX_P75)!;
  const p90 = climate.cols.get(CLIM_COL.TMAX_P90)!;

  const doyIndex = new Map<number, number>();
  for (let i = 0; i < climDoy.length; i++) {
    doyIndex.set(Math.round(climDoy[i]!), i);
  }

  const climP10: (number | null)[] = [];
  const climP25: (number | null)[] = [];
  const climP75: (number | null)[] = [];
  const climP90: (number | null)[] = [];

  for (const t of times) {
    const d = new Date(t * 1000);
    const start = Date.UTC(d.getUTCFullYear(), 0, 0);
    const doy = Math.floor((d.getTime() - start) / (1000 * 60 * 60 * 24));
    const idx = doyIndex.get(doy);
    if (idx !== undefined) {
      climP10.push(p10[idx] ?? null);
      climP25.push(p25[idx] ?? null);
      climP75.push(p75[idx] ?? null);
      climP90.push(p90[idx] ?? null);
    } else {
      climP10.push(null); climP25.push(null);
      climP75.push(null); climP90.push(null);
    }
  }

  return [times, climP10, climP90, climP25, climP75, tminF, tmaxF] as uPlot.AlignedData;
}

// ---------------------------------------------------------------------------
// Precipitation chart
// ---------------------------------------------------------------------------

export function buildPrecipChartOptions(width: number, height: number): uPlot.Options {
  return {
    width,
    height,
    cursor: { sync: { key: "main" }, drag: { x: false, y: false } },
    select: { show: false },
    legend: { show: false },
    padding: [4, 0, 0, 0],
    scales: { x: { time: true }, y: { min: 0, auto: true } },
    axes: [
      timeAxis(false),
      leftAxis("Precip", "\""),
    ],
    series: [
      {},
      {
        label: "Precip",
        stroke: "#4a9fd4",
        fill: "rgba(74,159,212,0.5)",
        width: 1,
        points: { show: false },
        paths: uPlot.paths.bars!({ size: [0.9, 8] }),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Wind chart
// ---------------------------------------------------------------------------

export function buildWindChartOptions(width: number, height: number): uPlot.Options {
  return {
    width,
    height,
    cursor: { sync: { key: "main" }, drag: { x: false, y: false } },
    select: { show: false },
    legend: { show: false },
    padding: [4, 0, 0, 0],
    scales: { x: { time: true }, y: { min: 0, auto: true } },
    axes: [
      timeAxis(false),
      leftAxis("Wind", " mph"),
    ],
    series: [
      {},
      {
        label: "Wind",
        stroke: "#7ab",
        fill: "rgba(120,170,187,0.25)",
        width: 1.5,
        points: { show: false },
        paths: uPlot.paths.linear!(),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Daylight chart (bottom — shows x-axis)
// ---------------------------------------------------------------------------

export function buildDaylightChartOptions(
  width: number,
  height: number,
  extraHooks?: Partial<uPlot.Hooks.Arrays>,
): uPlot.Options {
  return {
    width,
    height,
    cursor: { sync: { key: "main" }, drag: { x: false, y: false } },
    select: { show: false },
    legend: { show: false },
    padding: [4, 0, 0, 0],
    scales: { x: { time: true }, y: { auto: true } },
    axes: [
      timeAxis(true),  // only bottom chart shows labels
      leftAxis("Daylight", "h"),
    ],
    series: [
      {},
      {
        label: "Daylight",
        stroke: "#f0c040",
        fill: "rgba(240,192,64,0.2)",
        width: 1.5,
        points: { show: false },
        paths: uPlot.paths.linear!(),
      },
    ],
    hooks: extraHooks ?? {},
  };
}

export function buildDaylightData(smoothed: SmoothedDailyData): uPlot.AlignedData {
  const dl = smoothed.daylight.map(v => v === null ? NaN : v);
  return [smoothed.times, dl] as uPlot.AlignedData;
}
