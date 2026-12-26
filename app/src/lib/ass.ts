/**
 * Lightweight, high-DPI, cross-platform ASS/SSA subtitle parser & styled cue evaluator.
 * Works identically on Windows (WebView2), macOS (WebKit), and Linux (WebKitGTK)
 * without requiring native libass binaries.
 */

export interface AssStyle {
  name: string;
  fontName: string;
  fontSize: number;
  primaryColor: string;
  outlineColor: string;
  backColor: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeOut: boolean;
  outline: number;
  shadow: number;
  /** Numpad alignment 1..9 (2 = bottom-center, 8 = top-center, 5 = middle-center). */
  alignment: number;
  marginL: number;
  marginR: number;
  marginV: number;
}

export interface AssFragment {
  text: string;
  color?: string;
  fontName?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikeOut?: boolean;
}

export interface AssEvent {
  id: number;
  start: number;
  end: number;
  style: AssStyle;
  alignment: number;
  pos?: { x: number; y: number };
  marginL: number;
  marginR: number;
  marginV: number;
  fragments: AssFragment[];
}

export interface AssDocument {
  playResX: number;
  playResY: number;
  events: AssEvent[];
}

const DEFAULT_STYLE: AssStyle = {
  name: "Default",
  fontName: "sans-serif",
  fontSize: 22,
  primaryColor: "#ffffff",
  outlineColor: "#000000",
  backColor: "rgba(0,0,0,0.6)",
  bold: false,
  italic: false,
  underline: false,
  strikeOut: false,
  outline: 2,
  shadow: 1,
  alignment: 2,
  marginL: 10,
  marginR: 10,
  marginV: 16,
};

export function isAssUrl(url: string): boolean {
  return /\.(ass|ssa)(\?|$)/i.test(url);
}

export function isAssContent(text: string): boolean {
  const head = text.slice(0, 2000);
  return /\[Script Info\]/i.test(head) || /\[V4\+? Styles\]/i.test(head) || /^Dialogue:/m.test(text);
}

/** Converts ASS `&HAABBGGRR` or `&HBBGGRR` hex color to CSS `rgba(...)`. */
function assColorToCss(raw?: string, fallback = "#ffffff"): string {
  if (!raw) return fallback;
  const cleaned = raw.trim().replace(/^&H/i, "").replace(/&$/, "");
  if (!/^[0-9a-fA-F]{6,8}$/.test(cleaned)) return fallback;
  const padded = cleaned.padStart(8, "0");
  // ASS alpha is inverted: 00 = opaque, FF = fully transparent.
  const aByte = parseInt(padded.slice(0, 2), 16);
  const b = parseInt(padded.slice(2, 4), 16);
  const g = parseInt(padded.slice(4, 6), 16);
  const r = parseInt(padded.slice(6, 8), 16);
  const alpha = cleaned.length <= 6 ? 1 : Math.max(0, Math.min(1, 1 - aByte / 255));
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
}

function parseAssTime(raw: string): number {
  const parts = raw.trim().split(":");
  if (parts.length !== 3) return NaN;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  const s = Number(parts[2]);
  if (!isFinite(h) || !isFinite(m) || !isFinite(s)) return NaN;
  return h * 3600 + m * 60 + s;
}

/** SSA (v4) uses 1/2/3 bottom, 5/6/7 top, 9/10/11 mid; convert to v4+ numpad 1..9. */
function normalizeAlignment(val: number, isV4Legacy: boolean): number {
  if (!isV4Legacy) return val >= 1 && val <= 9 ? val : 2;
  const map: Record<number, number> = { 1: 1, 2: 2, 3: 3, 5: 7, 6: 8, 7: 9, 9: 4, 10: 5, 11: 6 };
  return map[val] ?? 2;
}

