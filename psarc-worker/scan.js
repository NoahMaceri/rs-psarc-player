/* PSARC library scanner.
   Args: <folder> <cache-dir>
   Walks <folder> recursively for .psarc files, opens each one to read basic
   metadata (title/artist/album/year/length) plus extracts the largest album
   art DDS into <cache-dir>/<key>/cover.dds. Caches results in meta.json keyed
   by sha256(absPath) so subsequent scans skip unchanged files.
   Stdout: one final JSON line { entries: [...] }.
*/

const fs = require("fs").promises;
const path = require("path");
const crypto = require("crypto");
require("./psarcjs-patch"); // must come before requiring psarcjs
const { PSARC } = require("psarcjs");

// Bump this when scan output schema changes — old caches will be invalidated
// and rescanned on next library refresh.
const CACHE_VERSION = 5;

// Some malformed PSARCs cause psarcjs to spin in zlib decompression or get
// stuck waiting on a buffer that never arrives. We bound how long any one
// PSARC can take so a single bad file can't freeze the whole library scan.
const PER_FILE_TIMEOUT_MS = 15_000;

function log(msg) {
  process.stderr.write(`[scan] ${msg}\n`);
}

// Defensive: psarcjs can throw synchronously inside zlib stream callbacks
// when given malformed data. Without this handler an unhandled stream error
// kills the whole worker and freezes the scan from the frontend's view.
process.on("uncaughtException", (err) => {
  log(`uncaughtException (continuing): ${err && err.message ? err.message : err}`);
});
process.on("unhandledRejection", (err) => {
  log(`unhandledRejection (continuing): ${err && err.message ? err.message : err}`);
});

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(`timeout after ${ms}ms: ${label}`));
    }, ms);
    promise.then(
      (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function hashPath(p) {
  return crypto.createHash("sha256").update(p).digest("hex").slice(0, 16);
}

// Friendly label for an arrangement role coming from the manifest.
const ARRANGEMENT_LABELS = {
  lead: "Lead",
  lead1: "Lead",
  lead2: "Lead 2",
  lead3: "Lead 3",
  rhythm: "Rhythm",
  rhythm1: "Rhythm",
  rhythm2: "Rhythm 2",
  rhythm3: "Rhythm 3",
  combo: "Combo",
  combo1: "Combo",
  combo2: "Combo 2",
  bass: "Bass",
  bass1: "Bass",
  bass2: "Bass 2",
  vocal: "Vocals",
  vocals: "Vocals",
  showlights: "Show Lights",
};

function friendlyArrangement(raw) {
  if (!raw) return null;
  const k = String(raw).toLowerCase();
  if (ARRANGEMENT_LABELS[k]) return ARRANGEMENT_LABELS[k];
  return String(raw).charAt(0).toUpperCase() + String(raw).slice(1);
}

async function walkPsarcs(folder, results = []) {
  let entries;
  try {
    entries = await fs.readdir(folder, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const e of entries) {
    const full = path.join(folder, e.name);
    if (e.isDirectory()) {
      // Skip system dirs; recurse otherwise.
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      await walkPsarcs(full, results);
    } else if (e.isFile() && e.name.toLowerCase().endsWith(".psarc")) {
      // Skip Rocksmith's own bundled non-DLC archives if present (rs1compat etc.)
      // — they confuse psarcjs's arrangement parser. Keep this conservative.
      results.push(full);
    }
  }
  return results;
}

// Read every .json + .hsan manifest file inside the PSARC and merge their
// Attributes. psarcjs's built-in getArrangements() reads only ".json" files
// and stops at the first failure; some CDLC have minimal per-arrangement
// JSON Attributes (no SongName/ArtistName) but full info in the .hsan header.
// This helper is more forgiving — per-file errors are skipped, and we collect
// every Attributes block we can find.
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
    } catch (e) {
      log(`manifest read failed ${name}: ${e.message}`);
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
      attrsList.push({
        source: name,
        attrs: entry.Attributes,
      });
    }
  }
  return attrsList;
}

// Pick the most informative SongName / ArtistName / etc. from the collected
// Attributes blocks. .hsan typically holds the canonical metadata.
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
    // Prefer .hsan over .json when both have full info — .hsan is the canonical
    // header manifest, .json may have a stale or stripped copy.
    if (source.toLowerCase().endsWith(".hsan")) s += 1;
    if (s > bestScore) {
      best = attrs;
      bestScore = s;
    }
  }
  return best;
}

function pickLargestAlbumArt(files) {
  // gfxassets/album_art/<id>_<size>.dds — sizes are typically 64/128/256.
  // Pick the 256 if present, otherwise highest-numbered, otherwise first DDS
  // in gfxassets at all.
  const arts = files.filter(
    (f) => f && /gfxassets[\\/]/i.test(f) && f.toLowerCase().endsWith(".dds"),
  );
  if (arts.length === 0) return null;
  const album = arts.filter((f) => /album/i.test(f));
  const candidates = album.length > 0 ? album : arts;
  const sized = candidates
    .map((f) => {
      const m = f.match(/_(\d+)\.dds$/i);
      return { f, size: m ? Number(m[1]) : 0 };
    })
    .sort((a, b) => b.size - a.size);
  return sized[0].f;
}

