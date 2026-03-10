import type { GeoLocation } from "../shared/types.js";

const GEOCODE_URL = process.env.OPEN_METEO_GEOCODE_URL ?? "https://geocoding-api.open-meteo.com/v1/search";
const ARCHIVE_URL = process.env.OPEN_METEO_ARCHIVE_URL ?? "https://archive-api.open-meteo.com/v1/archive";
const FORECAST_URL = process.env.OPEN_METEO_FORECAST_URL ?? "https://api.open-meteo.com/v1/forecast";
// Optional API key for Open-Meteo commercial plan (https://open-meteo.com/en/pricing)
// Set OPEN_METEO_API_KEY in .env to use the paid tier with higher rate limits.
const OPEN_METEO_API_KEY = process.env.OPEN_METEO_API_KEY ?? "";

// Append API key to a URL if one is configured
function withApiKey(url: URL): URL {
  if (OPEN_METEO_API_KEY) url.searchParams.set("apikey", OPEN_METEO_API_KEY);
  return url;
}

// Daily variables to request
const DAILY_VARS = [
  "temperature_2m_max",
  "temperature_2m_min",
  "temperature_2m_mean",
  "apparent_temperature_max",
  "apparent_temperature_min",
  "precipitation_sum",
  "wind_speed_10m_max",
  "shortwave_radiation_sum",
  "daylight_duration",
].join(",");

// Hourly variables to request
const HOURLY_VARS = [
  "temperature_2m",
  "apparent_temperature",
  "relative_humidity_2m",
  "precipitation",
  "cloud_cover",
  "wind_speed_10m",
].join(",");

export interface DailyRow {
  time: string;        // YYYY-MM-DD
  tmax: number | null;
  tmin: number | null;
  tavg: number | null;
  feels_max: number | null;
  feels_min: number | null;
  precip: number | null;
  wind: number | null;
  daylight: number | null; // seconds
}

export interface HourlyRow {
  time: string;        // ISO 8601
  temp: number | null;
  feels: number | null;
  humidity: number | null;
  precip: number | null;
  cloud: number | null;
  wind: number | null;
}

// Celsius to Fahrenheit
function cToF(c: number | null): number | null {
  if (c === null || c === undefined) return null;
  return c * 9 / 5 + 32;
}

// m/s to mph
function msToMph(ms: number | null): number | null {
  if (ms === null || ms === undefined) return null;
  return ms * 2.23694;
}

// mm to inches
function mmToIn(mm: number | null): number | null {
  if (mm === null || mm === undefined) return null;
  return mm * 0.0393701;
}

// seconds to hours
function secToHr(s: number | null): number | null {
  if (s === null || s === undefined) return null;
  return s / 3600;
}

export async function geocode(query: string): Promise<GeoLocation[]> {
  const url = new URL(GEOCODE_URL);
  url.searchParams.set("name", query);
  url.searchParams.set("count", "5");
  url.searchParams.set("language", "en");
  url.searchParams.set("format", "json");

  const res = await fetch(withApiKey(url).toString());
  if (!res.ok) throw new Error(`Geocode failed: ${res.statusText}`);
  const data = await res.json() as { results?: any[] };

  if (!data.results) return [];
  return data.results.map((r: any) => ({
    id: r.id,
    name: r.name,
    region: r.admin1 ?? "",
    country: r.country ?? "",
    latitude: r.latitude,
    longitude: r.longitude,
    timezone: r.timezone ?? "UTC",
  }));
}

