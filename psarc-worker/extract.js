/* PSARC worker: invoked by Tauri Rust side as a child process.
   Args: <psarc-path> <output-dir>
   Stdout: a single JSON line with the result (or {"error": "..."}).
   Stderr: progress logs forwarded by Rust for debugging. */

const fs = require("fs").promises;
const fsSync = require("fs");
const path = require("path");
require("./psarcjs-patch"); // must come before requiring psarcjs
const { PSARC, SNG } = require("psarcjs");

const PLATFORM_WINDOWS = 0; // psarcjs Platform enum

function log(msg) {
  process.stderr.write(`[worker] ${msg}\n`);
}

function fail(err) {
  const message = err && err.stack ? err.stack : String(err);
  process.stdout.write(JSON.stringify({ error: message }) + "\n");
  process.exit(1);
}

async function ensureDir(p) {
  await fs.mkdir(p, { recursive: true });
}

// Rocksmith SNG note mask bit definitions (from psarcjs/types/constants.ts).
// We expose these as a flags object on each note so the renderer can draw the
// right technique markers (hammer-on, pull-off, slide, bend, palm mute, etc.).
const MASK = {
  CHORD:          0x00000002,
  OPEN:           0x00000004,
  FRETHANDMUTE:   0x00000008,
  TREMOLO:        0x00000010,
  HARMONIC:       0x00000020,
  PALMMUTE:       0x00000040,
  SLAP:           0x00000080,
  PLUCK:          0x00000100,
  HAMMERON:       0x00000200,
  PULLOFF:        0x00000400,
  SLIDE:          0x00000800,
  BEND:           0x00001000,
  SUSTAIN:        0x00002000,
  TAP:            0x00004000,
  PINCHHARMONIC:  0x00008000,
  VIBRATO:        0x00010000,
  MUTE:           0x00020000,
  IGNORE:         0x00040000,
  LEFTHAND:       0x00080000,
  RIGHTHAND:      0x00100000,
  SLIDEUNPITCH:   0x00400000,
  ACCENT:         0x04000000,
  LINKNEXT:       0x08000000,
  CHILD:          0x10000000,
  ARPEGGIO:       0x20000000,
};

function flagsFromMask(mask) {
  // mask is uint32; use unsigned-right-shift to keep high bits positive.
  const m = mask >>> 0;
  return {
    chord:          (m & MASK.CHORD) !== 0,
    open:           (m & MASK.OPEN) !== 0,
    fretHandMute:   (m & MASK.FRETHANDMUTE) !== 0,
    tremolo:        (m & MASK.TREMOLO) !== 0,
    harmonic:       (m & MASK.HARMONIC) !== 0,
    palmMute:       (m & MASK.PALMMUTE) !== 0,
    slap:           (m & MASK.SLAP) !== 0,
    pluck:          (m & MASK.PLUCK) !== 0,
    hammerOn:       (m & MASK.HAMMERON) !== 0,
    pullOff:        (m & MASK.PULLOFF) !== 0,
    slide:          (m & MASK.SLIDE) !== 0,
    bend:           (m & MASK.BEND) !== 0,
    tap:            (m & MASK.TAP) !== 0,
    pinchHarmonic:  (m & MASK.PINCHHARMONIC) !== 0,
    vibrato:        (m & MASK.VIBRATO) !== 0,
    mute:           (m & MASK.MUTE) !== 0,
    ignore:         (m & MASK.IGNORE) !== 0,
    slideUnpitch:   (m & MASK.SLIDEUNPITCH) !== 0,
    accent:         (m & MASK.ACCENT) !== 0,
    linkNext:       (m & MASK.LINKNEXT) !== 0,
    child:          (m & MASK.CHILD) !== 0,
    arpeggio:       (m & MASK.ARPEGGIO) !== 0,
  };
}

