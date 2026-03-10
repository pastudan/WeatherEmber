import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import "dotenv/config";
import {
  geocode,
  fetchHistoricalDaily,
  fetchFullHistoricalDaily,
  fetchForecastDaily,
  fetchHourlyArchive,
  fetchHourlyForecast,
} from "./openmeteo.js";
import {
  hasDailyCache,
  hasFullDailyCache,
  hasDailyBin,
  hasClimateBin,
  readDailyBin,
  readClimateBin,
  writeDailyBin,
  writeClimateBin,
  hasHourlyPastParquet,
  hasHourlyBin,
  readHourlyBin,
  writeHourlyBin,
  invalidateHourlyBin,
  hourlyPastParquetPath,
  queryHourlyFromPast,
  mergeIngestHourlyPast,
  ingestDaily,
  mergeIngestDaily,
  queryDaily,
  queryClimatology,
} from "./db.js";
import { packColumns } from "./binary.js";
import { COL, CLIM_COL } from "../shared/types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new Hono();

// Track in-progress full-history backfill promises keyed by locationId
// so concurrent requests don't trigger duplicate fetches
const backfillInProgress = new Map<number, Promise<void>>();

async function ensureFullHistory(locationId: number, lat: number, lon: number) {
  if (hasFullDailyCache(locationId)) return;
  if (backfillInProgress.has(locationId)) return backfillInProgress.get(locationId)!;

  const p = (async () => {
    console.log(`[server] Starting full history backfill for location ${locationId}...`);
    try {
      const rows = await fetchFullHistoricalDaily(lat, lon);
      await mergeIngestDaily(locationId, rows);
      // Invalidate the daily .bin so next request regenerates with full data
      writeDailyBin(locationId, packColumns(
        [COL.TIME, COL.TMAX, COL.TMIN, COL.TAVG, COL.FEELS_MAX, COL.FEELS_MIN, COL.PRECIP, COL.WIND, COL.DAYLIGHT],
        await queryDaily(locationId).then(r => [
          r.map(x => x.time), r.map(x => x.tmax), r.map(x => x.tmin),
          r.map(x => x.tavg), r.map(x => x.feels_max), r.map(x => x.feels_min),
          r.map(x => x.precip), r.map(x => x.wind), r.map(x => x.daylight),
        ]),
      ));
      console.log(`[server] Full history backfill complete for location ${locationId}`);
    } catch (e: any) {
      console.error(`[server] Backfill failed for ${locationId}:`, e.message);
    } finally {
      backfillInProgress.delete(locationId);
    }
  })();

  backfillInProgress.set(locationId, p);
}

// In-memory geocode cache — results rarely change, TTL 24h
const geocodeCache = new Map<string, { results: any[]; ts: number }>();
const GEOCODE_TTL = 24 * 60 * 60 * 1000;

// --- Geocoding ---
app.get("/api/geocode", async (c) => {
  const q = c.req.query("q");
  if (!q) return c.json({ error: "Missing q" }, 400);

  // Fake test city — always available, no network needed
  if (q.toLowerCase() === 'test') {
    return c.json([{
      id: 9999999,
      name: "Test City",
      region: "Testland",
      country: "Test",
      latitude: 0,
      longitude: 0,
      timezone: "UTC",
    }]);
  }

  const key = q.trim().toLowerCase();
  const cached = geocodeCache.get(key);
  if (cached && Date.now() - cached.ts < GEOCODE_TTL) {
    return c.json(cached.results, 200, { "Cache-Control": "public, max-age=86400" });
  }

  try {
    const results = await geocode(q);
    geocodeCache.set(key, { results, ts: Date.now() });
    return c.json(results, 200, { "Cache-Control": "public, max-age=86400" });
  } catch (e: any) {
    console.error("[geocode]", e.message);
    return c.json({ error: e.message }, 500);
  }
});

