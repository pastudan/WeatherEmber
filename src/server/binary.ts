// Binary wire format for weather data
// Layout:
//   [0..3]   uint32 numRows
//   [4]      uint8  numCols
//   [5..5+numCols-1]  uint8[] colIds
//   [aligned to 4 bytes after header]
//   [numRows * 4 * numCols bytes] Float32Array data, column-major
//
// Time values (COL.TIME) are stored as Float32. Unix timestamps in 2026 (~1.74e9)
// have ~256s precision in Float32. For daily data (midnight UTC boundaries = multiples
// of 86400) this rounds exactly. For hourly data we round to nearest minute on the
// server before packing, keeping error < 60s.

import { COL } from "../shared/types.js";

export function packColumns(
  colIds: number[],
  columns: (number | null)[][],
): ArrayBuffer {
  const numCols = colIds.length;
  const numRows = columns[0]?.length ?? 0;

  const headerRaw = 5 + numCols;
  const headerSize = Math.ceil(headerRaw / 4) * 4;
  const dataSize = numRows * numCols * 4;
  const buf = new ArrayBuffer(headerSize + dataSize);
  const view = new DataView(buf);

  view.setUint32(0, numRows, true);
  view.setUint8(4, numCols);
  for (let c = 0; c < numCols; c++) {
    view.setUint8(5 + c, colIds[c]!);
  }

  const f32 = new Float32Array(buf, headerSize, numRows * numCols);
  for (let c = 0; c < numCols; c++) {
    const col = columns[c]!;
    const offset = c * numRows;
    const isTime = colIds[c] === COL.TIME;

    for (let r = 0; r < numRows; r++) {
      const v = col[r];
      if (v === null || v === undefined || Number.isNaN(v)) {
        f32[offset + r] = NaN;
      } else if (isTime) {
        // Round to nearest 60s to preserve hourly boundaries within Float32 precision
        f32[offset + r] = Math.round((v as number) / 60) * 60;
      } else {
        f32[offset + r] = v as number;
      }
    }
  }

  return buf;
}
