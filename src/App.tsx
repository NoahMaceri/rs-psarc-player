import { useEffect, useMemo, useRef, useState } from "react";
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
  const [decodeLog, setDecodeLog] = useState<string>("");
  const [selectedSngIdx, setSelectedSngIdx] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  // Difficulty filter — null means "show full max-DD chart". Otherwise notes
  // are filtered to those whose stored DD level is <= this value.
  const [maxLevel, setMaxLevel] = useState<number | null>(null);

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

  // Notes within the highway window
  const lookAhead = 4;
  const upcoming = useMemo(() => {
    if (!allNotes.length) return [];
    return allNotes.filter((n) => n.time >= currentTime - 0.2 && n.time <= currentTime + lookAhead);
  }, [allNotes, currentTime]);

  const upcomingBeats = useMemo(() => {
    const beats = sng?.info?.beats;
    if (!beats || !beats.length) return [];
    return beats.filter((b) => b.time >= currentTime - 0.2 && b.time <= currentTime + lookAhead);
  }, [sng, currentTime]);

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
        upcomingBeats={upcomingBeats}
        currentTime={currentTime}
        duration={duration}
        playing={playing}
        lookAhead={lookAhead}
        currentSection={currentSection}
        selectedSngIdx={selectedSngIdx}
        setSelectedSngIdx={setSelectedSngIdx}
        maxLevel={maxLevel}
        setMaxLevel={setMaxLevel}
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
  decodeLog: string;
  sng: Sng | undefined;
  upcoming: ParsedNote[];
  upcomingBeats: ParsedBeat[];
  currentTime: number;
  duration: number;
  playing: boolean;
  lookAhead: number;
  currentSection: ParsedSection | null;
  selectedSngIdx: number;
  setSelectedSngIdx: (i: number) => void;
  maxLevel: number | null;
  setMaxLevel: (n: number | null) => void;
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
    upcomingBeats,
    currentTime,
    duration,
    playing,
    lookAhead,
    currentSection,
    selectedSngIdx,
    setSelectedSngIdx,
    maxLevel,
    setMaxLevel,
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
              {upcoming.length > 0
                ? `${sng.info.noteCount} notes (max DD: ${sng.info.maxDifficulty})`
                : `${sng.info.noteCount} notes`}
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
              upcoming={upcoming}
              upcomingBeats={upcomingBeats}
              currentTime={currentTime}
              lookAhead={lookAhead}
              chords={sng.info.chordTemplates}
              tuning={sng.info.tuning}
              onSeek={onSeek}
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
  upcomingBeats: ParsedBeat[];
  currentTime: number;
  lookAhead: number;
  chords: ChordTemplate[];
  tuning: number[] | undefined;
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
      <NoteHighway width={width} {...props} />
    </div>
  );
}

/**
 * Tiny fretboard diagram showing the chord shape: strings vertical, frets
 * horizontal, dots with finger numbers at fingered positions, X / O above
 * the nut for muted / open strings.
 *
 * `frets` and `fingers` are 6-element arrays from the SNG ChordTemplate.
 *   frets[s]:  -1 = unplayed, 0 = open, N = pressed at fret N
 *   fingers[s]: -1 = unspecified, 1..4 = which finger
 *
 * For chords whose lowest fingered fret is >4 we shift the fretboard window
 * to start at that fret, with a small "5fr" annotation to the left.
 */
