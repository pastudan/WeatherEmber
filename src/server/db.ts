import { DuckDBInstance } from "@duckdb/node-api";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { mkdirSync, existsSync, readdirSync, readFileSync, writeFileSync, rmSync } from "fs";
import type { DailyRow, HourlyRow } from "./openmeteo.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "../../data");

let db: Awaited<ReturnType<typeof DuckDBInstance.create>> | null = null;
let conn: any = null;

export async function getDB() {
  if (!db) {
    mkdirSync(DATA_DIR, { recursive: true });
    db = await DuckDBInstance.create(":memory:");
    conn = await db.connect();
    await conn.run("INSTALL parquet; LOAD parquet;");
  }
  return conn;
}

// ---------------------------------------------------------------------------
// File paths
// ---------------------------------------------------------------------------

function dailyParquetPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_daily.parquet`);
}

// Sentinel file written after full history (1940–present) is ingested
function fullDailyMarkerPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_daily_full.marker`);
}

function climateParquetPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_climate.parquet`);
}

// Pre-packed binary response cache — zero processing on repeat requests
function dailyBinPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_daily.bin`);
}

function climateBinPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_climate.bin`);
}

// Single grow-only parquet for all past (pre-today) hourly data
export function hourlyPastParquetPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_hourly_past.parquet`);
}