async function scanOne(psarcPath, cacheRoot) {
  const key = hashPath(psarcPath);
  const dir = path.join(cacheRoot, key);
  await fs.mkdir(dir, { recursive: true });
  const metaPath = path.join(dir, "meta.json");
  const coverDdsPath = path.join(dir, "cover.dds");

  let stat;
  try {
    stat = await fs.stat(psarcPath);
  } catch (e) {
    return { psarcPath, key, error: `stat: ${e.message}` };
  }
  const mtime = stat.mtimeMs;

  // Cache hit: same file, unchanged mtime, current schema → reuse cached.
  try {
    const cached = JSON.parse(await fs.readFile(metaPath, "utf8"));
    if (cached.psarcMtime === mtime && cached.cacheVersion === CACHE_VERSION) {
      if (!cached.coverDds || (await fileExists(cached.coverDds))) {
        return cached;
      }
    }
  } catch {
    // no cache yet
  }

  try {
    const psarc = new PSARC(psarcPath);
    await psarc.parse();
    const files = psarc.getFiles();

    // Robust manifest read: pulls Attributes from every .json AND .hsan in
    // the PSARC, skipping unreadable entries. Way more tolerant than the
    // built-in getArrangements() for messy CDLC.
    const attrsList = await readAllManifestAttrs(psarc);
    const best = pickBestSongAttrs(attrsList) || {};

    const title = best.SongName || path.basename(psarcPath, ".psarc");
    const artist = best.ArtistName || "?";
    const album = best.AlbumName || "";
    const year = best.SongYear || 0;
    const songLength = best.SongLength || 0;

    // Build arrangement label set from every Attributes that had ArrangementName.
    // De-dupe and polish.
    const arrangementNames = Array.from(
      new Set(
        attrsList
          .map(({ attrs }) => friendlyArrangement(attrs.ArrangementName))
          .filter(Boolean),
      ),
    );

    let coverDds = null;
    const coverRel = pickLargestAlbumArt(files);
    if (coverRel) {
      const idx = files.indexOf(coverRel);
      if (idx >= 0) {
        try {
          const ok = await psarc.extractFile(idx, coverDdsPath, false);
          if (ok) coverDds = coverDdsPath;
        } catch (e) {
          log(`cover extract failed for ${psarcPath}: ${e.message}`);
        }
      }
    }

    const meta = {
      psarcPath,
      key,
      psarcMtime: mtime,
      cacheVersion: CACHE_VERSION,
      title,
      artist,
      album,
      year,
      songLength,
      arrangementNames,
      coverDds,
    };
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2));
    return meta;
  } catch (e) {
    const err = {
      psarcPath,
      key,
      psarcMtime: mtime,
      cacheVersion: CACHE_VERSION,
      title: path.basename(psarcPath, ".psarc"),
      artist: "",
      album: "",
      year: 0,
      songLength: 0,
      arrangementNames: [],
      coverDds: null,
      error: e && e.message ? e.message : String(e),
    };
    // Cache the failure too so we don't keep retrying every scan.
    try {
      await fs.writeFile(metaPath, JSON.stringify(err, null, 2));
    } catch {}
    return err;
  }
}

async function fileExists(p) {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

// Emit a JSONL line on stdout. Each line is consumed by the Rust side which
// turns progress lines into Tauri events for the frontend.
function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main() {
  const [, , folder, cacheRoot] = process.argv;
  if (!folder || !cacheRoot) {
    process.stderr.write("usage: scan.js <folder> <cache-dir>\n");
    process.exit(1);
  }
  await fs.mkdir(cacheRoot, { recursive: true });

  const psarcs = await walkPsarcs(folder);
  log(`found ${psarcs.length} psarc files under ${folder}`);
  emit({ progress: { type: "start", total: psarcs.length, folder } });

  const entries = [];
  for (let i = 0; i < psarcs.length; i++) {
    const p = psarcs[i];
    log(`(${i + 1}/${psarcs.length}) ${p}`);
    emit({
      progress: {
        type: "scanning",
        current: i,
        total: psarcs.length,
        path: p,
      },
    });

    let entry;
    try {
      entry = await withTimeout(scanOne(p, cacheRoot), PER_FILE_TIMEOUT_MS, p);
    } catch (e) {
      // Either a timeout or an exception escaping scanOne's own try/catch.
      // Build a stub errored entry so the rest of the library keeps scanning.
      const msg = e && e.message ? e.message : String(e);
      log(`scan failed for ${p}: ${msg}`);
      const key = hashPath(p);
      let mtime = 0;
      try {
        mtime = (await fs.stat(p)).mtimeMs;
      } catch {}
      entry = {
        psarcPath: p,
        key,
        psarcMtime: mtime,
        cacheVersion: CACHE_VERSION,
        title: path.basename(p, ".psarc"),
        artist: "",
        album: "",
        year: 0,
        songLength: 0,
        arrangementNames: [],
        coverDds: null,
        error: msg,
      };
      // Cache the failure so this file doesn't keep stalling future scans.
      try {
        const dir = path.join(cacheRoot, key);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(entry, null, 2));
      } catch {}
    }

    entries.push(entry);
    emit({
      progress: {
        type: "scanned",
        current: i + 1,
        total: psarcs.length,
        path: p,
        title: entry.title || null,
        artist: entry.artist || null,
        error: entry.error || null,
      },
    });
  }
  emit({ entries });
}

main().catch((e) => {
  process.stdout.write(JSON.stringify({ error: e && e.message ? e.message : String(e) }) + "\n");
  process.exit(1);
});