// --- Daily data: fast initial load (60 days back + 16 days forecast) ---
app.get("/api/history/:locationId/daily", async (c) => {
  const locationId = parseInt(c.req.param("locationId"), 10);
  const latStr = c.req.query("lat");
  const lonStr = c.req.query("lon");

  if (!latStr || !lonStr) return c.json({ error: "Missing lat/lon" }, 400);
  const lat = parseFloat(latStr);
  const lon = parseFloat(lonStr);

  try {
    // Fast path: serve pre-packed binary directly from disk
    if (hasDailyBin(locationId)) {
      const cached = readDailyBin(locationId);
      // Kick off full history backfill in background (skip for test/fake cities)
      if (locationId !== 9999999) ensureFullHistory(locationId, lat, lon);
      return c.body(cached, 200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "public, max-age=3600",
      });
    }

    if (!hasDailyCache(locationId)) {
      console.log(`[server] Fetching recent daily for location ${locationId}...`);
      // Only fetch last 60 days + forecast — fast (~300ms vs 4s for full history)
      const [historical, forecast] = await Promise.all([
        fetchHistoricalDaily(lat, lon),
        fetchForecastDaily(lat, lon),
      ]);

      const map = new Map(historical.map((r) => [r.time, r]));
      for (const r of forecast) map.set(r.time, r);
      const merged = Array.from(map.values()).sort((a, b) =>
        a.time.localeCompare(b.time),
      );

      await ingestDaily(locationId, merged);
    }

    const rows = await queryDaily(locationId);

    const buf = packColumns(
      [COL.TIME, COL.TMAX, COL.TMIN, COL.TAVG, COL.FEELS_MAX, COL.FEELS_MIN, COL.PRECIP, COL.WIND, COL.DAYLIGHT],
      [
        rows.map((r) => r.time), rows.map((r) => r.tmax),
        rows.map((r) => r.tmin), rows.map((r) => r.tavg),
        rows.map((r) => r.feels_max), rows.map((r) => r.feels_min),
        rows.map((r) => r.precip), rows.map((r) => r.wind),
        rows.map((r) => r.daylight),
      ],
    );

    writeDailyBin(locationId, buf);

    // Kick off full history backfill in background (skip for test/fake cities)
    if (locationId !== 9999999) ensureFullHistory(locationId, lat, lon);

    return c.body(buf, 200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=3600",
    });
  } catch (e: any) {
    console.error("[daily]", e.message);
    return c.json({ error: e.message }, 500);
  }
});

// ---------------------------------------------------------------------------
// Hourly live cache — today + future data in memory, TTL 30 minutes.
// Historical (past) data is stored permanently in a per-location parquet.
// ---------------------------------------------------------------------------

interface LiveHourlyEntry {
  rows: Array<{ time: string; temp: number | null; feels: number | null;
    humidity: number | null; precip: number | null; cloud: number | null; wind: number | null }>;
  fetchedAt: number;
  start: string; // first date in the live range (today)
  end: string;   // last date fetched
}

const hourlyLiveCache = new Map<number, LiveHourlyEntry>();
const LIVE_TTL_MS = 30 * 60 * 1000; // 30 minutes

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

