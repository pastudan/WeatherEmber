// Zero-copy typed array views over packed ArrayBuffer wire format.
// All columns are Float32. Time values (COL.TIME) are stored as Float32
// rounded to the nearest 60s, preserving hourly boundaries within Float32 precision.

export interface UnpackedBuffer {
  numRows: number;
  cols: Map<number, Float32Array>; // colId -> view
}

export function unpackBuffer(buf: ArrayBuffer): UnpackedBuffer {
  const view = new DataView(buf);
  const numRows = view.getUint32(0, true);
  const numCols = view.getUint8(4);

  const colIds: number[] = [];
  for (let c = 0; c < numCols; c++) {
    colIds.push(view.getUint8(5 + c));
  }

  const headerRaw = 5 + numCols;
  const headerSize = Math.ceil(headerRaw / 4) * 4;

  const cols = new Map<number, Float32Array>();
  for (let c = 0; c < numCols; c++) {
    const byteOffset = headerSize + c * numRows * 4;
    cols.set(colIds[c]!, new Float32Array(buf, byteOffset, numRows));
  }

  return { numRows, cols };
}

export async function fetchBinary(url: string): Promise<UnpackedBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const buf = await res.arrayBuffer();
  return unpackBuffer(buf);
}
