import http from "node:http";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, delimiter, extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { normalizeLiveTakeoverAudit, transitionDurationProfile } from "./transition-policy.mjs";
import { allowedLocalHost, allowedLocalOrigin, matchesBootToken, sessionCookie } from "./security-policy.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const APP_ROOT = resolve(import.meta.dirname);
const DATA_ROOT = resolve(ROOT, process.env.PULSEGRID_DATA_DIR || join(APP_ROOT, "runtime"));
const RUNTIME_ROOT = join(DATA_ROOT, "jobs");
const LIBRARY_ROOT = join(DATA_ROOT, "library");
const LIBRARY_INDEX_PATH = join(DATA_ROOT, "library.json");
const LIBRARY_STATE_PATH = join(DATA_ROOT, "library-state.json");
const SESSION_TOKEN = String(process.env.PULSEGRID_SESSION_TOKEN || "");
let pendingBootToken = String(process.env.PULSEGRID_BOOT_TOKEN || "");
const SESSION_COOKIE_NAME = "phaseshift_session";
const DESKTOP_MODE = process.env.PHASESHIFT_DESKTOP === "1";
const MAKER = join(ROOT, "skills", "bass-set-maker", "scripts", "bass_set_maker.py");
const HOME_ROOT = process.env.HOME || process.env.USERPROFILE || "";
const HOST = String(process.env.PULSEGRID_HOST || process.env.HOST || "127.0.0.1").trim() || "127.0.0.1";
const PORT = parsePort(process.env.PULSEGRID_PORT || process.env.PORT || process.argv[2] || 4173, DESKTOP_MODE);
const MAX_UPLOAD_BYTES = 600 * 1024 * 1024;

function parsePort(value, allowEphemeral = false) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < (allowEphemeral ? 0 : 1) || port > 65535) {
    throw new Error(`Invalid PulseGrid port "${value}". Set PORT or PULSEGRID_PORT to an integer from ${allowEphemeral ? 0 : 1} to 65535.`);
  }
  return port;
}

function resolvePython() {
  const configured = String(process.env.PULSEGRID_PYTHON || "").trim();
  if (configured) {
    if (isAbsolute(configured)) return configured;
    if (configured.includes("/") || configured.includes("\\")) return resolve(ROOT, configured);
    return configured;
  }
  const executable = process.platform === "win32" ? "python.exe" : "python";
  const candidates = [
    join(ROOT, ".venv", process.platform === "win32" ? "Scripts" : "bin", executable),
    // Keep compatibility with older local checkouts that created the venv here.
    join(APP_ROOT, ".venv", process.platform === "win32" ? "Scripts" : "bin", executable),
  ];
  return candidates.find((candidate) => existsSync(candidate)) || (process.platform === "win32" ? "python" : "python3");
}

const PYTHON = resolvePython();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
};
const SEEKABLE_AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".aif", ".aiff", ".m4a", ".aac", ".flac", ".ogg", ".opus"]);
const MANUAL_TRANSITION_CLEARANCE_TOKENS = [
  "manual_vocal_ok",
  "manual_listened_ok",
  "vocal_phrase_end",
  "vocal_tail_clear",
  "lyrics_clear",
  "hook_end",
  "post_vocal",
  "allow_vocal_cut",
  "allow_lyric_cut",
  "vocal_safe_exit",
  "allow_unresolved_drop_cut",
  "allow_distant_key",
  "allow_key_clash",
  "harmonic_reset_ok",
  "percussive_cut",
  "no_melodic_overlap",
  "key_clash_accepted",
];

try {
  await Promise.all([
    mkdir(RUNTIME_ROOT, { recursive: true }),
    mkdir(LIBRARY_ROOT, { recursive: true }),
  ]);
} catch (error) {
  throw new Error(`Unable to create the PHASESHIFT data directory at ${DATA_ROOT}: ${error.message}`);
}

function json(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": payload.length,
    "cache-control": "no-store",
  });
  res.end(payload);
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function hasSessionCookie(req) {
  if (!SESSION_TOKEN) return true;
  const cookies = String(req.headers.cookie || "").split(";").map((item) => item.trim());
  return cookies.includes(`${SESSION_COOKIE_NAME}=${SESSION_TOKEN}`);
}