export function parseAss(raw: string): AssDocument {
  const text = raw.replace(/^\uFEFF/, "");
  let playResX = 384;
  let playResY = 288;
  const styles = new Map<string, AssStyle>([["default", DEFAULT_STYLE]]);
  const events: AssEvent[] = [];

  let section = "";
  let styleFields: string[] = [];
  let eventFields: string[] = [];
  let isV4Legacy = false;
  let nextId = 1;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim().toLowerCase();
      isV4Legacy = section === "v4 styles";
      continue;
    }

    if (section === "script info") {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = Number(line.slice(idx + 1).trim());
      if (key === "playresx" && val > 0) playResX = val;
      else if (key === "playresy" && val > 0) playResY = val;
    } else if (section === "v4+ styles" || section === "v4 styles") {
      if (line.startsWith("Format:")) {
        styleFields = line
          .slice(7)
          .split(",")
          .map((s) => s.trim().toLowerCase());
      } else if (line.startsWith("Style:")) {
        const vals = line.slice(6).split(",").map((s) => s.trim());
        const get = (k: string) => {
          const i = styleFields.indexOf(k);
          return i >= 0 ? vals[i] : undefined;
        };
        const name = get("name") || "Default";
        const style: AssStyle = {
          name,
          fontName: get("fontname") || DEFAULT_STYLE.fontName,
          fontSize: Number(get("fontsize")) || DEFAULT_STYLE.fontSize,
          primaryColor: assColorToCss(get("primarycolour"), DEFAULT_STYLE.primaryColor),
          outlineColor: assColorToCss(get("outlinecolour"), DEFAULT_STYLE.outlineColor),
          backColor: assColorToCss(get("backcolour"), DEFAULT_STYLE.backColor),
          bold: Number(get("bold") ?? 0) !== 0,
          italic: Number(get("italic") ?? 0) !== 0,
          underline: Number(get("underline") ?? 0) !== 0,
          strikeOut: Number(get("strikeout") ?? 0) !== 0,
          outline: Number(get("outline") ?? DEFAULT_STYLE.outline),
          shadow: Number(get("shadow") ?? DEFAULT_STYLE.shadow),
          alignment: normalizeAlignment(Number(get("alignment") ?? 2), isV4Legacy),
          marginL: Number(get("marginl") ?? DEFAULT_STYLE.marginL),
          marginR: Number(get("marginr") ?? DEFAULT_STYLE.marginR),
          marginV: Number(get("marginv") ?? DEFAULT_STYLE.marginV),
        };
        styles.set(name.toLowerCase(), style);
      }
    } else if (section === "events") {
      if (line.startsWith("Format:")) {
        eventFields = line
          .slice(7)
          .split(",")
          .map((s) => s.trim().toLowerCase());
      } else if (line.startsWith("Dialogue:")) {
        const rest = line.slice(9);
        const textIdx = eventFields.length ? eventFields.indexOf("text") : 9;
        const limit = textIdx >= 0 ? textIdx : 9;
        const parts: string[] = [];
        let cursor = 0;
        for (let i = 0; i < limit; i++) {
          const comma = rest.indexOf(",", cursor);
          if (comma < 0) break;
          parts.push(rest.slice(cursor, comma).trim());
          cursor = comma + 1;
        }
        parts.push(rest.slice(cursor));

        const get = (k: string, fallbackIdx: number) => {
          const i = eventFields.length ? eventFields.indexOf(k) : fallbackIdx;
          return i >= 0 ? parts[i] : undefined;
        };

        const start = parseAssTime(get("start", 1) ?? "");
        const end = parseAssTime(get("end", 2) ?? "");
        if (!isFinite(start) || !isFinite(end) || end <= start) continue;

        const styleName = (get("style", 3) ?? "Default").replace(/^\*/, "").toLowerCase();
        const style = styles.get(styleName) ?? styles.get("default") ?? DEFAULT_STYLE;
        const rawText = get("text", 9) ?? "";
        if (!rawText.trim()) continue;

        const parsed = parseInlineTags(rawText, style);
        if (!parsed.fragments.some((f) => f.text.trim())) continue;

        const mL = Number(get("marginl", 5) ?? 0);
        const mR = Number(get("marginr", 6) ?? 0);
        const mV = Number(get("marginv", 7) ?? 0);

        events.push({
          id: nextId++,
          start,
          end,
          style,
          alignment: parsed.alignment ?? style.alignment,
          pos: parsed.pos,
          marginL: mL > 0 ? mL : style.marginL,
          marginR: mR > 0 ? mR : style.marginR,
          marginV: mV > 0 ? mV : style.marginV,
          fragments: parsed.fragments,
        });
      }
    }
  }

  events.sort((a, b) => a.start - b.start);
  return { playResX, playResY, events };
}

