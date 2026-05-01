/**
 * EOF (Editor on Fox) view — horizontal scrolling tablature highway.
 *
 * Notes are colored circles/lozenges that approach the playhead from the
 * right. The fixed playhead sits ~25% from the left of the canvas; the
 * sheet scrolls past it. Per-frame the canvas is fully redrawn with
 * off-screen culling, so the cost scales with on-screen note count, not
 * total chart length.
 *
 * Highlighting follows a four-state machine keyed off the note's distance
 * to the playhead: `upcoming → flash → sustaining → passed`.
 */
import { useEffect, useRef } from "react";
import {
  FRET_FONT,
  HIGHWAY_FONT,
  STRING_COLORS,
} from "../constants";
import type {
  ChordTemplate,
  HighwayLayer,
  ParsedBeat,
  ParsedNote,
  Vocal,
} from "../types";
import { clampScale, noteForString, stringCountForTuning } from "../utils";

// ----------------------------------------------------------------------
// Highlighting state machine. Sharp boundaries between most states; the
// "sustaining" branch alone fades alpha smoothly across the held duration
// so a long note dims to passed by the time the sustain ends.
//   upcoming   → 0.7α, colored
//   flash      → 1.0α, white shape (the strike moment)
//   sustaining → fades 1.0α → 0.2α across sustain, white shape held
//   passed     → 0.18α, colored
type NoteState = "upcoming" | "flash" | "sustaining" | "passed";

interface Highlight {
  state: NoteState;
  alpha: number;
}

const FLASH_HALF_WIDTH = 10; // ±10px around the playhead = "strike" window
const SUSTAIN_END_ALPHA = 0.2; // alpha at the end of the sustain fade
const BEND_PX_PER_STEP = 9; // vertical rise per "step" (whole-tone) of bend

// xStart = where the note's head currently sits on screen,
// xEnd   = where the sustain ends on screen (== xStart for things w/o sustain).
function highlightForX(xStart: number, xEnd: number, playheadX: number): Highlight {
  const dx = xStart - playheadX;
  if (dx > FLASH_HALF_WIDTH) return { state: "upcoming", alpha: 0.7 };
  if (dx >= -FLASH_HALF_WIDTH) return { state: "flash", alpha: 1 };
  // Past the strike. If a sustain still extends past the playhead, we're
  // holding the note — keep the flash visual but fade alpha across it.
  const sustainPx = xEnd - xStart;
  if (sustainPx > 2 * FLASH_HALF_WIDTH && xEnd - playheadX > FLASH_HALF_WIDTH) {
    const progress = Math.max(0, Math.min(1, -dx / sustainPx));
    return {
      state: "sustaining",
      alpha: 1 - progress * (1 - SUSTAIN_END_ALPHA),
    };
  }
  return { state: "passed", alpha: 0.18 };
}