async function readLibraryIndex() {
  try {
    const parsed = JSON.parse(await readFile(LIBRARY_INDEX_PATH, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeLibraryIndex(records) {
  const temporary = `${LIBRARY_INDEX_PATH}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(records, null, 2), { encoding: "utf8", flag: "wx" });
  await rename(temporary, LIBRARY_INDEX_PATH);
}

async function readLibraryState() {
  try {
    const saved = JSON.parse(await readFile(LIBRARY_STATE_PATH, "utf8"));
    return {
      tracks: saved.tracks && typeof saved.tracks === "object" && !Array.isArray(saved.tracks) ? saved.tracks : {},
      crates: saved.crates && typeof saved.crates === "object" && !Array.isArray(saved.crates) ? saved.crates : {},
    };
  } catch (error) {
    if (error.code === "ENOENT") return { tracks: {}, crates: {} };
    throw error;
  }
}

async function writeLibraryStateToDisk(state) {
  const temporary = `${LIBRARY_STATE_PATH}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2), { encoding: "utf8", flag: "wx" });
  await rename(temporary, LIBRARY_STATE_PATH);
}

async function writeLibraryState(req, res) {
  const body = JSON.parse((await collectBody(req, 10 * 1024 * 1024)).toString("utf8") || "{}");
  if (!body.tracks || typeof body.tracks !== "object" || Array.isArray(body.tracks)) {
    throw httpError(400, "Track metadata must be an object.");
  }
  if (!body.crates || typeof body.crates !== "object" || Array.isArray(body.crates)) {
    throw httpError(400, "Crates must be an object.");
  }

  const crates = {};
  for (const [name, ids] of Object.entries(body.crates)) {
    if (typeof name !== "string" || !Array.isArray(ids)) continue;
    crates[name.slice(0, 120)] = ids.filter((id) => typeof id === "string").slice(0, 10000);
  }
  const state = { tracks: body.tracks, crates };
  await writeLibraryStateToDisk(state);
  json(res, 200, { ok: true });
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function libraryAudioUrl(id) {
  return `/api/library/${encodeURIComponent(id)}/audio`;
}

function trackNameFromFilename(filename) {
  const extension = extname(filename);
  const stem = basename(filename, extension);
  const parts = stem.split(/\s[-–—]\s/);
  if (parts.length > 1) {
    return { artist: parts.shift().trim() || "Unknown artist", title: parts.join(" - ").trim() || stem };
  }
  return { artist: "Unknown artist", title: stem || "Untitled track" };
}

async function importLibraryTrack(req, res) {
  const originalName = safeName(req.headers["x-file-name"] || "untitled.wav");
  const extension = extname(originalName).toLowerCase();
  if (!SEEKABLE_AUDIO_EXTENSIONS.has(extension)) {
    throw httpError(415, "Unsupported audio type. Use WAV, MP3, AIFF, M4A, AAC, FLAC, OGG or Opus.");
  }

  const temporaryId = randomUUID();
  const temporaryPath = join(LIBRARY_ROOT, `.${temporaryId}.upload`);
  let moved = false;
  try {
    const sizeBytes = await receiveAudio(req, temporaryPath);
    const sha256 = await sha256File(temporaryPath);
    const records = await readLibraryIndex();
    const duplicate = records.find((item) => item.sha256 === sha256);
    if (duplicate) {
      await unlink(temporaryPath).catch(() => {});
      json(res, 200, {
        ok: true,
        duplicate: true,
        track: { ...duplicate, audioUrl: libraryAudioUrl(duplicate.id) },
      });
      return;
    }

    const id = randomUUID();
    const fileName = `${id}${extension}`;
    const destination = join(LIBRARY_ROOT, fileName);
    await rename(temporaryPath, destination);
    moved = true;
    const metadata = trackNameFromFilename(originalName);
    const track = {
      id,
      fileName,
      originalName,
      title: metadata.title,
      artist: metadata.artist,
      sizeBytes,
      sha256,
      importedAt: new Date().toISOString(),
    };
    records.push(track);
    await writeLibraryIndex(records);
    json(res, 201, { ok: true, duplicate: false, track: { ...track, audioUrl: libraryAudioUrl(id) } });
  } catch (error) {
    if (!moved) await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function listLibraryTracks(res) {
  const records = await readLibraryIndex();
  const tracks = await Promise.all(records.map(async (track) => {
    let analysisRecord = null;
    let aiAnalysisRecord = null;
    try {
      analysisRecord = JSON.parse(await readFile(join(LIBRARY_ROOT, `${track.id}.analysis.json`), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`Could not read saved analysis for ${track.id}:`, error.message);
    }
    try {
      aiAnalysisRecord = JSON.parse(await readFile(join(LIBRARY_ROOT, `${track.id}.ai-analysis.json`), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") console.warn(`Could not read saved AI analysis for ${track.id}:`, error.message);
    }
    return { ...track, audioUrl: libraryAudioUrl(track.id), analysisRecord, aiAnalysisRecord };
  }));
  json(res, 200, { ok: true, tracks });
}

const AI_SERVICE_URL = String(process.env.PHASESHIFT_AI_URL || "").replace(/\/$/, "");
const AI_SERVICE_TOKEN = String(process.env.PHASESHIFT_AI_TOKEN || "");

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function analyseLibraryTrackWithAi(trackId) {
  if (!AI_SERVICE_URL || !AI_SERVICE_TOKEN) throw httpError(503, "PHASESHIFT-AI is not installed or running. Use Tools > Set up / repair track analysis, then restart PHASESHIFT.");
  if (!/^[0-9a-f-]{36}$/i.test(trackId)) throw httpError(400, "Invalid library track ID.");
  const records = await readLibraryIndex();
  const track = records.find((item) => item.id === trackId);
  if (!track) throw httpError(404, "Track is not in the library.");
  const audioPath = resolve(LIBRARY_ROOT, track.fileName);
  if (!audioPath.startsWith(`${LIBRARY_ROOT}${sep}`) || !existsSync(audioPath)) {
    throw httpError(404, "The original audio file is missing from the PHASESHIFT library.");
  }

  const headers = { authorization: `Bearer ${AI_SERVICE_TOKEN}`, "content-type": "application/json" };
  const created = await fetch(`${AI_SERVICE_URL}/api/v1/tracks/analyse`, {
    method: "POST",
    headers,
    body: JSON.stringify({ audio_path: audioPath }),
    signal: AbortSignal.timeout(15000),
  });
  const createdBody = await created.json().catch(() => ({}));
  if (!created.ok || !createdBody.job_id) {
    throw httpError(created.status || 502, createdBody.error || createdBody.detail || "The AI service could not start track analysis.");
  }

  const deadline = Date.now() + 20 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(500);
    const response = await fetch(`${AI_SERVICE_URL}/api/v1/jobs/${encodeURIComponent(createdBody.job_id)}`, {
      headers: { authorization: `Bearer ${AI_SERVICE_TOKEN}` },
      signal: AbortSignal.timeout(15000),
    });
    const job = await response.json().catch(() => ({}));
    if (!response.ok) throw httpError(response.status || 502, job.error || "Could not read AI analysis job status.");
    if (job.status === "completed" && job.result) {
      const result = job.result;
      const destination = join(LIBRARY_ROOT, `${trackId}.ai-analysis.json`);
      const temporary = `${destination}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ analysis: result, analysedAt: new Date().toISOString() }), { encoding: "utf8", flag: "wx" });
      await rename(temporary, destination);
      return result;
    }
    if (job.status === "failed" || job.status === "cancelled") {
      throw httpError(422, job.error || job.message || "AI analysis did not complete.");
    }
  }
  throw httpError(504, "AI analysis took too long. You can try again.");
}

async function runAiAnalysisRoute(req, res, trackId) {
  const result = await analyseLibraryTrackWithAi(trackId);
  json(res, 200, { ok: true, trackId, analysis: result });
}

async function saveLibraryAnalysis(req, res, trackId) {
  const records = await readLibraryIndex();
  if (!records.some((item) => item.id === trackId)) throw httpError(404, "Track is not in the library");
  const body = JSON.parse((await collectBody(req, 30 * 1024 * 1024)).toString("utf8") || "{}");
  if (!body.analysis || typeof body.analysis !== "object") throw httpError(400, "A valid analysis object is required");
  const peaks = Array.isArray(body.peaks) ? body.peaks.map((value) => Number(value) || 0) : [];
  const analysisPath = join(LIBRARY_ROOT, `${trackId}.analysis.json`);
  const temporary = `${analysisPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ analysis: body.analysis, peaks }), { encoding: "utf8", flag: "wx" });
  await rename(temporary, analysisPath);
  json(res, 200, { ok: true });
}

async function removeLibraryTrack(res, trackId) {
  const records = await readLibraryIndex();
  const track = records.find((item) => item.id === trackId);
  if (!track) throw httpError(404, "Track is not in the library");
  const remaining = records.filter((item) => item.id !== trackId);
  const libraryState = await readLibraryState();
  delete libraryState.tracks[trackId];
  for (const [name, ids] of Object.entries(libraryState.crates)) {
    libraryState.crates[name] = Array.isArray(ids) ? ids.filter((id) => id !== trackId) : [];
  }
  await writeLibraryStateToDisk(libraryState);
  await writeLibraryIndex(remaining);
  await Promise.all([
    unlink(join(LIBRARY_ROOT, track.fileName)).catch((error) => { if (error.code !== "ENOENT") throw error; }),
    unlink(join(LIBRARY_ROOT, `${trackId}.analysis.json`)).catch((error) => { if (error.code !== "ENOENT") throw error; }),
    unlink(join(LIBRARY_ROOT, `${trackId}.ai-analysis.json`)).catch((error) => { if (error.code !== "ENOENT") throw error; }),
  ]);
  json(res, 200, { ok: true, removed: trackId });
}

async function serveLibraryAudio(res, trackId, rangeHeader) {
  const records = await readLibraryIndex();
  const track = records.find((item) => item.id === trackId);
  if (!track) throw httpError(404, "Track is not in the library");
  const file = join(LIBRARY_ROOT, track.fileName);
  const fileInfo = await stat(file).catch(() => null);
  if (!fileInfo?.isFile()) throw httpError(404, "Audio file is missing from the library");
  const extension = extname(file).toLowerCase();
  const contentType = MIME[extension] || "application/octet-stream";
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
    let start = -1;
    let end = -1;
    if (match?.[1]) {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), fileInfo.size - 1) : fileInfo.size - 1;
    } else if (match?.[2]) {
      const suffixLength = Number(match[2]);
      if (Number.isSafeInteger(suffixLength) && suffixLength > 0) {
        start = Math.max(0, fileInfo.size - suffixLength);
        end = fileInfo.size - 1;
      }
    }
    if (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= fileInfo.size) {
      res.writeHead(416, { "content-range": `bytes */${fileInfo.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "content-type": contentType,
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${fileInfo.size}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    "content-type": contentType,
    "content-length": fileInfo.size,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  });
  createReadStream(file).pipe(res);
}

function safeName(value, fallback = "track.wav") {
  const decoded = decodeURIComponent(String(value || fallback));
  const clean = basename(decoded).replace(/[^\p{L}\p{N}._()\- ]/gu, "_").slice(0, 160);
  return clean || fallback;
}

function commandEnv(jobRoot) {
  const cacheRoot = process.env.XDG_CACHE_HOME || join(jobRoot, ".cache");
  const commandPaths = [join(ROOT, "tools", "rubberband", "bin")];
  if (process.platform === "darwin") commandPaths.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin");
  else if (process.platform !== "win32") commandPaths.push("/usr/local/bin", "/usr/bin", "/bin");
  if (HOME_ROOT) commandPaths.push(join(HOME_ROOT, ".local", "bin"));
  if (process.env.PATH) commandPaths.push(process.env.PATH);
  return {
    ...process.env,
    PATH: [...new Set(commandPaths.filter(Boolean))].join(delimiter),
    MPLCONFIGDIR: join(cacheRoot, "matplotlib"),
    XDG_CACHE_HOME: cacheRoot,
    NUMBA_CACHE_DIR: join(cacheRoot, "numba"),
    TORCH_HOME: join(cacheRoot, "torch"),
    HF_HOME: join(cacheRoot, "huggingface"),
  };
}

function runDependencyProbe(command, args, label, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${label} check timed out`));
    }, 60 * 1000);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      const advice = label === "Python"
        ? "Set PULSEGRID_PYTHON to a Python executable with the project dependencies installed."
        : "Install FFmpeg and make sure it is available on PATH.";
      reject(new Error(`${label} could not be started (${command}): ${error.message}. ${advice}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = (stderr || stdout || `exit code ${code}`).trim().slice(-3000);
        reject(new Error(`${label} dependency check failed: ${detail}`));
        return;
      }
      resolvePromise(stdout.trim());
    });
  });
}

let engineProbePromise = null;

async function ensureEngineAvailable(jobRoot = RUNTIME_ROOT) {
  if (!engineProbePromise) {
    engineProbePromise = (async () => {
      if (!existsSync(MAKER)) {
        throw new Error(`bass-set-maker was not found at ${MAKER}. Keep skills/bass-set-maker in the PulseGrid repository.`);
      }
      await Promise.all([
        mkdir(join(jobRoot, ".cache", "matplotlib"), { recursive: true }),
        mkdir(join(jobRoot, ".cache", "numba"), { recursive: true }),
        mkdir(join(jobRoot, ".cache", "torch"), { recursive: true }),
        mkdir(join(jobRoot, ".cache", "huggingface"), { recursive: true }),
      ]);
      const env = commandEnv(jobRoot);
      const python = await runDependencyProbe(
        PYTHON,
        ["-c", "import sys, numpy, librosa, soundfile, scipy; print(sys.executable); print(sys.version.split()[0])"],
        "Python",
        env,
      );
      await runDependencyProbe("ffmpeg", ["-version"], "FFmpeg", env);
      const [executable, version] = python.split(/\r?\n/);
      return { executable: executable || PYTHON, version: version || "unknown" };
    })().catch((error) => {
      // Permit a dependency to be installed and checked again without restarting the server.
      engineProbePromise = null;
      throw error;
    });
  }
  return engineProbePromise;
}

async function runMaker(jobRoot, args, timeoutMs = 20 * 60 * 1000) {
  await ensureEngineAvailable(jobRoot);
  await Promise.all([
    mkdir(join(jobRoot, ".cache", "matplotlib"), { recursive: true }),
    mkdir(join(jobRoot, ".cache", "numba"), { recursive: true }),
    mkdir(join(jobRoot, ".cache", "torch"), { recursive: true }),
    mkdir(join(jobRoot, ".cache", "huggingface"), { recursive: true }),
  ]);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(PYTHON, [MAKER, ...args], {
      cwd: ROOT,
      env: commandEnv(jobRoot),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`bass-set-maker timed out during ${args[0]}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error((stderr || stdout || `bass-set-maker exited ${code}`).trim().slice(-6000)));
        return;
      }
      resolvePromise({ stdout, stderr });
    });
  });
}