function yesterdayUTC(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// --- Hourly data for a date window ---
app.get("/api/history/:locationId/hourly", async (c) => {
  const locationId = parseInt(c.req.param("locationId"), 10);
  const latStr = c.req.query("lat");
  const lonStr = c.req.query("lon");
  const start = c.req.query("start");
  const end = c.req.query("end");

  if (!latStr || !lonStr || !start || !end) {
    return c.json({ error: "Missing lat, lon, start, or end" }, 400);
  }

  const lat = parseFloat(latStr);
  const lon = parseFloat(lonStr);

  // Cap end date to today + 14 days (Open-Meteo forecast limit)
  const maxEndDt = new Date();
  maxEndDt.setUTCDate(maxEndDt.getUTCDate() + 14);
  const cappedEnd = end > maxEndDt.toISOString().slice(0, 10)
    ? maxEndDt.toISOString().slice(0, 10) : end;

  const today = todayUTC();
  const yesterday = yesterdayUTC();

  try {
    // Fast path: exact window already packed to .bin
    if (hasHourlyBin(locationId, start, cappedEnd)) {
      return c.body(readHourlyBin(locationId), 200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "public, max-age=1800",
      });
    }

    // ── Past segment (start → yesterday) ──────────────────────────────────
    // Once a day is in the past parquet it is never re-fetched.
    let pastRows: Array<{ time: number; temp: number | null; feels: number | null;
      humidity: number | null; precip: number | null; cloud: number | null; wind: number | null }> = [];

    if (start <= yesterday) {
      const pastEnd = cappedEnd < today ? cappedEnd : yesterday;

      if (!hasHourlyPastParquet(locationId)) {
        // First time: fetch entire past range and write to permanent parquet
        console.log(`[server] Fetching archive hourly ${start}..${pastEnd} for location ${locationId}...`);
        const fetched = await fetchHourlyArchive(lat, lon, start, pastEnd);
        await mergeIngestHourlyPast(locationId, fetched);
      } else {
        // Parquet exists — check if it already covers the requested past range.
        // Query first; if we get rows back for the full range we're done.
        // If there are gaps (user scrolled far back), fetch the missing stretch.
        const existing = await queryHourlyFromPast(locationId, start, pastEnd);
        // Simple gap check: if we have fewer than expected hours, fetch and merge
        const expectedHours = (new Date(pastEnd).getTime() - new Date(start).getTime()) / 3600000 + 1;
        if (existing.length < expectedHours * 0.9) {
          console.log(`[server] Hourly past parquet gap detected (${existing.length}/${Math.floor(expectedHours)}h), fetching ${start}..${pastEnd}...`);
          const fetched = await fetchHourlyArchive(lat, lon, start, pastEnd);
          await mergeIngestHourlyPast(locationId, fetched);
        }
      }

      pastRows = await queryHourlyFromPast(locationId, start, pastEnd);
    }

    // ── Live segment (today → cappedEnd) ──────────────────────────────────
    // Kept in memory only; written to past parquet by midnight rollover.
    let liveRowsByTime: Map<string, typeof hourlyLiveCache extends Map<any, infer V> ? V["rows"][0] : never> = new Map();

    if (cappedEnd >= today) {
      const liveEnd = cappedEnd;
      const cached = hourlyLiveCache.get(locationId);
      const isStale = !cached || (Date.now() - cached.fetchedAt) > LIVE_TTL_MS
        || cached.end < liveEnd;

      if (isStale) {
        console.log(`[server] Fetching live hourly ${today}..${liveEnd} for location ${locationId}...`);
        const fetched = await fetchHourlyForecast(lat, lon, today, liveEnd);
        const entry: LiveHourlyEntry = {
          rows: fetched.map(r => ({ ...r })),
          fetchedAt: Date.now(),
          start: today,
          end: liveEnd,
        };
        hourlyLiveCache.set(locationId, entry);
        invalidateHourlyBin(locationId);
      }

      const live = hourlyLiveCache.get(locationId)!;
      // Filter to requested range
      for (const r of live.rows) {
        if (r.time >= today && r.time.slice(0, 10) <= cappedEnd) {
          liveRowsByTime.set(r.time, r);
        }
      }
    }

    // ── Merge & pack ──────────────────────────────────────────────────────
    // Convert live rows (string timestamps) to epoch seconds for merging
    const liveConverted = Array.from(liveRowsByTime.values()).map(r => ({
      time: Math.floor(new Date(r.time.endsWith("Z") ? r.time : r.time + "Z").getTime() / 1000),
      temp: r.temp, feels: r.feels, humidity: r.humidity,
      precip: r.precip, cloud: r.cloud, wind: r.wind,
    }));

    const allRows = [...pastRows, ...liveConverted]
      .sort((a, b) => a.time - b.time);

    const buf = packColumns(
      [COL.TIME, COL.TAVG, COL.FEELS_MAX, COL.HUMIDITY, COL.PRECIP, COL.CLOUD, COL.WIND],
      [
        allRows.map(r => r.time),    allRows.map(r => r.temp),
        allRows.map(r => r.feels),   allRows.map(r => r.humidity),
        allRows.map(r => r.precip),  allRows.map(r => r.cloud),
        allRows.map(r => r.wind),
      ],
    );

    writeHourlyBin(locationId, buf, start, cappedEnd);

    return c.body(buf, 200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=1800",
    });
  } catch (e: any) {
    console.error("[hourly]", e.message);
    return c.json({ error: e.message }, 500);
  }
});

