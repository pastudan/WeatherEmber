// CAD-canvas style zoom and pan for uPlot charts.
// - Wheel/trackpad scroll: zoom anchored to mouse X position
//   (scroll left of center zooms into the past; right zooms into future)
// - Click-drag: pan with inertial momentum
// - No page scroll ever; all wheel events are consumed

import type uPlot from "uplot";

interface InertiaOptions {
  // Factor applied per 1 unit of wheel deltaY (pixels on trackpad)
  // Smaller = slower zoom. Default 0.003.
  zoomSpeed?: number;
  // Friction per frame for pan momentum (0..1). Default 0.88.
  friction?: number;
  // Minimum visible time range in seconds (max zoom in)
  minRange?: number;
  // Maximum visible time range in seconds (max zoom out, default ~120 years)
  maxRange?: number;
}

export class InertiaController {
  private plots: uPlot[] = [];
  private container: HTMLElement;

  private zoomSpeed: number;
  private friction: number;
  private minRange: number;
  private maxRange: number;

  // Pan state
  private isDragging = false;
  private dragStartX = 0;
  private dragStartMin = 0;
  private dragStartMax = 0;
  private lastDragX = 0;
  private lastDragTime = 0;
  private velX = 0; // seconds per pixel velocity
  private rafId: number | null = null;

  // Current time window (seconds)
  private xMin = 0;
  private xMax = 0;

  // Callbacks
  onRangeChange?: (min: number, max: number) => void;

  constructor(container: HTMLElement, opts: InertiaOptions = {}) {
    this.container = container;
    this.zoomSpeed = opts.zoomSpeed ?? 0.003;
    this.friction = opts.friction ?? 0.88;
    this.minRange = opts.minRange ?? 3600 * 6; // 6 hours
    this.maxRange = opts.maxRange ?? 3600 * 24 * 365 * 120; // 120 years

    this.container.addEventListener("wheel", this.onWheel, { passive: false });
    this.container.addEventListener("mousedown", this.onMouseDown);
    window.addEventListener("mousemove", this.onMouseMove);
    window.addEventListener("mouseup", this.onMouseUp);

    // Prevent any touch-based scroll
    this.container.addEventListener("touchstart", this.onTouchStart, { passive: false });
    this.container.addEventListener("touchmove", this.onTouchMove, { passive: false });
    this.container.addEventListener("touchend", this.onTouchEnd, { passive: false });
  }

  register(plot: uPlot) {
    this.plots.push(plot);
    // Initialize window from first plot
    if (this.plots.length === 1) {
      this.xMin = plot.scales.x.min ?? 0;
      this.xMax = plot.scales.x.max ?? 0;
    }
  }

  unregister(plot: uPlot) {
    this.plots = this.plots.filter((p) => p !== plot);
  }

  setRange(min: number, max: number) {
    this.xMin = min;
    this.xMax = max;
    this.applyToPlots();
  }

  getRange(): [number, number] {
    return [this.xMin, this.xMax];
  }

  private applyToPlots() {
    for (const plot of this.plots) {
      plot.setScale("x", { min: this.xMin, max: this.xMax });
    }
    this.onRangeChange?.(this.xMin, this.xMax);
  }

  // Convert a pixel X position on the chart to a data time value
  private pixelToTime(plot: uPlot, px: number): number {
    const rect = plot.over.getBoundingClientRect();
    const plotPx = px - rect.left;
    const frac = Math.max(0, Math.min(1, plotPx / rect.width));
    return this.xMin + frac * (this.xMax - this.xMin);
  }

  private getChartWidth(): number {
    return this.plots[0]?.over?.getBoundingClientRect().width ?? this.container.clientWidth;
  }

  // Wheel: CAD-style zoom anchored to cursor X
  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    e.stopPropagation();

    this.cancelMomentum();

    const plot = this.plots[0];
    if (!plot) return;

    const rect = plot.over.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const frac = Math.max(0, Math.min(1, px / rect.width));

    const range = this.xMax - this.xMin;

    // Normalize deltaY: trackpad gives small values, mouse wheel gives 100+
    // We cap the per-event zoom to avoid huge jumps on mouse wheel
    const rawDelta = e.deltaY;
    const delta = Math.sign(rawDelta) * Math.min(Math.abs(rawDelta), 50);

    const factor = Math.exp(delta * this.zoomSpeed);
    const newRange = Math.max(this.minRange, Math.min(this.maxRange, range * factor));

    // Anchor: the time under the cursor stays fixed
    const pivotTime = this.xMin + frac * range;
    this.xMin = pivotTime - frac * newRange;
    this.xMax = pivotTime + (1 - frac) * newRange;

