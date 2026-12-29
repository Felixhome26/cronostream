// Puts the PDFium library for the machine this runs on into
// `src-tauri/pdfium/`, from where Tauri bundles it with the app
// (`bundle.resources`) and `pdf_preview.rs` loads it. PDFium (Chrome's PDF
// engine, BSD/Apache) replaced Poppler, whose GPL doesn't fit a commercial
// app. Prebuilt binaries: https://github.com/bblanchon/pdfium-binaries
//
// Runs before `tauri dev`/`tauri build` and does nothing when the right
// version is already there. The version may be newer than the `pdfium_*` API
// level of the `pdfium-render` crate (its `pdfium_latest` feature, 7881 in
// 0.9.4) as long as PDFium has only added functions since: compare the
// archive's `include/` with the crate's `include/pdfium_<level>/`. Done for
// 8244 — no function removed, no signature changed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PDFIUM_RELEASE = "chromium/8244";

// SHA-256 of each archive, as GitHub lists it for the release. A release's
// assets can be replaced after the fact, so a mismatch aborts the build
// instead of bundling whatever the download returned. Update these together
// with PDFIUM_RELEASE (`gh api repos/bblanchon/pdfium-binaries/releases/tags/<tag>`
// shows each asset's `digest`).
const ASSETS = {
  "linux-x64": ["pdfium-linux-x64.tgz", "lib/libpdfium.so", "ad5d71bf468039425f6022ddcb1e4e30059dba4f5b72c65a22cd1f9b4d9aff44"],
  "linux-arm64": ["pdfium-linux-arm64.tgz", "lib/libpdfium.so", "b9337879acbcac2d0369d7ff4b8d55a8bb6a32bfa1a77736743bcb5c2c64bfda"],
  "darwin-x64": ["pdfium-mac-x64.tgz", "lib/libpdfium.dylib", "82611dfa1f07fb0115910d42c44c6a160736a05fdfa335dff521f50d2844c071"],
  "darwin-arm64": ["pdfium-mac-arm64.tgz", "lib/libpdfium.dylib", "507d694c4da611fd9209459644ec85742db0f134baed0fd547f349fa55b334e7"],
  "win32-x64": ["pdfium-win-x64.tgz", "bin/pdfium.dll", "10b05c6add7e0cdc5d675321b794215356c3ec48bff410c673d62a83538b798b"],
  "win32-arm64": ["pdfium-win-arm64.tgz", "bin/pdfium.dll", "37347f9f655fcf70ffcd2c90c1c09a929d6749c46fb6d371363f1aa82eca0a42"],
};

const platform = `${process.platform}-${process.arch}`;
const entry = ASSETS[platform];
if (!entry) {
  console.error(`fetch-pdfium: no PDFium build for ${platform}`);
  process.exit(1);
}
const [asset, libraryPath, sha256] = entry;
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "pdfium");
const stamp = `${PDFIUM_RELEASE} ${asset}`;
const libraryName = libraryPath.split("/").pop();

const stampFile = join(target, "VERSION");
if (existsSync(stampFile) && readFileSync(stampFile, "utf8").trim() === stamp && existsSync(join(target, libraryName))) {
  process.exit(0);
}

const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/${encodeURIComponent(PDFIUM_RELEASE)}/${asset}`;
console.log(`fetch-pdfium: downloading ${url}`);
const response = await fetch(url);
if (!response.ok) {
  console.error(`fetch-pdfium: download failed (${response.status})`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "cronostream-pdfium-"));
try {
  const archive = join(work, asset);
  const data = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(data).digest("hex");
  if (actual !== sha256) {
    console.error(`fetch-pdfium: checksum mismatch for ${asset} (expected ${sha256}, got ${actual})`);
    process.exit(1);
  }
  writeFileSync(archive, data);
  // `tar` ships with Linux, macOS and Windows 10+.
  execFileSync("tar", ["-xzf", archive, "-C", work], { stdio: "inherit" });

  rmSync(target, { recursive: true, force: true });
  mkdirSync(join(target, "licenses"), { recursive: true });
  cpSync(join(work, libraryPath), join(target, libraryName));
  cpSync(join(work, "LICENSE"), join(target, "licenses", "pdfium-LICENSE.txt"));
  cpSync(join(work, "licenses"), join(target, "licenses"), { recursive: true });
  writeFileSync(stampFile, `${stamp}\n`);
  console.log(`fetch-pdfium: ${libraryName} ready in src-tauri/pdfium/`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
