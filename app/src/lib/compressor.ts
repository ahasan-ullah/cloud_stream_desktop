/**
 * Web Audio API Dynamic Range Compressor for the built-in player.
 * Mirrors CloudStream Android's DynamicRangeCompressor (#3117 / #3241):
 * lowers loud action peaks and boosts quiet dialogue using the same parameter ranges.
 */

export interface CompressorConfig {
  enabled: boolean;
  /** dB, range -30..0 (default -24) */
  threshold: number;
  /** n:1, range 1..20 (default 8) */
  ratio: number;
  /** ms, range 1..400 (default 5) */
  attackMs: number;
  /** ms, range 2..800 (default 400) */
  releaseMs: number;
  /** dB, range 0..24 (default 12) */
  makeupGain: number;
}

export const DEFAULT_COMPRESSOR: CompressorConfig = {
  enabled: false,
  threshold: -24,
  ratio: 8,
  attackMs: 5,
  releaseMs: 400,
  makeupGain: 12,
};

export const COMPRESSOR_PRESETS: { name: string; config: Omit<CompressorConfig, "enabled"> }[] = [
  { name: "Light", config: { threshold: -18, ratio: 4, attackMs: 10, releaseMs: 350, makeupGain: 6 } },
  { name: "Dialogue Boost", config: { threshold: -24, ratio: 8, attackMs: 5, releaseMs: 400, makeupGain: 12 } },
  { name: "Night Mode", config: { threshold: -30, ratio: 12, attackMs: 3, releaseMs: 450, makeupGain: 15 } },
];

export class PlayerCompressor {
  private ctx: AudioContext | null = null;
  private source: MediaElementAudioSourceNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private makeup: GainNode | null = null;
  private connected = false;
  private activeBypass = true;
  private video: HTMLVideoElement;

  constructor(video: HTMLVideoElement) {
    this.video = video;
  }

  private ensureGraph(): boolean {
    if (this.connected) return true;
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return false;
      const ctx = new AudioCtx();
      const source = ctx.createMediaElementSource(this.video);
      const compressor = ctx.createDynamicsCompressor();
      const makeup = ctx.createGain();
      compressor.knee.value = 6;
      // Start in bypass mode so untouched audio flows directly to destination.
      source.connect(ctx.destination);
      this.ctx = ctx;
      this.source = source;
      this.compressor = compressor;
      this.makeup = makeup;
      this.connected = true;
      this.activeBypass = true;
      return true;
    } catch {
      return false;
    }
  }

  apply(cfg: CompressorConfig): boolean {
    // Don't even touch Web Audio until the user enables the compressor at least once,
    // so streams without CORS headers aren't affected when the feature is off.
    if (!cfg.enabled && !this.connected) return true;
    if (!this.ensureGraph() || !this.ctx || !this.source || !this.compressor || !this.makeup) return false;

    if (this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }

    const now = this.ctx.currentTime;
    if (cfg.enabled) {
      this.compressor.threshold.setValueAtTime(Math.max(-100, Math.min(0, cfg.threshold)), now);
      this.compressor.ratio.setValueAtTime(Math.max(1, Math.min(20, cfg.ratio)), now);
      this.compressor.attack.setValueAtTime(Math.max(0.001, Math.min(1, cfg.attackMs / 1000)), now);
      this.compressor.release.setValueAtTime(Math.max(0.002, Math.min(1, cfg.releaseMs / 1000)), now);
      const linearGain = Math.pow(10, Math.max(0, Math.min(24, cfg.makeupGain)) / 20);
      this.makeup.gain.setValueAtTime(linearGain, now);

      if (this.activeBypass) {
        try {
          this.source.disconnect();
        } catch {}
        this.source.connect(this.compressor);
        this.compressor.connect(this.makeup);
        this.makeup.connect(this.ctx.destination);
        this.activeBypass = false;
      }
    } else if (!this.activeBypass) {
      try {
        this.source.disconnect();
        this.compressor.disconnect();
        this.makeup.disconnect();
      } catch {}
      this.source.connect(this.ctx.destination);
      this.activeBypass = true;
    }
    return true;
  }

  destroy() {
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.source = null;
      this.compressor = null;
      this.makeup = null;
      this.connected = false;
    }
  }
}
