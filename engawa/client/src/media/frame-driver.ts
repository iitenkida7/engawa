// Drives a per-frame callback that must keep running even while the tab is
// hidden. Browsers pause requestAnimationFrame in background tabs (and throttle
// setInterval to >=1s), which freezes any canvas.captureStream track built from
// the callback's output — the outgoing camera when a virtual background is on
// (media/vbg.ts) and the recording composite (media/compositor.ts). So: use rAF
// while visible for smooth, vsync-aligned frames, and while hidden tick from the
// same Worker timer the game loop uses (core/background-ticker): a main-thread
// setInterval is itself throttled to ~1fps in a hidden tab, so a presenter who
// put their slides in front sent a camera that looked frozen to the whole room.
// A plain timer remains only as the fallback where a Worker cannot be created.
//
// The callback always receives a performance.now()-based timestamp, so an
// existing FPS throttle inside it keeps working across the visible/hidden handover.
export class FrameDriver {
  private raf = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private worker: Worker | null = null;
  private running = false;
  private onVisibility = () => this.resync();

  constructor(
    private tick: (nowMs: number) => void,
    // Timer cadence while hidden (ms). Matches a ~30fps capture.
    private intervalMs = 1000 / 30,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    document.addEventListener('visibilitychange', this.onVisibility);
    this.resync();
  }

  stop(): void {
    this.running = false;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.stopHiddenTicks();
  }

  private startHiddenTicks(): void {
    if (this.worker || this.timer !== null) return;
    try {
      const worker = new Worker(new URL('../core/background-ticker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = () => this.tick(performance.now());
      worker.postMessage({ intervalMs: this.intervalMs });
      this.worker = worker;
    } catch {
      this.timer = setInterval(() => this.tick(performance.now()), this.intervalMs);
    }
  }

  private stopHiddenTicks(): void {
    this.worker?.terminate();
    this.worker = null;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  // Select the driver that matches the current visibility, tearing down the other
  // so the two can never double-tick.
  private resync(): void {
    if (!this.running) return;
    if (document.hidden) {
      if (this.raf) {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
      }
      this.startHiddenTicks();
    } else {
      this.stopHiddenTicks();
      if (!this.raf) this.rafLoop();
    }
  }

  private rafLoop = (): void => {
    if (!this.running || document.hidden) return;
    this.tick(performance.now());
    this.raf = requestAnimationFrame(this.rafLoop);
  };
}
