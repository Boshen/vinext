#!/usr/bin/env node
/**
 * Run cold-start-measure.mjs N times and report median / p95 / min of the
 * first-HTTP-200 time. Cold start is noisy (re-optimization+reload hazard), so
 * single runs lie — always compare medians.
 *
 * Usage: node bench-n.mjs <dir> <basePort> <N> [label]
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const dir = process.argv[2] || join(import.meta.dirname, "vinext");
const basePort = parseInt(process.argv[3] || "4200", 10);
const N = parseInt(process.argv[4] || "7", 10);
const label = process.argv[5] || "run";
const measure = join(import.meta.dirname, "cold-start-measure.mjs");

const firstBytes = [];
const compiles = [];
const renders = [];
const readys = [];

for (let i = 0; i < N; i++) {
  const port = basePort + i;
  let out = "";
  try {
    out = execFileSync("node", [measure, dir, String(port), "--label", `${label}${i}`], {
      encoding: "utf8",
      timeout: 120000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    out = (e.stdout || "") + (e.stderr || "");
  }
  const m = out.match(/SUMMARY (\{.*\})/);
  const compileLog = out.match(/compile: (\d+)ms, render: (\d+)ms/);
  if (m) {
    const s = JSON.parse(m[1]);
    if (s.firstByteMs != null) firstBytes.push(s.firstByteMs);
    if (s.serverReadyMs != null) readys.push(s.serverReadyMs);
  }
  if (compileLog) {
    compiles.push(parseInt(compileLog[1], 10));
    renders.push(parseInt(compileLog[2], 10));
  }
  process.stderr.write(
    `  run ${i + 1}/${N}: first200=${firstBytes.at(-1) ?? "FAIL"}ms` +
      (compileLog ? ` (compile ${compileLog[1]} render ${compileLog[2]})` : "") +
      "\n",
  );
}

const stat = (arr) => {
  if (!arr.length) return { median: null, p95: null, min: null, n: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { median: q(0.5), p95: q(0.95), min: s[0], max: s.at(-1), n: s.length };
};

const fb = stat(firstBytes);
const cp = stat(compiles);
const rn = stat(renders);
const rd = stat(readys);
console.log(
  JSON.stringify(
    {
      label,
      N,
      firstByteMs: fb,
      serverReadyMs: rd,
      compileMs: cp,
      renderMs: rn,
      rawFirstByte: firstBytes,
    },
    null,
    2,
  ),
);
console.log(
  `\nRESULT[${label}] first200 median=${fb.median}ms p95=${fb.p95}ms min=${fb.min}ms (n=${fb.n}) | compile median=${cp.median}ms | render median=${rn.median}ms | ready median=${rd.median}ms`,
);
