#!/usr/bin/env tsx
/**
 * scripts/gen-test-city.ts
 *
 * Generates fake daily + climate binary cache files for a fake "Test City"
 * (locationId 9999999) with known-good data so we can test chart rendering
 * without any API calls.
 *
 * Run once: npx tsx scripts/gen-test-city.ts
 */

import { writeFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "../data");
mkdirSync(DATA_DIR, { recursive: true });

const LOCATION_ID = 9999999;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rand(min: number, max: number) {
  return min + Math.random() * (max - min);
}

function packColumns(colIds: number[], columns: (number | null)[][]): Buffer {
  const numCols = colIds.length;
  const numRows = columns[0]!.length;

  const headerRaw = 5 + numCols;
  const headerSize = Math.ceil(headerRaw / 4) * 4;
  const dataSize = numRows * numCols * 4;

  const buf = Buffer.alloc(headerSize + dataSize);
  buf.writeUInt32LE(numRows, 0);
  buf.writeUInt8(numCols, 4);
  for (let c = 0; c < numCols; c++) buf.writeUInt8(colIds[c]!, 5 + c);

  const f32 = new Float32Array(buf.buffer, buf.byteOffset + headerSize, numRows * numCols);
  for (let c = 0; c < numCols; c++) {
    const col = columns[c]!;
    const offset = c * numRows;
    for (let r = 0; r < numRows; r++) {
      const v = col[r];
      f32[offset + r] = (v === null || v === undefined || Number.isNaN(v as number)) ? NaN : v as number;
    }
  }
  return buf;
}

// ---------------------------------------------------------------------------
// Generate daily data: 3 years back → 14 days ahead
// ---------------------------------------------------------------------------

const COL = { TIME: 0, TMAX: 1, TMIN: 2, TAVG: 3, PRECIP: 4, WIND: 7, DAYLIGHT: 8, FEELS_MAX: 9, FEELS_MIN: 10 };

const now = new Date();
const startDate = new Date(Date.UTC(now.getUTCFullYear() - 3, now.getUTCMonth(), now.getUTCDate()));
const endDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 14));

const times: number[] = [];
const tmax: number[] = [];
const tmin: number[] = [];
const tavg: number[] = [];
const precip: number[] = [];
const wind: number[] = [];
const daylight: number[] = [];
const feelsMax: number[] = [];
const feelsMin: number[] = [];

// Simulate a seasonal cycle: warm summer, cool winter
const cur = new Date(startDate);
while (cur <= endDate) {
  // Use UTC midnight timestamp
  const t = Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth(), cur.getUTCDate()) / 1000;
  times.push(t);

  // Day of year 0–365, drive a sinusoidal seasonal cycle (UTC)
  const doy = (Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth(), cur.getUTCDate()) - Date.UTC(cur.getUTCFullYear(), 0, 0)) / 86400000;
  // Peak in summer (~day 182), trough in winter — highs 55–90°F over the year
  const seasonal = Math.sin((doy / 365) * Math.PI * 2 - Math.PI / 2); // -1 in winter, +1 in summer
  const baseHigh = 72 + seasonal * 18 + rand(-4, 4);   // 50–90°F range
  const high = Math.max(50, Math.min(90, baseHigh));
  const drop = rand(5, 50);
  const low = Math.max(0, high - drop);

  tmax.push(high);
  tmin.push(low);
  tavg.push((high + low) / 2);
  feelsMax.push(high - rand(0, 5));
  feelsMin.push(low - rand(0, 8));
  precip.push(Math.random() < 0.3 ? rand(0.01, 0.8) : 0);
  wind.push(rand(2, 18));
  // Daylight: 8–16 hrs depending on season
  daylight.push(12 + seasonal * 4 + rand(-0.5, 0.5));

  cur.setUTCDate(cur.getUTCDate() + 1);
}

console.log(`Generated ${times.length} daily rows (${new Date(times[0]! * 1000).toISOString().slice(0,10)} → ${new Date(times[times.length-1]! * 1000).toISOString().slice(0,10)})`);

