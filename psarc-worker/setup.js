/* Patches psarcjs's git-fork dependencies after npm install --ignore-scripts.
 *
 * Background: psarcjs depends on a binary-parser fork that ships with no
 * compiled dist (its `prepare` script runs tsc, which we skipped) and on
 * imagemagick-native, a native module we don't need. This script:
 *   1. Builds binary-parser by cloning the fork into a temp dir, running tsc,
 *      and copying dist/ into node_modules/binary-parser/dist/.
 *   2. Replaces imagemagick-native's index.js with a stub since we never use
 *      DDS/album-art functionality in the worker.
 *
 * Idempotent: skips work if the dist or stub already looks correct.
 */

const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const NODE_MODULES = path.join(__dirname, "node_modules");

function log(msg) {
  console.log(`[setup] ${msg}`);
}

function run(cmd, cwd) {
  execSync(cmd, { cwd, stdio: "inherit" });
}

function ensureBinaryParser() {
  const distDir = path.join(NODE_MODULES, "binary-parser", "dist");
  const main = path.join(distDir, "binary_parser.js");
  if (fs.existsSync(main)) {
    log("binary-parser dist already present, skipping");
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bin-parser-"));
  log(`cloning binary-parser fork into ${tmp}`);
  run(`git clone --depth 1 https://github.com/psarcjs-forks/binary-parser.git "${tmp}"`);
  log("npm install (binary-parser devDeps)");
  run("npm install --no-audit --no-fund --no-progress", tmp);
  log("npm run build (tsc)");
  run("npm run build", tmp);

  const builtDist = path.join(tmp, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  for (const f of fs.readdirSync(builtDist)) {
    fs.copyFileSync(path.join(builtDist, f), path.join(distDir, f));
  }
  log(`copied dist/ into ${distDir}`);
}

const STUB = `// Stubbed for rs-psarc-player POC: we don't use any image-processing functions.
// psarcjs only imports this for album-art DDS work, which we skip.
function notImplemented(name) {
  return function () {
    throw new Error("imagemagick-native." + name + " not available (stubbed)");
  };
}

module.exports = {
  convert: notImplemented("convert"),
  identify: notImplemented("identify"),
  composite: notImplemented("composite"),
  quantizeColors: notImplemented("quantizeColors"),
  getConstPixels: notImplemented("getConstPixels"),
  getQuantumDepth: function () { return 16; },
  version: function () { return "0.0.0-stub"; },
  streams: { convert: notImplemented("streams.convert") },
  promises: {
    convert: notImplemented("promises.convert"),
    identify: notImplemented("promises.identify"),
    composite: notImplemented("promises.composite"),
  },
};
`;

function ensureImagemagickStub() {
  const idx = path.join(NODE_MODULES, "imagemagick-native", "index.js");
  if (!fs.existsSync(idx)) {
    log("imagemagick-native not installed, skipping stub");
    return;
  }
  const current = fs.readFileSync(idx, "utf8");
  if (current.includes("Stubbed for rs-psarc-player POC")) {
    log("imagemagick-native already stubbed");
    return;
  }
  fs.writeFileSync(idx, STUB);
  log("replaced imagemagick-native/index.js with stub");
}

function main() {
  if (!fs.existsSync(NODE_MODULES)) {
    log("node_modules missing — run npm install first");
    process.exit(1);
  }
  ensureBinaryParser();
  ensureImagemagickStub();
  log("done");
}

main();