function flattenNotes(sngParsed) {
  // In DD-enabled charts, each phrase iteration is assigned to a single level
  // matching its difficulty cap; notes for that iteration live ONLY in that
  // level. To get the full chart at top difficulty, we union across all levels
  // and sort by time. (Notes don't collide between levels — each is owned by
  // exactly one (phraseIteration, level) pair.)
  if (!sngParsed.levels) return [];
  const all = [];
  for (let li = 0; li < sngParsed.levels.length; li++) {
    const lvl = sngParsed.levels[li];
    if (!lvl.notes) continue;
    for (const n of lvl.notes) {
      all.push({
        time: n.time,
        string: n.string,
        fret: n.fret,
        sustain: n.sustain,
        chordId: n.chordId === 0xffffffff ? -1 : n.chordId,
        slideTo: n.slideTo === -1 ? null : n.slideTo,
        slideUnpitchTo: n.slideUnpitchTo === -1 ? null : n.slideUnpitchTo,
        bend: n.maxBend > 0 ? n.maxBend : 0,
        vibrato: n.vibrato || 0,
        tap: n.tap || 0,
        slap: n.slap || 0,
        pluck: n.pluck || 0,
        leftHand: n.leftHand >= 0 ? n.leftHand : null,
        // Detailed bend shape (time, step pairs). Cap to 8 to keep payload small.
        bendPoints: Array.isArray(n.bends)
          ? n.bends.slice(0, 8).map((b) => ({ time: b.time, step: b.step }))
          : [],
        flags: flagsFromMask(n.mask),
        level: lvl.difficulty,
      });
    }
  }
  all.sort((a, b) => a.time - b.time);
  return all;
}

function extractSongInfo(sngParsed) {
  const meta = sngParsed.metadata || {};
  const notes = flattenNotes(sngParsed);
  const beats = (sngParsed.beats || []).map((b) => ({
    time: b.time,
    measure: b.measure,
    beat: b.beat,
  }));
  const sections = (sngParsed.sections || []).map((s) => ({
    name: s.name,
    startTime: s.startTime,
    endTime: s.endTime,
    number: s.number,
  }));
  const phraseIterations = (sngParsed.phraseIterations || []).map((p) => ({
    phraseId: p.phraseId,
    startTime: p.startTime,
    endTime: p.endTime,
    difficulty: p.difficulty,
  }));
  const chordTemplates = (sngParsed.chordTemplates || []).map((c) => ({
    name: c.name,
    frets: c.frets,
    fingers: c.fingers,
  }));
  // Vocals SNGs carry one entry per syllable: time + length + a (≤48 char)
  // utf-8 string. Instrument SNGs have an empty vocals[] array. Rocksmith
  // convention: a `+` suffix on a syllable joins it to the next one with
  // no space; otherwise a space follows.
  const vocals = (sngParsed.vocals || []).map((v) => ({
    time: v.time,
    length: v.length,
    lyric: typeof v.lyrics === "string" ? v.lyrics : "",
  }));

  return {
    songLength: meta.songLength,
    startBeatTime: meta.startBeatTime,
    firstNoteTime: meta.firstNoteTime,
    capo: meta.capo,
    tuning: meta.tuning,
    maxDifficulty: meta.maxDifficulty,
    levelCount: (sngParsed.levels || []).length,
    beatCount: beats.length,
    sectionCount: sections.length,
    phraseCount: (sngParsed.phrases || []).length,
    chordTemplateCount: chordTemplates.length,
    noteCount: notes.length,
    vocalCount: vocals.length,
    notes,
    beats,
    sections,
    phraseIterations,
    chordTemplates,
    vocals,
  };
}

// Read every .json + .hsan manifest inside the PSARC and merge their
// Attributes. More forgiving than psarcjs's getArrangements(), which only
// reads .json and aborts on the first read failure. CDLC often has stripped
// Attributes in per-arrangement JSON but full info in .hsan.
async function readAllManifestAttrs(psarc) {
  const attrsList = [];
  const files = psarc.getFiles();
  for (let i = 0; i < files.length; i++) {
    const name = files[i];
    if (!name) continue;
    const lower = name.toLowerCase();
    if (!lower.endsWith(".json") && !lower.endsWith(".hsan")) continue;
    let data;
    try {
      data = await psarc.readFile(i);
    } catch {
      continue;
    }
    if (!data) continue;
    const body = data.toString("utf-8").trim();
    if (!body) continue;
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      continue;
    }
    if (!json || !json.Entries) continue;
    for (const key of Object.keys(json.Entries)) {
      const entry = json.Entries[key];
      if (!entry || !entry.Attributes) continue;
      attrsList.push({ source: name, key, attrs: entry.Attributes });
    }
  }
  return attrsList;
}

