import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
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

// Standard tuning open-string MIDI notes, low→high (index 0 = thickest).
// Guitar starts at E2 (40); bass is one octave lower starting at E1 (28).
const GUITAR_BASE_MIDI = [40, 45, 50, 55, 59, 64]; // E2 A2 D3 G3 B3 E4
const BASS_BASE_MIDI = [28, 33, 38, 43]; // E1 A1 D2 G2
const NOTE_SHARPS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const NOTE_FLATS = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

// Tunings with downward (negative) offsets are conventionally written with
// flats — Eb Standard's open low string is Eb, not D#. Tunings that go up are
// written with sharps. When everything's natural, either spelling works and
// we default to sharps (which is what naturals share anyway).
function shouldUseFlats(tuning: number[] | undefined): boolean {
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
function noteForString(s: number, tuning: number[] | undefined): string {
  const base = tuning && tuning.length <= 4 ? BASS_BASE_MIDI : GUITAR_BASE_MIDI;
  if (s < 0 || s >= base.length) return "";
  const offset = tuning && tuning[s] != null ? tuning[s] : 0;
  const midi = base[s] + offset;
  const idx = ((midi % 12) + 12) % 12;
  return shouldUseFlats(tuning) ? NOTE_FLATS[idx] : NOTE_SHARPS[idx];
}

function stringCountForTuning(tuning: number[] | undefined): number {
  if (tuning && tuning.length === 4) return 4;
  return 6;
}

// Recognize common named tunings so we can show "Drop D" / "Eb Standard" /
// "DADGAD" instead of just a list of offsets.
function tuningLabel(tuning: number[] | undefined): string {
  if (!tuning || tuning.length === 0) return "?";
  const isBass = tuning.length <= 4;
  const eq = (a: number[]) => a.length === tuning.length && a.every((v, i) => v === tuning[i]);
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
  const [scanProgress, setScanProgress] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);
  const [filter, setFilter] = useState("");
  const [globalError, setGlobalError] = useState<string | null>(null);

  // Player state (only meaningful when an entry is selected)
  const [selected, setSelected] = useState<LibraryEntry | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractResult | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [selectedSngIdx, setSelectedSngIdx] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Captures the library's scroll position when the user opens a song so we
  // can drop them back at the same spot when they hit "← Library". Saved on
  // open (synchronously, before the view swaps) and restored in a layout
  // effect once the library is back in the DOM.
  const libraryScrollRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  // Difficulty filter — null means "show full max-DD chart". Otherwise notes
  // are filtered to those whose stored DD level is <= this value.
  const [maxLevel, setMaxLevel] = useState<number | null>(null);
  // Playback speed multiplier. Modern browsers preserve pitch automatically
  // (preservesPitch defaults to true) so 0.5×–1.5× stays musical.
  const [speed, setSpeed] = useState(1);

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
    setScanProgress({ current: 0, total: 0, label: "Starting…" });
    setGlobalError(null);
    try {
      const lib = await invoke<LibraryEntry[]>("scan_library", { folder });
      setLibrary(lib);
    } catch (e: any) {
      setGlobalError(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
    } finally {
      setScanning(false);
      setScanProgress(null);
    }
  }

  // Scan progress events from the worker (one per PSARC processed). The Rust
  // backend forwards these as the "library://scan-progress" event.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen<{
      type: string;
      current?: number;
      total?: number;
      path?: string;
      title?: string | null;
      artist?: string | null;
    }>("library://scan-progress", (event) => {
      const p = event.payload;
      const current = p.current ?? 0;
      const total = p.total ?? 0;
      let label = "Scanning…";
      if (p.type === "scanning" && p.path) {
        const base = p.path.split(/[\\/]/).pop() || p.path;
        label = `Reading ${base}`;
      } else if (p.type === "scanned" && (p.title || p.path)) {
        label = p.title
          ? `${p.title}${p.artist ? ` — ${p.artist}` : ""}`
          : (p.path || "").split(/[\\/]/).pop() || "";
      } else if (p.type === "start" && total) {
        label = `Found ${total} PSARC files`;
      }
      setScanProgress({ current, total, label });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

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
    libraryScrollRef.current = window.scrollY;
    setSelected(entry);
    setResult(null);
    setAudioUrl(null);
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
          setAudioUrl(convertFileSrc(d.audio_path));
        } catch (e: any) {
          setGlobalError(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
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
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  }

  // Restore the saved library scroll position whenever we land back on the
  // library view. useLayoutEffect runs after DOM mutations but before paint,
  // so the user never sees a brief flash at the top of the list.
  useLayoutEffect(() => {
    if (selected === null) {
      window.scrollTo(0, libraryScrollRef.current);
    }
  }, [selected]);

  // The note highway reads audio.currentTime directly inside its own rAF loop
  // (mutating SVG attributes via refs), so React doesn't need a 60Hz tick.
  // We still want the time label and seek slider to advance smoothly, but at
  // ~10Hz that's plenty — slider has no notes to align with.
  useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => {
      if (audioRef.current) setCurrentTime(audioRef.current.currentTime);
    }, 100);
    return () => window.clearInterval(id);
  }, [playing]);

  // Apply playback rate to the audio element. Re-runs when audioUrl changes
  // so the speed sticks across arrangement / song switches.
  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = speed;
  }, [speed, audioUrl]);

  const sng = result?.parsed.sngs[selectedSngIdx];
  const rawNotes = sng?.info?.notes ?? [];
  // Highest stored DD level in the chart — used as the upper bound of the
  // difficulty slider and as the default ("show everything").
  const maxAvailableLevel = useMemo(() => {
    let m = 0;
    for (const n of rawNotes) if (n.level > m) m = n.level;
    return m;
  }, [rawNotes]);
  const allNotes = useMemo(() => {
    if (maxLevel == null || maxLevel >= maxAvailableLevel) return rawNotes;
    return rawNotes.filter((n) => n.level <= maxLevel);
  }, [rawNotes, maxLevel, maxAvailableLevel]);

  // Reset the slider to "full chart" when the arrangement changes.
  useEffect(() => {
    setMaxLevel(null);
  }, [selectedSngIdx, result]);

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

  // The highway pre-renders the entire chart and scrolls via transform —
  // it doesn't need a per-frame visibility filter. lookAhead is the time
  // window from the playhead to the right edge of the highway.
  const lookAhead = 4;
  const allBeats = sng?.info?.beats ?? [];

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
        sng={sng}
        notes={allNotes}
        beats={allBeats}
        currentTime={currentTime}
        duration={duration}
        playing={playing}
        lookAhead={lookAhead}
        currentSection={currentSection}
        selectedSngIdx={selectedSngIdx}
        setSelectedSngIdx={setSelectedSngIdx}
        maxLevel={maxLevel}
        setMaxLevel={setMaxLevel}
        speed={speed}
        setSpeed={setSpeed}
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

      {scanning && scanProgress && (
        <div className="scan-progress">
          <div className="scan-progress-bar">
            <div
              className="scan-progress-fill"
              style={{
                width: scanProgress.total > 0
                  ? `${Math.round((scanProgress.current / scanProgress.total) * 100)}%`
                  : "0%",
              }}
            />
          </div>
          <div className="scan-progress-label">
            {scanProgress.total > 0
              ? `${scanProgress.current} / ${scanProgress.total} · ${scanProgress.label}`
              : scanProgress.label}
          </div>
        </div>
      )}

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
  sng: Sng | undefined;
  notes: ParsedNote[];
  beats: ParsedBeat[];
  currentTime: number;
  duration: number;
  playing: boolean;
  lookAhead: number;
  currentSection: ParsedSection | null;
  selectedSngIdx: number;
  setSelectedSngIdx: (i: number) => void;
  maxLevel: number | null;
  setMaxLevel: (n: number | null) => void;
  speed: number;
  setSpeed: (s: number) => void;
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
    sng,
    notes,
    beats,
    currentTime,
    duration,
    playing,
    lookAhead,
    currentSection,
    selectedSngIdx,
    setSelectedSngIdx,
    maxLevel,
    setMaxLevel,
    speed,
    setSpeed,
    onBack,
    onTogglePlay,
    onSeek,
    audioRef,
    onLoadedMetadata,
    onPlay,
    onPause,
    onEnded,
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

          {sng?.info && (
            <ResponsiveNoteHighway
              notes={notes}
              beats={beats}
              lookAhead={lookAhead}
              chords={sng.info.chordTemplates}
              tuning={sng.info.tuning}
              audioRef={audioRef}
              onSeek={onSeek}
            />
          )}
        </>
      )}
    </main>
  );
}