async function collectBody(req, limit = 12 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request body is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function checkRecordingEncoders() {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-encoders"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output = (output + chunk.toString()).slice(-200000); });
    child.stderr.on("data", (chunk) => { output = (output + chunk.toString()).slice(-200000); });
    child.once("error", (error) => reject(new Error(`FFmpeg is not available to PHASESHIFT: ${error.message}`)));
    child.once("close", (code) => {
      if (code !== 0) { reject(new Error("FFmpeg could not list its audio encoders.")); return; }
      const required = ["pcm_s24le", "flac", "libmp3lame"];
      const missing = required.filter((encoder) => !output.includes(encoder));
      if (missing.length) reject(new Error(`FFmpeg is missing required encoder support: ${missing.join(", ")}.`));
      else resolvePromise({ ok: true, encoders: required });
    });
  });
}

async function exportRecording(req, res, url) {
  const format = String(url.searchParams.get("format") || "wav").toLowerCase();
  const sampleRate = Number(req.headers["x-phaseshift-sample-rate"]);
  if (req.headers["content-type"] !== "application/x-phaseshift-pcm" || !Number.isInteger(sampleRate) || sampleRate < 32000 || sampleRate > 96000) {
    throw httpError(415, "Recording input must be uncompressed stereo PCM from the PHASESHIFT recorder.");
  }
  const formats = {
    wav: { extension: "wav", codec: "pcm_s24le", mime: "audio/wav" },
    flac: { extension: "flac", codec: "flac", mime: "audio/flac" },
    mp3: { extension: "mp3", codec: "libmp3lame", mime: "audio/mpeg" },
  };
  const selected = formats[format];
  if (!selected) throw httpError(400, "Unsupported recording format. Choose WAV, FLAC or MP3.");
  const id = randomUUID();
  const outputPath = join(RUNTIME_ROOT, `recording-${id}.${selected.extension}`);
  let child;
  try {
    await new Promise(async (resolvePromise, reject) => {
      child = spawn("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "f32le", "-ar", String(sampleRate), "-ac", "2", "-i", "pipe:0",
        "-map", "0:a:0", "-vn", "-c:a", selected.codec,
        ...(format === "mp3" ? ["-b:a", "320k"] : []),
        ...(format === "flac" ? ["-compression_level", "8", "-bits_per_raw_sample", "24"] : []),
        "-f", selected.extension, outputPath,
      ], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      let byteCount = 0;
      let settled = false;
      const fail = (error) => { if (!settled) { settled = true; reject(error); } };
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-5000); });
      child.once("error", (error) => fail(new Error(`FFmpeg could not start: ${error.message}. Confirm FFmpeg is installed and available to PHASESHIFT.`)));
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        if (code === 0 && byteCount > 0) resolvePromise();
        else reject(new Error(`FFmpeg could not encode ${format.toUpperCase()}: ${stderr || `exit ${code}`}`));
      });
      try {
        for await (const chunk of req) {
          byteCount += chunk.length;
          if (byteCount > 2 * 1024 * 1024 * 1024) throw httpError(413, "Recording exceeds the 2 GB session export limit.");
          if (!child.stdin.write(chunk)) await new Promise((done, rejectDrain) => {
            child.stdin.once("drain", done);
            child.stdin.once("error", rejectDrain);
          });
        }
        if (byteCount % 8 !== 0) throw new Error("Recording PCM stream ended on an incomplete stereo frame.");
        child.stdin.end();
      } catch (error) {
        child.kill();
        fail(error);
      }
    });
    const info = await stat(outputPath);
    if (!info.size) throw new Error("FFmpeg produced an empty recording.");
    const filename = `PHASESHIFT-${new Date().toISOString().replace(/[:.]/g, "-")}.${selected.extension}`;
    res.writeHead(200, {
      "content-type": selected.mime,
      "content-length": info.size,
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    });
    await new Promise((resolvePromise, reject) => {
      const stream = createReadStream(outputPath);
      stream.on("error", reject);
      stream.on("close", resolvePromise);
      res.on("close", () => stream.destroy());
      stream.pipe(res);
    });
  } finally {
    child?.kill();
    await unlink(outputPath).catch(() => {});
  }
}

