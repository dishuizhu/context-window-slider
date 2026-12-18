#!/usr/bin/env node
/*
 * Patches ZCode's app.asar to enable the floating context-window slider:
 *   1. relax the shell CSP (connect-src) to allow the local popover server
 *   2. inject renderer/assets/ctx-popover.js into renderer/index.html
 *   3. add renderer/assets/ctx-popover.js
 *
 * Repacks the asar, preserving the 17 unpacked native modules.
 *
 * Usage:
 *   node apply-popover-patch.mjs            # dry-run: build + verify to staging, touch nothing
 *   node apply-popover-patch.mjs --apply    # build + verify, then back up and swap the real asar
 *   node apply-popover-patch.mjs --rollback # restore app.asar / app.asar.unpacked from backup
 *
 * ZCode's install dir is auto-detected (Program Files, %LOCALAPPDATA%\Programs, D:).
 * Override:  --zcode-dir "C:\Path\To\ZCode"   (or env ZCODE_DIR)
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function detectZcodeResourcesDir() {
  const candidates = [];
  const argv = process.argv;
  const flagIdx = argv.indexOf("--zcode-dir");
  if (flagIdx !== -1 && argv[flagIdx + 1]) candidates.push(argv[flagIdx + 1]);
  if (process.env.ZCODE_DIR) candidates.push(process.env.ZCODE_DIR);
  const pf = process.env.PROGRAMFILES || "C:/Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)";
  if (process.env.LOCALAPPDATA) candidates.push(process.env.LOCALAPPDATA + "/Programs/ZCode");
  candidates.push(pf + "/ZCode");
  candidates.push(pf86 + "/ZCode");
  candidates.push("D:/Program Files/ZCode");
  candidates.push("C:/ZCode");
  for (const dir of candidates) {
    const res = path.join(dir, "resources");
    if (fs.existsSync(path.join(res, "app.asar"))) return res;
  }
  return null;
}

const APP_DIR = detectZcodeResourcesDir();
if (!APP_DIR) {
  console.error("找不到 ZCode 安装目录。请用 --zcode-dir 指定 ZCode 安装路径（里面有 resources/app.asar 的那层），或设环境变量 ZCODE_DIR。");
  process.exit(1);
}
const APP_ASAR = path.join(APP_DIR, "app.asar");
const APP_UNPACKED = path.join(APP_DIR, "app.asar.unpacked");
const CTX_POPOVER_SRC = path.join(__dirname, "ctx-popover.js");
const PORT = 52318;

// app code lives under out/ inside the asar
const REL_MAIN = "out/main/index.js";
const REL_HTML = "out/renderer/index.html";
const REL_POPOVER = "out/renderer/assets/ctx-popover.js";

const args = new Set(process.argv.slice(2));
const MODE_APPLY = args.has("--apply");
const MODE_ROLLBACK = args.has("--rollback");

function ensureAsar() {
  try {
    return require("@electron/asar");
  } catch {
    console.log("[setup] installing @electron/asar ...");
    execSync("npm install @electron/asar --no-audit --no-fund --loglevel=error", {
      cwd: __dirname,
      stdio: "inherit",
    });
    return require("@electron/asar");
  }
}

function backupPaths() {
  return { asar: APP_ASAR + ".popover-bak", unpacked: APP_UNPACKED + ".popover-bak" };
}

function rollback() {
  const bak = backupPaths();
  if (!fs.existsSync(bak.asar)) {
    console.error("No backup found at", bak.asar, "- cannot roll back.");
    process.exit(1);
  }
  fs.copyFileSync(bak.asar, APP_ASAR);
  if (fs.existsSync(bak.unpacked)) {
    fs.rmSync(APP_UNPACKED, { recursive: true, force: true });
    fs.cpSync(bak.unpacked, APP_UNPACKED, { recursive: true });
  }
  console.log("Rolled back app.asar from backup. Restart ZCode.");
}

function patchMainIndex(content) {
  // The shell CSP is assigned to a short minified identifier (e.g. `Jm=[...]`);
  // the identifier varies between builds, so match any short assignment whose
  // array contains the connect-src directive.
  const targetNone = `"connect-src 'none'"`;
  const targetPatched = `"connect-src http://127.0.0.1:${PORT}"`;
  const re = /([A-Za-z_$][\w$]{0,3})=(\[[^\]]*\])/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    const arrayStr = m[2];
    if (!arrayStr.includes(targetNone) && !arrayStr.includes(targetPatched)) continue;
    if (arrayStr.includes(targetPatched)) return { content, changed: false };
    if (!arrayStr.includes(targetNone)) {
      throw new Error("Unexpected connect-src state (already patched differently?): " + arrayStr.slice(0, 120));
    }
    const newArr = arrayStr.replace(targetNone, targetPatched);
    return { content: content.replace(m[0], `${m[1]}=${newArr}`), changed: true };
  }
  throw new Error(`Could not locate shell CSP array ("connect-src 'none'") in main/index.js`);
}

function patchIndexHtml(content) {
  if (content.includes("ctx-popover.js")) return { content, changed: false };
  if (!content.includes("</body>")) throw new Error("renderer/index.html has no </body>");
  const tag = `<script src="./assets/ctx-popover.js"></script>`;
  return { content: content.replace("</body>", `${tag}\n</body>`), changed: true };
}

function countNativeFiles(dir) {
  let n = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(node|dll|exe)$/i.test(e.name)) n++;
    }
  };
  walk(dir);
  return n;
}

function verify(asar, outFile, expectedUnpacked) {
  const vdir = outFile + ".verify";
  asar.extractAll(outFile, vdir);
  try {
    const mainJs = fs.readFileSync(path.join(vdir, REL_MAIN), "utf8");
    if (!mainJs.includes(`http://127.0.0.1:${PORT}`)) throw new Error("CSP patch missing in repacked main/index.js");
    const html = fs.readFileSync(path.join(vdir, REL_HTML), "utf8");
    if (!html.includes("ctx-popover.js")) throw new Error("script injection missing in repacked index.html");
    const popover = fs.readFileSync(path.join(vdir, REL_POPOVER), "utf8");
    if (!popover.includes("__ctxPopoverLoaded")) throw new Error("ctx-popover.js content mismatch");
  } finally {
    fs.rmSync(vdir, { recursive: true, force: true });
  }
  const unpackedDir = outFile + ".unpacked";
  if (!fs.existsSync(unpackedDir)) throw new Error("repacked asar has no .unpacked dir");
  const unpackedCount = countNativeFiles(unpackedDir);
  if (unpackedCount !== expectedUnpacked) {
    throw new Error(`expected ${expectedUnpacked} unpacked native files, got ${unpackedCount}`);
  }
  return { unpackedCount };
}

async function main() {
  if (MODE_ROLLBACK) return rollback();

  console.log("ZCode resources:", APP_DIR);
  const asar = ensureAsar();
  if (!fs.existsSync(APP_ASAR)) throw new Error("app.asar not found at " + APP_ASAR);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "zc-popover-"));
  const outDir = path.join(work, "out");
  const outFile = path.join(work, "app.asar");

  console.log("[1/5] extracting app.asar ...");
  asar.extractAll(APP_ASAR, outDir);
  const ptyNode = path.join(outDir, "node_modules/node-pty/prebuilds/win32-x64/pty.node");
  if (!fs.existsSync(ptyNode)) {
    throw new Error("extractAll did not extract unpacked native files - aborting");
  }

  const expectedUnpacked = countNativeFiles(outDir);
  console.log(`      native files to keep unpacked: ${expectedUnpacked}`);

  console.log("[2/5] patching main/index.js + index.html + adding ctx-popover.js ...");
  const mainRes = patchMainIndex(fs.readFileSync(path.join(outDir, REL_MAIN), "utf8"));
  fs.writeFileSync(path.join(outDir, REL_MAIN), mainRes.content, "utf8");
  const htmlRes = patchIndexHtml(fs.readFileSync(path.join(outDir, REL_HTML), "utf8"));
  fs.writeFileSync(path.join(outDir, REL_HTML), htmlRes.content, "utf8");
  fs.copyFileSync(CTX_POPOVER_SRC, path.join(outDir, REL_POPOVER));

  console.log(`[3/5] repacking asar (preserving ${expectedUnpacked} unpacked native files) ...`);
  await asar.createPackageWithOptions(outDir, outFile, { unpack: "**/*.{node,dll,exe}" });

  console.log("[4/5] verifying repacked asar ...");
  const info = verify(asar, outFile, expectedUnpacked);
  console.log(`      ok - ${info.unpackedCount} unpacked; CSP changed=${mainRes.changed}, injection=${htmlRes.changed}`);

  if (!MODE_APPLY) {
    console.log("\nDRY-RUN OK. Staged at:", outFile);
    console.log("Run with --apply to back up + swap the real asar (close ZCode first).");
    fs.rmSync(work, { recursive: true, force: true });
    return;
  }

  console.log("[5/5] backing up + swapping (ZCode must be closed) ...");
  const bak = backupPaths();
  if (!fs.existsSync(bak.asar)) {
    fs.copyFileSync(APP_ASAR, bak.asar);
    if (fs.existsSync(APP_UNPACKED)) fs.cpSync(APP_UNPACKED, bak.unpacked, { recursive: true });
    console.log("      backup created:", bak.asar);
  } else {
    console.log("      backup already exists, keeping it");
  }
  fs.copyFileSync(outFile, APP_ASAR);
  fs.rmSync(APP_UNPACKED, { recursive: true, force: true });
  fs.cpSync(outFile + ".unpacked", APP_UNPACKED, { recursive: true });

  fs.rmSync(work, { recursive: true, force: true });
  console.log("\nAPPLIED. Restart ZCode to use the floating slider.");
}

main().catch((err) => {
  console.error("FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
});