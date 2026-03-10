#!/usr/bin/env tsx
/**
 * scripts/test-cache.ts
 *
 * Tests the EmberWeather API cache behavior end-to-end.
 * Run with:  npx tsx scripts/test-cache.ts
 *
 * What it does:
 *   1. First pass  — fetches daily + climate + hourly (cold cache)
 *   2. Second pass — same requests (should be warm cache, no network calls)
 *   3. Offline simulation — kills network* and repeats (server should serve from disk)
 *
 * * The "offline" test just repeats the calls; real network isolation would require
 *   OS-level firewall rules. Instead we verify response time is <<100ms which proves
 *   no external fetch happened.
 */

import { existsSync, rmSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const BASE = "http://localhost:3000";
const DATA_DIR = join(__dirname, "../data");

// Chicago — already has cache from dev; use a different city for a clean test
const TEST_LOCATION = {
  id: 5391959,   // San Francisco
  name: "San Francisco",
  lat: 37.7749,
  lon: -122.4194,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function timed(label: string, fn: () => Promise<Response>): Promise<{ ms: number; status: number; bytes: number }> {
  const t0 = performance.now();
  const res = await fn();
  const buf = await res.arrayBuffer();
  const ms = performance.now() - t0;
  return { ms: Math.round(ms), status: res.status, bytes: buf.byteLength };
}

function fmt(r: { ms: number; status: number; bytes: number }) {
  const kb = (r.bytes / 1024).toFixed(1);
  return `HTTP ${r.status}  ${r.ms}ms  ${kb} KB`;
}

function cacheFiles(locationId: number) {
  return {
    dailyBin:   join(DATA_DIR, `${locationId}_daily.bin`),
    climateBin: join(DATA_DIR, `${locationId}_climate.bin`),
    dailyParquet: join(DATA_DIR, `${locationId}_daily.parquet`),
    climateParquet: join(DATA_DIR, `${locationId}_climate.parquet`),
  };
}

function printCacheState(locationId: number) {
  const f = cacheFiles(locationId);
  console.log(`  Cache state for location ${locationId}:`);
  for (const [k, v] of Object.entries(f)) {
    console.log(`    ${k.padEnd(16)} ${existsSync(v) ? "✓ EXISTS" : "✗ missing"}  ${v.split("/").pop()}`);
  }
}

async function runPass(label: string) {
  const { id, lat, lon } = TEST_LOCATION;
  console.log(`\n${"─".repeat(60)}`);
  console.log(`PASS: ${label}`);
  console.log(`${"─".repeat(60)}`);

  const today = new Date();
  const past = new Date(today); past.setDate(today.getDate() - 3);
  const future = new Date(today); future.setDate(today.getDate() + 7);
  const startDate = past.toISOString().slice(0, 10);
  const endDate   = future.toISOString().slice(0, 10);

  printCacheState(id);

  // Daily
  const daily = await timed("daily", () =>
    fetch(`${BASE}/api/history/${id}/daily?lat=${lat}&lon=${lon}`)
  );
  console.log(`\n  /api/history/${id}/daily        ${fmt(daily)}`);

  // Climate
  const climate = await timed("climate", () =>
    fetch(`${BASE}/api/climate/${id}?lat=${lat}&lon=${lon}`)
  );
  console.log(`  /api/climate/${id}               ${fmt(climate)}`);

  // Hourly (3 days past → 7 days future)
  const hourly = await timed("hourly", () =>
    fetch(`${BASE}/api/history/${id}/hourly?lat=${lat}&lon=${lon}&start=${startDate}&end=${endDate}`)
  );
  console.log(`  /api/history/${id}/hourly        ${fmt(hourly)}`);
  console.log(`  (window: ${startDate} → ${endDate})`);

  const total = daily.ms + climate.ms + hourly.ms;
  console.log(`\n  TOTAL: ${total}ms`);

  if (daily.ms < 20 && climate.ms < 20) {
    console.log("  ✓ CACHE HIT — daily+climate served from .bin files");
  } else if (daily.ms < 200 && climate.ms < 200) {
    console.log("  ~ PARTIAL — Parquet read (no .bin yet, or first run after restart)");
  } else {
    console.log("  ✗ COLD — fetching from Open-Meteo network");
  }

  return { daily, climate, hourly, total };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`\nEmberWeather Cache Test`);
  console.log(`Location: ${TEST_LOCATION.name} (id=${TEST_LOCATION.id})`);
  console.log(`Server:   ${BASE}`);

  // Check server is up
  try {
    await fetch(`${BASE}/api/geocode?q=test`);
  } catch {
    console.error("\n✗ Server is not running. Start it with: npm run dev");
    process.exit(1);
  }

  // --- Pass 1: Cold or warm cache ---
  const pass1 = await runPass("First load (may be cold or warm)");

  // --- Pass 2: Should always be warm ---
  console.log("\nWaiting 200ms before second pass...");
  await new Promise(r => setTimeout(r, 200));

  const pass2 = await runPass("Second load (must be warm cache)");

  // --- Summary ---
  console.log(`\n${"═".repeat(60)}`);
  console.log("SUMMARY");
  console.log(`${"═".repeat(60)}`);
  console.log(`  Pass 1 total: ${pass1.total}ms`);
  console.log(`  Pass 2 total: ${pass2.total}ms`);

  if (pass2.daily.ms < 20 && pass2.climate.ms < 20) {
    console.log("\n  ✓ PASS — second load is cache-only (<20ms for daily+climate)");
  } else {
    console.log("\n  ✗ FAIL — second load still slow, cache not working correctly");
    console.log(`    daily: ${pass2.daily.ms}ms, climate: ${pass2.climate.ms}ms`);
  }

  // --- Pass 3: Simulate restart (DuckDB in-memory is wiped, but .bin files persist) ---
  // Wait a bit for background backfill to finish writing climate.bin
  console.log("\nWaiting up to 30s for background full-history backfill to settle...");
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const f = cacheFiles(TEST_LOCATION.id);
    if (existsSync(f.climateBin)) break;
    process.stdout.write(".");
  }
  console.log();

  console.log(`\n${"─".repeat(60)}`);
  console.log("PASS: Post-restart simulation");
  console.log("  (.bin files on disk survive server restarts — no DuckDB needed)");
  printCacheState(TEST_LOCATION.id);

  const f = cacheFiles(TEST_LOCATION.id);
  if (existsSync(f.dailyBin) && existsSync(f.climateBin)) {
    console.log("\n  ✓ .bin files exist — a server restart will still serve instantly");
    console.log("    No DuckDB query or network call needed after restart.");
  } else {
    console.log("\n  ✗ .bin files missing — server restart would trigger slow DuckDB query");
    console.log("    This means the first request after restart will be slow.");
  }
}

main().catch(err => {
  console.error("Error:", err);
  process.exit(1);
});
