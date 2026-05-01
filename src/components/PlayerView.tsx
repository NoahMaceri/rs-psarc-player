/**
 * PlayerView — full-window song player. Renders the song's metadata
 * header, arrangement selector, transport controls, difficulty slider,
 * and the active highway view (EOF or GP). The highway is wrapped in
 * `ResponsiveNoteHighway` which observes the container's size and
 * dispatches to the correct view.
 */
import { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type {
  ExtractResult,
  HighwayLayer,
  LibraryEntry,
  ParsedBeat,
  ParsedSection,
  Sng,
  ViewMode,
  Vocal,
} from "../types";
import { fmtDuration, tuningLabel } from "../utils";
import { CanvasNoteHighway } from "../views/eof";
import { CanvasGuitarProView } from "../views/gp";

export function PlayerView(props: {
  entry: LibraryEntry;
  result: ExtractResult | null;
  busy: string | null;
  audioUrl: string | null;
  sng: Sng | undefined;
  /** Highway layers: index 0 is the primary (selected) arrangement;
   *  indices 1..N are extras the user has toggled on (EOF mode only). */
  layers: HighwayLayer[];
  /** Karaoke syllables, sourced from whichever SNG carries vocals.
   *  Empty when the song has no vocals arrangement. */
  vocals: Vocal[];
  beats: ParsedBeat[];
  sections: ParsedSection[];
  currentTime: number;
  duration: number;
  playing: boolean;
  lookAhead: number;
  currentSection: ParsedSection | null;
  selectedSngIdx: number;
  setSelectedSngIdx: (i: number) => void;
  /** Indices of SNGs to overlay on top of the primary (EOF only). */
  extraSngIndices: number[];
  setExtraSngIndices: (xs: number[]) => void;
  maxLevel: number | null;
  setMaxLevel: (n: number | null) => void;
  speed: number;
  setSpeed: (s: number) => void;
  viewMode: ViewMode;
  setViewMode: (m: ViewMode) => void;
  viewScale: number;
  setViewScale: (s: number) => void;
  stringFlip: boolean;
  setStringFlip: (f: boolean) => void;
  onBack: () => void;
  onTogglePlay: () => void;
  onSeek: (t: number) => void;
  audioRef: React.MutableRefObject<HTMLAudioElement | null>;
  onLoadedMetadata: (d: number) => void;
  onPlay: () => void;
  onPause: () => void;
  onEnded: () => void;
}) {
  const {
    entry, result, busy, audioUrl, sng, layers, vocals, beats, sections,
    currentTime, duration, playing, lookAhead, currentSection,
    selectedSngIdx, setSelectedSngIdx,
    extraSngIndices, setExtraSngIndices,
    maxLevel, setMaxLevel,
    speed, setSpeed, viewMode, setViewMode, viewScale, setViewScale,
    stringFlip, setStringFlip,
    onBack, onTogglePlay, onSeek, audioRef,
    onLoadedMetadata, onPlay, onPause, onEnded,
  } = props;
  const maxAvailableLevel = sng?.info?.maxDifficulty ?? 0;
  const effectiveLevel = maxLevel ?? maxAvailableLevel;

  const totalLen = duration || sng?.info?.songLength || 0;

  return (
    <main className="app player">
      <header className="player-header">
        <button className="back-btn" onClick={onBack}>← Library</button>
        <div className="player-cover">
          {entry.coverPath ? (
            <img src={convertFileSrc(entry.coverPath)} alt="" />
          ) : (
            <div className="cover-fallback small">{entry.title.slice(0, 1) || "?"}</div>
          )}
        </div>
        <div className="player-title-block">
          <div className="player-title">{entry.title}</div>
          <div className="player-artist">
            {entry.artist}
            {entry.album && <span className="muted"> · {entry.album}</span>}
            {entry.year > 0 && <span className="muted"> · {entry.year}</span>}
          </div>
          {sng?.info && (
            <div className="player-sub muted">
              Tuning: {tuningLabel(sng.info.tuning)}
              {sng.info.capo != null && sng.info.capo > 0 && (
                <span> · Capo {sng.info.capo}</span>
              )}
              {" · "}
              {sng.info.beatCount} beats · {sng.info.phraseCount} phrases ·{" "}
              {`${sng.info.noteCount} notes (max DD: ${sng.info.maxDifficulty})`}
              {currentSection && (
                <span className="section-badge"> · {currentSection.name}</span>
              )}
            </div>
          )}
        </div>
      </header>

      {busy && <div className="busy">{busy}</div>}

      {result && result.parsed.extractErrors && result.parsed.extractErrors.length > 0 && (
        <details className="warn-banner">
          <summary>
            ⚠ {result.parsed.extractErrors.length} of {result.parsed.fileCount} entries failed to
            extract from this archive — some content may be missing.
          </summary>
          <ul>
            {result.parsed.extractErrors.slice(0, 8).map((e) => (
              <li key={e.file}>
                <code>{e.file}</code> — {e.error}
              </li>
            ))}
            {result.parsed.extractErrors.length > 8 && (
              <li className="muted small">…and {result.parsed.extractErrors.length - 8} more</li>
            )}
          </ul>
        </details>
      )}

      {result && (
        <>
          <div className="arrangement-row">
            <label>Arrangement:</label>
            <select
              value={selectedSngIdx}
              onChange={(e) => setSelectedSngIdx(Number(e.target.value))}
            >
              {result.parsed.sngs.map((s, i) => {
                // Hide vocals SNGs from the picker — lyrics are surfaced
                // above the staff regardless of selection, so picking the
                // vocals arrangement here would just give the user a blank
                // highway. (Showlights and any other non-instrument SNGs
                // are already filtered out at the worker level.)
                if ((s.info?.vocalCount ?? 0) > 0) return null;
                const label = s.displayName || s.path.split("/").pop() || `Arrangement ${i + 1}`;
                const detail = s.error
                  ? "(failed to load)"
                  : `${s.info?.noteCount ?? 0} notes`;
                return (
                  <option key={s.path} value={i} disabled={!!s.error}>
                    {label} — {detail}
                  </option>
                );
              })}
            </select>
            <div className="view-toggle" role="tablist" aria-label="Highway view">
              <button
                type="button"
                className={viewMode === "eof" ? "active" : ""}
                onClick={() => setViewMode("eof")}
                role="tab"
                aria-selected={viewMode === "eof"}
              >
                EOF
              </button>
              <button
                type="button"
                className={viewMode === "gp" ? "active" : ""}
                onClick={() => setViewMode("gp")}
                role="tab"
                aria-selected={viewMode === "gp"}
              >
                GP
              </button>
            </div>
            <button
              className={`flip-toggle ${stringFlip ? "active" : ""}`}
              onClick={() => setStringFlip(!stringFlip)}
              title="Swap string order (low E top vs bottom)"
            >
              ↕ {stringFlip ? "Flipped" : "Standard"}
            </button>
          </div>

          {viewMode === "eof" && result && (() => {
            // Eligible extras: any non-primary SNG that successfully parsed
            // and actually carries notes. Vocals/showlights have empty note
            // arrays, so they're filtered out automatically.
            const extras = result.parsed.sngs
              .map((s, i) => ({ s, i }))
              .filter(
                ({ s, i }) =>
                  i !== selectedSngIdx &&
                  !s.error &&
                  s.info &&
                  s.info.notes.length > 0,
              );
            if (extras.length === 0) return null;
            const toggle = (idx: number) => {
              if (extraSngIndices.includes(idx)) {
                setExtraSngIndices(extraSngIndices.filter((x) => x !== idx));
              } else {
                setExtraSngIndices([...extraSngIndices, idx]);
              }
            };
            return (
              <div className="extra-arrangement-row">
                <label>+ Layer:</label>
                {extras.map(({ s, i }) => {
                  const active = extraSngIndices.includes(i);
                  const label =
                    s.displayName || s.path.split("/").pop() || `Arr ${i + 1}`;
                  return (
                    <button
                      key={s.path}
                      type="button"
                      className={`extra-arr-pill ${active ? "active" : ""}`}
                      onClick={() => toggle(i)}
                      title={
                        active
                          ? `Remove ${label} from highway`
                          : `Show ${label} alongside the primary arrangement`
                      }
                    >
                      {active ? "●" : "○"} {label}
                    </button>
                  );
                })}
              </div>
            );
          })()}

          {audioUrl ? (
            <audio
              ref={audioRef}
              src={audioUrl}
              preload="auto"
              onLoadedMetadata={(e) => onLoadedMetadata(e.currentTarget.duration)}
              onPlay={onPlay}
              onPause={onPause}
              onEnded={onEnded}
              style={{ display: "none" }}
            />
          ) : !busy ? (
            <div className="muted small">(no audio decoded — playback disabled)</div>
          ) : null}

          <div className="transport">
            <button className="play-btn" onClick={onTogglePlay} disabled={!audioUrl}>
              {playing ? "❚❚" : "▶"}
            </button>
            <button onClick={() => onSeek(0)} disabled={!audioUrl}>⏮</button>
            <span className="time">{fmtDuration(currentTime)}</span>
            <input
              type="range"
              min={0}
              max={totalLen || 1}
              step={0.05}
              value={currentTime}
              onChange={(e) => onSeek(Number(e.target.value))}
              disabled={!audioUrl}
              className="seek"
            />
            <span className="time">{fmtDuration(totalLen)}</span>
            <select
              className="speed-select"
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
              disabled={!audioUrl}
              title="Playback speed"
            >
              {[0.5, 0.75, 1, 1.25, 1.5].map((s) => (
                <option key={s} value={s}>{s}×</option>
              ))}
            </select>
            <select
              className="speed-select"
              value={viewScale}
              onChange={(e) => setViewScale(Number(e.target.value))}
              title="View zoom"
            >
              {[0.25, 0.5, 1, 1.5, 2].map((s) => (
                <option key={s} value={s}>{s}× zoom</option>
              ))}
            </select>
          </div>

          {sng?.info && maxAvailableLevel > 0 && (
            <div className="difficulty-row">
              <label>Difficulty:</label>
              <input
                type="range"
                min={0}
                max={maxAvailableLevel}
                step={1}
                value={effectiveLevel}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setMaxLevel(v >= maxAvailableLevel ? null : v);
                }}
                className="difficulty-slider"
              />
              <span className="difficulty-value">
                {effectiveLevel} / {maxAvailableLevel}
                {effectiveLevel >= maxAvailableLevel && <span className="muted"> (full)</span>}
              </span>
            </div>
          )}

          {sng?.info && layers.length > 0 && (
            <ResponsiveNoteHighway
              viewMode={viewMode}
              viewScale={viewScale}
              stringFlip={stringFlip}
              layers={layers}
              vocals={vocals}
              beats={beats}
              sections={sections}
              lookAhead={lookAhead}
              audioRef={audioRef}
              onSeek={onSeek}
            />
          )}
        </>
      )}
    </main>
  );
}