// Pre-packed binary + sidecar meta file for the most-recently-served hourly window
function hourlyBinPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_hourly.bin`);
}

function hourlyBinMetaPath(locationId: number) {
  return join(DATA_DIR, `${locationId}_hourly.bin.meta`);
}

// ---------------------------------------------------------------------------
// Cache helpers
// ---------------------------------------------------------------------------

export function hasDailyCache(locationId: number): boolean {
  return existsSync(dailyParquetPath(locationId));
}

export function hasFullDailyCache(locationId: number): boolean {
  return existsSync(fullDailyMarkerPath(locationId));
}

export function hasDailyBin(locationId: number): boolean {
  return existsSync(dailyBinPath(locationId));
}

export function hasClimateBin(locationId: number): boolean {
  return existsSync(climateBinPath(locationId));
}

export function readDailyBin(locationId: number): Uint8Array {
  const b = readFileSync(dailyBinPath(locationId));
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

export function readClimateBin(locationId: number): Uint8Array {
  const b = readFileSync(climateBinPath(locationId));
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

export function writeDailyBin(locationId: number, buf: ArrayBuffer): void {
  writeFileSync(dailyBinPath(locationId), Buffer.from(buf));
}

export function writeClimateBin(locationId: number, buf: ArrayBuffer): void {
  writeFileSync(climateBinPath(locationId), Buffer.from(buf));
}

// Find a cached hourly parquet file that fully covers [startDate, endDate].
// Returns the path if found, null otherwise.
export function findHourlyCache(locationId: number, startDate: string, endDate: string): string | null {
  const exact = join(DATA_DIR, `${locationId}_hourly_${startDate}_${endDate}.parquet`);
  if (existsSync(exact)) return exact;

  const prefix = `${locationId}_hourly_`;
  let files: string[];
  try { files = readdirSync(DATA_DIR); } catch { return null; }

  for (const f of files) {
    if (!f.startsWith(prefix) || !f.endsWith(".parquet")) continue;
    // Filename format: {id}_hourly_{start}_{end}.parquet
    // start/end are ISO dates YYYY-MM-DD, each 10 chars
    const inner = f.slice(prefix.length, -".parquet".length); // "2026-03-09_2026-03-16"
    const fileStart = inner.slice(0, 10);
    const fileEnd   = inner.slice(11, 21);
    if (fileStart <= startDate && fileEnd >= endDate) {
      return join(DATA_DIR, f);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Hourly past-parquet helpers
// ---------------------------------------------------------------------------

export function hasHourlyPastParquet(locationId: number): boolean {
  return existsSync(hourlyPastParquetPath(locationId));
}

// Query rows from the grow-only past parquet for the given date range.
export async function queryHourlyFromPast(
  locationId: number,
  startDate: string,
  endDate: string,
): Promise<Array<{ time: number; temp: number | null; feels: number | null;
  humidity: number | null; precip: number | null; cloud: number | null; wind: number | null }>> {
  const c = await getDB();
  const path = hourlyPastParquetPath(locationId);
  const result = await c.runAndReadAll(`
    SELECT
      epoch(time)::INTEGER AS time,
      CAST(temp AS DOUBLE) AS temp,
      CAST(feels AS DOUBLE) AS feels,
      CAST(humidity AS DOUBLE) AS humidity,
      CAST(precip AS DOUBLE) AS precip,
      CAST(cloud AS DOUBLE) AS cloud,
      CAST(wind AS DOUBLE) AS wind
    FROM read_parquet('${path}')
    WHERE time >= '${startDate}'::TIMESTAMP
      AND time <  ('${endDate}'::DATE + INTERVAL 1 DAY)::TIMESTAMP
    ORDER BY time ASC
  `);
  return result.getRowObjects() as any;
}

// Merge-append new rows into the grow-only past parquet, deduplicating by timestamp.
// Existing rows win on conflict (archive data is authoritative once written).
export async function mergeIngestHourlyPast(
  locationId: number,
  rows: HourlyRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const c = await getDB();
  const path = hourlyPastParquetPath(locationId);

  await c.run(`CREATE OR REPLACE TABLE tmp_hourly_new (
    time TIMESTAMP, temp DOUBLE, feels DOUBLE,
    humidity DOUBLE, precip DOUBLE, cloud DOUBLE, wind DOUBLE
  )`);

  const BATCH = 2000;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    await c.run(`INSERT INTO tmp_hourly_new VALUES ${batch.map(r => `(
      '${r.time}'::TIMESTAMP,
      ${r.temp ?? "NULL"},
      ${r.feels ?? "NULL"},
      ${r.humidity ?? "NULL"},
      ${r.precip ?? "NULL"},
      ${r.cloud ?? "NULL"},
      ${r.wind ?? "NULL"}
    )`).join(",")}`);
  }

  if (existsSync(path)) {
    // Merge: existing rows + new rows for timestamps not already present
    await c.run(`
      CREATE OR REPLACE TABLE tmp_hourly_merged AS
      SELECT * FROM read_parquet('${path}')
      UNION ALL
      SELECT * FROM tmp_hourly_new
      WHERE time NOT IN (SELECT time FROM read_parquet('${path}'))
      ORDER BY time ASC
    `);
    await c.run(`COPY tmp_hourly_merged TO '${path}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
    await c.run(`DROP TABLE IF EXISTS tmp_hourly_merged`);
  } else {
    await c.run(`COPY tmp_hourly_new TO '${path}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
  }

  await c.run(`DROP TABLE IF EXISTS tmp_hourly_new`);
  console.log(`[db] Merged ${rows.length} rows into hourly past parquet: ${path}`);

  // Invalidate the hourly .bin — it may no longer reflect the latest data
  invalidateHourlyBin(locationId);
}

// ---------------------------------------------------------------------------
// Hourly .bin cache helpers
// ---------------------------------------------------------------------------

export function hasHourlyBin(locationId: number, startDate: string, endDate: string): boolean {
  const metaPath = hourlyBinMetaPath(locationId);
  if (!existsSync(hourlyBinPath(locationId)) || !existsSync(metaPath)) return false;
  try {
    const meta = readFileSync(metaPath, "utf8").trim().split("\n");
    return meta[0] === startDate && meta[1] === endDate;
  } catch { return false; }
}

export function readHourlyBin(locationId: number): Uint8Array {
  const b = readFileSync(hourlyBinPath(locationId));
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

export function writeHourlyBin(locationId: number, buf: ArrayBuffer, startDate: string, endDate: string): void {
  writeFileSync(hourlyBinPath(locationId), Buffer.from(buf));
  writeFileSync(hourlyBinMetaPath(locationId), `${startDate}\n${endDate}\n`);
}

export function invalidateHourlyBin(locationId: number): void {
  try { rmSync(hourlyBinPath(locationId)); } catch {}
  try { rmSync(hourlyBinMetaPath(locationId)); } catch {}
}

// ---------------------------------------------------------------------------
// Ingest — batch inserts to avoid massive VALUES clauses
// ---------------------------------------------------------------------------

function rowValues(r: DailyRow): string {
  return `(
    '${r.time}'::DATE,
    ${r.tmax ?? "NULL"},
    ${r.tmin ?? "NULL"},
    ${r.tavg ?? "NULL"},
    ${r.feels_max ?? "NULL"},
    ${r.feels_min ?? "NULL"},
    ${r.precip ?? "NULL"},
    ${r.wind ?? "NULL"},
    ${r.daylight ?? "NULL"},
    CAST(strftime(DATE '${r.time}', '%j') AS INTEGER)
  )`;
}

async function batchInsertDaily(c: any, tableName: string, rows: DailyRow[]): Promise<void> {
  const BATCH = 5000;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    await c.run(`INSERT INTO ${tableName} VALUES ${batch.map(rowValues).join(",")}`);
  }
}

export async function ingestDaily(locationId: number, rows: DailyRow[]): Promise<void> {
  const c = await getDB();
  const path = dailyParquetPath(locationId);

  await c.run(`CREATE OR REPLACE TABLE tmp_daily (
    time DATE, tmax DOUBLE, tmin DOUBLE, tavg DOUBLE,
    feels_max DOUBLE, feels_min DOUBLE, precip DOUBLE,
    wind DOUBLE, daylight DOUBLE, doy INTEGER
  )`);
  await batchInsertDaily(c, "tmp_daily", rows);
  await c.run(`COPY tmp_daily TO '${path}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
  await c.run(`DROP TABLE IF EXISTS tmp_daily`);
  console.log(`[db] Wrote daily parquet: ${path} (${rows.length} rows)`);
}

// Merge new rows (full history backfill) into existing daily parquet, deduplicating by date.
// New rows win on overlap. Writes a marker file when done so we know full history is present.
export async function mergeIngestDaily(locationId: number, rows: DailyRow[]): Promise<void> {
  const c = await getDB();
  const path = dailyParquetPath(locationId);
  const markerPath = fullDailyMarkerPath(locationId);

  // Invalidate any old climate cache since we now have more data
  const climatePath = join(DATA_DIR, `${locationId}_climate.parquet`);
  const climateBin  = join(DATA_DIR, `${locationId}_climate.bin`);
  for (const p of [climatePath, climateBin]) {
    try { rmSync(p); } catch {}
  }

  await c.run(`CREATE OR REPLACE TABLE tmp_new (
    time DATE, tmax DOUBLE, tmin DOUBLE, tavg DOUBLE,
    feels_max DOUBLE, feels_min DOUBLE, precip DOUBLE,
    wind DOUBLE, daylight DOUBLE, doy INTEGER
  )`);
  await batchInsertDaily(c, "tmp_new", rows);

  // Merge: existing rows for dates not in new data + all new rows
  await c.run(`
    CREATE OR REPLACE TABLE tmp_merged AS
    SELECT * FROM tmp_new
    UNION ALL
    SELECT * FROM read_parquet('${path}')
    WHERE time NOT IN (SELECT time FROM tmp_new)
    ORDER BY time ASC
  `);

  await c.run(`COPY tmp_merged TO '${path}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
  await c.run(`DROP TABLE IF EXISTS tmp_new`);
  await c.run(`DROP TABLE IF EXISTS tmp_merged`);

  // Write sentinel marker
  writeFileSync(markerPath, new Date().toISOString());
  console.log(`[db] Merged full history into ${path} (${rows.length} rows)`);
}


export async function ingestHourly(
  locationId: number,
  startDate: string,
  endDate: string,
  rows: HourlyRow[],
): Promise<void> {
  const c = await getDB();
  const path = join(DATA_DIR, `${locationId}_hourly_${startDate}_${endDate}.parquet`);

  await c.run(`CREATE OR REPLACE TABLE tmp_hourly (
    time TIMESTAMP, temp DOUBLE, feels DOUBLE,
    humidity DOUBLE, precip DOUBLE, cloud DOUBLE, wind DOUBLE
  )`);

  const BATCH = 2000;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    await c.run(`INSERT INTO tmp_hourly VALUES ${batch.map(r => `(
      '${r.time}'::TIMESTAMP,
      ${r.temp ?? "NULL"},
      ${r.feels ?? "NULL"},
      ${r.humidity ?? "NULL"},
      ${r.precip ?? "NULL"},
      ${r.cloud ?? "NULL"},
      ${r.wind ?? "NULL"}
    )`).join(",")}`);
  }

  await c.run(`COPY tmp_hourly TO '${path}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
  await c.run(`DROP TABLE IF EXISTS tmp_hourly`);
  console.log(`[db] Wrote hourly parquet: ${path} (${rows.length} rows)`);
}

// ---------------------------------------------------------------------------
// Query interfaces
// ---------------------------------------------------------------------------

export interface DailyQueryRow {
  time: number;
  tmax: number | null; tmin: number | null; tavg: number | null;
  feels_max: number | null; feels_min: number | null;
  precip: number | null; wind: number | null; daylight: number | null;
}

export interface ClimateRow {
  doy: number;
  tmax_p10: number; tmax_p25: number; tmax_p50: number; tmax_p75: number; tmax_p90: number;
  tmin_p10: number; tmin_p25: number; tmin_p50: number; tmin_p75: number; tmin_p90: number;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function queryDaily(locationId: number): Promise<DailyQueryRow[]> {
  const c = await getDB();
  const result = await c.runAndReadAll(`
    SELECT
      epoch(time::TIMESTAMP)::INTEGER AS time,
      CAST(tmax AS DOUBLE) AS tmax,
      CAST(tmin AS DOUBLE) AS tmin,
      CAST(tavg AS DOUBLE) AS tavg,
      CAST(feels_max AS DOUBLE) AS feels_max,
      CAST(feels_min AS DOUBLE) AS feels_min,
      CAST(precip AS DOUBLE) AS precip,
      CAST(wind AS DOUBLE) AS wind,
      CAST(daylight AS DOUBLE) AS daylight
    FROM read_parquet('${dailyParquetPath(locationId)}')
    ORDER BY time ASC
  `);
  return result.getRowObjects() as DailyQueryRow[];
}

export async function queryHourly(
  locationId: number,
  startDate: string,
  endDate: string,
): Promise<Array<{ time: number; temp: number | null; feels: number | null;
  humidity: number | null; precip: number | null; cloud: number | null; wind: number | null }>> {
  const c = await getDB();
  const path = findHourlyCache(locationId, startDate, endDate)
    ?? join(DATA_DIR, `${locationId}_hourly_${startDate}_${endDate}.parquet`);
  const result = await c.runAndReadAll(`
    SELECT
      epoch(time)::INTEGER AS time,
      CAST(temp AS DOUBLE) AS temp,
      CAST(feels AS DOUBLE) AS feels,
      CAST(humidity AS DOUBLE) AS humidity,
      CAST(precip AS DOUBLE) AS precip,
      CAST(cloud AS DOUBLE) AS cloud,
      CAST(wind AS DOUBLE) AS wind
    FROM read_parquet('${path}')
    ORDER BY time ASC
  `);
  return result.getRowObjects() as any;
}

export async function queryClimatology(locationId: number): Promise<ClimateRow[]> {
  const c = await getDB();
  const climatePath = climateParquetPath(locationId);

  // Fast path: pre-computed parquet already exists
  if (existsSync(climatePath)) {
    const result = await c.runAndReadAll(`
      SELECT
        CAST(doy AS INTEGER) AS doy,
        CAST(tmax_p10 AS DOUBLE) AS tmax_p10,
        CAST(tmax_p25 AS DOUBLE) AS tmax_p25,
        CAST(tmax_p50 AS DOUBLE) AS tmax_p50,
        CAST(tmax_p75 AS DOUBLE) AS tmax_p75,
        CAST(tmax_p90 AS DOUBLE) AS tmax_p90,
        CAST(tmin_p10 AS DOUBLE) AS tmin_p10,
        CAST(tmin_p25 AS DOUBLE) AS tmin_p25,
        CAST(tmin_p50 AS DOUBLE) AS tmin_p50,
        CAST(tmin_p75 AS DOUBLE) AS tmin_p75,
        CAST(tmin_p90 AS DOUBLE) AS tmin_p90
      FROM read_parquet('${climatePath}')
      ORDER BY doy ASC
    `);
    return result.getRowObjects() as ClimateRow[];
  }

  // Slow path (first time): compute percentiles + smoothing, then persist
  const dailyPath = dailyParquetPath(locationId);
  await c.run(`
    CREATE OR REPLACE TABLE tmp_climate AS
    WITH base AS (
      SELECT
        doy,
        percentile_cont(0.10) WITHIN GROUP (ORDER BY tmax::DOUBLE) AS tmax_p10_raw,
        percentile_cont(0.25) WITHIN GROUP (ORDER BY tmax::DOUBLE) AS tmax_p25_raw,
        percentile_cont(0.50) WITHIN GROUP (ORDER BY tmax::DOUBLE) AS tmax_p50_raw,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY tmax::DOUBLE) AS tmax_p75_raw,
        percentile_cont(0.90) WITHIN GROUP (ORDER BY tmax::DOUBLE) AS tmax_p90_raw,
        percentile_cont(0.10) WITHIN GROUP (ORDER BY tmin::DOUBLE) AS tmin_p10_raw,
        percentile_cont(0.25) WITHIN GROUP (ORDER BY tmin::DOUBLE) AS tmin_p25_raw,
        percentile_cont(0.50) WITHIN GROUP (ORDER BY tmin::DOUBLE) AS tmin_p50_raw,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY tmin::DOUBLE) AS tmin_p75_raw,
        percentile_cont(0.90) WITHIN GROUP (ORDER BY tmin::DOUBLE) AS tmin_p90_raw
      FROM read_parquet('${dailyPath}')
      WHERE tmax IS NOT NULL AND tmin IS NOT NULL
      GROUP BY doy
    )
    SELECT
      doy,
      AVG(tmax_p10_raw) OVER w AS tmax_p10,
      AVG(tmax_p25_raw) OVER w AS tmax_p25,
      AVG(tmax_p50_raw) OVER w AS tmax_p50,
      AVG(tmax_p75_raw) OVER w AS tmax_p75,
      AVG(tmax_p90_raw) OVER w AS tmax_p90,
      AVG(tmin_p10_raw) OVER w AS tmin_p10,
      AVG(tmin_p25_raw) OVER w AS tmin_p25,
      AVG(tmin_p50_raw) OVER w AS tmin_p50,
      AVG(tmin_p75_raw) OVER w AS tmin_p75,
      AVG(tmin_p90_raw) OVER w AS tmin_p90
    FROM base
    WINDOW w AS (ORDER BY doy ROWS BETWEEN 7 PRECEDING AND 7 FOLLOWING)
    ORDER BY doy ASC
  `);

  await c.run(`COPY tmp_climate TO '${climatePath}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
  await c.run(`DROP TABLE IF EXISTS tmp_climate`);
  console.log(`[db] Wrote climate parquet: ${climatePath}`);

  const result = await c.runAndReadAll(`
    SELECT
      CAST(doy AS INTEGER) AS doy,
      CAST(tmax_p10 AS DOUBLE) AS tmax_p10,
      CAST(tmax_p25 AS DOUBLE) AS tmax_p25,
      CAST(tmax_p50 AS DOUBLE) AS tmax_p50,
      CAST(tmax_p75 AS DOUBLE) AS tmax_p75,
      CAST(tmax_p90 AS DOUBLE) AS tmax_p90,
      CAST(tmin_p10 AS DOUBLE) AS tmin_p10,
      CAST(tmin_p25 AS DOUBLE) AS tmin_p25,
      CAST(tmin_p50 AS DOUBLE) AS tmin_p50,
      CAST(tmin_p75 AS DOUBLE) AS tmin_p75,
      CAST(tmin_p90 AS DOUBLE) AS tmin_p90
    FROM read_parquet('${climatePath}')
    ORDER BY doy ASC
  `);
  return result.getRowObjects() as ClimateRow[];
}