const dailyBuf = packColumns(
  [COL.TIME, COL.TMAX, COL.TMIN, COL.TAVG, COL.FEELS_MAX, COL.FEELS_MIN, COL.PRECIP, COL.WIND, COL.DAYLIGHT],
  [times, tmax, tmin, tavg, feelsMax, feelsMin, precip, wind, daylight]
);
writeFileSync(join(DATA_DIR, `${LOCATION_ID}_daily.bin`), dailyBuf);
console.log(`Wrote ${LOCATION_ID}_daily.bin (${(dailyBuf.length / 1024).toFixed(1)} KB)`);

// Also write a marker so server thinks full history is present
writeFileSync(join(DATA_DIR, `${LOCATION_ID}_daily_full.marker`), new Date().toISOString());

// ---------------------------------------------------------------------------
// Generate climate data: percentile bands per DOY (366 rows)
// ---------------------------------------------------------------------------

const CLIM_COL = { DOY: 0, TMAX_P10: 1, TMAX_P25: 2, TMAX_P50: 3, TMAX_P75: 4, TMAX_P90: 5, TMIN_P10: 6, TMIN_P25: 7, TMIN_P50: 8, TMIN_P75: 9, TMIN_P90: 10 };

const doys: number[] = [];
const tmaxP10: number[] = [], tmaxP25: number[] = [], tmaxP50: number[] = [], tmaxP75: number[] = [], tmaxP90: number[] = [];
const tminP10: number[] = [], tminP25: number[] = [], tminP50: number[] = [], tminP75: number[] = [], tminP90: number[] = [];

for (let doy = 1; doy <= 366; doy++) {
  const seasonal = Math.sin((doy / 366) * Math.PI * 2 - Math.PI / 2);
  const baseHigh = 72 + seasonal * 18;
  const baseLow  = baseHigh - 25;

  doys.push(doy);
  tmaxP10.push(baseHigh - 12);
  tmaxP25.push(baseHigh - 7);
  tmaxP50.push(baseHigh);
  tmaxP75.push(baseHigh + 7);
  tmaxP90.push(baseHigh + 12);
  tminP10.push(baseLow - 10);
  tminP25.push(baseLow - 5);
  tminP50.push(baseLow);
  tminP75.push(baseLow + 5);
  tminP90.push(baseLow + 10);
}

const climateBuf = packColumns(
  [CLIM_COL.DOY, CLIM_COL.TMAX_P10, CLIM_COL.TMAX_P25, CLIM_COL.TMAX_P50, CLIM_COL.TMAX_P75, CLIM_COL.TMAX_P90,
   CLIM_COL.TMIN_P10, CLIM_COL.TMIN_P25, CLIM_COL.TMIN_P50, CLIM_COL.TMIN_P75, CLIM_COL.TMIN_P90],
  [doys, tmaxP10, tmaxP25, tmaxP50, tmaxP75, tmaxP90, tminP10, tminP25, tminP50, tminP75, tminP90]
);
writeFileSync(join(DATA_DIR, `${LOCATION_ID}_climate.bin`), climateBuf);
console.log(`Wrote ${LOCATION_ID}_climate.bin (${(climateBuf.length / 1024).toFixed(1)} KB)`);

// ---------------------------------------------------------------------------
// Verify the binary by re-reading it
// ---------------------------------------------------------------------------

const check = Buffer.from(dailyBuf);
const numRows = check.readUInt32LE(0);
const numCols = check.readUInt8(4);
const ids = [];
for (let i = 0; i < numCols; i++) ids.push(check.readUInt8(5 + i));
console.log(`\nVerify daily.bin: numRows=${numRows} numCols=${numCols} colIds=${ids}`);

// Read first tmax value (col index 1 in the packed layout)
const headerSize = Math.ceil((5 + numCols) / 4) * 4;
const f32 = new Float32Array(dailyBuf.buffer, dailyBuf.byteOffset + headerSize, numRows * numCols);
console.log(`First tmax (col 1, row 0): ${f32[1 * numRows + 0]?.toFixed(1)}°F`);
console.log(`First tmin (col 2, row 0): ${f32[2 * numRows + 0]?.toFixed(1)}°F`);
console.log(`\n✓ Done. Restart dev server then load http://localhost:5173`);
