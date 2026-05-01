/**
 * Guitar-Pro-style tab sheet view (paginated by measure).
 *
 * The chart is laid out as multiple "systems" — rows of fixed-width tab
 * staff stacked vertically, each holding a fixed number of measures. The
 * staff itself does not scroll horizontally; instead the playhead sweeps
 * across the current row from left to right. When the playhead crosses
 * into the next row, the whole sheet glides upward so the new current
 * row sits at the top of the visible area, just below the sticky header.
 */
import { useEffect, useMemo, useRef } from "react";
import {
  FRET_FONT,
  HIGHWAY_FONT,
  STRING_COLORS,
} from "../constants";
import type {
  ChordTemplate,
  ParsedBeat,
  ParsedNote,
  ParsedSection,
  Vocal,
} from "../types";
import { clampScale, noteForString, stringCountForTuning } from "../utils";

export function CanvasGuitarProView({
  notes,
  vocals,
  beats,
  sections,
  chords,
  width,
  height: containerHeight,
  tuning,
  viewScale,
  stringFlip,
  audioRef,
  onSeek,
}: {
  notes: ParsedNote[];
  vocals: Vocal[];
  beats: ParsedBeat[];
  sections: ParsedSection[];
  lookAhead: number;
  chords: ChordTemplate[];
  width: number;
  height: number;
  tuning: number[] | undefined;
  viewScale: number;
  stringFlip: boolean;
  audioRef: React.MutableRefObject<HTMLAudioElement | null>;
  onSeek: (t: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const stringCount = stringCountForTuning(tuning);
  // Per-view zoom calibration. The user-facing dropdown is shared across
  // both views and uses 0.25× / 0.5× / 1× / 1.5× / 2× as common options.
  // Each view then multiplies by its own "1×-feels-right" anchor so the
  // same dropdown setting renders both views at a comfortable density.
  // GP wants fewer measures per row at the default — its anchor is above
  // 1.0 to push MEASURES_PER_ROW down and make each measure roomier.
  const GP_ZOOM_ANCHOR = 1.5;
  const scale = clampScale(viewScale) * GP_ZOOM_ANCHOR;
  const hasLyrics = vocals.length > 0;

  // Vertical sizing scales mildly with zoom (sqrt curve). Horizontal
  // density (MEASURES_PER_ROW) is the bigger lever: 2× zoom = half the
  // measures per row, so each measure gets twice the horizontal space.
  const vScale = Math.sqrt(scale);
  const TOP_BAR_H = 28;
  // Reserve a little extra vertical space per row when lyrics are present
  // so the karaoke line can sit between the chord names and the staff
  // without crowding either.
  const LYRICS_EXTRA = hasLyrics ? Math.round(14 * vScale) : 0;
  const ROW_H = Math.round(108 * vScale) + LYRICS_EXTRA;
  const STRING_GAP = Math.max(10, Math.round(14 * vScale));
  const SIDE_INNER_PAD = 32;
  const SIDE_INNER_PAD_RIGHT = 16;
  const TAB_TOP_OFFSET = Math.round(36 * vScale) + LYRICS_EXTRA;
  const CHORD_NAME_OFFSET = Math.round(18 * vScale);
  const MEASURE_NUMBER_OFFSET = 8;
  const MEASURES_PER_ROW = Math.max(1, Math.round(4 / scale));

  const height = Math.max(TOP_BAR_H + ROW_H + 8, containerHeight);

  // Roughly-square content area so the playhead doesn't move too fast on
  // wide windows; everything past the cap becomes empty side gutters.
  const targetContentWidth = Math.min(width - 24, Math.floor(height * 1.25));
  const sideGutter = Math.max(12, Math.floor((width - targetContentWidth) / 2));
  const ROW_LEFT = sideGutter + SIDE_INNER_PAD;
  const ROW_RIGHT_PAD = sideGutter + SIDE_INNER_PAD_RIGHT;

  // ----- Build measure list from beats -----
  const measures = useMemo(() => {
    type M = {
      number: number;
      startTime: number;
      endTime: number;
      beats: ParsedBeat[];
    };
    const result: M[] = [];
    const downbeats = beats.filter((b) => b.measure >= 0 && b.beat === 0);
    const lastNote = notes.length > 0 ? notes[notes.length - 1] : null;
    const songEnd = lastNote
      ? lastNote.time + Math.max(0, lastNote.sustain) + 0.5
      : 0;
    for (let i = 0; i < downbeats.length; i++) {
      const start = downbeats[i].time;
      const end =
        i + 1 < downbeats.length
          ? downbeats[i + 1].time
          : Math.max(start + 2, songEnd);
      const measureBeats = beats.filter((b) => b.time >= start && b.time < end);
      result.push({
        number: downbeats[i].measure,
        startTime: start,
        endTime: end,
        beats: measureBeats,
      });
    }
    // Fallback for charts with missing beat data.
    if (result.length === 0 && songEnd > 0) {
      for (let t = 0; t < songEnd; t += 4) {
        result.push({
          number: Math.floor(t / 4),
          startTime: t,
          endTime: Math.min(t + 4, songEnd),
          beats: [],
        });
      }
    }
    return result;
  }, [beats, notes]);

  // ----- Group measures into rows -----
  type Row = {
    index: number;
    measures: typeof measures;
    startTime: number;
    endTime: number;
    pxPerSec: number;
  };
  const rows = useMemo(() => {
    const result: Row[] = [];
    const rowWidth = width - ROW_LEFT - ROW_RIGHT_PAD;
    for (let i = 0; i < measures.length; i += MEASURES_PER_ROW) {
      const rowMeasures = measures.slice(i, i + MEASURES_PER_ROW);
      if (rowMeasures.length === 0) break;
      const startTime = rowMeasures[0].startTime;
      const endTime = rowMeasures[rowMeasures.length - 1].endTime;
      const duration = Math.max(0.1, endTime - startTime);
      result.push({
        index: result.length,
        measures: rowMeasures,
        startTime,
        endTime,
        pxPerSec: rowWidth / duration,
      });
    }
    return result;
  }, [measures, width, ROW_LEFT, ROW_RIGHT_PAD, MEASURES_PER_ROW]);

  const scrollOffsetRef = useRef(0);

  function findCurrentRowIndex(t: number): number {
    if (rows.length === 0) return 0;
    for (let i = 0; i < rows.length; i++) {
      if (t < rows[i].endTime) return i;
    }
    return rows.length - 1;
  }

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const ctxMaybe = canvas.getContext("2d");
    if (!ctxMaybe) return;
    const ctx: CanvasRenderingContext2D = ctxMaybe;
    ctx.scale(dpr, dpr);

    const sf = (px: number) => Math.max(7, Math.round(px * vScale));

    let raf = 0;
    const draw = () => {
      const t = audioRef.current?.currentTime ?? 0;
      const currentRowIndex = findCurrentRowIndex(t);
      const targetOffset = -currentRowIndex * ROW_H;
      scrollOffsetRef.current +=
        (targetOffset - scrollOffsetRef.current) * 0.12;
      const scrollOffset = scrollOffsetRef.current;

      ctx.fillStyle = "#0d0d12";
      ctx.fillRect(0, 0, width, height);

      const firstVisibleY = TOP_BAR_H;
      for (let i = 0; i < rows.length; i++) {
        const rowY = TOP_BAR_H + scrollOffset + i * ROW_H;
        if (rowY > height) break;
        if (rowY + ROW_H < firstVisibleY) continue;
        drawRow(rows[i], rowY, i === currentRowIndex, t);
      }

      // Mask anything that bled into the top bar area.
      ctx.fillStyle = "#0d0d12";
      ctx.fillRect(0, 0, width, TOP_BAR_H);
      drawTopBar(t, currentRowIndex);

      const currentRow = rows[currentRowIndex];
      if (currentRow) {
        const phX =
          ROW_LEFT + (t - currentRow.startTime) * currentRow.pxPerSec;
        const rowY = TOP_BAR_H + scrollOffset + currentRowIndex * ROW_H;
        const tabTopY = rowY + TAB_TOP_OFFSET;
        const tabBottomY = tabTopY + (stringCount - 1) * STRING_GAP;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
        ctx.lineWidth = 2;
        ctx.shadowColor = "rgba(255, 255, 255, 0.4)";
        ctx.shadowBlur = 4;
        ctx.beginPath();
        ctx.moveTo(phX, tabTopY - 14);
        ctx.lineTo(phX, tabBottomY + 14);
        ctx.stroke();
        ctx.shadowBlur = 0;
      }

      raf = requestAnimationFrame(draw);
    };

    function drawTopBar(t: number, currentRowIndex: number) {
      const currentSection = sections.find(
        (s) => t >= s.startTime && t < s.endTime,
      );
      ctx.fillStyle = "#16182a";
      ctx.fillRect(0, 0, width, TOP_BAR_H);
      ctx.strokeStyle = "#2a2c44";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, TOP_BAR_H + 0.5);
      ctx.lineTo(width, TOP_BAR_H + 0.5);
      ctx.stroke();
      ctx.font = `600 12px ${HIGHWAY_FONT}`;
      ctx.fillStyle = currentSection ? "#a8c8ff" : "#777";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(currentSection?.name ?? "—", 10, TOP_BAR_H / 2);
      ctx.font = `500 11px ${HIGHWAY_FONT}`;
      ctx.fillStyle = "#888";
      ctx.textAlign = "right";
      ctx.fillText(
        rows.length > 0
          ? `Row ${currentRowIndex + 1} / ${rows.length}`
          : "No measures",
        width - 10,
        TOP_BAR_H / 2,
      );
    }

    function drawRow(row: Row, rowY: number, isCurrent: boolean, t: number) {
      const tabTopY = rowY + TAB_TOP_OFFSET;
      const tabBottomY = tabTopY + (stringCount - 1) * STRING_GAP;
      const chordNameY = rowY + CHORD_NAME_OFFSET + 4;
      const xForTime = (time: number) =>
        ROW_LEFT + (time - row.startTime) * row.pxPerSec;

      const rowAlpha = isCurrent ? 1 : 0.58;
      ctx.save();
      ctx.globalAlpha = rowAlpha;

      // --- Bar lines + measure numbers + faint sub-beats ---
      for (const m of row.measures) {
        const x = xForTime(m.startTime);
        ctx.strokeStyle = "#6a7088";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(x, tabTopY - 4);
        ctx.lineTo(x, tabBottomY + 4);
        ctx.stroke();
        ctx.font = `500 ${sf(9)}px ${HIGHWAY_FONT}`;
        ctx.fillStyle = "#7a809a";
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(`${m.number + 1}`, x + 3, tabTopY - MEASURE_NUMBER_OFFSET);
        for (const b of m.beats) {
          if (b.beat === 0) continue;
          const bx = xForTime(b.time);
          ctx.strokeStyle = "rgba(106, 112, 136, 0.18)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(bx, tabTopY - 2);
          ctx.lineTo(bx, tabBottomY + 2);
          ctx.stroke();
        }
      }
      const xEnd = xForTime(row.endTime);
      ctx.strokeStyle = "#6a7088";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(xEnd, tabTopY - 4);
      ctx.lineTo(xEnd, tabBottomY + 4);
      ctx.stroke();

      // --- String lines ---
      const sIdx = (s: number) => (stringFlip ? stringCount - 1 - s : s);
      for (let s = 0; s < stringCount; s++) {
        const y = tabBottomY - sIdx(s) * STRING_GAP;
        ctx.strokeStyle = "rgba(180, 190, 210, 0.35)";
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(ROW_LEFT, y);
        ctx.lineTo(width - ROW_RIGHT_PAD, y);
        ctx.stroke();
      }

      // --- Section labels in this row ---
      for (const sec of sections) {
        if (sec.startTime < row.startTime || sec.startTime >= row.endTime)
          continue;
        const x = xForTime(sec.startTime);
        ctx.font = `700 ${sf(10)}px ${HIGHWAY_FONT}`;
        ctx.fillStyle = "#a8c8ff";
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(sec.name, x + 4, rowY + 12);
      }

      // --- Chord names (greedy non-overlap) ---
      ctx.font = `700 ${sf(12)}px ${HIGHWAY_FONT}`;
      let lastChordRight = -Infinity;
      for (let i = 0; i < notes.length; i++) {
        const n = notes[i];
        if (n.time < row.startTime) continue;
        if (n.time >= row.endTime) break;
        if (n.chordId < 0) continue;
        const tpl = chords[n.chordId];
        if (!tpl?.name) continue;
        const x = xForTime(n.time);
        const labelW = ctx.measureText(tpl.name).width;
        if (x - labelW / 2 < lastChordRight + 8) continue;
        ctx.fillStyle = "#a8c8ff";
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(tpl.name, x, chordNameY);
        lastChordRight = x + labelW / 2;
      }

      // --- Lyrics (karaoke-style) just above the staff -------------------
      // Same state machine as EOF: dim grey upcoming, white active, medium
      // grey passed. The trailing "+" Rocksmith join marker is stripped.
      if (hasLyrics) {
        const lyricsY = tabTopY - 6;
        ctx.font = `600 ${sf(11)}px ${HIGHWAY_FONT}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        for (let i = 0; i < vocals.length; i++) {
          const v = vocals[i];
          if (v.time < row.startTime) continue;
          if (v.time >= row.endTime) break;
          const text = v.lyric.endsWith("+") ? v.lyric.slice(0, -1) : v.lyric;
          if (!text) continue;
          const x = xForTime(v.time);
          const isActive = t >= v.time && t < v.time + Math.max(v.length, 0.05);
          const isPassed = t >= v.time + v.length;
          if (isActive) {
            ctx.save();
            ctx.shadowColor = "rgba(255, 255, 255, 0.45)";
            ctx.shadowBlur = 6;
            ctx.fillStyle = "#fff";
            ctx.fillText(text, x, lyricsY);
            ctx.restore();
          } else {
            ctx.fillStyle = isPassed ? "#7a7a82" : "#4a4a52";
            ctx.fillText(text, x, lyricsY);
          }
        }
      }

      // --- Notes ---
      for (let i = 0; i < notes.length; i++) {
        const n = notes[i];
        if (n.time < row.startTime) continue;
        if (n.time >= row.endTime) break;
        const x = xForTime(n.time);
        const tpl = n.chordId >= 0 ? chords[n.chordId] : undefined;
        if (!tpl) {
          drawTabNote(n, x, n.fret, n.string, tabBottomY, row);
        } else {
          for (let s = 0; s < 6; s++) {
            if (tpl.frets[s] >= 0) {
              drawTabNote(n, x, tpl.frets[s], s, tabBottomY, row);
            }
          }
        }
      }

      // --- String labels at the row's left edge ---
      ctx.font = `700 ${sf(10)}px ${HIGHWAY_FONT}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const labelBoxH = Math.max(12, sf(14));
      for (let s = 0; s < stringCount; s++) {
        const y = tabBottomY - sIdx(s) * STRING_GAP;
        ctx.fillStyle = "#0d0d12";
        ctx.fillRect(ROW_LEFT - 26, y - labelBoxH / 2, 24, labelBoxH);
        ctx.fillStyle = STRING_COLORS[s];
        ctx.fillText(noteForString(s, tuning), ROW_LEFT - 24, y);
      }

      ctx.restore();
    }

    function drawTabNote(
      n: ParsedNote,
      x: number,
      fret: number,
      string: number,
      tabBottomY: number,
      row: Row,
    ) {
      if (string < 0 || string >= stringCount) return;
      if (fret < 0) return;
      const y =
        tabBottomY -
        (stringFlip ? stringCount - 1 - string : string) * STRING_GAP;
      const f = n.flags;
      const muted = f.fretHandMute || f.mute;
      const text = muted ? "X" : String(fret);

      // Sustain — dashed tail clipped to the row's right edge.
      if (n.sustain > 0.05) {
        const xEndRaw = x + n.sustain * row.pxPerSec;
        const xEnd = Math.min(xEndRaw, width - ROW_RIGHT_PAD);
        if (xEnd > x + 8) {
          ctx.strokeStyle = "rgba(220, 230, 245, 0.45)";
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(x + 8, y);
          ctx.lineTo(xEnd, y);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // Block-out box behind the digit.
      ctx.font = `700 ${sf(12)}px ${FRET_FONT}`;
      const textW = ctx.measureText(text).width;
      const boxH = Math.max(12, sf(14));
      ctx.fillStyle = "#0d0d12";
      ctx.fillRect(x - textW / 2 - 3, y - boxH / 2, textW + 6, boxH);

      // Fret numeral
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = muted ? "#aaa" : "#f4f4f8";
      ctx.fillText(text, x, y);

      // Technique label above
      let above: string | null = null;
      let aboveColor = "#7df";
      if (f.hammerOn) above = "h";
      else if (f.pullOff) above = "p";
      else if (f.slide && n.slideTo != null) {
        above = n.slideTo > fret ? "/" : "\\";
      } else if (f.slideUnpitch) above = "s";
      else if (f.bend && n.bend > 0) {
        const v = n.bend;
        above = v === 0.5 ? "b½" : v === 1 ? "b" : `b${v}`;
        aboveColor = "#fc8";
      } else if (f.tap) {
        above = "T";
        aboveColor = "#fea";
      } else if (f.slap) {
        above = "S";
        aboveColor = "#fea";
      } else if (f.pluck) {
        above = "P";
        aboveColor = "#fea";
      } else if (f.harmonic || f.pinchHarmonic) {
        above = "◇";
        aboveColor = "#fff";
      } else if (f.vibrato) {
        above = "~";
        aboveColor = "#9cf";
      } else if (f.palmMute) {
        above = "P.M.";
        aboveColor = "#bdf";
      }
      if (above) {
        ctx.font = `700 ${sf(9)}px ${HIGHWAY_FONT}`;
        ctx.fillStyle = aboveColor;
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(above, x, y - 9);
      }
    }

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [
    notes, vocals, hasLyrics, beats, sections, chords, rows,
    width, height, tuning, audioRef,
    stringCount, scale, vScale, stringFlip,
    ROW_H, STRING_GAP, TAB_TOP_OFFSET, CHORD_NAME_OFFSET,
    ROW_LEFT, ROW_RIGHT_PAD,
  ]);

  function onClick(e: React.MouseEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const cssToInternal = width / rect.width;
    const screenX = (e.clientX - rect.left) * cssToInternal;
    const screenY = (e.clientY - rect.top) * cssToInternal;
    const yRelative = screenY - TOP_BAR_H - scrollOffsetRef.current;
    const rowIndex = Math.floor(yRelative / ROW_H);
    if (rowIndex < 0 || rowIndex >= rows.length) return;
    const row = rows[rowIndex];
    const xWithinRow = screenX - ROW_LEFT;
    if (xWithinRow < 0 || xWithinRow > width - ROW_LEFT - ROW_RIGHT_PAD) return;
    const newT = row.startTime + xWithinRow / row.pxPerSec;
    if (newT >= 0) onSeek(newT);
  }

  return (
    <canvas
      ref={canvasRef}
      onClick={onClick}
      style={{
        background: "#0d0d12",
        borderRadius: 8,
        display: "block",
        cursor: "pointer",
        width: "100%",
        maxWidth: "100%",
      }}
    />
  );
}
