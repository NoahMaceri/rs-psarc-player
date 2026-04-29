import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import "./App.css";

type NoteFlags = {
  chord: boolean;
  open: boolean;
  fretHandMute: boolean;
  tremolo: boolean;
  harmonic: boolean;
  palmMute: boolean;
  slap: boolean;
  pluck: boolean;
  hammerOn: boolean;
  pullOff: boolean;
  slide: boolean;
  bend: boolean;
  tap: boolean;
  pinchHarmonic: boolean;
  vibrato: boolean;
  mute: boolean;
  ignore: boolean;
  slideUnpitch: boolean;
  accent: boolean;
  linkNext: boolean;
  child: boolean;
  arpeggio: boolean;
};
type BendPoint = { time: number; step: number };
type ParsedNote = {
  time: number;
  string: number;
  fret: number;
  sustain: number;
  chordId: number;
  slideTo: number | null;
  slideUnpitchTo: number | null;
  bend: number;
  vibrato: number;
  tap: number;
  slap: number;
  pluck: number;
  leftHand: number | null;
  bendPoints: BendPoint[];
  flags: NoteFlags;
  level: number;
};
type ParsedBeat = { time: number; measure: number; beat: number };
type ParsedSection = { name: string; startTime: number; endTime: number; number: number };
type ChordTemplate = { name: string; frets: number[]; fingers: number[] };
type SngInfo = {
  songLength: number;
  startBeatTime: number;
  firstNoteTime: number;
  capo: number;
  tuning: number[];
  maxDifficulty: number;
  levelCount: number;
  beatCount: number;
  sectionCount: number;
  phraseCount: number;
  chordTemplateCount: number;
  noteCount: number;
  notes: ParsedNote[];
  beats: ParsedBeat[];
  sections: ParsedSection[];
  chordTemplates: ChordTemplate[];
};
type Sng = {
  path: string;
  displayName?: string;
  arrangementId?: string | null;
  info?: SngInfo;
  error?: string;
};
type Arrangement = {
  id: string;
  name: string;
  type: number;
  artist: string;
  title: string;
  album: string;
  year: number;
  songLength: number;
  songAverageTempo: number;
};
type AudioRefs = { main: string | null; preview: string | null; all: string[] };
type ExtractError = { file: string; error: string };
type Parsed = {
  psarcPath: string;
  outDir: string;
  fileCount: number;
  extractedCount?: number;
  extractErrors?: ExtractError[];
  arrangements: Arrangement[];
  sngs: Sng[];
  audio: AudioRefs;
};
type ExtractResult = { out_dir: string; parsed: Parsed; stderr: string };
type DecodeResult = { audio_path: string; log: string };

type Settings = { psarcFolder: string | null };
type LibraryEntry = {
  psarcPath: string;
  key: string;
  title: string;
  artist: string;
  album: string;
  year: number;
  songLength: number;
  arrangementNames: string[];
  coverPath: string | null;
  error: string | null;
};

const STRING_COLORS = ["#e74c3c", "#f39c12", "#f1c40f", "#27ae60", "#3498db", "#9b59b6"];
const STRING_NAMES = ["E", "A", "D", "G", "B", "e"]; // standard, low→high; index 0 = low E