function ChordDiagram({
  x,
  y,
  width: w,
  height: h,
  tpl,
  stringCount,
  opacity,
}: {
  x: number;
  y: number;
  width: number;
  height: number;
  tpl: ChordTemplate;
  stringCount: number;
  opacity: number;
}) {
  const frets = tpl.frets ?? [];
  const fingers = tpl.fingers ?? [];
  // Render only the strings the chart actually uses (4 for bass, 6 for guitar).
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

  const stringX = (s: number) => s * gap;

  return (
    <g transform={`translate(${x}, ${y})`} opacity={opacity}>
      {/* Chord name */}
      {tpl.name && (
        <text
          x={w / 2}
          y={9}
          fontSize={11}
          fontWeight={600}
          textAnchor="middle"
          fill="#fff"
          pointerEvents="none"
        >
          {tpl.name}
        </text>
      )}

      {/* X / O markers above the nut */}
      {Array.from({ length: N }).map((_, s) => {
        const f = frets[s];
        if (f === undefined || f === -1) {
          return (
            <text
              key={`x${s}`}
              x={stringX(s)}
              y={bodyTop - 1}
              fontSize={9}
              textAnchor="middle"
              fill="#888"
              pointerEvents="none"
            >
              ×
            </text>
          );
        }
        if (f === 0) {
          return (
            <circle
              key={`o${s}`}
              cx={stringX(s)}
              cy={bodyTop - 4}
              r={2.5}
              fill="none"
              stroke="#aaa"
              strokeWidth={1}
              pointerEvents="none"
            />
          );
        }
        return null;
      })}

      {/* Frets (horizontal lines). Top line is the nut — thicker when at fret 1. */}
      {Array.from({ length: fretsToShow + 1 }).map((_, i) => {
        const yLine = bodyTop + i * fretSpacing;
        const isNut = i === 0 && startFret === 1;
        return (
          <line
            key={`f${i}`}
            x1={0}
            x2={(N - 1) * gap}
            y1={yLine}
            y2={yLine}
            stroke="#888"
            strokeWidth={isNut ? 2 : 0.6}
            pointerEvents="none"
          />
        );
      })}

      {/* Strings (vertical lines) */}
      {Array.from({ length: N }).map((_, s) => (
        <line
          key={`s${s}`}
          x1={stringX(s)}
          x2={stringX(s)}
          y1={bodyTop}
          y2={bodyTop + fretsToShow * fretSpacing}
          stroke="#888"
          strokeWidth={0.6}
          pointerEvents="none"
        />
      ))}

      {/* Starting fret indicator (e.g. "5fr") when not at the nut */}
      {startFret > 1 && (
        <text
          x={-4}
          y={bodyTop + fretSpacing / 2 + 3}
          fontSize={8}
          textAnchor="end"
          fill="#aaa"
          pointerEvents="none"
        >
          {startFret}fr
        </text>
      )}

      {/* Dots at fingered positions */}
      {Array.from({ length: N }).map((_, s) => {
        const f = frets[s];
        if (f == null || f <= 0) return null;
        const fretIdx = f - startFret;
        if (fretIdx < 0 || fretIdx >= fretsToShow) return null;
        const cx = stringX(s);
        const cy = bodyTop + fretIdx * fretSpacing + fretSpacing / 2;
        const finger = fingers[s];
        return (
          <g key={`d${s}`} pointerEvents="none">
            <circle cx={cx} cy={cy} r={4.5} fill="#fff" />
            {finger >= 1 && finger <= 4 && (
              <text
                x={cx}
                y={cy + 3}
                fontSize={7}
                textAnchor="middle"
                fill="#000"
                fontWeight={700}
              >
                {finger}
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

function NoteHighway({
  upcoming,
  upcomingBeats,
  currentTime,
  lookAhead,
  chords,
  width,
  tuning,
  onSeek,
}: {
  upcoming: ParsedNote[];
  upcomingBeats: ParsedBeat[];
  currentTime: number;
  lookAhead: number;
  chords: ChordTemplate[];
  width: number;
  tuning: number[] | undefined;
  onSeek: (t: number) => void;
}) {
  // Layout: y=0..70 is the "chord diagrams" band, y=20 has measure numbers,
  // y=80..stringBottom holds the strings, last 26px at the bottom hold the
  // legend.
  const height = 400;
  const padding = 56;
  const xRangeEnd = width - 30;
  const stringTop = 80;
  const legendBottom = 26;
  // Bass charts have 4 strings; standard guitar 6. The dynamic count keeps
  // bass tabs from rendering 2 unused string lines on top.
  const stringCount = stringCountForTuning(tuning);
  const stringGap = (height - stringTop - legendBottom) / (stringCount + 1);

  function xForTime(t: number) {
    const ratio = (t - currentTime) / lookAhead;
    return padding + ratio * (xRangeEnd - padding);
  }
  function timeForX(px: number) {
    const ratio = (px - padding) / (xRangeEnd - padding);
    return currentTime + ratio * lookAhead;
  }

  // Opacity ramp keyed off distance from the playhead. Notes are slightly
  // subdued while upcoming, brighten ("light up") as they cross the playhead,
  // and fade out once they've passed. The transitions are smooth — currentTime
  // updates per-frame via rAF so each note's x changes continuously.
  function opacityForX(x: number): number {
    const dx = x - padding; // > 0 = upcoming, < 0 = passed
    if (dx > 16) return 0.65; // upcoming — slightly darker
    if (dx > 0) return 0.65 + 0.35 * (1 - dx / 16); // ramp up to 1.0 as it approaches
    if (dx > -10) return 1; // crossing the playhead — fully lit
    if (dx > -40) return 1 - 0.7 * ((-dx - 10) / 30); // fade 1.0 → 0.3
    return 0.3;
  }

  // String index in SNG: 0 = low E (thickest). We render low E at the bottom.
  function yForString(s: number) {
    const flipped = stringCount - 1 - s;
    return stringTop + (flipped + 1) * stringGap;
  }
  const stringAreaTop = stringTop + stringGap;
  const stringAreaBottom = stringTop + stringCount * stringGap;

  // Pre-compute chord diagrams along the top band. Greedily skip diagrams
  // that would overlap the previous one to keep the row readable.
  const diagramWidth = 50;
  const diagramHeight = 56;
  const chordDiagrams: React.ReactNode[] = [];
  let lastDiagramRight = -1000;
  for (let i = 0; i < upcoming.length; i++) {
    const n = upcoming[i];
    if (n.chordId < 0) continue;
    const tpl = chords[n.chordId];
    if (!tpl) continue;
    const cx = xForTime(n.time);
    const left = cx - diagramWidth / 2;
    if (left < lastDiagramRight + 6) continue;
    if (cx < padding - 20 || cx > width + 10) continue;
    chordDiagrams.push(
      <ChordDiagram
        key={`cd${i}`}
        x={left}
        y={6}
        width={diagramWidth}
        height={diagramHeight}
        tpl={tpl}
        stringCount={stringCount}
        opacity={opacityForX(cx)}
      />,
    );
    lastDiagramRight = left + diagramWidth;
  }

  // Click anywhere on the highway to seek to that time.
  function onSvgClick(e: React.MouseEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    // Account for the SVG being scaled up by CSS (width: 100%).
    const cssToInternal = width / rect.width;
    const px = (e.clientX - rect.left) * cssToInternal;
    const t = timeForX(px);
    if (t >= 0) onSeek(t);
  }

  return (
    <svg
      width={width}
      height={height}
      onClick={onSvgClick}
      style={{ background: "#111", borderRadius: 8, display: "block", cursor: "pointer" }}
    >
      {/* Chord diagram strip across the top */}
      {chordDiagrams}

      {/* Beat lines: light vertical lines at every beat, brighter at downbeats.
          Drawn behind everything in the string area. */}
      {upcomingBeats.map((b, i) => {
        const x = xForTime(b.time);
        if (x < 0 || x > width) return null;
        const isDownbeat = b.measure >= 0 && b.beat === 0;
        return (
          <line
            key={`beat${i}`}
            x1={x}
            x2={x}
            y1={stringAreaTop - 4}
            y2={stringAreaBottom + 4}
            stroke={isDownbeat ? "#555" : "#262626"}
            strokeWidth={isDownbeat ? 1.4 : 1}
            strokeDasharray={isDownbeat ? undefined : "2 3"}
            pointerEvents="none"
          />
        );
      })}
      {/* Measure numbers on downbeats — placed above the string area */}
      {upcomingBeats
        .filter((b) => b.measure >= 0 && b.beat === 0)
        .map((b, i) => {
          const x = xForTime(b.time);
          if (x < padding - 10 || x > width - 10) return null;
          return (
            <text
              key={`m${i}`}
              x={x + 3}
              y={stringAreaTop - 8}
              fontSize={9}
              fill="#777"
              pointerEvents="none"
            >
              {b.measure + 1}
            </text>
          );
        })}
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

      {/* String labels — show the actual open-string note for the current
          tuning (so Drop D shows D on the low string, Eb shows Eb, etc.) */}
      {Array.from({ length: stringCount }).map((_, i) => (
        <text
          key={`l${i}`}
          x={8}
          y={yForString(i) + 4}
          fontSize={12}
          fill={STRING_COLORS[i]}
          fontWeight="bold"
        >
          {noteForString(i, tuning)}
        </text>
      ))}

      {/* Play head */}
      <line
        x1={padding}
        x2={padding}
        y1={stringAreaTop - 12}
        y2={stringAreaBottom + 12}
        stroke="#fff"
        strokeOpacity={0.7}
        strokeWidth={2}
        pointerEvents="none"
      />

      {/* Notes (chord notes are expanded to all strings of the chord template) */}
      {upcoming.flatMap((n, idx) => {
        const x = xForTime(n.time);
        const xEnd = xForTime(n.time + n.sustain);
        const opacity = opacityForX(x);
        const tpl = n.chordId >= 0 ? chords[n.chordId] : undefined;

        // Single (non-chord) note: render as before.
        if (!tpl) {
          return [
            <NoteGlyph
              key={`n${idx}`}
              n={n}
              x={x}
              xEnd={xEnd}
              y={yForString(n.string)}
              opacity={opacity}
              chordLabel={null}
              fretOverride={null}
            />,
          ];
        }

        // Chord: render one circle per string in the chord template that has
        // a fret >= 0. The chord name only renders above the topmost string.
        const stringsInChord: number[] = [];
        for (let s = 0; s < 6; s++) {
          if (tpl.frets[s] >= 0) stringsInChord.push(s);
        }
        if (stringsInChord.length === 0) {
          return [
            <NoteGlyph
              key={`n${idx}`}
              n={n}
              x={x}
              xEnd={xEnd}
              y={yForString(n.string)}
              opacity={opacity}
              chordLabel={tpl.name || null}
              fretOverride={null}
            />,
          ];
        }
        // Topmost string = highest s value (rendered at the top of the highway).
        const topString = Math.max(...stringsInChord);
        return stringsInChord.map((s) => (
          <NoteGlyph
            key={`n${idx}-${s}`}
            n={n}
            x={x}
            xEnd={xEnd}
            y={yForString(s)}
            opacity={opacity}
            chordLabel={s === topString ? tpl.name || "" : null}
            fretOverride={{ string: s, fret: tpl.frets[s] }}
          />
        ));
      })}

      {/* Legend */}
      <g transform={`translate(${padding}, ${height - 8})`} fontSize={10} fill="#777" pointerEvents="none">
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
  opacity,
  chordLabel,
  fretOverride,
}: {
  n: ParsedNote;
  x: number;
  xEnd: number;
  y: number;
  // 0..1 — the parent computes this from the note's distance to the playhead
  // so notes brighten as they cross and fade after passing.
  opacity: number;
  // When this glyph is part of a chord expansion, the parent passes the
  // resolved label here (null = don't render a top label, "" = chord but
  // not the topmost string).
  chordLabel: string | null;
  // For chord expansion the parent overrides which string/fret this glyph
  // renders so the original record's `string`/`fret` are ignored.
  fretOverride: { string: number; fret: number } | null;
}) {
  const renderString = fretOverride ? fretOverride.string : n.string;
  const renderFret = fretOverride ? fretOverride.fret : n.fret;
  if (renderString < 0 || renderString > 5) return null;
  const color = STRING_COLORS[renderString];
  const f = n.flags;
  const isChord = n.chordId >= 0;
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
  const fretText = muted ? "X" : String(renderFret);

  // ----- top label (priority: technique > chord name) -----
  // For chord glyphs, only the topmost string passes a non-empty chordLabel —
  // the rest pass "" so we skip rendering the chord name on every string.
  let topLabel: { text: string; color: string } | null = null;
  if (f.hammerOn) topLabel = { text: "h", color: "#7df" };
  else if (f.pullOff) topLabel = { text: "p", color: "#7df" };
  else if (f.tap) topLabel = { text: "T", color: "#fea" };
  else if (f.slap) topLabel = { text: "S", color: "#fea" };
  else if (f.pluck) topLabel = { text: "P", color: "#fea" };
  else if (chordLabel) topLabel = { text: chordLabel, color: "#fff" };

  // ----- bend amount -----
  let bendStr: string | null = null;
  if (f.bend && n.bend > 0) {
    const v = n.bend;
    bendStr =
      v === 0.5 ? "b½" : v === 1 ? "b1" : v === 1.5 ? "b1½" : v === 2 ? "b2" : `b${v.toFixed(1)}`;
  }

  return (
    <g opacity={opacity}>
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
