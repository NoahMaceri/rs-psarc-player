/**
 * Top-level App component. Holds:
 *   - app-wide state (settings, scan state, library, currently-selected
 *     entry, player state)
 *   - the bootstrap effect (load settings from disk → auto-scan saved folder)
 *   - the debounced settings-save effect
 *   - library mutators (favorites, playlists, last-played)
 *   - sort + filter + library-toolbar UI
 *   - dispatching to PlayerView when a song is selected
 *
 * Larger/specialized concerns live in dedicated modules under
 * `src/views/` (canvas highway implementations) and `src/components/`
 * (LibraryGrid, PlayerView). Pure helpers and shared types are in
 * `src/types.ts`, `src/constants.ts`, and `src/utils.ts`.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import "./App.css";

import { LibraryGrid } from "./components/LibraryGrid";
import { PlayerView } from "./components/PlayerView";
import { SettingsView } from "./components/SettingsView";
import { DEFAULT_SETTINGS, normalizeSettings } from "./settings";
import type {
  DecodeResult,
  ExtractResult,
  HighwayLayer,
  LibraryEntry,
  ParsedNote,
  Settings,
  ViewMode,
  Vocal,
} from "./types";

function App() {
  // ---- App-wide state ----
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  // Library sort + filters
  const [sortBy, setSortBy] = useState<"title" | "artist" | "lastPlayed">(
    "title",
  );
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [activePlaylist, setActivePlaylist] = useState<string | null>(null);
  // Whether settings have been hydrated from disk yet (suppresses the initial
  // "save defaults over disk" pass).
  const settingsHydratedRef = useRef(false);
  const [library, setLibrary] = useState<LibraryEntry[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);
  const [filter, setFilter] = useState("");
  const [globalError, setGlobalError] = useState<string | null>(null);
  // Top-level routing flag for the dedicated settings page. The library and
  // player are mutually exclusive (player takes over when a song is selected);
  // settings is a third state shown over the library when toggled.
  const [showSettings, setShowSettings] = useState(false);

  // ---- Player state (only meaningful when an entry is selected) ----
  const [selected, setSelected] = useState<LibraryEntry | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractResult | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [selectedSngIdx, setSelectedSngIdx] = useState(0);
  // Indices of additional arrangements to overlay on the EOF highway.
  // Lets the user see, e.g., guitar + bass simultaneously. Cleared when
  // the song or primary arrangement changes (the indices would no longer
  // be meaningful — different SNG list, or extra == primary).
  const [extraSngIndices, setExtraSngIndices] = useState<number[]>([]);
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
  // viewMode + viewScale live in `settings` rather than separate useState so
  // they survive across restarts. Setters below funnel through setSettings,
  // which is debounced-saved to disk by the bootstrap effect.
  // (Player toggles the view / zoom in-session; that toggle writes back here
  // and the user's last pick is what they get on next launch.)
  const viewMode: ViewMode = settings.viewMode;
  const viewScale: number = settings.viewScale;

  // ---- Bootstrap: load settings, then auto-scan saved folder if present.
  useEffect(() => {
    (async () => {
      try {
        const s = await invoke<Partial<Settings>>("load_settings");
        const normalized = normalizeSettings(s);
        setSettings(normalized);
        settingsHydratedRef.current = true;
        if (normalized.psarcFolder) {
          await runScan(normalized.psarcFolder);
        }
      } catch (e: any) {
        setGlobalError(typeof e === "string" ? e : e?.message ?? JSON.stringify(e));
        settingsHydratedRef.current = true;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced settings persistence — saves 400ms after the last change so
  // rapid edits (toggle favorite repeatedly) don't hammer disk.
  useEffect(() => {
    if (!settingsHydratedRef.current) return;
    const id = window.setTimeout(() => {
      invoke("save_settings", { settings }).catch((e) => {
        console.error("save_settings failed:", e);
      });
    }, 400);
    return () => window.clearTimeout(id);
  }, [settings]);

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
    // The debounced save effect handles persistence; just update state.
    setSettings((prev) => ({ ...prev, psarcFolder: picked }));
    await runScan(picked);
  }

  async function rescan() {
    if (settings.psarcFolder) await runScan(settings.psarcFolder);
  }

  // ---- Library mutators (favorites / playlists / last played) ----
  function toggleFavorite(key: string) {
    setSettings((prev) => {
      const has = prev.favorites.includes(key);
      return {
        ...prev,
        favorites: has
          ? prev.favorites.filter((k) => k !== key)
          : [...prev.favorites, key],
      };
    });
  }

  function recordPlayed(key: string) {
    setSettings((prev) => ({
      ...prev,
      lastPlayed: { ...prev.lastPlayed, [key]: Date.now() / 1000 },
    }));
  }

  function createPlaylist(name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    setSettings((prev) => {
      if (prev.playlists.some((p) => p.name === trimmed)) return prev;
      return { ...prev, playlists: [...prev.playlists, { name: trimmed, keys: [] }] };
    });
  }

  function deletePlaylist(name: string) {
    setSettings((prev) => ({
      ...prev,
      playlists: prev.playlists.filter((p) => p.name !== name),
    }));
    if (activePlaylist === name) setActivePlaylist(null);
  }

  function togglePlaylistMembership(playlistName: string, key: string) {
    setSettings((prev) => ({
      ...prev,
      playlists: prev.playlists.map((p) => {
        if (p.name !== playlistName) return p;
        const has = p.keys.includes(key);
        return {
          ...p,
          keys: has ? p.keys.filter((k) => k !== key) : [...p.keys, key],
        };
      }),
    }));
  }

  function setStringFlip(flipped: boolean) {
    setSettings((prev) => ({ ...prev, stringFlip: flipped }));
  }

  function setViewMode(m: ViewMode) {
    setSettings((prev) => ({ ...prev, viewMode: m }));
  }

  function setViewScale(s: number) {
    setSettings((prev) => ({ ...prev, viewScale: s }));
  }

  // ---- Player: load song
  async function openEntry(entry: LibraryEntry) {
    libraryScrollRef.current = window.scrollY;
    recordPlayed(entry.key);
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
      // Default to the first instrument arrangement that actually parsed
      // (ignore errored SNGs and vocals — vocals are surfaced as lyrics
      // above the staff regardless of selection).
      const firstOk = r.parsed.sngs.findIndex(
        (s) => !s.error && s.info && (s.info.vocalCount ?? 0) === 0,
      );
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
  // (mutating canvas attributes via refs), so React doesn't need a 60Hz tick.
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

  // Drop the selected extras whenever the primary arrangement (or song)
  // changes. Indices would otherwise dangle — possibly pointing at the
  // new primary or at a removed SNG.
  useEffect(() => {
    setExtraSngIndices([]);
  }, [selectedSngIdx, result]);

  // Build the layers passed to the EOF highway. Layer 0 is the primary
  // (already level-filtered as `allNotes`); subsequent layers are extras
  // re-filtered by the same DD slider against their own max difficulty.
  const layers = useMemo<HighwayLayer[]>(() => {
    if (!sng?.info) return [];
    const filterByLevel = (notes: ParsedNote[], localMax: number) => {
      if (maxLevel == null || maxLevel >= localMax) return notes;
      return notes.filter((n) => n.level <= maxLevel);
    };
    const out: HighwayLayer[] = [
      {
        label: sng.displayName ?? "Primary",
        notes: allNotes,
        tuning: sng.info.tuning,
        chords: sng.info.chordTemplates,
      },
    ];
    if (result) {
      for (const i of extraSngIndices) {
        if (i === selectedSngIdx) continue; // never double-show the primary
        const s = result.parsed.sngs[i];
        if (!s?.info || s.error) continue;
        if (s.info.notes.length === 0) continue;
        out.push({
          label: s.displayName ?? `Arrangement ${i + 1}`,
          notes: filterByLevel(s.info.notes, s.info.maxDifficulty),
          tuning: s.info.tuning,
          chords: s.info.chordTemplates,
        });
      }
    }
    return out;
  }, [sng, allNotes, result, extraSngIndices, maxLevel]);

  // Lyrics live in their own SNG (typically *_vocals.sng). They're shown
  // regardless of which arrangement is selected, so we sweep every parsed
  // SNG and grab vocals from whichever one carries them.
  const vocals = useMemo<Vocal[]>(() => {
    if (!result) return [];
    for (const s of result.parsed.sngs) {
      if (s.info && s.info.vocals && s.info.vocals.length > 0) {
        return s.info.vocals;
      }
    }
    return [];
  }, [result]);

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

  // The highway shows notes within `lookAhead` seconds of the current time.
  // Both views use the same constant; their internal `viewScale` adjusts the
  // *effective* lookahead per view.
  const lookAhead = 4;
  const allBeats = sng?.info?.beats ?? [];
  const allSections = sng?.info?.sections ?? [];

  const currentSection = useMemo(() => {
    if (!sng?.info?.sections) return null;
    return (
      sng.info.sections.find(
        (s) => currentTime >= s.startTime && currentTime < s.endTime,
      ) ?? null
    );
  }, [sng, currentTime]);

  const filteredLib = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const favSet = new Set(settings.favorites);
    const playlistKeys = activePlaylist
      ? new Set(
          settings.playlists.find((p) => p.name === activePlaylist)?.keys ?? [],
        )
      : null;
    let result = library.filter((e) => {
      if (q) {
        if (
          !e.title.toLowerCase().includes(q) &&
          !e.artist.toLowerCase().includes(q) &&
          !e.album.toLowerCase().includes(q)
        )
          return false;
      }
      if (favoritesOnly && !favSet.has(e.key)) return false;
      if (playlistKeys && !playlistKeys.has(e.key)) return false;
      return true;
    });
    const cmp = (a: LibraryEntry, b: LibraryEntry) => {
      switch (sortBy) {
        case "artist":
          return (
            (a.artist || "").localeCompare(b.artist || "") ||
            (a.title || "").localeCompare(b.title || "")
          );
        case "lastPlayed": {
          const at = settings.lastPlayed[a.key] ?? 0;
          const bt = settings.lastPlayed[b.key] ?? 0;
          // Most recent first; never-played entries fall to the bottom in
          // alphabetical order.
          if (at === bt) return (a.title || "").localeCompare(b.title || "");
          return bt - at;
        }
        case "title":
        default:
          return (
            (a.title || "").localeCompare(b.title || "") ||
            (a.artist || "").localeCompare(b.artist || "")
          );
      }
    };
    result = [...result].sort(cmp);
    return result;
  }, [
    library,
    filter,
    favoritesOnly,
    activePlaylist,
    settings.favorites,
    settings.playlists,
    settings.lastPlayed,
    sortBy,
  ]);

  // ---- Render ----

  if (showSettings) {
    return (
      <SettingsView
        settings={settings}
        onSettingsChange={(next) => setSettings(next)}
        onChooseFolder={chooseFolder}
        onBack={() => setShowSettings(false)}
      />
    );
  }

  if (selected) {
    return (
      <PlayerView
        entry={selected}
        result={result}
        busy={busy}
        audioUrl={audioUrl}
        sng={sng}
        layers={layers}
        vocals={vocals}
        beats={allBeats}
        sections={allSections}
        currentTime={currentTime}
        duration={duration}
        playing={playing}
        lookAhead={lookAhead}
        currentSection={currentSection}
        selectedSngIdx={selectedSngIdx}
        setSelectedSngIdx={setSelectedSngIdx}
        extraSngIndices={extraSngIndices}
        setExtraSngIndices={setExtraSngIndices}
        maxLevel={maxLevel}
        setMaxLevel={setMaxLevel}
        speed={speed}
        setSpeed={setSpeed}
        viewMode={viewMode}
        setViewMode={setViewMode}
        viewScale={viewScale}
        setViewScale={setViewScale}
        stringFlip={settings.stringFlip}
        setStringFlip={setStringFlip}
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
        <h1>RS PSARC Player</h1>
        <div className="header-actions">
          <button onClick={rescan} disabled={!settings.psarcFolder || scanning}>
            {scanning ? "Scanning…" : "Rescan"}
          </button>
          <button onClick={() => setShowSettings(true)} title="Open settings">
            ⚙ Settings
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
                width:
                  scanProgress.total > 0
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
        <div className="empty first-boot">
          <h2>Welcome to RS PSARC Player</h2>
          <p>
            Choose a folder containing your Rocksmith 2014 PSARC files to get
            started. You can change it later from Settings.
          </p>
          <button className="primary" onClick={chooseFolder}>
            Choose folder…
          </button>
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
            <select
              value={sortBy}
              onChange={(e) =>
                setSortBy(e.target.value as "title" | "artist" | "lastPlayed")
              }
              className="library-sort"
              title="Sort order"
            >
              <option value="title">Sort: Title</option>
              <option value="artist">Sort: Artist</option>
              <option value="lastPlayed">Sort: Last Played</option>
            </select>
            <button
              className={`favorites-toggle ${favoritesOnly ? "active" : ""}`}
              onClick={() => setFavoritesOnly((v) => !v)}
              title="Show favorites only"
            >
              {favoritesOnly ? "★" : "☆"} Favorites
            </button>
            <select
              value={activePlaylist ?? ""}
              onChange={(e) => setActivePlaylist(e.target.value || null)}
              className="library-sort"
              title="Filter by playlist"
            >
              <option value="">All songs</option>
              {settings.playlists.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} ({p.keys.length})
                </option>
              ))}
            </select>
            <button
              onClick={() => {
                const name = window.prompt("New playlist name:");
                if (name) createPlaylist(name);
              }}
              title="Create a new playlist"
            >
              + Playlist
            </button>
            {activePlaylist && (
              <button
                onClick={() => {
                  if (
                    window.confirm(
                      `Delete playlist "${activePlaylist}"? This won't delete the songs themselves.`,
                    )
                  ) {
                    deletePlaylist(activePlaylist);
                  }
                }}
                title="Delete the active playlist"
              >
                Delete
              </button>
            )}
            <span className="library-count">
              {filteredLib.length} of {library.length}
            </span>
          </div>
          <LibraryGrid
            entries={filteredLib}
            onOpen={openEntry}
            favorites={settings.favorites}
            onToggleFavorite={toggleFavorite}
            playlists={settings.playlists}
            onTogglePlaylist={togglePlaylistMembership}
            lastPlayed={settings.lastPlayed}
          />
        </>
      )}
    </main>
  );
}

export default App;
