import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

const root = resolve(import.meta.dirname, "..");
const serverPath = join(root, "digital-mixer", "server.mjs");
let processHandle;
let dataDirectory;
let baseUrl;
let cookie;

async function startServer() {
  if (!dataDirectory) dataDirectory = await mkdtemp(join(tmpdir(), "phaseshift-library-test-"));
  const token = randomBytes(24).toString("hex");
  processHandle = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: {
      ...process.env,
      PHASESHIFT_DESKTOP: "1",
      PULSEGRID_HOST: "127.0.0.1",
      PULSEGRID_PORT: "0",
      PULSEGRID_DATA_DIR: dataDirectory,
      PULSEGRID_SESSION_TOKEN: token,
      PULSEGRID_PYTHON: process.execPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise((resolvePromise, reject) => {
    let output = "";
    let errors = "";
    const timeout = setTimeout(() => reject(new Error(`Timed out starting test server. ${errors}`)), 15000);
    processHandle.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const match = output.match(/PULSEGRID ready at http:\/\/127\.0\.0\.1:(\d+)\/digital-mixer\//);
      if (match) {
        clearTimeout(timeout);
        baseUrl = `http://127.0.0.1:${match[1]}`;
        resolvePromise();
      }
    });
    processHandle.stderr.on("data", (chunk) => { errors += chunk.toString(); });
    processHandle.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    processHandle.once("exit", (code) => {
      if (!baseUrl) {
        clearTimeout(timeout);
        reject(new Error(`Test server exited with code ${code}. ${errors}`));
      }
    });
  });

  const page = await fetch(`${baseUrl}/digital-mixer/`);
  assert.equal(page.status, 200);
  const setCookie = page.headers.get("set-cookie");
  assert.ok(setCookie?.includes("phaseshift_session="), "desktop HTML response must set an HttpOnly app session");
  cookie = setCookie.split(";")[0];
  return token;
}

async function stopServer() {
  const child = processHandle;
  if (!child) return;
  await new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise();
      return;
    }
    child.once("exit", resolvePromise);
    child.kill();
  });
  processHandle = null;
}

async function api(path, options = {}) {
  return fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.headers || {}),
      cookie,
    },
  });
}

test("persistent library import, duplicate detection, playback range, analysis and removal", async (t) => {
  const token = await startServer();
  t.after(async () => {
    if (processHandle && !processHandle.killed) processHandle.kill();
    if (dataDirectory) await rm(dataDirectory, { recursive: true, force: true });
  });

  const deniedHealth = await fetch(`${baseUrl}/api/health`);
  assert.equal(deniedHealth.status, 401, "health endpoint must reject requests without the desktop session cookie");

  const denied = await fetch(`${baseUrl}/api/library`);
  assert.equal(denied.status, 401, "library endpoints must reject requests without the desktop session cookie");

  const health = await api("/api/health");
  assert.equal(health.status, 200, "the desktop session may check local analysis health");

  const crossOrigin = await fetch(`${baseUrl}/api/library`, {
    headers: { cookie, origin: "http://attacker.invalid" },
  });
  assert.equal(crossOrigin.status, 403, "cross-origin requests must be rejected");

  const audio = Buffer.from("RIFFPHASESHIFTTESTWAVE", "utf8");
  const imported = await api("/api/library/import", {
    method: "POST",
    headers: {
      "content-type": "audio/wav",
      "x-file-name": encodeURIComponent("Test Artist - Test Track.wav"),
    },
    body: audio,
  });
  assert.equal(imported.status, 201);
  const importedPayload = await imported.json();
  assert.equal(importedPayload.ok, true);
  assert.equal(importedPayload.track.title, "Test Track");
  assert.equal(importedPayload.track.artist, "Test Artist");
  const trackId = importedPayload.track.id;

  const savedLibraryState = {
    tracks: {
      [trackId]: { bpm: 128, rating: 5, tag: "PEAK TIME", hotCues: [12, 48, null] },
    },
    crates: {
      "Weekend Set": [trackId],
    },
  };
  const saveState = await api("/api/library/state", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(savedLibraryState),
  });
  assert.equal(saveState.status, 200);

  const readState = await api("/api/library/state");
  const persistedState = await readState.json();
  assert.equal(persistedState.state.tracks[trackId].rating, 5);
  assert.deepEqual(persistedState.state.crates["Weekend Set"], [trackId]);

  // Restart the local server with the same app-data folder but a new loopback port and session token.
  await stopServer();
  await startServer();
  const stateAfterRestart = await api("/api/library/state");
  const restartedState = await stateAfterRestart.json();
  assert.equal(restartedState.state.tracks[trackId].rating, 5);
  assert.deepEqual(restartedState.state.crates["Weekend Set"], [trackId]);

  const duplicate = await api("/api/library/import", {
    method: "POST",
    headers: {
      "content-type": "audio/wav",
      "x-file-name": encodeURIComponent("Another Name.wav"),
    },
    body: audio,
  });
  assert.equal(duplicate.status, 200);
  const duplicatePayload = await duplicate.json();
  assert.equal(duplicatePayload.duplicate, true);
  assert.equal(duplicatePayload.track.id, trackId);

  const listBeforeAnalysis = await api("/api/library");
  const listPayload = await listBeforeAnalysis.json();
  assert.equal(listPayload.tracks.length, 1);
  assert.equal(listPayload.tracks[0].id, trackId);

  const fullAudio = await api(importedPayload.track.audioUrl);
  assert.equal(fullAudio.status, 200);
  assert.deepEqual(Buffer.from(await fullAudio.arrayBuffer()), audio);

  const partialAudio = await api(importedPayload.track.audioUrl, {
    headers: { range: "bytes=0-3" },
  });
  assert.equal(partialAudio.status, 206);
  assert.equal(partialAudio.headers.get("content-range"), `bytes 0-3/${audio.length}`);
  assert.deepEqual(Buffer.from(await partialAudio.arrayBuffer()), audio.subarray(0, 4));

  const savedAnalysis = await api(`/api/library/${trackId}/analysis`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ analysis: { bpm: 128, camelot: "8A", segments: [] }, peaks: [0.1, 0.3, 0.5] }),
  });
  assert.equal(savedAnalysis.status, 200);

  const listWithAnalysis = await api("/api/library");
  const persistedPayload = await listWithAnalysis.json();
  assert.equal(persistedPayload.tracks[0].analysisRecord.analysis.bpm, 128);
  assert.deepEqual(persistedPayload.tracks[0].analysisRecord.peaks, [0.1, 0.3, 0.5]);

  const removed = await api(`/api/library/${trackId}`, { method: "DELETE" });
  assert.equal(removed.status, 200);
  const listAfterRemoval = await api("/api/library");
  assert.equal((await listAfterRemoval.json()).tracks.length, 0);

  const stateAfterRemoval = await api("/api/library/state");
  const finalState = await stateAfterRemoval.json();
  assert.equal(finalState.state.tracks[trackId], undefined);
  assert.deepEqual(finalState.state.crates["Weekend Set"], []);

  const missingAudio = await api(importedPayload.track.audioUrl);
  assert.equal(missingAudio.status, 404);
});