function ResponsiveNoteHighway(props: {
  notes: ParsedNote[];
  beats: ParsedBeat[];
  lookAhead: number;
  chords: ChordTemplate[];
  tuning: number[] | undefined;
  audioRef: React.MutableRefObject<HTMLAudioElement | null>;
  onSeek: (t: number) => void;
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
      <CanvasNoteHighway width={width} {...props} />
    </div>
  );
}

// ---------- Canvas2D drawing helpers ----------
// All highway rendering is imperative: clear-the-canvas → walk the visible
// slice of notes/beats → draw each glyph once. With Canvas2D backed by
// Skia/GPU, this comfortably handles thousands of glyphs at 60fps and gives
// us crisp text (no SVG sub-pixel re-rasterization) and pixel-perfect
// motion. Off-screen notes are culled by a single time-window check.

const HIGHWAY_FONT = 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif';
// Monospaced family chosen for digit clarity at small sizes — every glyph
// occupies the same advance, so "10", "12", "22" render with consistent
// stroke weight and never look squeezed. Modern OS shells ship at least
// one of these out of the box.
const FRET_FONT = 'ui-monospace, "SF Mono", "Cascadia Mono", "Consolas", "Menlo", monospace';

// Highlighting state for a note (or beat / diagram) based on where its x
// range sits relative to the playhead. Sharp boundaries — no fade in /
// fade out — except for the "sustaining" state, where alpha fades smoothly
// across the held duration so a long note dims to passed by the time the
// sustain ends.
//   upcoming   → 0.7α, colored
//   flash      → 1.0α, white shape (the strike moment)
//   sustaining → fades 1.0α → 0.2α across sustain, white shape held
//   passed     → 0.18α, colored
type NoteState = "upcoming" | "flash" | "sustaining" | "passed";

