<script lang="ts">
  // Mirrors CloudStream's custom player overlay (player_custom_layout.xml) with desktop upgrades:
  // auto-skip intro/outro (TheIntroDB v4 / AniSkip), link auto-fallback + host timeout,
  // Dynamic Range Compressor, styled ASS/SSA overlay, preferred audio/sub languages,
  // in-player episode list, clock overlay, and external desktop players (mpv/VLC/Kodi).
  import type Hls from "hls.js";
  import { onDestroy, onMount } from "svelte";
  import Dialog from "../components/Dialog.svelte";
  import Icon from "../components/Icon.svelte";
  import {
    engine,
    errorMessage,
    openInExternalPlayer,
    proxyUrl,
    type ExternalPlayer,
    type Links,
    type LocalPlayback,
    type SkipStamp,
    type StreamLink,
  } from "../lib/api";
  import { activeAssEvents, isAssContent, isAssUrl, parseAss, type AssDocument } from "../lib/ass";
  import { COMPRESSOR_PRESETS, DEFAULT_COMPRESSOR, PlayerCompressor } from "../lib/compressor";
  import { thumb } from "../lib/images";
  import { addWatched, playback, saveProgress, savedPosition } from "../lib/library.svelte";
  import { router } from "../lib/router.svelte";
  import { settings, showToast } from "../lib/state.svelte";
  import { uniqueBy } from "../lib/unique";

  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  const RESIZE = [
    { label: "Fit", fit: "contain" },
    { label: "Fill", fit: "fill" },
    { label: "Zoom", fit: "cover" },
  ] as const;
  const EXTERNAL_LABELS: Record<ExternalPlayer, string> = { mpv: "mpv", vlc: "VLC", kodi: "Kodi" };
  const CONNECT_TIMEOUT_MS = 18_000;

  const INTRO_TYPES = new Set(["Intro", "Opening", "MixedOpening", "Recap"]);
  const OUTRO_TYPES = new Set(["Credits", "Ending", "MixedEnding", "Preview"]);

  const LANG_ALIASES: Record<string, RegExp> = {
    en: /\b(en|eng|english)\b/i,
    ja: /\b(ja|jp|jpn|japanese)\b/i,
    es: /\b(es|spa|spanish|español|latino|castellano)\b/i,
    fr: /\b(fr|fre|fra|french|français)\b/i,
    de: /\b(de|ger|deu|german|deutsch)\b/i,
    pt: /\b(pt|por|portuguese|português|brazil)\b/i,
    it: /\b(it|ita|italian|italiano)\b/i,
    ko: /\b(ko|kor|korean)\b/i,
    zh: /\b(zh|chi|zho|chinese|mandarin|cantonese)\b/i,
    ru: /\b(ru|rus|russian)\b/i,
    ar: /\b(ar|ara|arabic)\b/i,
    hi: /\b(hi|hin|hindi)\b/i,
    tr: /\b(tr|tur|turkish)\b/i,
    vi: /\b(vi|vie|vietnamese)\b/i,
    id: /\b(id|ind|indonesian)\b/i,
  };

  function matchesLanguage(label: string, pref: string): boolean {
    const p = pref.trim().toLowerCase();
    if (!p || p === "none") return false;
    const re = LANG_ALIASES[p];
    if (re) return re.test(label);
    return label.toLowerCase().includes(p);
  }

  function stampLabel(s: SkipStamp): string {
    if (s.label) return s.label;
    switch (s.type) {
      case "Opening":
      case "MixedOpening":
        return "Opening";
      case "Ending":
      case "MixedEnding":
        return "Ending";
      case "Recap":
        return "Recap";
      case "Credits":
        return "Credits";
      case "Preview":
        return "Preview";
      default:
        return "Intro";
    }
  }

  const item = playback.item;
  const entry = playback.queue[playback.index];
  const hasPrev = playback.index > 0;
  const hasNext = playback.index + 1 < playback.queue.length;
  const hasEpisodes = playback.queue.length > 1;

  let video: HTMLVideoElement;
  let root: HTMLDivElement;
  let hls: Hls | null = null;
  let compressor: PlayerCompressor | null = null;

  let links = $state<Links | undefined>();
  let loadError = $state("");
  let current = $state<StreamLink | undefined>();
  let playError = $state("");
  let tracks = $state<{ label: string; src: string; rawSrc: string; url: string; isAss: boolean }[]>([]);
  let subtitle = $state(-1);
  let assDoc = $state<AssDocument | null>(null);
  let assLoadToken = 0;

  let paused = $state(true);
  let buffering = $state(false);
  let time = $state(0);
  let duration = $state(0);
  let buffered = $state(0);
  let speed = $state(settings.speed);
  let resize = $state(0);
  let fullscreen = $state(false);
  let showControls = $state(true);
  let dialog = $state<"sources" | "speed" | "quality" | "audio" | "subtitles" | "compressor" | "episodes" | null>(null);

  /** HLS renditions and alternate audio (hls.js). -1 = automatic quality. */
  let levels = $state<{ index: number; label: string }[]>([]);
  let level = $state(-1);
  let audioTracks = $state<{ index: number; label: string; lang?: string }[]>([]);
  let audioTrack = $state(0);

  /**
   * Subtitle delay in seconds following CloudStream #3160 convention:
   * positive = subtitles were shown too late (shift earlier),
   * negative = subtitles were shown too early (shift later).
   */
  let subDelay = $state(0);
  let appliedDelay = new WeakMap<TextTrack, number>();

  let pip = $state(false);
  const pipSupported = typeof document !== "undefined" && document.pictureInPictureEnabled;
  let introSkipped = $state(false);

  /** SkipAPI timestamps (TheIntroDB v4 / AniSkip). */
  let skipStamps = $state<SkipStamp[]>([]);
  let skipFetched = false;
  const autoSkippedKeys = new Set<string>();

  /** Link auto-fallback (#3388) and unresponsive host timeout (#3378). */
  let hasPlayedCurrent = false;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  const failedUrls = new Set<string>();

  /** Seconds left before the next episode starts (Netflix-style countdown), or null. */
  let countdown = $state<number | null>(null);
  let countdownTimer: ReturnType<typeof setInterval> | undefined;
  let recorded = false;

  /** Local clock display for the player overlay (v4.9.0). */
  let clockText = $state(formatClock());
  let clockTimer: ReturnType<typeof setInterval> | undefined;

  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSaved = 0;

  /** Pseudo provider for Downloads → Network stream. */
  const STREAM = "__stream__";

  function formatClock() {
    return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function streamLinks(data: string): Links {
    const { url, referer } = JSON.parse(data) as { url: string; referer: string };
    const type = /\.m3u8(\?|$)/i.test(url) ? "M3U8" : /\.mpd(\?|$)/i.test(url) ? "DASH" : "VIDEO";
    return {
      links: [{ name: "Network stream", source: "stream", url, quality: 0, type, headers: referer ? { Referer: referer } : {} }],
      subtitles: [],
    };
  }

  /** Finished downloads are already served by the local proxy (no headers needed). */
  const isLocal = (url: string) => url.startsWith("http://127.0.0.1:");

  function localLinks(local: LocalPlayback): Links {
    return {
      links: [{ name: "Downloaded", source: "local", url: local.url, quality: 0, type: local.hls ? "M3U8" : "VIDEO", headers: {} }],
      subtitles: local.subtitles.map((s) => ({ lang: s.lang, url: s.url, headers: {} })),
    };
  }

  const inApp = (l: StreamLink) => l.type === "VIDEO" || l.type === "M3U8";
  const quality = (l: StreamLink) => (l.quality > 0 ? `${l.quality}p` : "");

  onMount(async () => {
    document.addEventListener("fullscreenchange", onFullscreenChange);
    clockTimer = setInterval(() => (clockText = formatClock()), 15_000);
    compressor = new PlayerCompressor(video);
    // Restore saved compressor settings on player creation (#3241).
    compressor.apply(settings.compressor);

    if (!item || !entry) {
      loadError = "Nothing to play.";
      return;
    }
    try {
      const found = playback.local
        ? localLinks(playback.local)
        : item.apiName === STREAM
          ? streamLinks(entry.data)
          : await engine.links(item.apiName, entry.data);
      links = {
        links: uniqueBy(found.links, (l) => l.url),
        subtitles: uniqueBy(found.subtitles, (s) => s.url),
      };
    } catch (e) {
      loadError = errorMessage(e);
      return;
    }

    tracks = await Promise.all(
      links.subtitles.map(async (s) => {
        const local = isLocal(s.url);
        const [src, rawSrc] = local
          ? [s.url, s.url]
          : await Promise.all([proxyUrl(s.url, s.headers, "sub"), proxyUrl(s.url, s.headers, "subraw")]);
        return {
          label: s.lang,
          url: s.url,
          src,
          rawSrc,
          isAss: isAssUrl(s.url),
        };
      }),
    );

    if (settings.preferredSubtitleLang && settings.preferredSubtitleLang !== "none") {
      subtitle = tracks.findIndex((t) => matchesLanguage(t.label, settings.preferredSubtitleLang));
    } else {
      subtitle = -1;
    }
    if (subtitle >= 0) void loadAssIfNeeded(subtitle);

    const first = links.links.find(inApp) ?? links.links[0];
    if (!first) return;
    if (settings.preferMpv) await launchExternal(settings.externalPlayer, first);
    else await play(first);
  });

  onDestroy(() => {
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    persist();
    clearTimeout(connectTimer);
    stopHls();
    compressor?.destroy();
    compressor = null;
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    clearTimeout(hideTimer);
    clearInterval(countdownTimer);
    clearInterval(clockTimer);
    if (document.fullscreenElement) void document.exitFullscreen();
    if (document.pictureInPictureElement) void document.exitPictureInPicture();
  });

  // Live-update compressor whenever settings change.
  $effect(() => {
    const cfg = { ...settings.compressor };
    compressor?.apply(cfg);
  });

  // Re-evaluate ASS overlay when the user toggles styled ASS rendering.
  $effect(() => {
    const enabled = settings.styledAssSubtitles;
    const idx = subtitle;
    if (!enabled) {
      assDoc = null;
      if (video) applySubtitle();
    } else if (idx >= 0) {
      void loadAssIfNeeded(idx);
    }
  });

  function stopHls() {
    hls?.destroy();
    hls = null;
  }

  function clearConnectTimer() {
    clearTimeout(connectTimer);
    connectTimer = undefined;
  }

  /** Try the next in-app stream when the current one fails before playback begins (#3388). */
  function handlePlaybackFailure(failedLink: StreamLink, reason: string) {
    if (current !== failedLink) return;
    clearConnectTimer();

    if (!hasPlayedCurrent && links) {
      failedUrls.add(failedLink.url);
      const next = links.links.find((l) => inApp(l) && !failedUrls.has(l.url));
      if (next) {
        showToast(`${failedLink.name} failed — trying ${next.name}…`);
        void play(next);
        return;
      }
    }
    playError = reason;
  }

  async function play(link: StreamLink) {
    const resumeAt = current && hasPlayedCurrent ? video.currentTime : 0;
    clearConnectTimer();
    stopHls();
    current = link;
    hasPlayedCurrent = false;
    playError = "";
    appliedDelay = new WeakMap();
    video.removeAttribute("src");
    if (!inApp(link)) {
      playError = `${link.type} streams can't play in the built-in player. Use ${EXTERNAL_LABELS[settings.externalPlayer]} or pick another source.`;
      return;
    }

    const isHls = link.type === "M3U8";
    const src =
      isLocal(link.url) && !Object.keys(link.headers).length
        ? link.url
        : await proxyUrl(link.url, link.headers, isHls ? "m3u8" : undefined);
    const Hls = isHls ? (await import("hls.js")).default : undefined;
    if (current !== link) return;

    video.dataset.resume = String(resumeAt || (item ? savedPosition(item.apiName, entry.data) : 0));
    levels = [];
    level = -1;
    audioTracks = [];
    audioTrack = 0;

    // Don't freeze on hosts that accept connections and never send data (#3378).
    connectTimer = setTimeout(() => {
      if (current === link && !hasPlayedCurrent) {
        stopHls();
        video.removeAttribute("src");
        video.load();
        handlePlaybackFailure(link, `Host timed out for "${link.name}". Try another source.`);
      }
    }, CONNECT_TIMEOUT_MS);

    if (Hls?.isSupported()) {
      const instance = new Hls({
        enableWorker: true,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        maxBufferSize: 30 * 1000 * 1000,
        backBufferLength: 30,
        manifestLoadingTimeOut: 15_000,
        levelLoadingTimeOut: 15_000,
        fragLoadingTimeOut: 20_000,
      });
      hls = instance;
      instance.on(Hls.Events.ERROR, (_, d) => {
        if (d.fatal) {
          stopHls();
          handlePlaybackFailure(link, `Playback failed (${d.details}). Try another source.`);
        }
      });
      instance.on(Hls.Events.MANIFEST_PARSED, () => {
        levels = instance.levels
          .map((l, index) => ({ index, height: l.height, label: l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)} kbps` }))
          .sort((a, b) => b.height - a.height)
          .map(({ index, label }) => ({ index, label }));
      });
      instance.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
        // Keep tracks selectable even when track id/name is missing (#3398).
        audioTracks = instance.audioTracks.map((t, index) => ({
          index,
          label: t.name || t.lang || `Audio ${index + 1}`,
          lang: t.lang,
        }));
        if (settings.preferredAudioLang && audioTracks.length > 1) {
          const match = audioTracks.find(
            (t) => matchesLanguage(t.lang ?? "", settings.preferredAudioLang) || matchesLanguage(t.label, settings.preferredAudioLang),
          );
          if (match && instance.audioTrack !== match.index) {
            instance.audioTrack = match.index;
          }
        }
        audioTrack = Math.max(0, instance.audioTrack);
      });
      instance.loadSource(src);
      instance.attachMedia(video);
    } else {
      video.src = src;
    }
    video.playbackRate = speed;
    video.play().catch(() => {});
  }

  function onLoadedMetadata() {
    clearConnectTimer();
    duration = video.duration;
    const resumeAt = Number(video.dataset.resume ?? 0);
    if (resumeAt > 5 && resumeAt < duration * 0.95) video.currentTime = resumeAt;
    video.volume = settings.volume;
    video.playbackRate = speed;
    applySubtitle();
    applyDelay();
    compressor?.apply(settings.compressor);

    // Fetch SkipAPI timestamps once duration is known (TheIntroDB v4 / AniSkip).
    if (!skipFetched && item && entry && item.apiName !== STREAM && isFinite(duration) && duration > 60) {
      skipFetched = true;
      void fetchSkipStamps(duration * 1000);
    }
  }

  async function fetchSkipStamps(durationMs: number) {
    if (!item || !entry) return;
    if (!playback.tmdbId && !playback.imdbId && !playback.malId) return;
    try {
      const found = await engine.skip({
        type: item.type,
        tmdbId: playback.tmdbId,
        imdbId: playback.imdbId,
        malId: playback.malId,
        season: entry.season,
        episode: entry.episode,
        durationMs,
      });
      skipStamps = found.filter((s) => s.endMs > s.startMs);
    } catch {
      // SkipAPI is best-effort; fallback button remains available.
    }
  }

  function onPlaying() {
    clearConnectTimer();
    hasPlayedCurrent = true;
    buffering = false;
    if (!recorded && item && entry && item.apiName !== STREAM) {
      recorded = true;
      addWatched(item, entry);
    }
  }

  // ---- quality, audio, subtitles

  function setLevel(index: number) {
    level = index;
    if (hls) hls.currentLevel = index;
    dialog = null;
  }

  function setAudio(index: number) {
    audioTrack = index;
    if (hls) hls.audioTrack = index;
    // Remember preferred audio language only when the track actually identifies one (#3379).
    const picked = audioTracks.find((t) => t.index === index);
    if (picked?.lang) settings.preferredAudioLang = picked.lang;
    dialog = null;
  }

  async function loadAssIfNeeded(index: number) {
    const token = ++assLoadToken;
    const track = tracks[index];
    if (!settings.styledAssSubtitles || !track) {
      assDoc = null;
      applySubtitle();
      return;
    }
    try {
      const res = await fetch(track.rawSrc);
      if (token !== assLoadToken) return;
      if (!res.ok) {
        assDoc = null;
        applySubtitle();
        return;
      }
      const text = await res.text();
      if (token !== assLoadToken) return;
      if (track.isAss || isAssContent(text)) {
        assDoc = parseAss(text);
        applySubtitle();
      } else {
        assDoc = null;
        applySubtitle();
      }
    } catch {
      if (token === assLoadToken) {
        assDoc = null;
        applySubtitle();
      }
    }
  }

  function selectSubtitle(index: number) {
    subtitle = index;
    if (index >= 0 && settings.styledAssSubtitles) {
      void loadAssIfNeeded(index);
    } else {
      assDoc = null;
      applySubtitle();
    }
  }

  /**
   * Shifts cues of every loaded native WebVTT track to match `subDelay`.
   * Follows CloudStream #3160: positive delay = subtitles were shown too late,
   * so we subtract `subDelay` from cue timestamps to display them earlier.
   */
  function applyDelay() {
    if (!video) return;
    for (let i = 0; i < video.textTracks.length; i++) {
      const track = video.textTracks[i];
      if (!track.cues?.length) continue;
      const prev = appliedDelay.get(track) ?? 0;
      const delta = subDelay - prev;
      if (!delta) continue;
      for (let c = 0; c < track.cues.length; c++) {
        const cue = track.cues[c];
        cue.startTime = Math.max(0, cue.startTime - delta);
        cue.endTime = Math.max(0, cue.endTime - delta);
      }
      appliedDelay.set(track, subDelay);
    }
  }

  function setDelay(next: number) {
    subDelay = Math.round(next * 10) / 10;
    applyDelay();
    const dir = subDelay > 0 ? "earlier" : subDelay < 0 ? "later" : "in sync";
    showToast(subDelay === 0 ? "Subtitle delay reset" : `Subtitle delay ${subDelay > 0 ? "+" : ""}${subDelay.toFixed(1)} s (${dir})`);
  }

  function changeDelay(delta: number) {
    setDelay(subDelay + delta);
  }

  // ---- picture-in-picture, skip intro/outro, next episode

  function trackPip(node: HTMLVideoElement) {
    const enter = () => (pip = true);
    const leave = () => (pip = false);
    node.addEventListener("enterpictureinpicture", enter);
    node.addEventListener("leavepictureinpicture", leave);
    return () => {
      node.removeEventListener("enterpictureinpicture", enter);
      node.removeEventListener("leavepictureinpicture", leave);
    };
  }

  async function togglePip() {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch (e) {
      showToast(errorMessage(e));
    }
  }

  function skipStamp(stamp: SkipStamp, automatic = false) {
    const reachesEnd = hasNext && duration > 0 && duration * 1000 - stamp.endMs < 20_000;
    if (reachesEnd) {
      showToast(automatic ? `Auto-skipped ${stampLabel(stamp)} → Next episode` : `Skipping to next episode`);
      goTo(playback.index + 1);
      return;
    }
    video.currentTime = Math.min(duration || Infinity, stamp.endMs / 1000);
    if (automatic) showToast(`Auto-skipped ${stampLabel(stamp)}`);
    poke();
  }

  /** Manual fallback jump (+85s) when SkipAPI has no timestamps. */
  function skipIntroFallback() {
    introSkipped = true;
    seekBy(85);
  }

  function startCountdown() {
    clearInterval(countdownTimer);
    countdown = 5;
    countdownTimer = setInterval(() => {
      if (countdown === null) return clearInterval(countdownTimer);
      countdown -= 1;
      if (countdown <= 0) {
        clearInterval(countdownTimer);
        goTo(playback.index + 1);
      }
    }, 1000);
  }

  function cancelCountdown() {
    clearInterval(countdownTimer);
    countdown = null;
  }

  function onTimeUpdate() {
    time = video.currentTime;
    duration = video.duration || 0;
    if (video.buffered.length) buffered = video.buffered.end(video.buffered.length - 1);
    if (Date.now() - lastSaved > 5000) persist();

    // Auto-skip intro / outro when inside a SkipAPI stamp (#2618).
    if (skipStamps.length && !video.paused) {
      const posMs = time * 1000;
      for (const s of skipStamps) {
        if (posMs >= s.startMs && posMs < s.endMs - 800) {
          const key = `${s.type}:${s.startMs}:${s.endMs}`;
          if (autoSkippedKeys.has(key)) continue;
          const isIntro = INTRO_TYPES.has(s.type);
          const isOutro = OUTRO_TYPES.has(s.type);
          if ((isIntro && settings.autoSkipIntro) || (isOutro && settings.autoSkipOutro)) {
            autoSkippedKeys.add(key);
            skipStamp(s, true);
            break;
          }
        }
      }
    }
  }

  function persist() {
    if (!item || !entry || item.apiName === STREAM) return;
    if (!video || !video.duration || !isFinite(video.duration) || video.currentTime < 3) return;
    lastSaved = Date.now();
    saveProgress(item, entry, video.currentTime, video.duration);
  }

  function applySubtitle() {
    if (!video) return;
    // Hide native <track> cues when our styled ASS overlay is rendering the active track.
    const useNative = !assDoc;
    for (let i = 0; i < video.textTracks.length; i++) {
      video.textTracks[i].mode = useNative && i === subtitle ? "showing" : "disabled";
    }
  }

  function goTo(index: number) {
    if (index < 0 || index >= playback.queue.length) return;
    persist();
    playback.index = index;
    router.replace({ name: "player", key: Date.now() });
  }

  function onEnded() {
    persist();
    if (hasNext && settings.autoNextEpisode) startCountdown();
  }

  async function launchExternal(player: ExternalPlayer = settings.externalPlayer, link = current) {
    if (!link || !links) return;
    try {
      await openInExternalPlayer({
        player,
        customPath: player === settings.externalPlayer ? settings.mpvPath || undefined : undefined,
        url: link.url,
        title: entry ? `${item?.name} - ${entry.label}` : (item?.name ?? ""),
        headers: link.headers,
        subtitles: links.subtitles.map((s) => s.url),
        hls: link.type === "M3U8",
      });
      video?.pause();
      showToast(`Opened "${link.name}" in ${EXTERNAL_LABELS[player]}`);
    } catch (e) {
      showToast(errorMessage(e));
    }
  }

  // ---- controls

  function poke() {
    showControls = true;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!video?.paused && !dialog) showControls = false;
    }, 3000);
  }

  function togglePlay() {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
    poke();
  }

  function seekBy(seconds: number) {
    video.currentTime = Math.max(0, Math.min(duration || Infinity, video.currentTime + seconds));
    poke();
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.requestFullscreen();
  }

  function onFullscreenChange() {
    fullscreen = !!document.fullscreenElement;
  }

  function cycleResize() {
    resize = (resize + 1) % RESIZE.length;
    showToast(RESIZE[resize].label);
  }

  function setSpeed(s: number) {
    speed = s;
    settings.speed = s;
    video.playbackRate = s;
    dialog = null;
  }

  function pickSource(link: StreamLink) {
    dialog = null;
    failedUrls.delete(link.url);
    if (link !== current) void play(link);
  }

  function fmt(s: number) {
    if (!isFinite(s) || s < 0) s = 0;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = Math.floor(s % 60);
    const mm = h ? String(m).padStart(2, "0") : String(m);
    return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
  }

  function onKeydown(e: KeyboardEvent) {
    const key = e.key.toLowerCase();
    // Allow opening/closing the episode list even when player controls are hidden (#3468).
    if (key === "e" && hasEpisodes && (!dialog || dialog === "episodes")) {
      e.preventDefault();
      dialog = dialog === "episodes" ? null : "episodes";
      return;
    }
    if (dialog) return;

    if (key === " " || key === "k") {
      e.preventDefault();
      togglePlay();
    } else if (key === "f") toggleFullscreen();
    else if (key === "m") video.muted = !video.muted;
    else if (key === "arrowright" || key === "l") seekBy(settings.seekSeconds);
    else if (key === "arrowleft" || key === "j") seekBy(-settings.seekSeconds);
    else if (key === "arrowup") {
      e.preventDefault();
      video.volume = Math.min(1, video.volume + 0.1);
      showToast(`Volume ${Math.round(video.volume * 100)}%`);
    } else if (key === "arrowdown") {
      e.preventDefault();
      video.volume = Math.max(0, video.volume - 0.1);
      showToast(`Volume ${Math.round(video.volume * 100)}%`);
    } else if (key === "n" && hasNext) goTo(playback.index + 1);
    else if (key === "b" && hasPrev) goTo(playback.index - 1);
    else if (key === "s") {
      if (activeStamp) skipStamp(activeStamp);
      else if (showSkipFallback) skipIntroFallback();
    } else if (key === "p" && pipSupported) void togglePip();
    else if (key === "[") changeDelay(-0.5);
    else if (key === "]") changeDelay(0.5);
    else if (key === "c") dialog = "compressor";
    else if (key === "escape" && countdown !== null) cancelCountdown();
    else if (key === "escape" && !document.fullscreenElement) router.back();
  }

  function assBoxStyle(ev: ReturnType<typeof activeAssEvents>[number], doc: AssDocument): string {
    const scale = settings.subtitleSize / 100;
    // Scale ASS font size relative to PlayResY into viewport-height percentage for crisp high-DPI text.
    const fontVh = ((ev.style.fontSize / (doc.playResY || 288)) * 100 * scale).toFixed(3);
    const out = Math.max(1, Math.round(ev.style.outline * 0.9));
    const sh = Math.max(0, Math.round(ev.style.shadow));
    const shadow = `0 0 ${out}px ${ev.style.outlineColor}, ${out}px ${out}px ${out}px ${ev.style.outlineColor}, -${out}px -${out}px ${out}px ${ev.style.outlineColor}, ${out}px -${out}px ${out}px ${ev.style.outlineColor}, -${out}px ${out}px ${out}px ${ev.style.outlineColor}${sh ? `, ${sh + 1}px ${sh + 1}px ${sh + 2}px ${ev.style.backColor}` : ""}`;
    const base = `font-family:${JSON.stringify(ev.style.fontName)},sans-serif;font-size:${fontVh}vh;color:${ev.style.primaryColor};font-weight:${ev.style.bold ? 700 : 500};font-style:${ev.style.italic ? "italic" : "normal"};text-shadow:${shadow};`;

    if (ev.pos) {
      const xPct = (ev.pos.x / (doc.playResX || 384)) * 100;
      const yPct = (ev.pos.y / (doc.playResY || 288)) * 100;
      const hAlign = (ev.alignment - 1) % 3;
      const vAlign = Math.floor((ev.alignment - 1) / 3);
      const tx = hAlign === 0 ? "0%" : hAlign === 1 ? "-50%" : "-100%";
      const ty = vAlign === 0 ? "-100%" : vAlign === 1 ? "-50%" : "0%";
      return `${base}position:absolute;left:${xPct.toFixed(2)}%;top:${yPct.toFixed(2)}%;transform:translate(${tx},${ty});`;
    }
    return base;
  }

  const progressPct = $derived(duration ? (time / duration) * 100 : 0);
  const bufferedPct = $derived(duration ? (buffered / duration) * 100 : 0);
  const loading = $derived(!links && !loadError);

  const activeStamp = $derived.by(() => {
    if (!skipStamps.length) return undefined;
    const posMs = time * 1000;
    return skipStamps.find((s) => posMs >= s.startMs && posMs < s.endMs - 500);
  });
  /** Fallback "Skip intro" (+85s) when SkipAPI has no timestamps. */
  const showSkipFallback = $derived(!skipStamps.length && !introSkipped && duration > 900 && time > 3 && time < 480);
  /** Next-episode card during the end credits. */
  const showNext = $derived(hasNext && !activeStamp && duration > 0 && duration - time < 40 && countdown === null);
  const activeAss = $derived(activeAssEvents(assDoc, time, subDelay));
  const positionedAss = $derived(activeAss.filter((e) => !!e.pos));
  const topAss = $derived(activeAss.filter((e) => !e.pos && e.alignment >= 7));
  const midAss = $derived(activeAss.filter((e) => !e.pos && e.alignment >= 4 && e.alignment <= 6));
  const botAss = $derived(activeAss.filter((e) => !e.pos && e.alignment <= 3));
</script>

<svelte:window onkeydown={onKeydown} />

<div
  class="player sub-{settings.subtitleBackground}"
  class:hide-cursor={!showControls}
  style:--sub-scale={settings.subtitleSize / 100}
  bind:this={root}
  role="application"
  onmousemove={poke}
  onwheel={(e) => {
    video.volume = Math.max(0, Math.min(1, video.volume - Math.sign(e.deltaY) * 0.05));
    showToast(`Volume ${Math.round(video.volume * 100)}%`);
  }}
>
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={video}
    style:object-fit={RESIZE[resize].fit}
    crossorigin="anonymous"
    onloadedmetadata={onLoadedMetadata}
    ontimeupdate={onTimeUpdate}
    onplay={() => ((paused = false), poke())}
    onpause={() => ((paused = true), (showControls = true), persist())}
    onwaiting={() => (buffering = true)}
    onplaying={onPlaying}
    oncanplay={() => {
      clearConnectTimer();
      buffering = false;
    }}
    onended={onEnded}
    onvolumechange={() => (settings.volume = video.volume)}
    {@attach trackPip}
    onerror={() => current && handlePlaybackFailure(current, "This source can't be decoded here. Try another source or an external player.")}
  >
    {#each tracks as t (t.src)}
      <track kind="subtitles" label={t.label} src={t.src} onload={applyDelay} />
    {/each}
  </video>

  <!-- Styled ASS/SSA high-DPI subtitle overlay (#3260 / #3437) -->
  {#if assDoc && activeAss.length}
    <div class="ass-layer" aria-hidden="true">
      {#if topAss.length}
        <div class="ass-band top">
          {#each topAss as ev (ev.id)}
            <div class="ass-cue align-{ev.alignment}" style={assBoxStyle(ev, assDoc)}>
              {#each ev.fragments as f}
                <span
                  style:color={f.color}
                  style:font-family={f.fontName}
                  style:font-weight={f.bold != null ? (f.bold ? 700 : 400) : undefined}
                  style:font-style={f.italic != null ? (f.italic ? "italic" : "normal") : undefined}
                  style:text-decoration={[f.underline ? "underline" : "", f.strikeOut ? "line-through" : ""].filter(Boolean).join(" ") || undefined}
                >{f.text}</span>
              {/each}
            </div>
          {/each}
        </div>
      {/if}
      {#if midAss.length}
        <div class="ass-band mid">
          {#each midAss as ev (ev.id)}
            <div class="ass-cue align-{ev.alignment}" style={assBoxStyle(ev, assDoc)}>
              {#each ev.fragments as f}
                <span
                  style:color={f.color}
                  style:font-family={f.fontName}
                  style:font-weight={f.bold != null ? (f.bold ? 700 : 400) : undefined}
                  style:font-style={f.italic != null ? (f.italic ? "italic" : "normal") : undefined}
                >{f.text}</span>
              {/each}
            </div>
          {/each}
        </div>
      {/if}
      {#if botAss.length}
        <div class="ass-band bot">
          {#each botAss as ev (ev.id)}
            <div class="ass-cue align-{ev.alignment}" style={assBoxStyle(ev, assDoc)}>
              {#each ev.fragments as f}
                <span
                  style:color={f.color}
                  style:font-family={f.fontName}
                  style:font-weight={f.bold != null ? (f.bold ? 700 : 400) : undefined}
                  style:font-style={f.italic != null ? (f.italic ? "italic" : "normal") : undefined}
                >{f.text}</span>
              {/each}
            </div>
          {/each}
        </div>
      {/if}
      {#each positionedAss as ev (ev.id)}
        <div class="ass-cue" style={assBoxStyle(ev, assDoc)}>
          {#each ev.fragments as f}
            <span
              style:color={f.color}
              style:font-family={f.fontName}
              style:font-weight={f.bold != null ? (f.bold ? 700 : 400) : undefined}
              style:font-style={f.italic != null ? (f.italic ? "italic" : "normal") : undefined}
            >{f.text}</span>
          {/each}
        </div>
      {/each}
    </div>
  {/if}

  {#if loading}
    <div class="loading" style:background-image={playback.poster ? `url(${JSON.stringify(thumb(playback.poster, 640))})` : undefined}>
      <div class="loading-inner">
        <div class="spinner"></div>
        <span>Loading…</span>
      </div>
    </div>
  {/if}

  <!-- Click layer: tap toggles controls, double-click toggles fullscreen (Android: tap / double-tap). -->
  <button
    class="tap"
    aria-label="Toggle controls"
    onclick={() => (showControls ? togglePlay() : poke())}
    ondblclick={toggleFullscreen}
  ></button>

  {#if loadError || playError || (links && !links.links.length)}
    <div class="message">
      <p>{loadError || playError || "No links found"}</p>
      <div class="message-actions">
        {#if links?.links.length}
          <button class="btn btn-white" onclick={() => (dialog = "sources")}>Sources</button>
          {#if current}
            <button class="btn btn-black" onclick={() => launchExternal(settings.externalPlayer, current)}>
              Open in {EXTERNAL_LABELS[settings.externalPlayer]}
            </button>
          {/if}
        {:else}
          <button class="btn btn-white" onclick={() => router.back()}>Go Back</button>
        {/if}
      </div>
    </div>
  {/if}

  <div class="overlay" class:visible={showControls || paused}>
    <div class="top">
      <button class="icon-btn" title="Go Back" onclick={() => router.back()}><Icon name="back" size={28} /></button>
      <div class="titles">
        <span class="title">{item?.name ?? ""}</span>
        {#if entry && entry.label !== item?.name}<span class="episode">{entry.label}</span>{/if}
      </div>
      {#if current}<span class="source-name">{current.name} {quality(current)}</span>{/if}
      {#if settings.showPlayerClock}<span class="clock">{clockText}</span>{/if}
    </div>

    {#if !loading}
      <div class="center">
        <button class="seek-btn" title="Rewind" onclick={() => seekBy(-settings.seekSeconds)}>
          <Icon name="rewind" size={60} /><span>{settings.seekSeconds}</span>
        </button>
        <button class="play-btn" title={paused ? "Play" : "Pause"} onclick={togglePlay}>
          {#if buffering && !paused}
            <div class="spinner"></div>
          {:else}
            <Icon name={paused ? "playBig" : "pauseBig"} size={110} />
          {/if}
        </button>
        <button class="seek-btn" title="Fast forward" onclick={() => seekBy(settings.seekSeconds)}>
          <Icon name="fastForward" size={60} /><span>{settings.seekSeconds}</span>
        </button>
      </div>
    {/if}

    <div class="bottom">
      <div class="timeline">
        <span class="time">{fmt(time)}</span>
        <div class="seek">
          <div class="rail-bg"></div>
          <div class="rail-buffer" style:width="{bufferedPct}%"></div>
          {#if duration > 0}
            {#each skipStamps as s}
              <div
                class="rail-skip"
                style:left="{Math.min(100, (s.startMs / 1000 / duration) * 100)}%"
                style:width="{Math.max(0.5, ((s.endMs - s.startMs) / 1000 / duration) * 100)}%"
                title={stampLabel(s)}
              ></div>
            {/each}
          {/if}
          <div class="rail-progress" style:width="{progressPct}%"></div>
          <input
            type="range"
            min="0"
            max={duration || 0}
            step="0.1"
            value={time}
            aria-label="Seek"
            oninput={(e) => {
              video.currentTime = Number(e.currentTarget.value);
              poke();
            }}
          />
        </div>
        <span class="time">{fmt(duration)}</span>
      </div>
      <div class="buttons">
        <button class="ctl" onclick={cycleResize}><Icon name="resize" size={22} /> Resize</button>
        <button class="ctl" onclick={() => (dialog = "speed")}><Icon name="speed" size={22} /> Speed ({speed}x)</button>
        <button class="ctl" onclick={() => (dialog = "sources")} disabled={!links}><Icon name="stream" size={22} /> Sources</button>
        <button class="ctl" onclick={() => (dialog = "subtitles")}><Icon name="subtitles" size={22} /> Subtitles</button>
        <button class="ctl" class:active={settings.compressor.enabled} onclick={() => (dialog = "compressor")} title="Audio Compressor (C)">
          <Icon name="compressor" size={20} /> Boost
        </button>
        {#if levels.length > 1}
          <button class="ctl" onclick={() => (dialog = "quality")}>
            <Icon name="tune" size={20} /> {level === -1 ? "Auto" : (levels.find((l) => l.index === level)?.label ?? "Quality")}
          </button>
        {/if}
        {#if audioTracks.length > 1}
          <button class="ctl" onclick={() => (dialog = "audio")}><Icon name="volume" size={20} /> Audio</button>
        {/if}
        {#if hasEpisodes}
          <button class="ctl" onclick={() => (dialog = "episodes")} title="Episode list (E)">
            <Icon name="episodes" size={22} /> Episodes
          </button>
        {/if}
        {#if hasNext}
          <button class="ctl" onclick={() => goTo(playback.index + 1)}>
            <Icon name="skipNext" size={22} /> Next
          </button>
        {/if}
        <div class="spacer"></div>
        <button
          class="ctl"
          onclick={() => launchExternal(settings.externalPlayer)}
          disabled={!current}
          title="Open in {EXTERNAL_LABELS[settings.externalPlayer]}"
        >
          {EXTERNAL_LABELS[settings.externalPlayer]}
        </button>
        {#if pipSupported}
          <button class="icon-btn" onclick={togglePip} title="Picture-in-picture (P)" class:on={pip}>
            <Icon name="resize" size={22} />
          </button>
        {/if}
        <button class="icon-btn" onclick={toggleFullscreen} title="Fullscreen (F)">
          <Icon name={fullscreen ? "fullscreenExit" : "fullscreen"} size={26} />
        </button>
      </div>
    </div>
  </div>

  {#if activeStamp}
    <button class="pill-btn skip" onclick={() => skipStamp(activeStamp)}>
      <Icon name="fastForward" size={20} /> Skip {stampLabel(activeStamp)}
    </button>
  {:else if showSkipFallback}
    <button class="pill-btn skip" onclick={skipIntroFallback}><Icon name="fastForward" size={20} /> Skip intro</button>
  {/if}
  {#if showNext}
    <button class="pill-btn skip" onclick={() => goTo(playback.index + 1)}>
      <Icon name="skipNext" size={20} /> Next episode
    </button>
  {/if}
  {#if countdown !== null}
    <div class="countdown">
      <span class="gray">Up next</span>
      <strong>{playback.queue[playback.index + 1]?.label}</strong>
      <div class="countdown-actions">
        <button class="btn btn-white" onclick={() => (cancelCountdown(), goTo(playback.index + 1))}>
          <Icon name="play" size={20} /> Play now ({countdown})
        </button>
        <button class="btn btn-black" onclick={cancelCountdown}>Cancel</button>
      </div>
    </div>
  {/if}
</div>

{#if dialog === "speed"}
  <Dialog title="Player Speed" onclose={() => (dialog = null)} width={300}>
    {#each SPEEDS as s}
      <button class="list-item" onclick={() => setSpeed(s)}><span class="radio" class:on={s === speed}></span>{s}x</button>
    {/each}
  </Dialog>
{:else if dialog === "sources" && links}
  <Dialog title="Sources" onclose={() => (dialog = null)} width={580}>
    <div class="ext-bar">
      <span class="gray small">Open current in:</span>
      {#each (["mpv", "vlc", "kodi"] as ExternalPlayer[]) as p}
        <button class="mini-btn" disabled={!current} onclick={() => ((dialog = null), launchExternal(p, current))}>
          {EXTERNAL_LABELS[p]}
        </button>
      {/each}
    </div>
    {#each links.links as l (l.url)}
      <button class="list-item" onclick={() => pickSource(l)}>
        <span class="radio" class:on={l === current}></span>
        <span class="grow">{l.name}</span>
        {#if failedUrls.has(l.url)}<span class="badge fail">Failed</span>{/if}
        {#if quality(l)}<span class="gray">{quality(l)}</span>{/if}
        {#if !inApp(l)}<span class="badge">{l.type}</span>{/if}
      </button>
    {/each}
  </Dialog>
{:else if dialog === "quality"}
  <Dialog title="Quality" onclose={() => (dialog = null)} width={300}>
    <button class="list-item" onclick={() => setLevel(-1)}><span class="radio" class:on={level === -1}></span>Auto</button>
    {#each levels as l (l.index)}
      <button class="list-item" onclick={() => setLevel(l.index)}>
        <span class="radio" class:on={level === l.index}></span>{l.label}
      </button>
    {/each}
  </Dialog>
{:else if dialog === "audio"}
  <Dialog title="Audio Track" onclose={() => (dialog = null)} width={340}>
    {#each audioTracks as t (t.index)}
      <button class="list-item" onclick={() => setAudio(t.index)}>
        <span class="radio" class:on={audioTrack === t.index}></span>
        <span class="grow">{t.label}</span>
        {#if t.lang}<span class="gray small">{t.lang}</span>{/if}
      </button>
    {/each}
  </Dialog>
{:else if dialog === "episodes"}
  <Dialog title="Episodes ({playback.queue.length})" onclose={() => (dialog = null)} width={460}>
    <div class="ep-list">
      {#each playback.queue as ep, idx (ep.data)}
        <button class="list-item" class:current-ep={idx === playback.index} onclick={() => ((dialog = null), goTo(idx))}>
          <span class="radio" class:on={idx === playback.index}></span>
          <span class="grow">{ep.label}</span>
          {#if idx === playback.index}<span class="badge">Playing</span>{/if}
        </button>
      {/each}
    </div>
  </Dialog>
{:else if dialog === "compressor"}
  <Dialog title="Audio Compressor" onclose={() => (dialog = null)} width={440}>
    <div class="comp">
      <label class="comp-toggle">
        <span>
          <strong>Dialogue Boost & Limiter</strong>
          <small class="gray">Lowers loud action scenes and boosts quiet dialogue</small>
        </span>
        <input type="checkbox" class="switch" bind:checked={settings.compressor.enabled} />
      </label>

      <div class="seg">
        {#each COMPRESSOR_PRESETS as preset (preset.name)}
          <button
            onclick={() => {
              settings.compressor = { ...settings.compressor, ...preset.config, enabled: true };
            }}
          >
            {preset.name}
          </button>
        {/each}
        <button onclick={() => (settings.compressor = { ...DEFAULT_COMPRESSOR, enabled: settings.compressor.enabled })}>
          Reset
        </button>
      </div>

      <div class="sliders" class:disabled={!settings.compressor.enabled}>
        <label class="slider-row">
          <span>Threshold <b>{settings.compressor.threshold} dB</b></span>
          <input type="range" min="-30" max="0" step="1" bind:value={settings.compressor.threshold} />
        </label>
        <label class="slider-row">
          <span>Ratio <b>{settings.compressor.ratio}:1</b></span>
          <input type="range" min="1" max="20" step="0.5" bind:value={settings.compressor.ratio} />
        </label>
        <label class="slider-row">
          <span>Makeup Gain <b>+{settings.compressor.makeupGain} dB</b></span>
          <input type="range" min="0" max="24" step="1" bind:value={settings.compressor.makeupGain} />
        </label>
        <label class="slider-row">
          <span>Attack <b>{settings.compressor.attackMs} ms</b></span>
          <input type="range" min="1" max="400" step="1" bind:value={settings.compressor.attackMs} />
        </label>
        <label class="slider-row">
          <span>Release <b>{settings.compressor.releaseMs} ms</b></span>
          <input type="range" min="2" max="800" step="10" bind:value={settings.compressor.releaseMs} />
        </label>
      </div>
    </div>
  </Dialog>
{:else if dialog === "subtitles"}
  <Dialog title="Subtitles" onclose={() => (dialog = null)} width={660}>
    <div class="sources">
      <div class="col">
        <button class="list-item" onclick={() => selectSubtitle(-1)}>
          <span class="radio" class:on={subtitle === -1}></span>No Subtitles
        </button>
        {#each tracks as t, i (t.src)}
          <button class="list-item" onclick={() => selectSubtitle(i)}>
            <span class="radio" class:on={subtitle === i}></span>
            <span class="grow">{t.label}</span>
            {#if t.isAss}<span class="badge">ASS</span>{/if}
          </button>
        {:else}
          <p class="gray pad">This source has no subtitles.</p>
        {/each}
      </div>
      <div class="col style">
        <h3>Size</h3>
        <div class="seg">
          {#each [75, 100, 125, 150, 200] as size}
            <button class:on={settings.subtitleSize === size} onclick={() => (settings.subtitleSize = size)}>{size}%</button>
          {/each}
        </div>
        <h3>Style</h3>
        <div class="seg">
          {#each [["outline", "Outline"], ["shadow", "Shadow"], ["box", "Box"]] as [id, name]}
            <button
              class:on={settings.subtitleBackground === id}
              onclick={() => (settings.subtitleBackground = id as typeof settings.subtitleBackground)}>{name}</button
            >
          {/each}
        </div>
        <h3>Delay</h3>
        <div class="seg delay-row">
          <button onclick={() => changeDelay(-1)}>−1s</button>
          <button onclick={() => changeDelay(-0.5)}>−0.5</button>
          <button onclick={() => changeDelay(-0.1)}>−0.1</button>
          <button class="delay-val" title="Reset delay" onclick={() => setDelay(0)}>
            {subDelay > 0 ? "+" : ""}{subDelay.toFixed(1)} s
          </button>
          <button onclick={() => changeDelay(0.1)}>+0.1</button>
          <button onclick={() => changeDelay(0.5)}>+0.5</button>
          <button onclick={() => changeDelay(1)}>+1s</button>
        </div>
        <p class="gray delay-hint">
          {#if subDelay > 0}
            Shown {subDelay.toFixed(1)} s earlier (subtitles were too late)
          {:else if subDelay < 0}
            Shown {Math.abs(subDelay).toFixed(1)} s later (subtitles were too early)
          {:else}
            In sync (positive = earlier, negative = later)
          {/if}
        </p>
        <label class="ass-toggle">
          <span>Styled ASS/SSA renderer</span>
          <input type="checkbox" class="switch" bind:checked={settings.styledAssSubtitles} />
        </label>
      </div>
    </div>
  </Dialog>
{/if}

<style>
  .player {
    position: absolute;
    inset: 0;
    background: #000;
    overflow: hidden;
  }

  .hide-cursor {
    cursor: none;
  }

  video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    background: #000;
  }

  video::cue {
    background: transparent;
    color: #fff;
    font-family: inherit;
    font-size: calc(var(--sub-scale, 1) * 1.15em);
    text-shadow:
      0 0 3px #000,
      0 0 3px #000,
      1px 1px 2px #000;
  }

  .sub-shadow video::cue {
    text-shadow: 2px 2px 6px rgba(0, 0, 0, 0.95);
  }

  .sub-box video::cue {
    background: rgba(0, 0, 0, 0.75);
    text-shadow: none;
  }

  /* High-DPI styled ASS/SSA overlay */
  .ass-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 1;
    overflow: hidden;
  }

  .ass-band {
    position: absolute;
    left: 4%;
    right: 4%;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .ass-band.top {
    top: 4%;
  }

  .ass-band.mid {
    top: 50%;
    transform: translateY(-50%);
  }

  .ass-band.bot {
    bottom: 7%;
  }

  .ass-cue {
    white-space: pre-wrap;
    line-height: 1.25;
    text-align: center;
  }

  .ass-cue.align-1,
  .ass-cue.align-4,
  .ass-cue.align-7 {
    text-align: left;
  }

  .ass-cue.align-3,
  .ass-cue.align-6,
  .ass-cue.align-9 {
    text-align: right;
  }

  .pill-btn {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 44px;
    padding: 0 20px;
    border-radius: 6px;
    background: rgba(20, 20, 20, 0.85);
    border: 1px solid rgba(255, 255, 255, 0.6);
    color: #fff;
    font-weight: 700;
    font-size: 15px;
  }

  .pill-btn:hover {
    background: var(--text);
    color: var(--icon-gray);
  }

  .skip {
    position: absolute;
    right: 32px;
    bottom: 120px;
    z-index: 3;
  }

  .countdown {
    position: absolute;
    right: 32px;
    bottom: 120px;
    z-index: 3;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 300px;
    padding: 18px 20px;
    border-radius: 12px;
    background: rgba(20, 20, 20, 0.92);
    color: #fff;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6);
  }

  .countdown-actions {
    display: flex;
    gap: 8px;
    margin-top: 8px;
  }

  .icon-btn.on,
  .ctl.active {
    color: var(--primary);
  }

  .style h3 {
    padding: 4px 16px 8px;
  }

  .seg {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 0 16px 14px;
  }

  .seg button {
    height: 34px;
    padding: 0 10px;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid rgba(255, 255, 255, 0.12);
    font-size: 13px;
    font-weight: 700;
  }

  .seg button.on {
    background: var(--primary);
    border-color: var(--primary);
    color: #fff;
  }

  .delay-row {
    gap: 4px;
    padding-bottom: 6px;
  }

  .delay-val {
    min-width: 62px;
    font-variant-numeric: tabular-nums;
  }

  .delay-hint {
    padding: 0 16px 12px;
    margin: 0;
    font-size: 12px;
  }

  .ass-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 16px 14px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }

  .ext-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 16px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    margin-bottom: 6px;
  }

  .mini-btn {
    height: 28px;
    padding: 0 10px;
    border-radius: 6px;
    background: var(--bg);
    border: 1px solid rgba(255, 255, 255, 0.14);
    font-size: 12px;
    font-weight: 700;
  }

  .mini-btn:hover:not(:disabled) {
    border-color: var(--primary);
    color: var(--primary);
  }

  .badge.fail {
    background: rgba(234, 89, 110, 0.2);
    color: var(--fail);
  }

  .ep-list {
    max-height: 60vh;
    overflow-y: auto;
  }

  .current-ep {
    background: rgba(61, 80, 250, 0.12);
  }

  .comp {
    padding-bottom: 12px;
  }

  .comp-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 16px 14px;
    cursor: pointer;
  }

  .comp-toggle span {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .sliders {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 4px 16px 6px;
  }

  .sliders.disabled {
    opacity: 0.45;
    pointer-events: none;
  }

  .slider-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
  }

  .slider-row span {
    display: flex;
    justify-content: space-between;
  }

  .slider-row input[type="range"] {
    width: 100%;
    accent-color: var(--primary);
  }

  .pad {
    padding: 8px 16px;
  }

  .loading {
    position: absolute;
    inset: 0;
    background-size: cover;
    background-position: center;
  }

  .loading-inner {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    background: rgba(0, 0, 0, 0.75);
    color: var(--text);
  }

  .tap {
    position: absolute;
    inset: 0;
    cursor: inherit;
  }

  .message {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 16px;
    padding: 40px;
    text-align: center;
    color: var(--text);
    pointer-events: none;
  }

  .message-actions {
    display: flex;
    gap: 10px;
    pointer-events: auto;
  }

  .overlay {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    opacity: 0;
    transition: opacity 0.25s;
    pointer-events: none;
  }

  .overlay.visible {
    opacity: 1;
    background: rgba(0, 0, 0, 0.4);
  }

  .overlay.visible > * {
    pointer-events: auto;
  }

  .top {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 16px 40px;
    background: linear-gradient(to bottom, rgba(0, 0, 0, 0.75), transparent);
    color: #fff;
  }

  .titles {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }

  .title {
    font-size: 17px;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .episode {
    font-size: 14px;
    color: var(--text-gray);
  }

  .source-name {
    font-size: 13px;
    color: var(--text-gray);
  }

  .clock {
    padding: 3px 10px;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.45);
    font-size: 14px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: #fff;
  }

  .center {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    display: flex;
    align-items: center;
    gap: 64px;
    color: #fff;
  }

  .seek-btn {
    position: relative;
    display: grid;
    place-items: center;
    color: #fff;
  }

  .seek-btn span {
    position: absolute;
    top: 58%;
    left: 50%;
    transform: translate(-50%, -50%);
    font-size: 15px;
    font-weight: 700;
  }

  .play-btn {
    display: grid;
    place-items: center;
    width: 110px;
    height: 110px;
    color: #fff;
  }

  .bottom {
    padding: 40px 16px 10px;
    background: linear-gradient(to top, rgba(0, 0, 0, 0.8), transparent);
  }

  .timeline {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .time {
    min-width: 48px;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    color: #fff;
    text-align: center;
  }

  .seek {
    position: relative;
    flex: 1;
    height: 20px;
  }

  .rail-bg,
  .rail-buffer,
  .rail-skip,
  .rail-progress {
    position: absolute;
    left: 0;
    top: 8.5px;
    height: 3px;
    border-radius: 2px;
  }

  .rail-bg {
    right: 0;
    background: rgba(255, 255, 255, 0.2);
  }

  .rail-buffer {
    background: rgba(181, 181, 181, 0.4);
  }

  .rail-skip {
    background: rgba(255, 214, 79, 0.85);
    z-index: 1;
  }

  .rail-progress {
    background: var(--primary);
    z-index: 2;
  }

  .seek input {
    position: absolute;
    inset: 0;
    z-index: 3;
    width: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .seek:hover .rail-progress::after {
    content: "";
    position: absolute;
    right: -6px;
    top: -5px;
    width: 13px;
    height: 13px;
    border-radius: 50%;
    background: var(--primary);
  }

  .buttons {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 6px;
  }

  .ctl {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 38px;
    padding: 0 10px;
    border-radius: 6px;
    color: #fff;
    font-weight: 700;
    font-size: 13px;
  }

  .ctl:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.12);
  }

  .spacer {
    flex: 1;
  }

  .sources {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    padding: 12px 4px 0;
  }

  .col {
    max-height: 60vh;
    overflow-y: auto;
  }

  .col h3 {
    font-size: 18px;
    font-weight: 700;
    padding: 6px 16px 10px;
  }

  .grow {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