async function receiveAudio(req, outputPath) {
  await mkdir(resolve(outputPath, ".."), { recursive: true });
  const stream = createWriteStream(outputPath, { flags: "wx" });
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) throw new Error("Audio file exceeds the 600 MB local limit");
      if (!stream.write(chunk)) await new Promise((done) => stream.once("drain", done));
    }
    await new Promise((done, reject) => stream.end((error) => error ? reject(error) : done()));
  } catch (error) {
    stream.destroy();
    throw error;
  }
  if (!size) throw new Error("Empty audio upload");
  return size;
}

async function health() {
  try {
    const probe = await ensureEngineAvailable();
    return {
      ok: true,
      engine: "bass-set-maker",
      analyzer: "heuristic",
      python: probe.version,
      pythonExecutable: probe.executable,
      dataDirectory: DATA_ROOT,
      mode: "local",
    };
  } catch (error) {
    return { ok: false, engine: "bass-set-maker", pythonExecutable: PYTHON, dataDirectory: DATA_ROOT, error: error.message };
  }
}

async function analyzeTrack(req, res, url) {
  const jobId = randomUUID();
  const jobRoot = join(RUNTIME_ROOT, jobId);
  const uploadRoot = join(jobRoot, "uploads");
  const originalName = safeName(req.headers["x-file-name"] || url.searchParams.get("filename"));
  const extension = extname(originalName) || ".wav";
  const uploadName = `${safeName(req.headers["x-track-id"] || "track", "track").replace(/\\.[^.]+$/, "")}-${jobId.slice(0, 8)}${extension}`;
  const uploadPath = join(uploadRoot, uploadName);

  try {
    await receiveAudio(req, uploadPath);
    await runMaker(jobRoot, ["ingest", "--project", jobRoot, uploadPath]);
    await runMaker(jobRoot, ["analyze", "--project", jobRoot, "--genre", "melodic-heavy-bass", "--analyzer", "heuristic"]);

    const files = (await readdir(join(jobRoot, "analysis"))).filter((name) => name.endsWith(".json"));
    if (files.length !== 1) throw new Error(`Expected one analysis result, found ${files.length}`);
    const analysis = JSON.parse(await readFile(join(jobRoot, "analysis", files[0]), "utf8"));
    analysis.original_filename = originalName;
    analysis.ui_track_id = String(req.headers["x-track-id"] || "");
    json(res, 200, { ok: true, analysis });
  } finally {
    // Analysis results are returned to the library client; intermediate audio,
    // extracted files and per-job caches are disposable and must not accumulate.
    await rm(jobRoot, { recursive: true, force: true }).catch((error) => {
      console.warn(`Could not clean temporary analysis job ${jobId}:`, error.message);
    });
  }
}

