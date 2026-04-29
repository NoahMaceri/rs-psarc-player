/* Runtime monkey-patches for psarcjs.

   ============================================================
   FIX #1: ENTRYDecrypt uses only the first 4 bytes of the IV
   ============================================================
   parser.js's ENTRYDecrypt reads the IV with `iv.readUInt32BE(0)` and passes
   that single number to aes-js's Counter constructor. aes-js then puts those
   4 bytes in positions [12..15] of a 16-byte counter, with [0..11] zeroed.
   This matches the file's actual IV ONLY when bytes 4-15 of the IV are zero.

   Official Rocksmith DLC happens to use an all-zero IV for the per-SNG
   AES-CTR body encryption — which is why psarcjs works on official content.
   But CDLC tools (Rocksmith Custom Toolkit, etc.) use proper random 16-byte
   IVs, and psarcjs decrypts them with the wrong counter, producing garbage.
   The result is "incorrect header check" from the subsequent zlib unwrap.

   Fix: re-implement ENTRYDecrypt with the full 16-byte IV via
   Counter.setBytes(). This works for both zero-IV and random-IV files.

   ============================================================
   FIX #2: graceful Decrypt fallback
   ============================================================
   Even with the IV fix, some CDLC don't apply the outer ENTRYDecrypt layer
   at the PSARC level. The outer Decrypt then tries to AES+zlib raw SNG data
   and fails. Wrap Decrypt in try/catch — on failure, return the original
   bytes so SNG.parse() can handle whatever encoding the file actually uses.

   ============================================================
   Loading
   ============================================================
   This module must be require()'d *before* psarcjs so the patches are in
   place when psarc.js captures `PSARCParser` via __importStar(...). Since
   parser.js sets `__esModule = true`, __importStar returns the same exports
   object we patch — the change is visible to psarcjs internally. */

const aesjs = require("aes-js");
const zlib = require("zlib");
const parser = require("psarcjs/dist/parser");

function unzipPromise(buffer) {
  return new Promise((resolve, reject) => {
    zlib.unzip(buffer, {}, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

function fixedEntryDecrypt(data, key) {
  // The data layout is:
  //   bytes 0..4    magic (skipped)
  //   bytes 8..24   16-byte IV (use ALL of it, not just the first 4)
  //   bytes 24..-56 AES-CTR encrypted payload
  //   bytes -56..   HMAC signature (skipped)
  const iv = data.slice(8, 24);
  const quanta = data.slice(24, data.length - 56);
  const keyBytes = aesjs.utils.hex.toBytes(key);
  const counter = new aesjs.Counter(0);
  counter.setBytes(Array.from(iv));
  const aesCtr = new aesjs.ModeOfOperation.ctr(keyBytes, counter);
  const decrypted = Buffer.from(aesCtr.decrypt(quanta));
  // First 4 bytes of decrypted are an LE uncompressed-length prefix; the
  // remainder is the zlib stream.
  const payload = decrypted.slice(4);
  return unzipPromise(payload);
}

if (!parser.__patchedEntryDecrypt) {
  // sng.js calls PSARCParser.ENTRYDecrypt (the export) — this patch reaches
  // it. parser.js's own Decrypt closure-captures the local function so we
  // can't patch that path here; we replace Decrypt entirely below.
  parser.ENTRYDecrypt = fixedEntryDecrypt;
  parser.__patchedEntryDecrypt = true;
}

if (!parser.__patchedDecrypt) {
  // Replace Decrypt with a version that uses our fixed-IV ENTRYDecrypt for
  // songs/bin/{generic,macos} entries, and falls back to raw contents on
  // any failure (covers CDLC that don't apply the outer encryption layer).
  parser.Decrypt = async function patchedDecrypt(listing, contents) {
    try {
      if (listing && listing.includes("songs/bin/macos")) {
        return await fixedEntryDecrypt(contents, parser.MAC_KEY);
      }
      if (listing && listing.includes("songs/bin/generic")) {
        return await fixedEntryDecrypt(contents, parser.WIN_KEY);
      }
      return contents;
    } catch (_err) {
      return contents;
    }
  };
  parser.__patchedDecrypt = true;
}

module.exports = {};
