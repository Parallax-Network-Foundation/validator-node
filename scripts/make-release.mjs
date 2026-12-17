import {
  readFileSync, writeFileSync, mkdirSync, copyFileSync,
  existsSync, readdirSync, statSync,
} from "node:fs";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GH_REPO = "Parallax-Network-Foundation/validator-node";
const OUT = join(ROOT, "release");

const conf = JSON.parse(readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));
const version = conf.version;

const TARGETS = {
  win32: { key: "windows-x86_64", dir: join(ROOT, "src-tauri/target/release/bundle/nsis") },
  linux: { key: "linux-x86_64", dir: join(ROOT, "src-tauri/target/release/bundle/appimage") },
  darwin: { key: "darwin-aarch64", dir: join(ROOT, "src-tauri/target/release/bundle/macos") },
};
const t = TARGETS[process.platform];
if (!t) { console.error("Unsupported OS for release:", process.platform); process.exit(1); }
if (!existsSync(t.dir)) {
  console.error(`Bundle folder not found: ${t.dir}\nRun \`npm run tauri build\` (with the signing key) first.`);
  process.exit(1);
}

const allSigs = readdirSync(t.dir).filter((f) => f.endsWith(".sig"));
const verSigs = allSigs.filter((f) => f.includes(version));
if (verSigs.length === 0) {
  console.error(`No .sig for v${version} in ${t.dir}.`);
  console.error(`Found instead: ${allSigs.join(", ") || "none"}.`);
  console.error(`Run the signed \`npm run tauri build\` for this version first, and make sure signing finished.`);
  process.exit(1);
}
const sigs = verSigs.map((f) => join(t.dir, f));
sigs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
const sigPath = sigs[0];
const artifactPath = sigPath.slice(0, -4);
const artifactName = basename(artifactPath);
const signature = readFileSync(sigPath, "utf8").trim();

mkdirSync(OUT, { recursive: true });
const manifestPath = join(OUT, "latest.json");
let manifest = { version, notes: "Improvements and fixes.", pub_date: "", platforms: {} };
if (existsSync(manifestPath)) {
  const prev = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (prev.version === version) manifest = prev;
}
manifest.version = version;
manifest.pub_date = new Date().toISOString();
const downloadBase = `https://github.com/${GH_REPO}/releases/download/v${version}`;
manifest.platforms[t.key] = { signature, url: `${downloadBase}/${encodeURIComponent(artifactName)}` };

writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
copyFileSync(artifactPath, join(OUT, artifactName));

console.log(`\nOK  (${t.key}, v${version})`);
console.log(`  artifact : release/${artifactName}`);
console.log(`  manifest : release/latest.json`);
console.log(`\nPublish a v${version} release at https://github.com/${GH_REPO}/releases`);
console.log(`and upload the files in release/ (latest.json and the installer).`);
console.log(`(edit "notes" in latest.json first, if you want)`);