function normalizeAnalysisForPlan(item, index) {
  const copy = structuredClone(item.analysis || item);
  copy.track_id = String(item.id || copy.ui_track_id || copy.track_id || `track-${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, "-");
  copy.title = item.title || copy.title || copy.track_id;
  copy.path = copy.path || `browser://${copy.track_id}`;
  if (item.artist) copy.artist = item.artist;
  return copy;
}


async function listenBrainzJson(url) {
  let response;
  try {
    response = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": "PHASESHIFT/1.0 (local track discovery)",
      },
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw httpError(502, "Track recommendations could not be reached. Check your connection and try again.");
  }
  if (!response.ok) {
    throw httpError(502, "The track recommendations service is temporarily unavailable.");
  }
  return response.json();
}

async function discoverTrackRecommendations(req, res) {
  const body = JSON.parse((await collectBody(req)).toString("utf8") || "{}");
  const suppliedTags = [...new Set((Array.isArray(body.tags) ? body.tags : [])
    .map((tag) => String(tag || "").trim().slice(0, 48))
    .filter(Boolean)
    .map((tag) => tag.toLocaleLowerCase()))].slice(0, 3);
  if (!suppliedTags.length) throw httpError(400, "Enter one to three genres or styles first.");
  // ListenBrainz tag radio treats each tag as an independent OR term. Split
  // descriptive multi-word styles (for example "techno peak time") into
  // useful component tags as well as retaining the complete phrase.
  const tags = [...new Set(suppliedTags.flatMap((tag) => {
    const words = tag.split(/\s+/).filter((word) => word.length > 2);
    return words.length > 1 ? [tag, ...words] : [tag];
  }))].slice(0, 8);

  const radioUrl = new URL("https://api.listenbrainz.org/1/lb-radio/tags");
  tags.forEach((tag) => radioUrl.searchParams.append("tag", tag));
  radioUrl.searchParams.set("operator", "OR");
  radioUrl.searchParams.set("pop_begin", "0");
  radioUrl.searchParams.set("pop_end", "100");
  radioUrl.searchParams.set("count", "20");

  const radio = await listenBrainzJson(radioUrl);
  const recordings = Array.isArray(radio) ? radio : Array.isArray(radio?.recordings) ? radio.recordings : [];
  const mbids = [...new Set(recordings
    .map((recording) => typeof recording === "string" ? recording : recording?.recording_mbid)
    .filter((mbid) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(mbid || ""))))];
  if (!mbids.length) {
    json(res, 200, { ok: true, source: "ListenBrainz", recommendations: [] });
    return;
  }

  const metadataUrl = new URL("https://api.listenbrainz.org/1/metadata/recording");
  metadataUrl.searchParams.set("recording_mbids", mbids.join(","));
  metadataUrl.searchParams.set("inc", "artist tag");
  const metadata = await listenBrainzJson(metadataUrl);
  const recommendations = mbids.map((mbid) => {
    const item = metadata?.[mbid] || metadata?.payload?.[mbid];
    const title = String(item?.recording?.name || item?.recording?.title || "").trim();
    const artist = String(item?.artist?.name || item?.release?.album_artist_name || "").trim();
    const tagsForTrack = [
      ...(Array.isArray(item?.tag?.recording) ? item.tag.recording : []),
      ...(Array.isArray(item?.tag?.artist) ? item.tag.artist : []),
    ].map((entry) => String(entry?.tag || "").trim()).filter(Boolean);
    return title && artist ? {
      mbid,
      title,
      artist,
      tags: [...new Set(tagsForTrack)].slice(0, 5),
    } : null;
  }).filter(Boolean);
  json(res, 200, { ok: true, source: "ListenBrainz", recommendations });
}

