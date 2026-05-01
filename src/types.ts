/**
 * Shared TypeScript types for parsed PSARC content, settings, and library
 * entries. These mirror the shapes emitted by the Node worker
 * (`psarc-worker/extract.js` and `scan.js`) and the Rust commands in
 * `src-tauri/src/lib.rs`. Anything serialized over the Tauri command
 * boundary should be defined here.
 */

export type NoteFlags = {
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

export type BendPoint = { time: number; step: number };

export type ParsedNote = {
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

export type ParsedBeat = { time: number; measure: number; beat: number };

export type ParsedSection = {
  name: string;
  startTime: number;
  endTime: number;
  number: number;
};

export type ChordTemplate = {
  name: string;
  frets: number[];
  fingers: number[];
};

/**
 * One karaoke syllable. `time` and `length` are in seconds; `lyric` is
 * the syllable text (≤48 chars). Per Rocksmith convention, a trailing
 * `+` means "no space after" — the next lyric joins onto this one.
 */
export type Vocal = {
  time: number;
  length: number;
  lyric: string;
};

export type SngInfo = {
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
  vocalCount: number;
  notes: ParsedNote[];
  beats: ParsedBeat[];
  sections: ParsedSection[];
  chordTemplates: ChordTemplate[];
  vocals: Vocal[];
};

export type Sng = {
  path: string;
  displayName?: string;
  arrangementId?: string | null;
  info?: SngInfo;
  error?: string;
};

export type Arrangement = {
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

export type AudioRefs = {
  main: string | null;
  preview: string | null;
  all: string[];
};

export type ExtractError = { file: string; error: string };

export type Parsed = {
  psarcPath: string;
  outDir: string;
  fileCount: number;
  extractedCount?: number;
  extractErrors?: ExtractError[];
  arrangements: Arrangement[];
  sngs: Sng[];
  audio: AudioRefs;
};

export type ExtractResult = {
  out_dir: string;
  parsed: Parsed;
  stderr: string;
};

export type DecodeResult = { audio_path: string; log: string };

export type LibraryEntry = {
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

export type Playlist = { name: string; keys: string[] };

/**
 * One arrangement worth of data destined for the EOF highway. The view
 * stacks layers vertically — primary on top, extras below — each with
 * its own string count, tuning, colors, and chord templates.
 */
export type HighwayLayer = {
  label: string;
  notes: ParsedNote[];
  tuning: number[] | undefined;
  chords: ChordTemplate[];
};

export type Settings = {
  psarcFolder: string | null;
  lastPlayed: Record<string, number>;
  favorites: string[];
  playlists: Playlist[];
  stringFlip: boolean;
  /** Persisted last-used highway view. The player still has an in-session
   *  toggle; toggling it updates this so the choice sticks across restarts. */
  viewMode: ViewMode;
  /** Persisted last-used zoom level. Same model as viewMode — the player's
   *  zoom dropdown writes back here so the user's pick survives restart. */
  viewScale: number;
};

export type ViewMode = "eof" | "gp";
