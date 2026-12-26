import { listen } from "@tauri-apps/api/event";
import { engine, type EngineStatus, type ExternalPlayer, type Provider } from "./api";
import { DEFAULT_COMPRESSOR, type CompressorConfig } from "./compressor";

export interface Settings {
  homeProvider: string;
  /** Preferred external desktop player (Windows, macOS, Linux). */
  externalPlayer: ExternalPlayer;
  /** Custom path to mpv/VLC/Kodi executable (empty = auto-detect). */
  mpvPath: string;
  preferMpv: boolean;
  /** Providers unticked in the search filter dialog. */
  searchExcluded: string[];
  /** Seconds skipped by the rewind / fast-forward buttons. */
  seekSeconds: number;
  autoNextEpisode: boolean;
  /** Automatically skip intros/openings/recaps using SkipAPI (TheIntroDB v4 / AniSkip). */
  autoSkipIntro: boolean;
  /** Automatically skip outros/endings/credits using SkipAPI. */
  autoSkipOutro: boolean;
  /** Render ASS/SSA subtitles with styling and positioning (disabled by default like upstream). */
  styledAssSubtitles: boolean;
  /** Show local clock in the player overlay. */
  showPlayerClock: boolean;
  /** Preferred audio language code or name (e.g. "en", "ja", "" = default). */
  preferredAudioLang: string;
  /** Preferred subtitle language code or name (e.g. "en", "none" = off). */
  preferredSubtitleLang: string;
  /** Dynamic range compressor (dialogue boost / action limiting). */
  compressor: CompressorConfig;
  /** Show 18+ / NSFW providers, extensions, and results (#3359). */
  showNsfw: boolean;
  /** Install newer plugin versions from repositories at startup. */
  autoUpdatePlugins: boolean;
  /** Remembered player volume (0-1) and speed. */
  volume: number;
  speed: number;
  /** Subtitle size in percent and background style. */
  subtitleSize: number;
  subtitleBackground: "outline" | "shadow" | "box";
  /** Accent color (Android's "primary color" choices). */
  accent: string;
  posterSize: "small" | "normal" | "large";
}

const SETTINGS_KEY = "cs-settings";
const DEFAULT_SETTINGS: Settings = {
  homeProvider: "",
  externalPlayer: "mpv",
  mpvPath: "",
  preferMpv: false,
  searchExcluded: [],
  seekSeconds: 10,
  autoNextEpisode: true,
  autoSkipIntro: false,
  autoSkipOutro: false,
  styledAssSubtitles: false,
  showPlayerClock: false,
  preferredAudioLang: "",
  preferredSubtitleLang: "en",
  compressor: { ...DEFAULT_COMPRESSOR },
  showNsfw: false,
  autoUpdatePlugins: true,
  volume: 1,
  speed: 1,
  subtitleSize: 100,
  subtitleBackground: "outline",
  accent: "#3d50fa",
  posterSize: "normal",
};

/** res/values/colors.xml primary color options. */
export const ACCENTS: { name: string; color: string }[] = [
  { name: "Normal", color: "#3d50fa" },
  { name: "Blue", color: "#5664b7" },
  { name: "Cool Blue", color: "#408cac" },
  { name: "Purple", color: "#6200ea" },
  { name: "Lavender", color: "#6f55af" },
  { name: "Pink", color: "#ff1493" },
  { name: "Party", color: "#ea596e" },
  { name: "Red", color: "#d50000" },
  { name: "Orange", color: "#ce8500" },
  { name: "Banana", color: "#e4d448" },
  { name: "Green", color: "#00bfa5" },
  { name: "Apple", color: "#48e484" },
];

function loadSettings(): Settings {
  try {
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings>;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      compressor: { ...DEFAULT_COMPRESSOR, ...(parsed.compressor ?? {}) },
    };
  } catch {
    return { ...DEFAULT_SETTINGS, compressor: { ...DEFAULT_COMPRESSOR } };
  }
}

/** True when a provider only serves NSFW content. */
export function isNsfwOnlyProvider(p: Provider): boolean {
  return p.supportedTypes.length > 0 && p.supportedTypes.every((t) => t === "NSFW");
}

/** Installed providers filtered by the NSFW setting. */
export function visibleProviders(): Provider[] {
  return settings.showNsfw ? engineState.providers : engineState.providers.filter((p) => !isNsfwOnlyProvider(p));
}

export const settings = $state<Settings>(loadSettings());

export function persistSettings(snapshot: string) {
  try {
    localStorage.setItem(SETTINGS_KEY, snapshot);
  } catch {
    // Storage can be unavailable; settings then last for the session only.
  }
}

export const engineState = $state<{ status: EngineStatus; providers: Provider[] }>({
  status: { state: "starting" },
  providers: [],
});

export async function refreshProviders() {
  try {
    engineState.providers = await engine.providers();
  } catch {
    engineState.providers = [];
  }
}

function applyStatus(status: EngineStatus) {
  engineState.status = status;
  if (status.state === "ready") void refreshProviders();
}

export async function initEngine() {
  await listen<EngineStatus>("engine-status", (e) => applyStatus(e.payload));
  await listen("engine-plugins-loaded", () => refreshProviders());
  applyStatus(await engine.status());
}

/** Window width, bound in App.svelte. */
export const viewport = $state({ width: window.innerWidth });

const POSTER_SCALE = { small: 0.85, normal: 1, large: 1.25 };

/** Poster card width: Android's 114dp, growing a little on large windows so rows don't look tiny. */
export const cardWidth = () =>
  Math.round(Math.max(114, Math.min(150, viewport.width * 0.075)) * POSTER_SCALE[settings.posterSize]);

/** Android-style toast. */
export const toast = $state<{ text: string; id: number }>({ text: "", id: 0 });

export function showToast(text: string) {
  toast.text = text;
  const id = ++toast.id;
  setTimeout(() => {
    if (toast.id === id) toast.text = "";
  }, 2500);
}