interface Highlight {
  state: NoteState;
  alpha: number;
}

const FLASH_HALF_WIDTH = 10; // ±10px around the playhead = the "strike" window
const SUSTAIN_END_ALPHA = 0.2; // alpha at the end of the sustain fade
const BEND_PX_PER_STEP = 9; // vertical rise per "step" (whole-tone) of bend

// xStart = where the note's head currently sits on screen,
// xEnd   = where the sustain ends on screen (== xStart for things without sustain).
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

  // ----- bend curve (replaces the sustain bar when bendPoints are present).
  // The curve traces the actual pitch trajectory: each bendPoint's `step`
  // (whole-tones bent up) becomes vertical pixels above the string line. -----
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

  // ----- fret numeral. Three layered tricks for crisp, readable digits:
  //   1. Tabular monospace font — uniform digit widths, optimized for glyphs
  //      like "10", "12", "22" so they never look squeezed.
  //   2. 17px / 800 weight — large and chunky enough that motion blur and
  //      anti-aliasing can't degrade the strokes.
  //   3. Thick opaque black halo + soft drop shadow under the white fill
  //      give the digit two layers of contrast against any string color.
  //
  // On flashed/sustaining (white) shapes we flip to black fill with no halo
  // since the white circle is already maximum contrast.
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
    // Soft black drop shadow — a subtle glow under the digit so it pops
    // off saturated colors. Shadow is reset immediately after.
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.85)";
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 1;
    // Stroke first (carries the halo), fill on top (the white digit).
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

  // ----- bend amount label — anchored to the curve's peak so the label
  // travels with the visual rise rather than floating above the original note.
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
 * skipped (off-screen culling). The render cost scales with how many
 * notes are *visible*, not how many exist in the chart.
 */