async function createPlan(req, res) {
  const body = JSON.parse((await collectBody(req)).toString("utf8") || "{}");
  if (!Array.isArray(body.tracks) || body.tracks.length < 1) throw new Error("No cue-ready tracks were supplied");
  const jobId = randomUUID();
  const jobRoot = join(RUNTIME_ROOT, jobId);
  const analysisRoot = join(jobRoot, "analysis");
  await mkdir(analysisRoot, { recursive: true });
  let normalized = body.tracks.map(normalizeAnalysisForPlan);
  const minBpm = Number.isFinite(Number(body.minBpm)) && body.minBpm !== null ? Number(body.minBpm) : null;
  const maxBpm = Number.isFinite(Number(body.maxBpm)) && body.maxBpm !== null ? Number(body.maxBpm) : null;
  const minBpmExclusive = Boolean(body.minBpmExclusive);
  const maxBpmExclusive = Boolean(body.maxBpmExclusive);
  const bpmConstrained = minBpm !== null || maxBpm !== null;
  const bpmOf = (track) => Number(track.bpm);
  if (bpmConstrained) {
    const invalid = normalized.filter((track) => {
      const bpm = bpmOf(track);
      return !Number.isFinite(bpm) || bpm <= 0
        || (minBpm !== null && (minBpmExclusive ? bpm <= minBpm : bpm < minBpm))
        || (maxBpm !== null && (maxBpmExclusive ? bpm >= maxBpm : bpm > maxBpm));
    });
    if (body.preserveOrder || body.mode === "ordered-rebuild") {
      if (invalid.length) throw httpError(422, "Your ordered crate contains tracks without a usable BPM or outside the requested BPM limit. Adjust the crate or change the brief.");
    } else {
      normalized = normalized.filter((track) => {
        const bpm = bpmOf(track);
        return Number.isFinite(bpm) && bpm > 0
          && (minBpm === null || (minBpmExclusive ? bpm > minBpm : bpm >= minBpm))
          && (maxBpm === null || (maxBpmExclusive ? bpm < maxBpm : bpm <= maxBpm));
      });
      if (!normalized.length) throw httpError(422, "No analysed tracks meet the requested BPM limit. Analyse more tracks or widen the BPM range.");
    }
  }
  if (!normalized.length) throw httpError(422, "No tracks remain after applying the requested constraints.");
  const normalizedIds = normalized.map((item) => item.track_id);
  if (new Set(normalizedIds).size !== normalizedIds.length) throw new Error("Track IDs collide after normalization");
  await Promise.all(normalized.map((item, index) => writeFile(
    join(analysisRoot, `${String(index + 1).padStart(3, "0")}-${item.track_id}.json`),
    JSON.stringify(item, null, 2),
  )));

  const targetMinutes = Math.min(180, Math.max(5, Number(body.targetMinutes) || 30));
  const toleranceMinutes = Math.min(15, Math.max(1, Number(body.toleranceMinutes) || 5));
  const profile = String(body.profile || "melodic-heavy").slice(0, 80);
  const planArgs = [
    "plan", "--project", jobRoot,
    "--profile", profile,
    "--target-minutes", String(targetMinutes),
    "--duration-tolerance-minutes", String(toleranceMinutes),
    "--max-time-stretch", "0.08",
    "--target-lufs", "-14",
    "--allow-double-drops",
  ];
  if (body.preserveOrder || body.mode === "ordered-rebuild") planArgs.push("--preserve-order");
  await runMaker(jobRoot, planArgs);
  await runMaker(jobRoot, ["audit-transitions", "--project", jobRoot]);
  const plan = JSON.parse(await readFile(join(jobRoot, "setplan", "set_plan.json"), "utf8"));
  const audit = JSON.parse(await readFile(join(jobRoot, "setplan", "transition_audit.json"), "utf8"));
  if (bpmConstrained) {
    const violations = (plan.tracks || []).filter((track) => {
      const bpm = Number(track.bpm);
      return !Number.isFinite(bpm) || bpm <= 0
        || (minBpm !== null && (minBpmExclusive ? bpm <= minBpm : bpm < minBpm))
        || (maxBpm !== null && bpm > maxBpm);
    });
    if (violations.length) throw httpError(422, "The planner produced tracks outside the requested BPM limit. No set was returned.");
  }
  json(res, 200, {
    ok: true,
    jobId,
    request: String(body.request || ""),
    clientRevision: Number(body.clientRevision) || 0,
    plan,
    audit,
  });
}

function finitePlannerTime(value, label) {
  const time = Number(value);
  if (!Number.isFinite(time) || time < 0) throw new Error(`${label} must be a non-negative number`);
  return time;
}

