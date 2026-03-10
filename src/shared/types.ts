// Shared column IDs for binary wire format
export const COL = {
  TIME: 0,       // unix seconds (daily: midnight UTC; hourly: exact)
  TMAX: 1,       // max temp °F
  TMIN: 2,       // min temp °F
  TAVG: 3,       // avg temp °F
  PRECIP: 4,     // precipitation inches
  HUMIDITY: 5,   // relative humidity %
  CLOUD: 6,      // cloud cover %
  WIND: 7,       // wind speed mph
  DAYLIGHT: 8,   // daylight duration hours
  FEELS_MAX: 9,  // apparent temp max °F
  FEELS_MIN: 10, // apparent temp min °F
} as const;

export type ColId = (typeof COL)[keyof typeof COL];

// Climate percentile column IDs (day-of-year data, 366 rows)
export const CLIM_COL = {
  DOY: 0,
  TMAX_P10: 1,
  TMAX_P25: 2,
  TMAX_P50: 3,
  TMAX_P75: 4,
  TMAX_P90: 5,
  TMIN_P10: 6,
  TMIN_P25: 7,
  TMIN_P50: 8,
  TMIN_P75: 9,
  TMIN_P90: 10,
} as const;

export interface GeoLocation {
  id: number;
  name: string;
  region: string;
  country: string;
  latitude: number;
  longitude: number;
  timezone: string;
}

// Binary buffer layout:
// [4 bytes: uint32 numRows]
// [1 byte: uint8 numCols]
// [numCols bytes: uint8[] colIds]
// [numRows * 4 * numCols bytes: Float32Array data, column-major]
export interface BinaryHeader {
  numRows: number;
  numCols: number;
  colIds: number[];
}
