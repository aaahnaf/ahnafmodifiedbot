"use strict";

/**
 * supervisor.js - tiny parent process that keeps the real bot (the "worker")
 * alive forever.
 *
 * Why: a Node process can die in ways no in-process code can recover from
 * (out-of-memory, native crash, event loop wedged, process.exit after repeated
 * errors). The supervisor is deliberately minimal (no mineflayer, no express) so
 * it has almost nothing that could crash. It:
 *   - restarts the worker whenever it exits, with capped exponential backoff,
 *   - kills + restarts a worker whose event loop stops sending heartbeats,
 *   - forwards SIGTERM/SIGINT so panel stop/restart still works cleanly.
 */
const { fork } = require("child_process");

const HEARTBEAT_TIMEOUT_MS = 120000; // worker silent this long => wedged => SIGKILL
const HEALTHY_AFTER_MS = 60000;      // a worker that lived this long resets the crash backoff
const MAX_BACKOFF_MS = 30000;

function run(script) {
  const log = (m) => console.log(`[${new Date().toLocaleTimeString()}] [Supervisor] ${m}`);
  let child = null;
  let startedAt = 0;
  let lastBeat = 0;
  let crashes = 0;
  let stopping = false;
  let restartTimer = null;

  function scheduleRestart(why) {
    if (stopping || restartTimer) return;
    const lived = Date.now() - startedAt;
    if (lived > HEALTHY_AFTER_MS) crashes = 0;
    const delay = Math.min(1000 * Math.pow(2, crashes), MAX_BACKOFF_MS);
    crashes++;
    log(`Worker ${why}. Restarting in ${Math.round(delay / 1000)}s (restart #${crashes})`);
    restartTimer = setTimeout(() => { restartTimer = null; spawn(); }, delay);
  }

  function spawn() {
    if (stopping) return;
    startedAt = Date.now();
    lastBeat = Date.now();
    let c;
    try {
      c = fork(script, process.argv.slice(2), {
        env: { ...process.env, BOT_WORKER: "1" },
        execArgv: process.execArgv,
      });
    } catch (e) {
      log(`fork failed: ${e.message}`);
      scheduleRestart("failed to start");
      return;
    }
    child = c;
    log(`Worker started (pid ${c.pid})`);
    c.on("message", (m) => { if (m && m.type === "heartbeat") lastBeat = Date.now(); });
    c.on("error", (e) => log(`Worker error: ${e.message}`));
    c.on("exit", (code, sig) => {
      if (child === c) child = null;
      if (stopping) { process.exit(code || 0); return; }
      scheduleRestart(`exited (code ${code}, signal ${sig})`);
    });
  }

  setInterval(() => {
    if (!child || stopping) return;
    if (Date.now() - lastBeat > HEARTBEAT_TIMEOUT_MS) {
      log("Worker stopped responding - killing it");
      lastBeat = Date.now();
      try { child.kill("SIGKILL"); } catch (_) {}
    }
  }, 15000);

  function stopAll(sig) {
    if (stopping) return;
    stopping = true;
    log(`${sig} received - stopping worker`);
    if (restartTimer) clearTimeout(restartTimer);
    if (!child) { process.exit(0); return; }
    try { child.kill("SIGTERM"); } catch (_) {}
    setTimeout(() => { try { child && child.kill("SIGKILL"); } catch (_) {} process.exit(0); }, 8000).unref();
  }
  process.on("SIGTERM", () => stopAll("SIGTERM"));
  process.on("SIGINT", () => stopAll("SIGINT"));
  process.on("uncaughtException", (e) => log(`Supervisor exception (ignored): ${e && e.message}`));
  process.on("unhandledRejection", (e) => log(`Supervisor rejection (ignored): ${e && e.message}`));

  spawn();
}

module.exports = { run };