function pickBestSongAttrs(attrsList) {
  const score = (a) => {
    let s = 0;
    if (a.SongName) s += 10;
    if (a.ArtistName) s += 10;
    if (a.AlbumName) s += 5;
    if (a.SongYear) s += 2;
    if (a.SongLength) s += 1;
    return s;
  };
  let best = null;
  let bestScore = -1;
  for (const { source, attrs } of attrsList) {
    let s = score(attrs);
    if (source.toLowerCase().endsWith(".hsan")) s += 1;
    if (s > bestScore) {
      best = attrs;
      bestScore = s;
    }
  }
  return best;
}

// Friendly display name for an arrangement based on its SNG file name.
// SNG paths look like `songs/bin/generic/<song_key>_<role>.sng` and the role
// suffix tells us what kind of arrangement it is (lead, rhythm, bass, combo,
// etc.). We show a polished label in the UI instead of the raw file name.
function arrangementDisplayName(sngPath, fallbackName) {
  const base = path.basename(sngPath, path.extname(sngPath)).toLowerCase();
  const m = base.match(/_([a-z]+\d*)$/);
  const role = m ? m[1] : base;
  const map = {
    lead: "Lead Guitar",
    lead1: "Lead Guitar",
    lead2: "Lead Guitar 2",
    lead3: "Lead Guitar 3",
    rhythm: "Rhythm Guitar",
    rhythm1: "Rhythm Guitar",
    rhythm2: "Rhythm Guitar 2",
    rhythm3: "Rhythm Guitar 3",
    combo: "Combo (Lead + Rhythm)",
    combo1: "Combo (Lead + Rhythm)",
    combo2: "Combo 2",
    bass: "Bass",
    bass1: "Bass",
    bass2: "Bass 2",
    vocal: "Vocals",
    vocals: "Vocals",
    showlights: "Show Lights",
  };
  if (map[role]) return map[role];
  if (fallbackName) return fallbackName;
  return role.charAt(0).toUpperCase() + role.slice(1);
}

// Try to match a parsed SNG to one of the manifest arrangements by inspecting
// the file name role suffix. Returns the matching arrangement or undefined.
function matchArrangementForSng(sngPath, arrList) {
  const base = path.basename(sngPath, path.extname(sngPath)).toLowerCase();
  const m = base.match(/_([a-z]+\d*)$/);
  const role = m ? m[1] : null;
  if (!role) return undefined;
  return arrList.find(
    (a) => a.name && a.name.toLowerCase() === role,
  );
}

function pickMainAudio(outDir, files) {
  // The main song wem is the larger of the two .wem files in audio/windows/.
  // Preview is typically ~30 seconds; main is the full track.
  const wems = files.filter(
    (f) => f && f.toLowerCase().includes("audio/windows/") && f.toLowerCase().endsWith(".wem"),
  );
  const sized = wems.map((rel) => {
    try {
      return { rel, size: fsSync.statSync(path.join(outDir, rel)).size };
    } catch {
      return { rel, size: 0 };
    }
  });
  sized.sort((a, b) => b.size - a.size);
  return {
    main: sized[0]?.rel ?? null,
    preview: sized[1]?.rel ?? null,
    all: sized.map((s) => s.rel),
  };
}