/**
 * Wrapper that observes the container size (via ResizeObserver) and
 * dispatches to the appropriate view component.
 *
 * The EOF view consumes the full `layers` array (multi-arrangement). The
 * GP view is single-arrangement only — paginated tab notation doesn't
 * compose well with two simultaneous parts — so we feed it just the
 * primary layer (layers[0]).
 */
function ResponsiveNoteHighway(props: {
  viewMode: ViewMode;
  viewScale: number;
  stringFlip: boolean;
  layers: HighwayLayer[];
  vocals: Vocal[];
  beats: ParsedBeat[];
  sections: ParsedSection[];
  lookAhead: number;
  audioRef: React.MutableRefObject<HTMLAudioElement | null>;
  onSeek: (t: number) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 900, height: 400 });

  useEffect(() => {
    if (!containerRef.current) return;
    const el = containerRef.current;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const w = Math.max(400, Math.floor(e.contentRect.width));
        const h = Math.max(240, Math.floor(e.contentRect.height));
        setSize((prev) =>
          prev.width === w && prev.height === h ? prev : { width: w, height: h },
        );
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const {
    viewMode, viewScale, stringFlip, layers, vocals, beats, sections, lookAhead,
    audioRef, onSeek,
  } = props;
  const primary = layers[0];
  return (
    <div className="highway-container" ref={containerRef}>
      {viewMode === "gp" ? (
        primary ? (
          <CanvasGuitarProView
            width={size.width}
            height={size.height}
            viewScale={viewScale}
            stringFlip={stringFlip}
            notes={primary.notes}
            vocals={vocals}
            beats={beats}
            sections={sections}
            lookAhead={lookAhead}
            chords={primary.chords}
            tuning={primary.tuning}
            audioRef={audioRef}
            onSeek={onSeek}
          />
        ) : null
      ) : (
        <CanvasNoteHighway
          width={size.width}
          height={size.height}
          viewScale={viewScale}
          stringFlip={stringFlip}
          layers={layers}
          vocals={vocals}
          beats={beats}
          lookAhead={lookAhead}
          audioRef={audioRef}
          onSeek={onSeek}
        />
      )}
    </div>
  );
}
