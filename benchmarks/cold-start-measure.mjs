#!/usr/bin/env node
/**
 * Fine-grained cold-start phase profiler for `vinext dev`.
 *
 * Spawns `vp dev` with the Vite dep-optimizer debug timers on, timestamps
 * EVERY stdout/stderr line relative to process spawn, detects phase-boundary
 * markers, and polls for the first HTTP 200. The absolute timeline lets us
 * attribute wall-clock to each cold-start phase:
 *
 *   spawn ─▶ "vinext dev" banner   = Node boot + module-graph load + loadVite + dotenv + lock
 *   banner ─▶ Local URL printed     = buildViteConfig + createServer (config resolve, plugin
 *                                      container, 3 env setup) + listen
 *   (optimizer debug lines)         = dep scan + prebundle per environment (rsc/ssr/client)
 *   URL ─▶ first HTTP 200           = first-request RSC flight + SSR->HTML transform waterfall
 *
 * Usage: node cold-start-measure.mjs <dir> <port> [--warm] [--label NAME]
 */
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] || join(import.meta.dirname, "vinext");
const port = parseInt(process.argv[3] || "4101", 10);
const warm = process.argv.includes("--warm");
const label = process.argv[process.argv.indexOf("--label") + 1] || "vinext";
const url = `http://localhost:${port}/`;

if (!warm) {
  // Cold: nuke the dep-optimizer cache so scan+prebundle run from scratch.
  rmSync(join(dir, "node_modules", ".vite"), { recursive: true, force: true });
}

const lines = []; // { t, stream, text }
let t0;

function now() {
  return Number(process.hrtime.bigint()) / 1e6; // ms
}

function record(stream, chunk) {
  const t = now() - t0;
  for (const text of chunk.toString().split("\n")) {
    if (text.trim() === "") continue;
    lines.push({ t, stream, text });
  }
}

async function waitFor200(timeoutMs = 120000) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const body = await res.text();
        return { t: now() - t0, status: res.status, bytes: body.length };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

t0 = now();
const proc = spawn("./node_modules/.bin/vp", ["dev", "--port", String(port)], {
  cwd: dir,
  detached: true,
  env: {
    ...process.env,
    PORT: String(port),
    // Vite dep-optimizer timing logs (per-environment scan + prebundle durations).
    DEBUG: "vite:deps,vite:optimize-deps,vite:esbuild,vite:resolve-details",
    FORCE_COLOR: "0",
  },
});
proc.stdout?.on("data", (d) => record("out", d));
proc.stderr?.on("data", (d) => record("err", d));

const first200 = await waitFor200();

// Give the optimizer debug lines a beat to flush, then snapshot.
await new Promise((r) => setTimeout(r, 300));

function find(re) {
  return lines.find((l) => re.test(l.text));
}

const banner = find(/vinext dev/);
const localUrl = find(/Local:|localhost:\d+\/?\s*$|➜/);
// Optimizer markers (Vite debug namespace text varies across versions).
const depTimingLines = lines.filter((l) => /vite:deps|vite:optimize/i.test(l.text));

const fmt = (t) => (t == null ? "  —  " : `${t.toFixed(0)} ms`.padStart(8));

console.log(
  `\n══════ COLD-START TIMELINE [${label}${warm ? " WARM" : " COLD"}] dir=${dir} ══════\n`,
);
console.log(`  spawn                         ${fmt(0)}`);
if (banner)
  console.log(
    `  "vinext dev" banner           ${fmt(banner.t)}   (boot+loadVite+dotenv+lock done)`,
  );
if (localUrl)
  console.log(
    `  Local URL printed (listen)    ${fmt(localUrl.t)}   (config+createServer+3 envs+listen done)`,
  );
if (first200)
  console.log(
    `  first HTTP ${first200.status} (${first200.bytes}B)        ${fmt(first200.t)}   ◀── COLD START`,
  );
else console.log(`  first HTTP 200                  NEVER (timeout)`);

console.log(`\n  ── derived phase shares ──`);
const tBanner = banner?.t ?? 0;
const tUrl = localUrl?.t ?? null;
const tDone = first200?.t ?? null;
if (tBanner) console.log(`  boot+modload+loadVite         ${fmt(tBanner)}`);
if (tUrl != null) console.log(`  config+createServer+listen    ${fmt(tUrl - tBanner)}`);
if (tDone != null && tUrl != null)
  console.log(
    `  scan+prebundle+first-render   ${fmt(tDone - tUrl)}   (split below via optimizer logs)`,
  );

console.log(
  `\n  ── dep-optimizer debug lines (${depTimingLines.length} total; timeline of scan/prebundle) ──`,
);
for (const l of depTimingLines.slice(0, 40)) {
  console.log(`   [${l.t.toFixed(0).padStart(6)}ms] ${l.text.slice(0, 160)}`);
}

console.log(`\n  ── all stdout markers (first 30) ──`);
for (const l of lines.filter((l) => l.stream === "out").slice(0, 30)) {
  console.log(`   [${l.t.toFixed(0).padStart(6)}ms] ${l.text.slice(0, 140)}`);
}

// Emit machine-readable summary line.
console.log(
  `\nSUMMARY ${JSON.stringify({
    label,
    warm,
    bootMs: tBanner ? Math.round(tBanner) : null,
    serverReadyMs: tUrl != null ? Math.round(tUrl) : null,
    firstByteMs: tDone != null ? Math.round(tDone) : null,
    bootShare: tBanner,
    createServerShare: tUrl != null ? Math.round(tUrl - tBanner) : null,
    scanPrebundleRenderShare: tDone != null && tUrl != null ? Math.round(tDone - tUrl) : null,
  })}`,
);

try {
  process.kill(-proc.pid, "SIGKILL");
} catch {}
process.exit(0);