async function main() {
  const [, , psarcPath, outDir] = process.argv;
  if (!psarcPath || !outDir) fail("usage: extract.js <psarc> <out-dir>");

  log(`opening ${psarcPath}`);
  await ensureDir(outDir);

  const psarc = new PSARC(psarcPath);
  await psarc.parse();
  const files = psarc.getFiles();
  log(`psarc has ${files.length} entries`);

  // Per-file extraction is best-effort: some CDLC archives have individual
  // entries that fail zlib decompression ("incorrect header check"), but the
  // rest of the archive is still readable. Catch and skip those rather than
  // aborting the whole song.
  const extracted = [];
  const extractErrors = [];
  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    if (!rel) continue;
    const dest = path.join(outDir, rel);
    try {
      await ensureDir(path.dirname(dest));
      const ok = await psarc.extractFile(i, dest, false);
      if (ok) extracted.push(rel);
      else extractErrors.push({ file: rel, error: "extractFile returned false" });
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      log(`extract failed ${rel}: ${msg}`);
      extractErrors.push({ file: rel, error: msg });
    }
  }
  log(`extracted ${extracted.length}/${files.length} files (${extractErrors.length} errors)`);

  // Robust: aggregate Attributes across all .json + .hsan files.
  let attrsList = [];
  try {
    attrsList = await readAllManifestAttrs(psarc);
  } catch (e) {
    log(`manifest read failed: ${e.message}`);
  }
  const bestSong = pickBestSongAttrs(attrsList) || {};
  // De-dupe arrangements by ArrangementName (per-arrangement JSON and .hsan
  // can describe the same arrangement; we prefer the one with most fields).
  const arrByName = new Map();
  for (const { key, source, attrs } of attrsList) {
    if (!attrs.ArrangementName) continue;
    const k = attrs.ArrangementName.toLowerCase();
    const existing = arrByName.get(k);
    const newCount = Object.keys(attrs).length;
    if (!existing || Object.keys(existing.attrs).length < newCount) {
      arrByName.set(k, { id: key, source, attrs });
    }
  }
  const arrList = Array.from(arrByName.values()).map(({ id, attrs }) => ({
    id,
    name: attrs.ArrangementName,
    type: attrs.ArrangementType,
    artist: attrs.ArtistName || bestSong.ArtistName,
    title: attrs.SongName || bestSong.SongName,
    album: attrs.AlbumName || bestSong.AlbumName,
    year: attrs.SongYear || bestSong.SongYear,
    tuning: attrs.Tuning,
    centOffset: attrs.CentOffset,
    songLength: attrs.SongLength || bestSong.SongLength,
    songAverageTempo: attrs.SongAverageTempo,
    capoFret: attrs.CapoFret,
    srcjson: attrs.srcjson,
  }));

  const sngFiles = files.filter((f) => f && f.toLowerCase().endsWith(".sng"));
  const parsedSngs = [];
  for (const rel of sngFiles) {
    const abs = path.join(outDir, rel);
    // Skip showlights — they're not playable arrangements.
    if (/showlights/i.test(rel)) continue;
    // If extraction of this SNG failed, record the error and continue.
    if (!extracted.includes(rel)) {
      const err = extractErrors.find((e) => e.file === rel);
      parsedSngs.push({
        path: rel,
        displayName: arrangementDisplayName(rel),
        error: err ? `extract: ${err.error}` : "not extracted",
      });
      continue;
    }
    try {
      const sng = new SNG(abs, PLATFORM_WINDOWS);
      await sng.parse();
      const info = extractSongInfo(sng.sng);
      const matched = matchArrangementForSng(rel, arrList);
      parsedSngs.push({
        path: rel,
        displayName: arrangementDisplayName(rel, matched && matched.name),
        arrangementId: matched ? matched.id : null,
        info,
      });
      log(`parsed ${rel} -> ${info.noteCount} notes across ${info.levelCount} levels`);
    } catch (e) {
      log(`failed sng ${rel}: ${e.message}`);
      parsedSngs.push({
        path: rel,
        displayName: arrangementDisplayName(rel),
        error: e.message,
      });
    }
  }

  // Sort arrangements: usable ones first, then errors. Within usable, prefer
  // Lead → Rhythm → Combo → Bass → others (most-played-first).
  const order = ["lead", "lead1", "rhythm", "rhythm1", "combo", "bass", "bass1"];
  function rolePriority(p) {
    const m = path.basename(p, ".sng").toLowerCase().match(/_([a-z]+\d*)$/);
    const role = m ? m[1] : "";
    const idx = order.indexOf(role);
    return idx < 0 ? order.length : idx;
  }
  parsedSngs.sort((a, b) => {
    const ae = a.error ? 1 : 0;
    const be = b.error ? 1 : 0;
    if (ae !== be) return ae - be;
    return rolePriority(a.path) - rolePriority(b.path);
  });

  const audio = pickMainAudio(outDir, files);
  log(`audio main=${audio.main} preview=${audio.preview}`);

  const result = {
    psarcPath,
    outDir,
    fileCount: files.length,
    extractedCount: extracted.length,
    extractErrors: extractErrors.slice(0, 20),
    arrangements: arrList,
    sngs: parsedSngs,
    audio,
  };

  process.stdout.write(JSON.stringify(result) + "\n");
}

main().catch(fail);