    this.applyToPlots();
  };

  // Drag pan
  private onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    this.cancelMomentum();

    this.isDragging = true;
    this.dragStartX = e.clientX;
    this.dragStartMin = this.xMin;
    this.dragStartMax = this.xMax;
    this.lastDragX = e.clientX;
    this.lastDragTime = performance.now();
    this.velX = 0;

    this.container.style.cursor = "grabbing";
    e.preventDefault();
  };

  private onMouseMove = (e: MouseEvent) => {
    if (!this.isDragging) return;

    const now = performance.now();
    const dt = now - this.lastDragTime;
    const dx = e.clientX - this.lastDragX;

    const chartWidth = this.getChartWidth();
    const range = this.dragStartMax - this.dragStartMin;
    const secsPerPx = range / chartWidth;

    // Velocity tracking (exponential moving average for stability)
    const instantVel = -(dx / chartWidth) * range;
    this.velX = dt > 0 ? 0.6 * (instantVel / (dt / 16)) + 0.4 * this.velX : this.velX;

    this.lastDragX = e.clientX;
    this.lastDragTime = now;

    const totalDx = e.clientX - this.dragStartX;
    const shift = -totalDx * secsPerPx;
    this.xMin = this.dragStartMin + shift;
    this.xMax = this.dragStartMax + shift;

    this.applyToPlots();
  };

  private onMouseUp = (e: MouseEvent) => {
    if (!this.isDragging) return;
    this.isDragging = false;
    this.container.style.cursor = "";

    // Start momentum if velocity is meaningful
    if (Math.abs(this.velX) > (this.xMax - this.xMin) * 0.001) {
      this.startMomentum();
    }
  };

  private startMomentum() {
    const tick = () => {
      this.velX *= this.friction;
      if (Math.abs(this.velX) < 1) {
        this.rafId = null;
        return;
      }
      this.xMin += this.velX;
      this.xMax += this.velX;
      this.applyToPlots();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private cancelMomentum() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.velX = 0;
  }

  // Touch support
  private touchStartX = 0;
  private touchStartDist = 0;
  private touchStartMin = 0;
  private touchStartMax = 0;
  private lastTouchMidX = 0;

  private onTouchStart = (e: TouchEvent) => {
    e.preventDefault();
    this.cancelMomentum();

    if (e.touches.length === 1) {
      this.touchStartX = e.touches[0]!.clientX;
      this.touchStartMin = this.xMin;
      this.touchStartMax = this.xMax;
      this.lastTouchMidX = this.touchStartX;
    } else if (e.touches.length === 2) {
      const dx = e.touches[1]!.clientX - e.touches[0]!.clientX;
      this.touchStartDist = Math.abs(dx);
      this.lastTouchMidX = (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2;
      this.touchStartMin = this.xMin;
      this.touchStartMax = this.xMax;
    }
  };

  private onTouchMove = (e: TouchEvent) => {
    e.preventDefault();
    const plot = this.plots[0];
    if (!plot) return;
    const rect = plot.over.getBoundingClientRect();
    const chartWidth = rect.width;
    const range = this.touchStartMax - this.touchStartMin;

    if (e.touches.length === 1) {
      const dx = e.touches[0]!.clientX - this.touchStartX;
      const shift = -(dx / chartWidth) * range;
      this.xMin = this.touchStartMin + shift;
      this.xMax = this.touchStartMax + shift;
      this.applyToPlots();
    } else if (e.touches.length === 2) {
      const midX = (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2;
      const dist = Math.abs(e.touches[1]!.clientX - e.touches[0]!.clientX);
      const scale = this.touchStartDist / Math.max(1, dist);
      const newRange = Math.max(this.minRange, Math.min(this.maxRange, range * scale));
      const frac = Math.max(0, Math.min(1, (midX - rect.left) / chartWidth));
      const pivotTime = this.touchStartMin + frac * range;
      this.xMin = pivotTime - frac * newRange;
      this.xMax = pivotTime + (1 - frac) * newRange;
      this.applyToPlots();
    }
  };

  private onTouchEnd = (_e: TouchEvent) => {
    // no momentum for touch for now
  };

  destroy() {
    this.cancelMomentum();
    this.container.removeEventListener("wheel", this.onWheel);
    this.container.removeEventListener("mousedown", this.onMouseDown);
    window.removeEventListener("mousemove", this.onMouseMove);
    window.removeEventListener("mouseup", this.onMouseUp);
    this.container.removeEventListener("touchstart", this.onTouchStart);
    this.container.removeEventListener("touchmove", this.onTouchMove);
    this.container.removeEventListener("touchend", this.onTouchEnd);
  }
}
