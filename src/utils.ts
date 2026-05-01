/**
 * Pure helper functions — no React, no DOM, no Tauri. Used across the views
 * and the player view: tuning name resolution, duration formatting, the
 * scale clamp, and the relative-time formatter for the library card's
 * "last played" label.
 */
import {
  BASS_BASE_MIDI,
  GUITAR_BASE_MIDI,
  NOTE_FLATS,
  NOTE_SHARPS,
} from "./constants";

// Tunings with downward (negative) offsets are conventionally written with
// flats — Eb Standard's open low string is Eb, not D#. Tunings that go up
// are written with sharps. When everything's natural, either spelling works
// and we default to sharps (which is what naturals share anyway).
export function shouldUseFlats(tuning: number[] | undefined): boolean {
  if (!tuning) return false;
  let hasNeg = false;
  let hasPos = false;
  for (const v of tuning) {
    if (v < 0) hasNeg = true;
    if (v > 0) hasPos = true;
  }
  return hasNeg && !hasPos;
}

// SNG `tuning` is a per-string semitone offset from standard. Compute the
// resulting open-string note name for the highway labels.
export function noteForString(s: number, tuning: number[] | undefined): string {
  const base = tuning && tuning.length <= 4 ? BASS_BASE_MIDI : GUITAR_BASE_MIDI;
  if (s < 0 || s >= base.length) return "";
  const offset = tuning && tuning[s] != null ? tuning[s] : 0;
  const midi = base[s] + offset;
  const idx = ((midi % 12) + 12) % 12;
  return shouldUseFlats(tuning) ? NOTE_FLATS[idx] : NOTE_SHARPS[idx];
}

export function stringCountForTuning(tuning: number[] | undefined): number {
  if (tuning && tuning.length === 4) return 4;
  return 6;
}

// Recognize common named tunings so we can show "Drop D" / "Eb Standard" /
// "DADGAD" instead of just a list of offsets.
export function tuningLabel(tuning: number[] | undefined): string {
  if (!tuning || tuning.length === 0) return "?";
  const isBass = tuning.length <= 4;
  const eq = (a: number[]) =>
    a.length === tuning.length && a.every((v, i) => v === tuning[i]);
  const named: Array<[number[], string]> = isBass
    ? [
        [[0, 0, 0, 0], "Bass Standard (E)"],
        [[-1, -1, -1, -1], "Bass Eb Standard"],
        [[-2, -2, -2, -2], "Bass D Standard"],
        [[-2, 0, 0, 0], "Bass Drop D"],
      ]
    : [
        [[0, 0, 0, 0, 0, 0], "E Standard"],
        [[-1, -1, -1, -1, -1, -1], "Eb Standard"],
        [[-2, -2, -2, -2, -2, -2], "D Standard"],
        [[-3, -3, -3, -3, -3, -3], "Db Standard"],
        [[-4, -4, -4, -4, -4, -4], "C Standard"],
        [[-2, 0, 0, 0, 0, 0], "Drop D"],
        [[-3, -1, -1, -1, -1, -1], "Drop Db"],
        [[-4, -2, -2, -2, -2, -2], "Drop C"],
        [[-5, -3, -3, -3, -3, -3], "Drop B"],
        [[-2, 0, 0, 0, -2, -2], "DADGAD"],
        [[-2, -2, 0, 0, 0, -2], "Open G"],
        [[-2, 0, 0, -1, -2, -2], "Open D"],
      ];
  for (const [pattern, name] of named) {
    if (eq(pattern)) return name;
  }
  // Fallback: show open-string note sequence.
  const notes: string[] = [];
  for (let s = 0; s < tuning.length; s++) notes.push(noteForString(s, tuning));
  return notes.join(" ");
}

export function fmtDuration(sec: number) {
  if (!sec || !isFinite(sec)) return "—";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

// Cap viewScale to a sensible range so users can't accidentally enter
// degenerate values from devtools / persisted state. The bounds need
// to be loose enough that the dropdown's smallest (0.25×) and largest
// (2×) options pass through unchanged — each view applies its own
// per-view calibration on top, so the internal scale ends up at a
// sensible per-view sweet spot (see eof.tsx / gp.tsx).
export function clampScale(s: number): number {
  if (!isFinite(s) || s <= 0) return 1;
  return Math.max(0.1, Math.min(4, s));
}

// Compact relative-time renderer ("just now" / "5m ago" / "3d ago" …) for
// the library card "last played" label.
export function fmtRelativeTime(epochSec: number): string {
  const now = Date.now() / 1000;
  const diff = now - epochSec;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}d ago`;
  if (diff < 86400 * 365) return `${Math.floor(diff / (86400 * 30))}mo ago`;
  return `${Math.floor(diff / (86400 * 365))}y ago`;
}