// ----------------------------------------------------------------------
// Note glyph: shape + sustain bar / bend curve / slide arrow / techniques /
// fret numeral. The caller wraps each call in ctx.save/restore so the
// per-note alpha doesn't leak. NoteState controls the shape's white flash.
function drawNote(
  ctx: CanvasRenderingContext2D,
  n: ParsedNote,
  x: number,
  xEnd: number,
  y: number,
  isChord: boolean,
  chordLabel: string | null,
  fretOverride: { string: number; fret: number } | null,
  state: NoteState,
  pxPerSec: number,
) {
  // Both the strike moment and the held sustain render the shape white;
  // the alpha fade applied by the caller takes care of the dimming.
  const isFlash = state === "flash" || state === "sustaining";
  const renderString = fretOverride ? fretOverride.string : n.string;
  const renderFret = fretOverride ? fretOverride.fret : n.fret;
  if (renderString < 0 || renderString > 5) return;
  const color = STRING_COLORS[renderString];
  const f = n.flags;
  const sustainW = n.sustain > 0 ? Math.max(0, xEnd - x) : 0;
  const muted = f.fretHandMute || f.mute;
  const slideTarget =
    f.slide && n.slideTo != null
      ? n.slideTo
      : f.slideUnpitch && n.slideUnpitchTo != null
      ? n.slideUnpitchTo
      : null;
  const hasBendCurve = !!(f.bend && n.bendPoints && n.bendPoints.length > 0);

  // ----- bend curve (replaces the sustain bar when bendPoints present) -----
  // The curve traces the actual pitch trajectory: each bendPoint's `step`
  // (whole-tones bent up) becomes vertical pixels above the string line.
  if (hasBendCurve && sustainW > 1) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.globalAlpha *= 0.95;
    ctx.beginPath();
    ctx.moveTo(x, y);
    let lastStep = 0;
    for (const bp of n.bendPoints!) {
      const dxBp = (bp.time - n.time) * pxPerSec;
      const cx = Math.min(x + dxBp, x + sustainW);
      const cy = y - bp.step * BEND_PX_PER_STEP;
      ctx.lineTo(cx, cy);
      lastStep = bp.step;
    }
    // Hold the final bend value to the end of the sustain if the last
    // bendPoint stops short of xEnd (common for "bend and hold").
    const lastBp = n.bendPoints![n.bendPoints!.length - 1];
    const lastDxBp = (lastBp.time - n.time) * pxPerSec;
    if (lastDxBp < sustainW - 1) {
      ctx.lineTo(x + sustainW, y - lastStep * BEND_PX_PER_STEP);
    }
    ctx.stroke();
    // Tiny arrowhead at the peak of the bend so the rise is unambiguous.
    const peakStep = Math.max(...n.bendPoints!.map((p) => p.step));
    if (peakStep > 0) {
      const peakBp = n.bendPoints!.find((p) => p.step === peakStep)!;
      const peakX = Math.min(x + (peakBp.time - n.time) * pxPerSec, x + sustainW);
      const peakY = y - peakStep * BEND_PX_PER_STEP;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(peakX, peakY - 4);
      ctx.lineTo(peakX - 3, peakY + 1);
      ctx.lineTo(peakX + 3, peakY + 1);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // ----- sustain styling (priority: tremolo > vibrato > palmMute > solid) -----
  if (!hasBendCurve && sustainW > 1) {
    if (f.tremolo) {
      ctx.save();
      ctx.globalAlpha *= 0.75;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      const segs = Math.max(2, Math.floor(sustainW / 8));
      const dx = sustainW / segs;
      ctx.beginPath();
      ctx.moveTo(x, y);
      for (let i = 0; i < segs; i++) {
        ctx.lineTo(x + (i + 1) * dx, y + (i % 2 === 0 ? -4 : 4));
      }
      ctx.stroke();
      ctx.restore();
    } else if (f.vibrato) {
      ctx.save();
      ctx.globalAlpha *= 0.8;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      const samples = Math.max(8, Math.floor(sustainW / 4));
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const tx = x + (i / samples) * sustainW;
        const ty = y + Math.sin((i / samples) * Math.PI * 6) * 3.5;
        if (i === 0) ctx.moveTo(tx, ty);
        else ctx.lineTo(tx, ty);
      }
      ctx.stroke();
      ctx.restore();
    } else if (f.palmMute) {
      ctx.save();
      ctx.globalAlpha *= 0.7;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(x, y - 3, sustainW, 6);
      ctx.restore();
    } else if (slideTarget == null) {
      // Solid bar — but suppress if a slide arrow will be drawn (so they
      // don't stack on top of each other).
      ctx.save();
      ctx.globalAlpha *= muted ? 0.2 : 0.4;
      ctx.fillStyle = color;
      ctx.fillRect(x, y - 5, sustainW, 10);
      ctx.restore();
    }
  }

  // ----- slide arrow (replaces the solid sustain bar when active) -----
  if (slideTarget != null) {
    const endX = sustainW > 8 ? x + sustainW : x + 32;
    ctx.save();
    ctx.globalAlpha *= 0.95;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2;
    if (f.slideUnpitch) ctx.setLineDash([3, 2]);
    ctx.beginPath();
    ctx.moveTo(x + 12, y);
    ctx.lineTo(endX - 6, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(endX, y);
    ctx.lineTo(endX - 7, y - 4);
    ctx.lineTo(endX - 7, y + 4);
    ctx.closePath();
    ctx.fill();
    ctx.font = `bold 10px ${HIGHWAY_FONT}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(`${slideTarget}`, endX + 4, y + 4);
    ctx.restore();
  }

  // ----- note shape — flashes solid white at the playhead -----
  // Larger radii give the bigger fret numerals plenty of breathing room
  // and make the colored ring more visible at speed.
  const isHarmonic = f.harmonic || f.pinchHarmonic;
  const r = isChord ? 15 : 13;
  if (isHarmonic) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = isFlash ? "#fff" : f.pinchHarmonic ? "#fff" : color;
    ctx.fillRect(-r, -r, r * 2, r * 2);
    ctx.strokeStyle = isFlash ? "#fff" : color;
    ctx.lineWidth = f.pinchHarmonic ? 2 : 1.5;
    ctx.strokeRect(-r, -r, r * 2, r * 2);
    ctx.restore();
  } else {
    ctx.fillStyle = isFlash ? "#fff" : muted ? "#222" : color;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    if (f.accent) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2.5;
      ctx.stroke();
    } else if (isChord) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    } else if (muted && !isFlash) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  // ----- fret numeral. Three layered tricks for crisp readable digits:
  //   1. Tabular monospace font — uniform widths
  //   2. 17px / 800 weight — chunky enough to survive motion blur
  //   3. Thick opaque black halo + soft drop shadow — two contrast layers
  // On flash/sustain (white shape) we flip to black fill, no halo.
  const fretText = muted ? "X" : String(renderFret);
  ctx.font = `800 17px ${FRET_FONT}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  if (isFlash) {
    ctx.fillStyle = "#000";
    ctx.fillText(fretText, x, y + 1);
  } else {
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 1;
    ctx.strokeStyle = "rgba(0, 0, 0, 0.95)";
    ctx.lineWidth = 3;
    ctx.strokeText(fretText, x, y + 1);
    ctx.fillStyle = "#fff";
    ctx.fillText(fretText, x, y + 1);
    ctx.restore();
  }

  // ----- top label (technique > chord name) -----
  let topLabel: { text: string; color: string } | null = null;
  if (f.hammerOn) topLabel = { text: "h", color: "#7df" };
  else if (f.pullOff) topLabel = { text: "p", color: "#7df" };
  else if (f.tap) topLabel = { text: "T", color: "#fea" };
  else if (f.slap) topLabel = { text: "S", color: "#fea" };
  else if (f.pluck) topLabel = { text: "P", color: "#fea" };
  else if (chordLabel) topLabel = { text: chordLabel, color: "#fff" };
  if (topLabel) {
    ctx.save();
    ctx.globalAlpha *= 0.95;
    ctx.font = `600 11px ${HIGHWAY_FONT}`;
    ctx.fillStyle = topLabel.color;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(topLabel.text, x, y - 16);
    ctx.restore();
  }

  // ----- bend amount label — anchored to the curve's peak -----
  if (f.bend && n.bend > 0) {
    const v = n.bend;
    const bendStr =
      v === 0.5 ? "b½" : v === 1 ? "b1" : v === 1.5 ? "b1½" : v === 2 ? "b2" : `b${v.toFixed(1)}`;
    let labelX = x + 14;
    let labelY = y - 8;
    if (hasBendCurve) {
      const peakStep = Math.max(...n.bendPoints!.map((p) => p.step));
      const peakBp = n.bendPoints!.find((p) => p.step === peakStep);
      if (peakBp) {
        const peakX = Math.min(x + (peakBp.time - n.time) * pxPerSec, x + sustainW);
        labelX = peakX + 6;
        labelY = y - peakStep * BEND_PX_PER_STEP - 3;
      }
    }
    ctx.font = `700 10px ${HIGHWAY_FONT}`;
    ctx.fillStyle = "#fc8";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(bendStr, labelX, labelY);
  }
}

function drawChordDiagram(
  ctx: CanvasRenderingContext2D,
  ox: number,
  oy: number,
  w: number,
  h: number,
  tpl: ChordTemplate,
  stringCount: number,
) {
  const frets = tpl.frets ?? [];
  const fingers = tpl.fingers ?? [];
  const N = Math.min(stringCount, 6);
  const fretted: number[] = [];
  for (let s = 0; s < N; s++) if (frets[s] > 0) fretted.push(frets[s]);
  const minFret = fretted.length ? Math.min(...fretted) : 1;
  const startFret = minFret > 4 ? minFret : 1;
  const fretsToShow = 4;
  const labelHeight = 12;
  const headerHeight = 10;
  const bodyTop = labelHeight + headerHeight;
  const bodyHeight = h - bodyTop - 2;
  const gap = w / (N - 1);
  const fretSpacing = bodyHeight / fretsToShow;

  ctx.save();
  ctx.translate(ox, oy);

  if (tpl.name) {
    ctx.font = `600 11px ${HIGHWAY_FONT}`;
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(tpl.name, w / 2, 9);
  }

  // X / O markers above the nut
  for (let s = 0; s < N; s++) {
    const f = frets[s];
    if (f === undefined || f === -1) {
      ctx.font = `9px ${HIGHWAY_FONT}`;
      ctx.fillStyle = "#888";
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.fillText("×", s * gap, bodyTop - 1);
    } else if (f === 0) {
      ctx.strokeStyle = "#aaa";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(s * gap, bodyTop - 4, 2.5, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Frets (horizontal). Top is the nut — heavier when at fret 1.
  for (let i = 0; i <= fretsToShow; i++) {
    const yLine = bodyTop + i * fretSpacing;
    const isNut = i === 0 && startFret === 1;
    ctx.strokeStyle = "#888";
    ctx.lineWidth = isNut ? 2 : 0.6;
    ctx.beginPath();
    ctx.moveTo(0, yLine);
    ctx.lineTo((N - 1) * gap, yLine);
    ctx.stroke();
  }

  // Strings (vertical)
  ctx.strokeStyle = "#888";
  ctx.lineWidth = 0.6;
  for (let s = 0; s < N; s++) {
    ctx.beginPath();
    ctx.moveTo(s * gap, bodyTop);
    ctx.lineTo(s * gap, bodyTop + fretsToShow * fretSpacing);
    ctx.stroke();
  }

  if (startFret > 1) {
    ctx.font = `8px ${HIGHWAY_FONT}`;
    ctx.fillStyle = "#aaa";
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(`${startFret}fr`, -4, bodyTop + fretSpacing / 2 + 3);
  }

  // Fingered dots
  for (let s = 0; s < N; s++) {
    const f = frets[s];
    if (f == null || f <= 0) continue;
    const fretIdx = f - startFret;
    if (fretIdx < 0 || fretIdx >= fretsToShow) continue;
    const cx = s * gap;
    const cy = bodyTop + fretIdx * fretSpacing + fretSpacing / 2;
    const finger = fingers[s];
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
    ctx.fill();
    if (finger >= 1 && finger <= 4) {
      ctx.font = `700 7px ${HIGHWAY_FONT}`;
      ctx.fillStyle = "#000";
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(`${finger}`, cx, cy + 3);
    }
  }

  ctx.restore();
}

/**
 * Canvas-based note highway. Draws the entire visible window each frame to
 * a hardware-accelerated 2D canvas. Notes outside the time window are
 * skipped (off-screen culling).
 *
 * Multi-layer support: each `HighwayLayer` (e.g. lead guitar, bass) gets
 * its own vertical band stacked top-to-bottom. The chord-diagram band and
 * legend are shared. Beat lines span all bands. Each layer carries its
 * own tuning/string-count, so a 6-string guitar and 4-string bass can sit
 * comfortably in the same highway.
 *
 * Lyrics: when the song has a vocals arrangement, syllables scroll along
 * a band above the chord diagrams with karaoke-style highlighting (dim
 * grey upcoming, white active, medium grey passed) — exactly mirroring
 * Rocksmith's vocal display.
 */
export function CanvasNoteHighway({
  layers,
  vocals,
  beats,
  lookAhead,
  width,
  height: heightProp,
  viewScale,
  stringFlip,
  audioRef,
  onSeek,
}: {
  layers: HighwayLayer[];
  vocals: Vocal[];
  beats: ParsedBeat[];
  lookAhead: number;
  width: number;
  height: number;
  viewScale: number;
  stringFlip: boolean;
  audioRef: React.MutableRefObject<HTMLAudioElement | null>;
  onSeek: (t: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Per-view zoom calibration. The user-facing dropdown is shared across
  // both views and uses 0.25× / 0.5× / 1× / 1.5× / 2× as common options.
  // Each view then multiplies by its own "1×-feels-right" anchor so the
  // same dropdown setting renders both views at a comfortable density.
  // EOF wants a wide lookahead window (lots of music visible at once),
  // so its anchor is well below 1.0. At 1× this gives ≈ 16 s of music
  // visible across the canvas — comfortable density without notes
  // bunching up.
  const EOF_ZOOM_ANCHOR = 0.25;
  const scale = clampScale(viewScale) * EOF_ZOOM_ANCHOR;
  // For a single layer we keep the historical 400px height (with a gutter
  // when the container is taller) so single-arrangement playback feels the
  // same as before. Multi-layer claims the full available container height.
  const N = Math.max(1, layers.length);
  const hasLyrics = vocals.length > 0;
  const baseH = hasLyrics ? 432 : 400;
  const height = N === 1 ? Math.min(heightProp, baseH) : Math.max(360, heightProp);
  const playheadX = Math.max(80, Math.min(Math.floor(width / 4), width - 120));
  const xRangeEnd = width - 30;
  // Lyrics band sits above the chord-diagram band (when present). Together
  // they form the top reserve before the string layers begin.
  const LYRICS_RESERVE = hasLyrics ? 30 : 0;
  const CHORD_RESERVE = 80;
  const TOP_RESERVE = LYRICS_RESERVE + CHORD_RESERVE;
  const BOTTOM_RESERVE = 26;  // legend
  const LAYER_GAP = N > 1 ? 18 : 0;
  // Bigger scale = smaller effective lookahead = more pixels per second of
  // music = notes spread further apart visually (zoomed in).
  const effectiveLookAhead = lookAhead / scale;
  const pxPerSec = (xRangeEnd - playheadX) / effectiveLookAhead;
  // How much *time* fits in the passed-notes strip, used for the time-window
  // cull (notes earlier than t-leftWindow can never be on-screen).
  const leftWindow = playheadX / pxPerSec;

  // Per-layer geometry. Splits the available vertical space evenly between
  // bands; each band gets its own string-count-aware spacing.
  const usable = Math.max(120, height - TOP_RESERVE - BOTTOM_RESERVE - (N - 1) * LAYER_GAP);
  const bandHeight = usable / N;
  const layout = layers.map((layer, idx) => {
    const stringCount = stringCountForTuning(layer.tuning);
    const bandTop = TOP_RESERVE + idx * (bandHeight + LAYER_GAP);
    const stringGap = bandHeight / (stringCount + 1);
    const stringAreaTop = bandTop + stringGap;
    const stringAreaBottom = bandTop + stringCount * stringGap;
    const yForString = (s: number) => {
      // Default (stringFlip=false): low E (s=0) at the bottom of this band.
      // Flipped: low E at the top.
      const i = stringFlip ? s : stringCount - 1 - s;
      return bandTop + (i + 1) * stringGap;
    };
    return {
      layer, stringCount, bandTop, stringGap,
      stringAreaTop, stringAreaBottom, yForString,
    };
  });
  // Beat lines and the playhead span every band, so we anchor them to the
  // first band's top and last band's bottom (with a little padding).
  const overallTop = layout.length ? layout[0].stringAreaTop - 4 : TOP_RESERVE;
  const overallBottom = layout.length
    ? layout[layout.length - 1].stringAreaBottom + 4
    : height - BOTTOM_RESERVE;

  // Stable ref for click-to-seek — avoids re-binding the click handler on
  // each width change.
  const pxPerSecRef = useRef(pxPerSec);
  pxPerSecRef.current = pxPerSec;
  const playheadXRef = useRef(playheadX);
  playheadXRef.current = playheadX;

  // Drawing loop: full setup + rAF, restarted whenever data or layout
  // changes. Setup is cheap (canvas resize + transform).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    let raf = 0;
    const draw = () => {
      const t = audioRef.current?.currentTime ?? 0;

      ctx.fillStyle = "#111";
      ctx.fillRect(0, 0, width, height);

      const tMin = t - leftWindow - 0.5;
      const tMax = t + effectiveLookAhead + 0.5;
      const xForTime = (time: number) =>
        Math.round(playheadX + (time - t) * pxPerSec);

      // ----- Lyrics band (karaoke-style highlight) ------------------------
      // Each syllable is anchored at its start time; the active syllable
      // (one whose [time, time+length) brackets the playhead) renders white,
      // upcoming dim grey, passed medium grey. A trailing "+" on a syllable
      // is a Rocksmith join marker — not part of the lyric — so we strip it.
      if (hasLyrics) {
        const lyricBaselineY = LYRICS_RESERVE - 8;
        ctx.font = `600 14px ${HIGHWAY_FONT}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        for (let i = 0; i < vocals.length; i++) {
          const v = vocals[i];
          if (v.time > tMax) break;
          if (v.time + v.length < tMin) continue;
          const text = v.lyric.endsWith("+") ? v.lyric.slice(0, -1) : v.lyric;
          if (!text) continue;
          const x = xForTime(v.time);
          // Karaoke state machine
          const isActive = t >= v.time && t < v.time + Math.max(v.length, 0.05);
          const isPassed = t >= v.time + v.length;
          if (isActive) {
            ctx.save();
            // Active syllable: white with a subtle glow that pops against
            // the dark background.
            ctx.shadowColor = "rgba(255, 255, 255, 0.45)";
            ctx.shadowBlur = 6;
            ctx.fillStyle = "#fff";
            ctx.fillText(text, x, lyricBaselineY);
            ctx.restore();
          } else {
            ctx.fillStyle = isPassed ? "#7a7a82" : "#4a4a52";
            ctx.fillText(text, x, lyricBaselineY);
          }
        }
        // Thin separator under the lyrics band so it reads as its own row
        ctx.strokeStyle = "#1f1f24";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, LYRICS_RESERVE - 1);
        ctx.lineTo(width, LYRICS_RESERVE - 1);
        ctx.stroke();
      }

      // ----- Chord diagram band (primary layer only, greedy non-overlap) ---
      if (layout.length > 0) {
        const primary = layout[0];
        const diagramWidth = 50;
        const diagramHeight = 56;
        const diagramTopY = LYRICS_RESERVE + 6;
        let lastRight = -Infinity;
        const pNotes = primary.layer.notes;
        const pChords = primary.layer.chords;
        for (let i = 0; i < pNotes.length; i++) {
          const n = pNotes[i];
          if (n.time > tMax) break;
          if (n.time < tMin || n.chordId < 0) continue;
          const tpl = pChords[n.chordId];
          if (!tpl) continue;
          const cx = xForTime(n.time);
          const left = cx - diagramWidth / 2;
          if (left < lastRight + 6) continue;
          ctx.save();
          ctx.globalAlpha = highlightForX(cx, cx, playheadX).alpha;
          drawChordDiagram(ctx, left, diagramTopY, diagramWidth, diagramHeight, tpl, primary.stringCount);
          ctx.restore();
          lastRight = left + diagramWidth;
        }
      }

      // ----- Beat lines + measure numbers (span all layers) ---------------
      for (let i = 0; i < beats.length; i++) {
        const b = beats[i];
        if (b.time > tMax) break;
        if (b.time < tMin) continue;
        const x = xForTime(b.time);
        const isDownbeat = b.measure >= 0 && b.beat === 0;
        ctx.save();
        ctx.globalAlpha = highlightForX(x, x, playheadX).alpha;
        ctx.strokeStyle = isDownbeat ? "#555" : "#262626";
        ctx.lineWidth = isDownbeat ? 1.4 : 1;
        if (!isDownbeat) ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(x, overallTop);
        ctx.lineTo(x, overallBottom);
        ctx.stroke();
        ctx.setLineDash([]);
        if (isDownbeat) {
          ctx.font = `9px ${HIGHWAY_FONT}`;
          ctx.fillStyle = "#777";
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
          ctx.fillText(`${b.measure + 1}`, x + 3, overallTop - 4);
        }
        ctx.restore();
      }

      // ----- Per-layer rendering: notes + string lines + labels -----------
      for (let li = 0; li < layout.length; li++) {
        const L = layout[li];
        const lNotes = L.layer.notes;
        const lChords = L.layer.chords;
        const lTuning = L.layer.tuning;

        for (let i = 0; i < lNotes.length; i++) {
          const n = lNotes[i];
          if (n.time > tMax) break;
          if (n.time + n.sustain < tMin) continue;
          const x = xForTime(n.time);
          const xEnd = xForTime(n.time + n.sustain);
          const tpl = n.chordId >= 0 ? lChords[n.chordId] : undefined;
          const hl = highlightForX(x, xEnd, playheadX);

          ctx.save();
          ctx.globalAlpha = hl.alpha;

          if (!tpl) {
            drawNote(ctx, n, x, xEnd, L.yForString(n.string), false, null, null, hl.state, pxPerSec);
          } else {
            const stringsInChord: number[] = [];
            for (let s = 0; s < 6; s++) if (tpl.frets[s] >= 0) stringsInChord.push(s);
            if (stringsInChord.length === 0) {
              drawNote(
                ctx, n, x, xEnd, L.yForString(n.string),
                true, tpl.name || null, null, hl.state, pxPerSec,
              );
            } else {
              const topString = Math.max(...stringsInChord);
              for (const s of stringsInChord) {
                const label = s === topString ? tpl.name || "" : null;
                drawNote(
                  ctx, n, x, xEnd, L.yForString(s),
                  true, label, { string: s, fret: tpl.frets[s] }, hl.state, pxPerSec,
                );
              }
            }
          }
          ctx.restore();
        }

        // String lines (always full brightness)
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        for (let i = 0; i < L.stringCount; i++) {
          const sy = L.yForString(i);
          ctx.strokeStyle = STRING_COLORS[i] + "4d";
          ctx.beginPath();
          ctx.moveTo(0, sy);
          ctx.lineTo(width, sy);
          ctx.stroke();
        }

        // String labels
        ctx.font = `bold 12px ${HIGHWAY_FONT}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        for (let i = 0; i < L.stringCount; i++) {
          ctx.fillStyle = STRING_COLORS[i];
          ctx.fillText(noteForString(i, lTuning), 8, L.yForString(i) + 4);
        }

        // Per-band label (only when stacking multiple layers — saves ink)
        if (layout.length > 1) {
          ctx.save();
          ctx.font = `700 10px ${HIGHWAY_FONT}`;
          ctx.fillStyle = "#7a7a85";
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
          ctx.fillText(L.layer.label.toUpperCase(), 8, L.bandTop + 12);
          ctx.restore();
        }
      }

      // ----- Playhead — spans every band ---------------------------------
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(playheadX, overallTop - 8);
      ctx.lineTo(playheadX, overallBottom + 8);
      ctx.stroke();

      // ----- Legend -----
      ctx.font = `10px ${HIGHWAY_FONT}`;
      ctx.fillStyle = "#777";
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      const legendY = height - 8;
      const lx = 28;
      ctx.fillText("h hammer-on", lx + 0, legendY);
      ctx.fillText("p pull-off", lx + 86, legendY);
      ctx.fillText("T tap", lx + 158, legendY);
      ctx.fillText("→ slide", lx + 196, legendY);
      ctx.fillText("b bend", lx + 246, legendY);
      ctx.fillText("◇ harmonic", lx + 296, legendY);
      ctx.fillStyle = "#999";
      ctx.fillText("~~ vibrato", lx + 368, legendY);
      ctx.fillText("┄ palm mute", lx + 432, legendY);
      ctx.fillText("X mute", lx + 510, legendY);

      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
    // The draw closure reads `layout` (rebuilt every render). Listing the
    // primitives that drive it is enough — and avoids depending on the
    // memoization of `layout` itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    layers, vocals, hasLyrics, LYRICS_RESERVE,
    beats, width, height, lookAhead, effectiveLookAhead, audioRef,
    playheadX, pxPerSec, leftWindow, stringFlip, bandHeight,
    overallTop, overallBottom,
  ]);

  function onClick(e: React.MouseEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const cssToInternal = width / rect.width;
    const screenX = (e.clientX - rect.left) * cssToInternal;
    const t = audioRef.current?.currentTime ?? 0;
    const newT = t + (screenX - playheadXRef.current) / pxPerSecRef.current;
    if (newT >= 0) onSeek(newT);
  }

  return (
    <canvas
      ref={canvasRef}
      onClick={onClick}
      style={{
        background: "#111",
        borderRadius: 8,
        display: "block",
        cursor: "pointer",
        width: "100%",
        maxWidth: "100%",
      }}
    />
  );
}