function fmtDuration(sec: number) {
  if (!sec || !isFinite(sec)) return "—";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function App() {
  // App-wide state
  const [settings, setSettings] = useState<Settings>({ psarcFolder: null });
  const [library, setLibrary] = useState<LibraryEntry[]>([]);
  const [scanning, setScanning] = useState(false);
  const [filter, setFilter] = useState("");
  const [globalError, setGlobalError] = useState<string | null>(null);

  // Player state (only meaningful when an entry is selected)
  const [selected, setSelected] = useState<LibraryEntry | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractResult | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [decodeLog, setDecodeLog] = useState<string>("");
  const [selectedSngIdx, setSelectedSngIdx] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  // ---- Bootstrap: load settings, then auto-scan saved folder if present.
  useEffect(() => {
    (async () => {
      try {
        const s = await invoke<Settings>("load_settings");
        setSettings(s);
        if (s.psarcFolder) {
          await runScan(s.psarcFolder);
        }
      } catch (e: any) {
        setGlobalError(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function runScan(folder: string) {
    setScanning(true);
    setGlobalError(null);
    try {
      const lib = await invoke<LibraryEntry[]>("scan_library", { folder });
      setLibrary(lib);
    } catch (e: any) {
      setGlobalError(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
    } finally {
      setScanning(false);
    }
  }

  async function chooseFolder() {
    const picked = await open({ directory: true, multiple: false });
    if (!picked || typeof picked !== "string") return;
    const next = { psarcFolder: picked };
    setSettings(next);
    try {
      await invoke("save_settings", { settings: next });
    } catch (e: any) {
      setGlobalError(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
    }
    await runScan(picked);
  }

  async function rescan() {
    if (settings.psarcFolder) await runScan(settings.psarcFolder);
  }

  // ---- Player: load song
  async function openEntry(entry: LibraryEntry) {
    setSelected(entry);
    setResult(null);
    setAudioUrl(null);
    setDecodeLog("");
    setSelectedSngIdx(0);
    setCurrentTime(0);
    setDuration(0);
    setPlaying(false);
    setBusy("Extracting PSARC…");
    try {
      const r = await invoke<ExtractResult>("extract_psarc", { psarcPath: entry.psarcPath });
      setResult(r);
      // Default to the first arrangement that actually parsed (ignore errored).
      const firstOk = r.parsed.sngs.findIndex((s) => !s.error && s.info);
      setSelectedSngIdx(firstOk >= 0 ? firstOk : 0);
      if (r.parsed.audio.main) {
        const wemAbs = `${r.out_dir}\\${r.parsed.audio.main.replace(/\//g, "\\")}`;
        setBusy("Decoding audio…");
        try {
          const d = await invoke<DecodeResult>("decode_audio", { wemPath: wemAbs });
          setDecodeLog(d.log);
          setAudioUrl(convertFileSrc(d.audio_path));
        } catch (e: any) {
          setDecodeLog(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
        }
      }
    } catch (e: any) {
      setGlobalError(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
      setSelected(null);
    } finally {
      setBusy(null);
    }
  }

  function backToLibrary() {
    setSelected(null);
    setResult(null);
    setAudioUrl(null);
    setDecodeLog("");
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  }

  // Smooth transport: poll audio.currentTime via rAF rather than relying on
  // 'timeupdate', which only fires every ~250ms. The note highway needs 60fps.
  useEffect(() => {
    if (!playing) return;
    let raf: number;
    const tick = () => {
      if (audioRef.current) setCurrentTime(audioRef.current.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  const sng = result?.parsed.sngs[selectedSngIdx];
  const allNotes = sng?.info?.notes ?? [];

  function togglePlay() {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      a.play();
      setPlaying(true);
    } else {
      a.pause();
      setPlaying(false);
    }
  }

  function seekTo(t: number) {
    const a = audioRef.current;
    if (a) a.currentTime = t;
    setCurrentTime(t);
  }

  // Notes within the highway window
  const lookAhead = 4;
  const upcoming = useMemo(() => {
    if (!allNotes.length) return [];
    return allNotes.filter((n) => n.time >= currentTime - 0.2 && n.time <= currentTime + lookAhead);
  }, [allNotes, currentTime]);

  const currentSection = useMemo(() => {
    if (!sng?.info?.sections) return null;
    return sng.info.sections.find((s) => currentTime >= s.startTime && currentTime < s.endTime) ?? null;
  }, [sng, currentTime]);

  const filteredLib = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return library;
    return library.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.artist.toLowerCase().includes(q) ||
        e.album.toLowerCase().includes(q),
    );
  }, [library, filter]);

  // ---- Render

  if (selected) {
    return (
      <PlayerView
        entry={selected}
        result={result}
        busy={busy}
        audioUrl={audioUrl}
        decodeLog={decodeLog}
        sng={sng}
        upcoming={upcoming}
        currentTime={currentTime}
        duration={duration}
        playing={playing}
        lookAhead={lookAhead}
        currentSection={currentSection}
        selectedSngIdx={selectedSngIdx}
        setSelectedSngIdx={(i) => {
          setSelectedSngIdx(i);
          seekTo(0);
        }}
        onBack={backToLibrary}
        onTogglePlay={togglePlay}
        onSeek={seekTo}
        audioRef={audioRef}
        onLoadedMetadata={(d) => setDuration(d)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      />
    );
  }

  return (
    <main className="app">
      <header className="app-header">
        <h1>PSARC Player</h1>
        <div className="folder-bar">
          <span className="folder-label">Library:</span>
          <code className="folder-path" title={settings.psarcFolder ?? "(not set)"}>
            {settings.psarcFolder ?? "(not set)"}
          </code>
          <button onClick={chooseFolder}>{settings.psarcFolder ? "Change…" : "Choose folder…"}</button>
          <button onClick={rescan} disabled={!settings.psarcFolder || scanning}>
            {scanning ? "Scanning…" : "Rescan"}
          </button>
        </div>
      </header>

      {globalError && <pre className="error-box">{globalError}</pre>}

      {!settings.psarcFolder ? (
        <div className="empty">
          <p>Choose a folder containing your Rocksmith 2014 PSARC files to get started.</p>
        </div>
      ) : scanning && library.length === 0 ? (
        <div className="empty">
          <p>Scanning {settings.psarcFolder}…</p>
        </div>
      ) : library.length === 0 ? (
        <div className="empty">
          <p>No .psarc files found in {settings.psarcFolder}.</p>
        </div>
      ) : (
        <>
          <div className="library-toolbar">
            <input
              type="text"
              placeholder="Filter by title, artist, album…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="filter-input"
            />
            <span className="library-count">
              {filteredLib.length} of {library.length}
            </span>
          </div>
          <LibraryGrid entries={filteredLib} onOpen={openEntry} />
        </>
      )}
    </main>
  );
}

function LibraryGrid({
  entries,
  onOpen,
}: {
  entries: LibraryEntry[];
  onOpen: (e: LibraryEntry) => void;
}) {
  return (
    <div className="library-grid">
      {entries.map((e) => (
        <button
          key={e.psarcPath}
          className={`song-card ${e.error ? "song-card-error" : ""}`}
          onClick={() => !e.error && onOpen(e)}
          disabled={!!e.error}
          title={e.error ?? `${e.title} — ${e.artist}`}
        >
          <div className="cover">
            {e.coverPath ? (
              <img src={convertFileSrc(e.coverPath)} alt="" loading="lazy" />
            ) : (
              <div className="cover-fallback">{e.title.slice(0, 1) || "?"}</div>
            )}
          </div>
          <div className="song-meta">
            <div className="song-title" title={e.title}>{e.title || "(unknown)"}</div>
            <div className="song-artist" title={e.artist}>{e.artist || "—"}</div>
            <div className="song-sub">
              {e.album && <span title={e.album}>{e.album}</span>}
              {e.year > 0 && <span>{e.year}</span>}
              <span>{fmtDuration(e.songLength)}</span>
            </div>
            {e.arrangementNames.length > 0 && (
              <div className="song-arrs">
                {e.arrangementNames.slice(0, 4).map((n) => (
                  <span key={n} className="arr-pill">{n}</span>
                ))}
              </div>
            )}
            {e.error && <div className="song-error">⚠ {e.error}</div>}
          </div>
        </button>
      ))}
    </div>
  );
}

function PlayerView(props: {
  entry: LibraryEntry;
  result: ExtractResult | null;
  busy: string | null;
  audioUrl: string | null;
  decodeLog: string;
  sng: Sng | undefined;
  upcoming: ParsedNote[];
  currentTime: number;
  duration: number;
  playing: boolean;
  lookAhead: number;
  currentSection: ParsedSection | null;
  selectedSngIdx: number;
  setSelectedSngIdx: (i: number) => void;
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
    entry,
    result,
    busy,
    audioUrl,
    decodeLog,
    sng,
    upcoming,
    currentTime,
    duration,
    playing,
    lookAhead,
    currentSection,
    selectedSngIdx,
    setSelectedSngIdx,
    onBack,
    onTogglePlay,
    onSeek,
    audioRef,
    onLoadedMetadata,
    onPlay,
    onPause,
    onEnded,
  } = props;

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
              Tuning [{sng.info.tuning?.join(", ")}] · {sng.info.beatCount} beats ·{" "}
              {sng.info.phraseCount} phrases · {sng.info.noteCount} notes ·{" "}
              {sng.info.levelCount} DD levels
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
          </div>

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
          </div>

          {sng?.info && (
            <ResponsiveNoteHighway
              upcoming={upcoming}
              currentTime={currentTime}
              lookAhead={lookAhead}
              chords={sng.info.chordTemplates}
            />
          )}

          {decodeLog && (
            <details className="decoder-log">
              <summary>Decoder log</summary>
              <pre>{decodeLog}</pre>
            </details>
          )}
        </>
      )}
    </main>
  );
}

function ResponsiveNoteHighway(props: {
  upcoming: ParsedNote[];
  currentTime: number;
  lookAhead: number;
  chords: ChordTemplate[];
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(900);

  useEffect(() => {
    if (!containerRef.current) return;
    const el = containerRef.current;
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const w = Math.max(400, Math.floor(e.contentRect.width));
        setWidth(w);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div className="highway-container" ref={containerRef}>
      <NoteHighway width={width} {...props} />
    </div>
  );
}

function NoteHighway({
  upcoming,
  currentTime,
  lookAhead,
  chords,
  width,
}: {
  upcoming: ParsedNote[];
  currentTime: number;
  lookAhead: number;
  chords: ChordTemplate[];
  width: number;
}) {
  const height = 320;
  const padding = 50;
  const stringCount = 6;
  const stringGap = (height - 60) / (stringCount + 1);

  function xForTime(t: number) {
    const ratio = (t - currentTime) / lookAhead;
    return padding + ratio * (width - padding - 30);
  }

  // String index in SNG: 0 = low E (thickest). We render low E at the bottom.
  function yForString(s: number) {
    const flipped = stringCount - 1 - s;
    return 30 + (flipped + 1) * stringGap;
  }

  return (
    <svg
      width={width}
      height={height}
      style={{ background: "#111", borderRadius: 8, display: "block" }}
    >
      {/* String lines */}
      {Array.from({ length: stringCount }).map((_, i) => (
        <line
          key={i}
          x1={0}
          x2={width}
          y1={yForString(i)}
          y2={yForString(i)}
          stroke={STRING_COLORS[i]}
          strokeOpacity={0.3}
          strokeWidth={1}
        />
      ))}

      {/* String labels */}
      {Array.from({ length: stringCount }).map((_, i) => (
        <text
          key={`l${i}`}
          x={8}
          y={yForString(i) + 4}
          fontSize={12}
          fill={STRING_COLORS[i]}
          fontWeight="bold"
        >
          {STRING_NAMES[i]}
        </text>
      ))}

      {/* Play head */}
      <line
        x1={padding}
        x2={padding}
        y1={0}
        y2={height}
        stroke="#fff"
        strokeOpacity={0.7}
        strokeWidth={2}
      />

      {/* Notes */}
      {upcoming.map((n, idx) => (
        <NoteGlyph
          key={idx}
          n={n}
          x={xForTime(n.time)}
          xEnd={xForTime(n.time + n.sustain)}
          y={yForString(n.string)}
          dimmed={xForTime(n.time) < padding - 30}
          chords={chords}
        />
      ))}

      {/* Legend */}
      <g transform={`translate(${padding}, ${height - 14})`} fontSize={10} fill="#777">
        <text x={0} y={0}>h hammer-on</text>
        <text x={86} y={0}>p pull-off</text>
        <text x={158} y={0}>T tap</text>
        <text x={196} y={0}>→ slide</text>
        <text x={246} y={0}>b bend</text>
        <text x={296} y={0}>◇ harmonic</text>
        <text x={368} y={0} fill="#999">~~ vibrato</text>
        <text x={432} y={0} fill="#999">┄ palm mute</text>
        <text x={510} y={0} fill="#999">X mute</text>
      </g>
    </svg>
  );
}

/**
 * Renders a single note with all of its technique decorations:
 *   - sustain bar (solid / dashed for palm-mute / sinusoid for vibrato /
 *     zig-zag for tremolo)
 *   - shape: circle by default, diamond for harmonic / pinch harmonic
 *   - mute → "X" instead of fret number
 *   - HO/PO/Tap/Slap/Pop label above note
 *   - chord name above note (when chord)
 *   - slide → arrow + target fret
 *   - bend → "b½" / "b1" / "b1½" annotation
 *   - accent → thick white border
 */
function NoteGlyph({
  n,
  x,
  xEnd,
  y,
  dimmed,
  chords,
}: {
  n: ParsedNote;
  x: number;
  xEnd: number;
  y: number;
  dimmed: boolean;
  chords: ChordTemplate[];
}) {
  if (n.string < 0 || n.string > 5) return null;
  const color = STRING_COLORS[n.string];
  const f = n.flags;
  const isChord = n.chordId >= 0 && !!chords[n.chordId];
  const sustainW = n.sustain > 0 ? Math.max(0, xEnd - x) : 0;
  const muted = f.fretHandMute || f.mute;

  // ----- sustain bar styling (mutually exclusive based on flag priority) -----
  let sustainEl: React.ReactNode = null;
  if (sustainW > 1) {
    if (f.tremolo) {
      const segs = Math.max(2, Math.floor(sustainW / 8));
      const dx = sustainW / segs;
      const segments = Array.from(
        { length: segs },
        (_, i) => `L ${x + (i + 1) * dx} ${y + (i % 2 === 0 ? -4 : 4)}`,
      ).join(" ");
      sustainEl = (
        <path
          d={`M ${x} ${y} ${segments}`}
          stroke={color}
          strokeWidth={2}
          fill="none"
          opacity={0.75}
        />
      );
    } else if (f.vibrato) {
      const samples = Math.max(8, Math.floor(sustainW / 4));
      const pts: string[] = [];
      for (let i = 0; i <= samples; i++) {
        const tx = x + (i / samples) * sustainW;
        const ty = y + Math.sin((i / samples) * Math.PI * 6) * 3.5;
        pts.push(`${i === 0 ? "M" : "L"} ${tx} ${ty}`);
      }
      sustainEl = (
        <path d={pts.join(" ")} stroke={color} strokeWidth={2.5} fill="none" opacity={0.8} />
      );
    } else if (f.palmMute) {
      sustainEl = (
        <rect
          x={x}
          y={y - 3}
          width={sustainW}
          height={6}
          fill="none"
          stroke={color}
          strokeWidth={2}
          strokeDasharray="4 3"
          opacity={0.7}
          rx={2}
        />
      );
    } else {
      sustainEl = (
        <rect
          x={x}
          y={y - 5}
          width={sustainW}
          height={10}
          fill={color}
          opacity={muted ? 0.2 : 0.4}
          rx={2}
        />
      );
    }
  }

  // ----- slide overlay (replaces the solid sustain when slide flag set) -----
  let slideEl: React.ReactNode = null;
  const slideTarget =
    f.slide && n.slideTo != null
      ? n.slideTo
      : f.slideUnpitch && n.slideUnpitchTo != null
      ? n.slideUnpitchTo
      : null;
  if (slideTarget != null) {
    const endX = sustainW > 8 ? x + sustainW : x + 32;
    slideEl = (
      <g>
        <line
          x1={x + 12}
          y1={y}
          x2={endX - 6}
          y2={y}
          stroke={color}
          strokeWidth={2}
          strokeDasharray={f.slideUnpitch ? "3 2" : undefined}
          opacity={0.95}
        />
        <polygon
          points={`${endX},${y} ${endX - 7},${y - 4} ${endX - 7},${y + 4}`}
          fill={color}
          opacity={0.95}
        />
        <text x={endX + 4} y={y + 4} fontSize={10} fill={color} fontWeight="bold">
          {slideTarget}
        </text>
      </g>
    );
    // If a slide arrow is drawn, suppress the plain solid-bar sustain so they
    // don't stack on top of each other. Wave/zigzag styles still take priority.
    if (!f.tremolo && !f.vibrato && !f.palmMute) sustainEl = null;
  }

  // ----- note shape -----
  const isHarmonic = f.harmonic || f.pinchHarmonic;
  const r = isChord ? 13 : 11;
  let shapeEl: React.ReactNode;
  if (isHarmonic) {
    shapeEl = (
      <rect
        x={x - r}
        y={y - r}
        width={r * 2}
        height={r * 2}
        fill={f.pinchHarmonic ? "#fff" : color}
        stroke={color}
        strokeWidth={f.pinchHarmonic ? 2 : 1.5}
        transform={`rotate(45 ${x} ${y})`}
      />
    );
  } else {
    shapeEl = (
      <circle
        cx={x}
        cy={y}
        r={r}
        fill={muted ? "#222" : color}
        stroke={f.accent ? "#fff" : isChord ? "#fff" : muted ? color : "none"}
        strokeWidth={f.accent ? 2.5 : isChord ? 1.5 : muted ? 1.5 : 0}
      />
    );
  }

  // ----- fret label (X for mute, otherwise fret number) -----
  const fretText = muted ? "X" : String(n.fret);

  // ----- top label (priority: technique > chord name) -----
  let topLabel: { text: string; color: string } | null = null;
  if (f.hammerOn) topLabel = { text: "h", color: "#7df" };
  else if (f.pullOff) topLabel = { text: "p", color: "#7df" };
  else if (f.tap) topLabel = { text: "T", color: "#fea" };
  else if (f.slap) topLabel = { text: "S", color: "#fea" };
  else if (f.pluck) topLabel = { text: "P", color: "#fea" };
  else if (isChord && chords[n.chordId]?.name)
    topLabel = { text: chords[n.chordId].name, color: "#fff" };

  // ----- bend amount -----
  let bendStr: string | null = null;
  if (f.bend && n.bend > 0) {
    const v = n.bend;
    bendStr =
      v === 0.5 ? "b½" : v === 1 ? "b1" : v === 1.5 ? "b1½" : v === 2 ? "b2" : `b${v.toFixed(1)}`;
  }

  return (
    <g opacity={dimmed ? 0.35 : 1}>
      {sustainEl}
      {slideEl}
      {shapeEl}
      <text
        x={x}
        y={y + 4}
        fontSize={12}
        textAnchor="middle"
        fill={muted ? "#aaa" : "#000"}
        fontWeight="bold"
      >
        {fretText}
      </text>
      {topLabel && (
        <text
          x={x}
          y={y - 16}
          fontSize={11}
          textAnchor="middle"
          fill={topLabel.color}
          fontWeight={600}
          opacity={0.95}
        >
          {topLabel.text}
        </text>
      )}
      {bendStr && (
        <text x={x + 14} y={y - 8} fontSize={10} fill="#fc8" fontWeight={700}>
          {bendStr}
        </text>
      )}
    </g>
  );
}

export default App;