function cueSectionAt(track, time, side) {
  const bpm = Math.max(60, Number(track?.effective_bpm || track?.bpm) || 140);
  const tolerance = Math.max(0.08, 0.5 * 60 / bpm);
  const duration = Number(track?.render_duration) || 0;
  if (time <= tolerance) return "track_start";
  if (duration && duration - time <= tolerance) return "track_end";
  const cuePoints = track?.cue_points && typeof track.cue_points === "object" ? track.cue_points : {};
  const semanticCues = [
    ["pre_drop_64_sec", "pre_drop_64"],
    ["pre_drop_32_sec", "pre_drop_32"],
    ["pre_drop_16_sec", "pre_drop_16"],
    ["pre_drop_8_sec", "pre_drop_8"],
    ["drop_impact_sec", "drop_impact"],
    ["drop_tail_sec", "drop_tail"],
    ["outro_start_sec", "outro"],
    ["intro_start_sec", "intro"],
  ];
  const exact = semanticCues
    .map(([key, label]) => {
      const value = cuePoints[key];
      const cue = value == null || value === "" ? NaN : Number(value);
      return { label, distance: Math.abs(cue - time) };
    })
    .filter((item) => Number.isFinite(item.distance) && item.distance <= tolerance)
    .sort((a, b) => a.distance - b.distance)[0];
  if (exact) return exact.label;

  const segments = Array.isArray(track?.segments) ? track.segments : [];
  const segment = segments.find((item, index) => {
    const start = Number(item?.start) || 0;
    const end = Number(item?.end) || start;
    return start <= time && (time < end || (index === segments.length - 1 && time <= end));
  });
  if (!segment) return side === "from" ? "unknown_exit" : "unknown_entry";
  const label = String(segment.label || "segment").toLowerCase();
  const start = Number(segment.start) || 0;
  const end = Number(segment.end) || start;
  if (label.includes("drop") || segment.is_drop) {
    if (time - start <= tolerance) return "drop_impact";
    if (end - time <= Math.max(tolerance, 60 / bpm)) return "drop_tail";
    return "drop";
  }
  return label;
}

