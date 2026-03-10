// Temperature color scale: °F -> CSS color string
//
// Zone stops (inspired by comfort-band semantics; distinctly original palette):
//   < 15°F  frigid      — deep teal-blue
//   < 32°F  freezing    — icy periwinkle
//   < 45°F  very cold   — slate teal
//   < 55°F  cold        — muted sage
//   < 65°F  cool        — fresh grass-green
//   < 75°F  comfortable — golden straw
//   < 85°F  warm        — terracotta
//   < 95°F  hot         — brick rose
//   ≥ 95°F  sweltering  — deep sienna

interface ColorStop {
  t: number;     // °F
  r: number; g: number; b: number;
}

const STOPS: ColorStop[] = [
  { t: -20, r:  58, g: 130, b: 165 }, // deep teal (below frigid)
  { t:  15, r:  78, g: 152, b: 184 }, // frigid: teal-blue
  { t:  32, r: 118, g: 184, b: 210 }, // freezing: icy periwinkle
  { t:  45, r:  88, g: 140, b: 118 }, // very cold: slate teal
  { t:  55, r: 102, g: 158, b: 108 }, // cold: muted sage
  { t:  65, r: 128, g: 183, b:  96 }, // cool: fresh grass-green
  { t:  75, r: 224, g: 196, b:  90 }, // comfortable: golden straw
  { t:  85, r: 192, g: 100, b:  76 }, // warm: terracotta
  { t:  95, r: 165, g:  76, b:  74 }, // hot: brick rose
  { t: 110, r: 138, g:  55, b:  48 }, // sweltering: deep sienna
  { t: 125, r: 110, g:  35, b:  28 }, // scorching: dark burnt
];

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

export function tempToRgb(tempF: number): [number, number, number] {
  if (tempF <= STOPS[0]!.t) return [STOPS[0]!.r, STOPS[0]!.g, STOPS[0]!.b];
  const last = STOPS[STOPS.length - 1]!;
  if (tempF >= last.t) return [last.r, last.g, last.b];

  for (let i = 0; i < STOPS.length - 1; i++) {
    const a = STOPS[i]!;
    const b = STOPS[i + 1]!;
    if (tempF >= a.t && tempF <= b.t) {
      const t = (tempF - a.t) / (b.t - a.t);
      return [
        Math.round(lerp(a.r, b.r, t)),
        Math.round(lerp(a.g, b.g, t)),
        Math.round(lerp(a.b, b.b, t)),
      ];
    }
  }
  return [128, 128, 128];
}

export function tempToColor(tempF: number, alpha = 1): string {
  const [r, g, b] = tempToRgb(tempF);
  return `rgba(${r},${g},${b},${alpha})`;
}

// Build a vertical linear gradient for the temperature band fill
export function buildTempGradient(
  ctx: CanvasRenderingContext2D,
  yMin: number, // canvas pixel for coldest temp
  yMax: number, // canvas pixel for hottest temp
  coldTemp: number,
  hotTemp: number,
  alpha = 0.35,
): CanvasGradient {
  const grad = ctx.createLinearGradient(0, yMax, 0, yMin);
  const steps = 20;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const temp = coldTemp + t * (hotTemp - coldTemp);
    const [r, g, b] = tempToRgb(temp);
    grad.addColorStop(t, `rgba(${r},${g},${b},${alpha})`);
  }
  return grad;
}