export async function fetchHistoricalDaily(
  lat: number,
  lon: number,
  startDate?: string,
): Promise<DailyRow[]> {
  // Default: only fetch the last 60 days for fast initial load.
  // Full historical range (for climatology) is fetched separately via fetchFullHistoricalDaily.
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);

  if (!startDate) {
    const since = new Date(today);
    since.setDate(today.getDate() - 60);
    startDate = since.toISOString().slice(0, 10);
  }
  const endDate = yesterday.toISOString().slice(0, 10);

  const url = new URL(ARCHIVE_URL);
  url.searchParams.set("latitude", lat.toString());
  url.searchParams.set("longitude", lon.toString());
  url.searchParams.set("start_date", startDate);
  url.searchParams.set("end_date", endDate);
  url.searchParams.set("daily", DAILY_VARS);
  url.searchParams.set("wind_speed_unit", "ms");
  url.searchParams.set("timezone", "UTC");

  const res = await fetch(withApiKey(url).toString());
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Historical fetch failed: ${res.statusText} - ${text}`);
  }
  const data = await res.json() as { daily: Record<string, any[]> };
  const d = data.daily;
  const times = d["time"] as string[];

  return times.map((time, i) => ({
    time,
    tmax: cToF(d["temperature_2m_max"]?.[i] ?? null),
    tmin: cToF(d["temperature_2m_min"]?.[i] ?? null),
    tavg: cToF(d["temperature_2m_mean"]?.[i] ?? null),
    feels_max: cToF(d["apparent_temperature_max"]?.[i] ?? null),
    feels_min: cToF(d["apparent_temperature_min"]?.[i] ?? null),
    precip: mmToIn(d["precipitation_sum"]?.[i] ?? null),
    wind: msToMph(d["wind_speed_10m_max"]?.[i] ?? null),
    daylight: secToHr(d["daylight_duration"]?.[i] ?? null),
  }));
}

// Fetch full historical record from 1940 for climatology computation.
// This is slow (~2-4s) and should only be called once, in the background,
// after the fast initial data is already served.
export async function fetchFullHistoricalDaily(
  lat: number,
  lon: number,
  startYear: number = 1940,
): Promise<DailyRow[]> {
  return fetchHistoricalDaily(lat, lon, `${startYear}-01-01`);
}

export async function fetchForecastDaily(
  lat: number,
  lon: number,
): Promise<DailyRow[]> {
  // Open-Meteo forecast: next 16 days
  const url = new URL(FORECAST_URL);
  url.searchParams.set("latitude", lat.toString());
  url.searchParams.set("longitude", lon.toString());
  url.searchParams.set("forecast_days", "16");
  url.searchParams.set("daily", DAILY_VARS);
  url.searchParams.set("wind_speed_unit", "ms");
  url.searchParams.set("timezone", "UTC");

  const res = await fetch(withApiKey(url).toString());
  if (!res.ok) throw new Error(`Forecast fetch failed: ${res.statusText}`);
  const data = await res.json() as { daily: Record<string, any[]> };
  const d = data.daily;
  const times = d["time"] as string[];

  return times.map((time, i) => ({
    time,
    tmax: cToF(d["temperature_2m_max"]?.[i] ?? null),
    tmin: cToF(d["temperature_2m_min"]?.[i] ?? null),
    tavg: cToF(d["temperature_2m_mean"]?.[i] ?? null),
    feels_max: cToF(d["apparent_temperature_max"]?.[i] ?? null),
    feels_min: cToF(d["apparent_temperature_min"]?.[i] ?? null),
    precip: mmToIn(d["precipitation_sum"]?.[i] ?? null),
    wind: msToMph(d["wind_speed_10m_max"]?.[i] ?? null),
    daylight: secToHr(d["daylight_duration"]?.[i] ?? null),
  }));
}

export async function fetchHourly(
  lat: number,
  lon: number,
  startDate: string,
  endDate: string,
): Promise<HourlyRow[]> {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = today.toISOString().slice(0, 10);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);

  const startDt = new Date(startDate);
  const endDt = new Date(endDate);

  // Case: entirely in the past
  if (endDt < today) {
    return fetchHourlyFromUrl(ARCHIVE_URL, lat, lon, startDate, endDate);
  }
  // Case: entirely in the future (today or later)
  if (startDt >= today) {
    return fetchHourlyFromUrl(FORECAST_URL, lat, lon, startDate, endDate);
  }
  // Case: spans the boundary — fetch archive up to yesterday, forecast from today
  const [pastRows, futureRows] = await Promise.all([
    fetchHourlyFromUrl(ARCHIVE_URL, lat, lon, startDate, yesterdayStr),
    fetchHourlyFromUrl(FORECAST_URL, lat, lon, todayStr, endDate),
  ]);
  // Deduplicate by time, past wins
  const seen = new Set(pastRows.map(r => r.time));
  return [...pastRows, ...futureRows.filter(r => !seen.has(r.time))];
}

// Fetch only archive (past) hourly data — always from ARCHIVE_URL, safe to cache permanently.
export function fetchHourlyArchive(lat: number, lon: number, startDate: string, endDate: string): Promise<HourlyRow[]> {
  return fetchHourlyFromUrl(ARCHIVE_URL, lat, lon, startDate, endDate);
}

// Fetch only forecast (today + future) hourly data — always from FORECAST_URL, short TTL.
export function fetchHourlyForecast(lat: number, lon: number, startDate: string, endDate: string): Promise<HourlyRow[]> {
  return fetchHourlyFromUrl(FORECAST_URL, lat, lon, startDate, endDate);
}

async function fetchHourlyFromUrl(
  baseUrl: string,
  lat: number,
  lon: number,
  startDate: string,
  endDate: string,
): Promise<HourlyRow[]> {
  const url = new URL(baseUrl);
  url.searchParams.set("latitude", lat.toString());
  url.searchParams.set("longitude", lon.toString());
  url.searchParams.set("start_date", startDate);
  url.searchParams.set("end_date", endDate);
  url.searchParams.set("hourly", HOURLY_VARS);
  url.searchParams.set("wind_speed_unit", "ms");
  url.searchParams.set("timezone", "UTC");

  const res = await fetch(withApiKey(url).toString());
  if (!res.ok) throw new Error(`Hourly fetch failed: ${res.statusText}`);
  const data = await res.json() as { hourly: Record<string, any[]> };
  const h = data.hourly;
  const times = h["time"] as string[];

  return times.map((time, i) => ({
    time,
    temp: cToF(h["temperature_2m"]?.[i] ?? null),
    feels: cToF(h["apparent_temperature"]?.[i] ?? null),
    humidity: h["relative_humidity_2m"]?.[i] ?? null,
    precip: mmToIn(h["precipitation"]?.[i] ?? null),
    cloud: h["cloud_cover"]?.[i] ?? null,
    wind: msToMph(h["wind_speed_10m"]?.[i] ?? null),
  }));
}