function CanvasNoteHighway({
  notes,
  beats,
  lookAhead,
  chords,
  width,
  tuning,
  audioRef,
  onSeek,
}: {
  notes: ParsedNote[];
  beats: ParsedBeat[];
  lookAhead: number;
  chords: ChordTemplate[];
  width: number;
  tuning: number[] | undefined;
  audioRef: React.MutableRefObject<HTMLAudioElement | null>;
  onSeek: (t: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const height = 400;
  const playheadX = Math.max(80, Math.min(Math.floor(width / 4), width - 120));
  const xRangeEnd = width - 30;
  const stringTop = 80;
  const legendBottom = 26;
  const stringCount = stringCountForTuning(tuning);
  const stringGap = (height - stringTop - legendBottom) / (stringCount + 1);
  const pxPerSec = (xRangeEnd - playheadX) / lookAhead;
  const stringAreaTop = stringTop + stringGap;
  const stringAreaBottom = stringTop + stringCount * stringGap;
  // How much *time* fits in the passed-notes strip, used for the time-window
  // cull (notes earlier than t-leftWindow can never be on-screen).
  const leftWindow = playheadX / pxPerSec;

  // Stable ref for click-to-seek — avoids re-binding the click handler on
  // each width change.
  const pxPerSecRef = useRef(pxPerSec);
  pxPerSecRef.current = pxPerSec;
  const playheadXRef = useRef(playheadX);
  playheadXRef.current = playheadX;

  function yForString(s: number) {
    const flipped = stringCount - 1 - s;
    return stringTop + (flipped + 1) * stringGap;
  }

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

      // Clear background
      ctx.fillStyle = "#111";
      ctx.fillRect(0, 0, width, height);

      // Visible time range with a small buffer for sustains crossing the edge
      const tMin = t - leftWindow - 0.5;
      const tMax = t + lookAhead + 0.5;

      // Time → integer screen pixel (rounding kills sub-pixel text blur)
      const xForTime = (time: number) =>
        Math.round(playheadX + (time - t) * pxPerSec);

      // ----- Chord diagram band (greedy non-overlap, visible window only) -----
      // Each diagram inherits the highlighting state of its anchor note —
      // upcoming/flash/passed — so the band tracks the playhead crisply.
      const diagramWidth = 50;
      const diagramHeight = 56;
      let lastRight = -Infinity;
      for (let i = 0; i < notes.length; i++) {
        const n = notes[i];
        if (n.time > tMax) break;
        if (n.time < tMin || n.chordId < 0) continue;
        const tpl = chords[n.chordId];
        if (!tpl) continue;
        const cx = xForTime(n.time);
        const left = cx - diagramWidth / 2;
        if (left < lastRight + 6) continue;
        ctx.save();
        ctx.globalAlpha = highlightForX(cx, cx, playheadX).alpha;
        drawChordDiagram(ctx, left, 6, diagramWidth, diagramHeight, tpl, stringCount);
        ctx.restore();
        lastRight = left + diagramWidth;
      }

      // ----- Beat lines + measure numbers (state-aware alpha) -----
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
        ctx.moveTo(x, stringAreaTop - 4);
        ctx.lineTo(x, stringAreaBottom + 4);
        ctx.stroke();
        ctx.setLineDash([]);
        if (isDownbeat) {
          ctx.font = `9px ${HIGHWAY_FONT}`;
          ctx.fillStyle = "#777";
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
          ctx.fillText(`${b.measure + 1}`, x + 3, stringAreaTop - 8);
        }
        ctx.restore();
      }

      // ----- Notes (chord-expanded). Four-state highlighting:
      //   upcoming   → 0.7α  (slightly dim, colored)
      //   flash      → 1.0α  + white shape (the "strike" moment)
      //   sustaining → fades 1.0α → 0.2α across the held duration (white shape)
      //   passed     → 0.18α (very dim, colored)
      for (let i = 0; i < notes.length; i++) {
        const n = notes[i];
        if (n.time > tMax) break;
        if (n.time + n.sustain < tMin) continue;
        const x = xForTime(n.time);
        const xEnd = xForTime(n.time + n.sustain);
        const tpl = n.chordId >= 0 ? chords[n.chordId] : undefined;
        const hl = highlightForX(x, xEnd, playheadX);

        ctx.save();
        ctx.globalAlpha = hl.alpha;

        if (!tpl) {
          drawNote(ctx, n, x, xEnd, yForString(n.string), false, null, null, hl.state, pxPerSec);
        } else {
          const stringsInChord: number[] = [];
          for (let s = 0; s < 6; s++) if (tpl.frets[s] >= 0) stringsInChord.push(s);
          if (stringsInChord.length === 0) {
            drawNote(
              ctx,
              n,
              x,
              xEnd,
              yForString(n.string),
              true,
              tpl.name || null,
              null,
              hl.state,
              pxPerSec,
            );
          } else {
            const topString = Math.max(...stringsInChord);
            for (const s of stringsInChord) {
              const label = s === topString ? tpl.name || "" : null;
              drawNote(
                ctx,
                n,
                x,
                xEnd,
                yForString(s),
                true,
                label,
                { string: s, fret: tpl.frets[s] },
                hl.state,
                pxPerSec,
              );
            }
          }
        }

        ctx.restore();
      }

      // ----- String lines (always full brightness — they're orientation rails) -----
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      for (let i = 0; i < stringCount; i++) {
        const sy = yForString(i);
        ctx.strokeStyle = STRING_COLORS[i] + "4d";
        ctx.beginPath();
        ctx.moveTo(0, sy);
        ctx.lineTo(width, sy);
        ctx.stroke();
      }

      // ----- String labels -----
      ctx.font = `bold 12px ${HIGHWAY_FONT}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      for (let i = 0; i < stringCount; i++) {
        ctx.fillStyle = STRING_COLORS[i];
        ctx.fillText(noteForString(i, tuning), 8, yForString(i) + 4);
      }

      // ----- Playhead -----
      ctx.strokeStyle = "rgba(255,255,255,0.85)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(playheadX, stringAreaTop - 12);
      ctx.lineTo(playheadX, stringAreaBottom + 12);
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
    // yForString closes over stringCount + stringGap; both already in deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    notes,
    beats,
    chords,
    width,
    height,
    tuning,
    lookAhead,
    audioRef,
    playheadX,
    pxPerSec,
    stringCount,
    stringGap,
    stringAreaTop,
    stringAreaBottom,
    leftWindow,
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

export default App;