function parseInlineTags(
  raw: string,
  base: AssStyle,
): { alignment?: number; pos?: { x: number; y: number }; fragments: AssFragment[] } {
  const fragments: AssFragment[] = [];
  let alignment: number | undefined;
  let pos: { x: number; y: number } | undefined;

  let cur: Omit<AssFragment, "text"> = {};
  let drawingMode = false;

  const tokenRe = /\{([^}]*)\}|([^{]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match[1] !== undefined) {
      const tags = match[1];
      // Drawing commands (\p1, \p2, ...) are vector shapes; skip their raw coordinate text.
      const pMatch = tags.match(/\\p(\d+)/);
      if (pMatch) drawingMode = Number(pMatch[1]) > 0;

      const anMatch = tags.match(/\\an([1-9])/);
      if (anMatch) alignment = Number(anMatch[1]);

      const posMatch = tags.match(/\\pos\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/);
      if (posMatch) pos = { x: Number(posMatch[1]), y: Number(posMatch[2]) };

      if (/\\r(?:[^a-zA-Z]|$)/.test(tags)) cur = {};

      const bMatch = tags.match(/\\b(\d+)/);
      if (bMatch) cur = { ...cur, bold: Number(bMatch[1]) !== 0 };

      const iMatch = tags.match(/\\i(\d+)/);
      if (iMatch) cur = { ...cur, italic: Number(iMatch[1]) !== 0 };

      const uMatch = tags.match(/\\u(\d+)/);
      if (uMatch) cur = { ...cur, underline: Number(uMatch[1]) !== 0 };

      const sMatch = tags.match(/\\s(\d+)/);
      if (sMatch) cur = { ...cur, strikeOut: Number(sMatch[1]) !== 0 };

      const fsMatch = tags.match(/\\fs([\d.]+)/);
      if (fsMatch) cur = { ...cur, fontSize: Number(fsMatch[1]) };

      const fnMatch = tags.match(/\\fn([^\\}]+)/);
      if (fnMatch) cur = { ...cur, fontName: fnMatch[1].trim() || base.fontName };

      const cMatch = tags.match(/\\(?:1c|c)(&H[0-9a-fA-F]+&?)/);
      if (cMatch) cur = { ...cur, color: assColorToCss(cMatch[1], base.primaryColor) };
    } else if (match[2] !== undefined && !drawingMode) {
      const text = match[2].replace(/\\N/g, "\n").replace(/\\n/g, "\n").replace(/\\h/g, "\u00A0");
      if (text) fragments.push({ ...cur, text });
    }
  }

  return { alignment, pos, fragments };
}

/**
 * Returns active ASS events at `time` (seconds) adjusted by `delay` (seconds).
 * Follows CloudStream #3160 convention: positive delay = subtitles were too late,
 * so lookup time is `time + delay` (displays cues earlier).
 */
export function activeAssEvents(doc: AssDocument | null, time: number, delay: number): AssEvent[] {
  if (!doc) return [];
  const t = time + delay;
  const active: AssEvent[] = [];
  for (const ev of doc.events) {
    if (ev.start > t) break;
    if (ev.end >= t) active.push(ev);
  }
  return active;
}
