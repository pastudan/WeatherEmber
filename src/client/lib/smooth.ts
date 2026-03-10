// Gaussian kernel smoothing for 1D arrays.
// sigma = standard deviation in index units (not time units).
// radius = how many neighbors to include (default 3*sigma).

export function gaussianSmooth(
  values: (number | null)[],
  sigma: number,
  radius?: number,
): (number | null)[] {
  const r = Math.round(radius ?? sigma * 3);
  const n = values.length;
  const out: (number | null)[] = new Array(n);

  // Pre-compute kernel weights
  const kernel: number[] = [];
  for (let k = -r; k <= r; k++) {
    kernel.push(Math.exp(-(k * k) / (2 * sigma * sigma)));
  }

  for (let i = 0; i < n; i++) {
    let sum = 0;
    let weight = 0;
    for (let k = -r; k <= r; k++) {
      const j = i + k;
      if (j < 0 || j >= n) continue;
      const v = values[j];
      if (v === null || v === undefined || isNaN(v as number)) continue;
      const w = kernel[k + r]!;
      sum += (v as number) * w;
      weight += w;
    }
    out[i] = weight > 0 ? sum / weight : null;
  }

  return out;
}

// Smooth a Float32Array, treating NaN as missing. Returns plain number[].
export function smoothFloat32(arr: Float32Array, sigma: number): (number | null)[] {
  const raw: (number | null)[] = Array.from(arr, (v) => (isNaN(v) ? null : v));
  return gaussianSmooth(raw, sigma);
}