// --- Climatology percentiles ---
// Requires full history to be meaningful. If backfill is still in progress, waits for it.
app.get("/api/climate/:locationId", async (c) => {
  const locationId = parseInt(c.req.param("locationId"), 10);
  const latStr = c.req.query("lat");
  const lonStr = c.req.query("lon");

  if (!latStr || !lonStr) return c.json({ error: "Missing lat/lon" }, 400);
  const lat = parseFloat(latStr);
  const lon = parseFloat(lonStr);

  try {
    // Fast path: serve pre-packed binary directly from disk
    if (hasClimateBin(locationId)) {
      return c.body(readClimateBin(locationId), 200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "public, max-age=86400",
      });
    }

    if (!hasDailyCache(locationId)) {
      return c.json({ error: "No data cached yet. Fetch /api/history first." }, 404);
    }

    // Serve climate from whatever data we have right now — don't wait for backfill.
    // The backfill will invalidate climateBin when done, so the next request will
    // recompute from the full 80+ year dataset automatically.
    console.log(`[server] Computing climate for location ${locationId} (${hasFullDailyCache(locationId) ? "full" : "recent"} data)...`);

    const rows = await queryClimatology(locationId);

    const buf = packColumns(
      [
        CLIM_COL.DOY,
        CLIM_COL.TMAX_P10, CLIM_COL.TMAX_P25, CLIM_COL.TMAX_P50, CLIM_COL.TMAX_P75, CLIM_COL.TMAX_P90,
        CLIM_COL.TMIN_P10, CLIM_COL.TMIN_P25, CLIM_COL.TMIN_P50, CLIM_COL.TMIN_P75, CLIM_COL.TMIN_P90,
      ],
      [
        rows.map((r) => r.doy),
        rows.map((r) => r.tmax_p10), rows.map((r) => r.tmax_p25),
        rows.map((r) => r.tmax_p50), rows.map((r) => r.tmax_p75),
        rows.map((r) => r.tmax_p90), rows.map((r) => r.tmin_p10),
        rows.map((r) => r.tmin_p25), rows.map((r) => r.tmin_p50),
        rows.map((r) => r.tmin_p75), rows.map((r) => r.tmin_p90),
      ],
    );

    writeClimateBin(locationId, buf);

    return c.body(buf, 200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=86400",
    });
  } catch (e: any) {
    console.error("[climate]", e.message);
    return c.json({ error: e.message }, 500);
  }
});

// ---------------------------------------------------------------------------
// Midnight rollover — flush today's live cache to permanent past parquet
// Runs at 00:05 UTC each day so the just-completed day becomes permanent.
// ---------------------------------------------------------------------------

function scheduleMidnightRollover() {
  const now = new Date();
  const nextRollover = new Date();
  nextRollover.setUTCHours(0, 5, 0, 0); // 00:05 UTC
  if (nextRollover <= now) nextRollover.setUTCDate(nextRollover.getUTCDate() + 1);
  const msUntil = nextRollover.getTime() - now.getTime();

  setTimeout(async () => {
    console.log("[server] Midnight rollover: flushing live hourly cache to past parquet...");
    const yesterday = yesterdayUTC();

    for (const [locationId, entry] of hourlyLiveCache.entries()) {
      // Only flush rows that are now in the past (before today)
      const pastRows = entry.rows.filter(r => r.time.slice(0, 10) <= yesterday);
      if (pastRows.length === 0) continue;
      try {
        await mergeIngestHourlyPast(locationId, pastRows);
        console.log(`[server] Flushed ${pastRows.length} rows for location ${locationId} to past parquet`);
      } catch (e: any) {
        console.error(`[server] Rollover failed for ${locationId}:`, e.message);
      }
    }

    // Clear the live cache so fresh forecast data is fetched next request
    hourlyLiveCache.clear();
    console.log("[server] Midnight rollover complete");

    // Schedule the next rollover
    scheduleMidnightRollover();
  }, msUntil);

  console.log(`[server] Next hourly rollover scheduled in ${Math.round(msUntil / 60000)}m`);
}

scheduleMidnightRollover();

// Serve Vite-built frontend in production
app.use(
  "/*",
  serveStatic({
    root: join(__dirname, "../../dist/client"),
    rewriteRequestPath: (p) => p,
  }),
);

const PORT = parseInt(process.env.PORT ?? "3000", 10);
serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`[server] EmberWeather running on http://localhost:${PORT}`);
});