function stripManualListeningMarkers(transition) {
  MANUAL_TRANSITION_CLEARANCE_TOKENS.forEach((key) => delete transition[key]);
  const markerPattern = new RegExp(MANUAL_TRANSITION_CLEARANCE_TOKENS.join("|"), "gi");
  for (const key of ["notes", "target_alignment"]) {
    if (transition[key] == null) continue;
    const cleaned = String(transition[key])
      .replace(markerPattern, "")
      .replace(/\s*;\s*;+/g, "; ")
      .replace(/^\s*;|;\s*$/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (cleaned) transition[key] = cleaned;
    else delete transition[key];
  }
}

function canonicalTransitionSignature(fromTrack, toTrack, transition, fromMixout, toMixin) {
  const fromRate = Number(fromTrack.playback_rate) || 1;
  const toRate = Number(toTrack.playback_rate) || 1;
  return [
    fromTrack.track_id,
    Number(fromMixout * fromRate).toFixed(3),
    Number(fromRate).toFixed(6),
    toTrack.track_id,
    Number(toMixin * toRate).toFixed(3),
    Number(toRate).toFixed(6),
    String(transition.type || "transition"),
    Number(transition.duration_beats || 0),
  ].join("|");
}

async function auditTransition(req, res) {
  const body = JSON.parse((await collectBody(req)).toString("utf8") || "{}");
  if (!Array.isArray(body.tracks) || body.tracks.length !== 2) throw httpError(400, "Exactly two planned tracks are required");
  if (!body.transition || typeof body.transition !== "object" || Array.isArray(body.transition)) throw httpError(400, "A transition is required");
  const tracks = structuredClone(body.tracks);
  const transition = structuredClone(body.transition);
  stripManualListeningMarkers(transition);
  const requestSignature = String(body.signature || "");
  const fromMixout = finitePlannerTime(body.fromMixoutSec, "Cue 8 mix-out");
  const toMixin = finitePlannerTime(body.toMixinSec, "Cue 5 mix-in");
  const fromTrack = tracks.find((track) => track.track_id === transition.from) || tracks[0];
  const toTrack = tracks.find((track) => track.track_id === transition.to) || tracks[1];
  if (!fromTrack?.track_id || !toTrack?.track_id || fromTrack.track_id === toTrack.track_id) {
    throw httpError(400, "Transition track IDs are invalid");
  }
  const expectedSignature = canonicalTransitionSignature(fromTrack, toTrack, transition, fromMixout, toMixin);
  if (!requestSignature || requestSignature !== expectedSignature) {
    throw httpError(409, "Transition cue signature does not match the submitted tracks and Cue 8 / Cue 5 pair");
  }
  if (body.approval != null) {
    const approval = body.approval;
    if (!approval || typeof approval !== "object" || Array.isArray(approval) || approval.kind !== "manual_vocal_ok") {
      throw httpError(400, "Manual vocal approval is invalid");
    }
    if (String(approval.signature || "") !== expectedSignature) {
      throw httpError(409, "Manual vocal approval does not match the current cue signature");
    }
    transition.manual_vocal_ok = true;
    const notes = String(transition.notes || "").trim();
    transition.notes = [notes, "manual_vocal_ok manual_listened_ok"].filter(Boolean).join("; ");
  }
  transition.from = fromTrack.track_id;
  transition.to = toTrack.track_id;
  transition.from_mixout_sec = Math.round(fromMixout * 1000) / 1000;
  transition.to_mixin_sec = Math.round(toMixin * 1000) / 1000;
  transition.from_section = cueSectionAt(fromTrack, fromMixout, "from");
  transition.to_section = cueSectionAt(toTrack, toMixin, "to");

  const jobId = randomUUID();
  const jobRoot = join(RUNTIME_ROOT, jobId);
  const setPlanRoot = join(jobRoot, "setplan");
  await mkdir(setPlanRoot, { recursive: true });
  await writeFile(join(setPlanRoot, "set_plan.json"), JSON.stringify({ tracks, transitions: [transition] }, null, 2));
  await runMaker(jobRoot, ["audit-transitions", "--project", jobRoot]);
  const audit = JSON.parse(await readFile(join(setPlanRoot, "transition_audit.json"), "utf8"));
  const rawAuditRecord = audit.transitions?.[0] || null;
  const liveProfile = transitionDurationProfile({
    plannedSec: transition.duration_sec,
    plannedBeats: transition.duration_beats,
    remainingOutgoingSec: Math.max(0, Number(fromTrack.render_duration || 0) - fromMixout),
  });
  const liveAuditRecord = normalizeLiveTakeoverAudit({
    type: transition.type,
    audit: rawAuditRecord,
    profile: liveProfile,
  });
  json(res, 200, {
    ok: true,
    jobId,
    signature: requestSignature,
    clientRevision: Number(body.clientRevision) || 0,
    transition,
    audit: liveAuditRecord,
  });
}

async function serveStatic(req, res, url) {
  if (url.pathname === "/") {
    res.writeHead(302, { location: "/digital-mixer/" });
    res.end();
    return;
  }
  if (!url.pathname.startsWith("/digital-mixer/")) {
    json(res, 404, { ok: false, error: "Not found" });
    return;
  }
  const relative = decodeURIComponent(url.pathname.slice("/digital-mixer/".length)) || "index.html";
  const target = resolve(APP_ROOT, normalize(relative));
  if (target !== APP_ROOT && !target.startsWith(`${APP_ROOT}${sep}`)) {
    json(res, 403, { ok: false, error: "Forbidden" });
    return;
  }
  try {
    const info = await stat(target);
    const file = info.isDirectory() ? join(target, "index.html") : target;
    const fileInfo = info.isDirectory() ? await stat(file) : info;
    const extension = extname(file).toLowerCase();
    const contentType = MIME[extension] || "application/octet-stream";
    const range = req.headers.range;
    if (range && SEEKABLE_AUDIO_EXTENSIONS.has(extension)) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(String(range).trim());
      let start = -1;
      let end = -1;
      if (match?.[1]) {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), fileInfo.size - 1) : fileInfo.size - 1;
      } else if (match?.[2]) {
        const suffixLength = Number(match[2]);
        if (Number.isSafeInteger(suffixLength) && suffixLength > 0) {
          start = Math.max(0, fileInfo.size - suffixLength);
          end = fileInfo.size - 1;
        }
      }
      if (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= fileInfo.size) {
        res.writeHead(416, { "content-range": `bytes */${fileInfo.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "content-type": contentType,
        "content-length": end - start + 1,
        "content-range": `bytes ${start}-${end}/${fileInfo.size}`,
        "accept-ranges": "bytes",
        "cache-control": "no-cache",
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    const bootCandidate = url.searchParams.get("boot") || "";
    const issueSession = Boolean(SESSION_TOKEN && extension === ".html" && pendingBootToken && matchesBootToken(bootCandidate, pendingBootToken));
    if (issueSession) pendingBootToken = "";
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": fileInfo.size,
      ...(SEEKABLE_AUDIO_EXTENSIONS.has(extension) ? { "accept-ranges": "bytes" } : {}),
      "cache-control": "no-cache",
      ...(issueSession ? { "set-cookie": sessionCookie(SESSION_TOKEN) } : {}),
    });
    createReadStream(file).pipe(res);
  } catch {
    json(res, 404, { ok: false, error: "Not found" });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const actualPort = server.address()?.port || PORT;
    if (!allowedLocalHost(req.headers.host, actualPort)) { json(res, 421, { ok: false, error: "Invalid local Host header." }); return; }
    const url = new URL(req.url, "http://127.0.0.1:" + actualPort);
    if (url.pathname.startsWith("/api/")) {
      if (!hasSessionCookie(req)) { json(res, 401, { ok: false, error: "Local app session expired. Reload PHASESHIFT and try again." }); return; }
      if (!allowedLocalOrigin(req.headers.origin, actualPort)) { json(res, 403, { ok: false, error: "Cross-origin local API request blocked." }); return; }
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      json(res, 200, await health());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/library/state") {
      json(res, 200, { ok: true, state: await readLibraryState() });
      return;
    }
    if (req.method === "PUT" && url.pathname === "/api/library/state") {
      await writeLibraryState(req, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/library") {
      await listLibraryTracks(res);
      return;
    }
    const aiAnalysisMatch = /^\/api\/ai\/tracks\/([0-9a-f-]+)\/analyse$/i.exec(url.pathname);
    if (req.method === "POST" && aiAnalysisMatch) {
      await runAiAnalysisRoute(req, res, aiAnalysisMatch[1]);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/library/import") {
      await importLibraryTrack(req, res);
      return;
    }
    const libraryAudioMatch = /^\/api\/library\/([0-9a-f-]+)\/audio$/i.exec(url.pathname);
    if (req.method === "GET" && libraryAudioMatch) {
      await serveLibraryAudio(res, libraryAudioMatch[1], req.headers.range);
      return;
    }
    const libraryAnalysisMatch = /^\/api\/library\/([0-9a-f-]+)\/analysis$/i.exec(url.pathname);
    if (req.method === "PUT" && libraryAnalysisMatch) {
      await saveLibraryAnalysis(req, res, libraryAnalysisMatch[1]);
      return;
    }
    const libraryTrackMatch = /^\/api\/library\/([0-9a-f-]+)$/i.exec(url.pathname);
    if (req.method === "DELETE" && libraryTrackMatch) {
      await removeLibraryTrack(res, libraryTrackMatch[1]);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/recording/health") {
      try { json(res, 200, await checkRecordingEncoders()); }
      catch (error) { json(res, 503, { ok: false, error: error.message || String(error) }); }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/recording/export") {
      await exportRecording(req, res, url);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/analyze") {
      await analyzeTrack(req, res, url);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/recommendations") {
      await discoverTrackRecommendations(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/plan") {
      await createPlan(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/audit-transition") {
      await auditTransition(req, res);
      return;
    }
    if (req.method === "GET") {
      await serveStatic(req, res, url);
      return;
    }
    json(res, 405, { ok: false, error: "Method not allowed" });
  } catch (error) {
    console.error(error);
    const statusCode = Number(error?.statusCode);
    json(res, Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600 ? statusCode : 500, {
      ok: false,
      error: error.message || String(error),
    });
  }
});

server.listen(PORT, HOST, () => {
  const displayHost = HOST === "0.0.0.0" || HOST === "::" ? "127.0.0.1" : HOST;
  const actualPort = server.address()?.port || PORT;
  console.log(`PULSEGRID ready at http://${displayHost}:${actualPort}/digital-mixer/`);
  console.log(`Data directory: ${DATA_ROOT}`);
  console.log(`Python: ${PYTHON}`);
  console.log("bass-set-maker local analysis bridge is enabled");
});
