# PHASESHIFT integration assessment

Assessment date: 2026-12-16  
Upstream: `ysy-ym/pulsegrid`  
Fork: `G4MERL1FE/pulsegrid`  
Working branch: `phaseshift/integration`

This document records an initial source inspection. It is not a claim that the code has been built or tested on Windows.

## Executive assessment

PulseGrid is a meaningful starting point for PHASESHIFT's DJ interface and browser audio engine. It already contains dual-deck playback, mixing, cue/loop controls, waveform rendering, track library handling, analysis, set planning, transition preview/audit and Auto Play.

The preferred strategy is to preserve and adapt these working capabilities rather than replace them with a new audio engine. PHASESHIFT should initially package the existing web application in a Windows desktop shell, then progressively separate local services behind stable interfaces.

## Existing components observed

| Area | Existing implementation | Initial disposition |
|---|---|---|
| DJ interface | HTML, CSS and a large browser JavaScript application | Retain and rebrand/adapt |
| Deck playback | HTML media elements and Web Audio API graph | Retain; validate latency, device selection and Windows behaviour |
| Mixer | EQ, filters, gain, crossfader, FX, limiter and meters | Retain and test |
| Performance controls | Jog/scratch, sync, phase alignment, pitch processing, cue/loop and sampler | Retain; regression-test before refactoring |
| Library | Upload, search, sort, crates, metadata and local persistence | Retain initially; design a durable library database later |
| Track analysis | Browser worker for waveform, rhythm/BPM, key and energy; Python analysis bridge | Keep basic fast analysis local; move heavier analysis behind AI service |
| Set planning | Python `bass-set-maker` pipeline and detailed musical rules | Reuse as a separately callable planning component after API boundary is defined |
| Transition safety | Shared transition policy, audit logic, preview and listening confirmation | Preserve; add contract and regression tests |
| Auto Play | Deck loading, transition automation and manual takeover | Retain; never let AI bypass existing safety and approval behaviour |
| Local server | Node.js HTTP server with health, analyze, plan and transition-audit routes | Replace or adapt as the desktop local-service host |
| Packaging | Docker workflow and Windows PowerShell launcher that currently requires Docker | Add native Windows desktop packaging; Docker should not be required for end users |

## Important technical observations

1. The frontend is browser-native and uses `Audio`, `AudioContext`, `MediaRecorder`, Web Workers, an AudioWorklet and browser storage. Electron can host these browser APIs, so a wholesale rewrite is not justified by the current evidence.
2. The current Node server exposes `GET /api/health`, `POST /api/analyze`, `POST /api/plan` and `POST /api/audit-transition`. It also serves the static mixer UI and uploaded audio.
3. The server launches the Python set-maker as a child process. The AI service boundary should replace this direct coupling over time; do not make the renderer responsible for spawning Python.
4. The Python project declares `>=3.11,<3.13`. Python 3.12 is within that range. Python 3.14 is not a supported interpreter for this dependency set.
5. The current default analysis path is described as heuristic. Advanced/research dependencies such as Torch, Demucs, Essentia and allin1 are optional extras and should not be pulled into the mandatory desktop installation.
6. The existing Windows launcher starts Docker Compose. It is useful for development, but not a suitable final consumer installation requirement.
7. The source binds to loopback by default, but Docker overrides the host to `0.0.0.0` for container networking. A packaged desktop service must bind to loopback and add per-installation authentication before exposing any new AI endpoints.
8. The repository has an MIT licence for its own source, but FFmpeg, Rubber Band, Python packages, optional audio libraries and packaged binaries have their own obligations. Review exact versions/builds and include notices before redistributing installers.

## Proposed PHASESHIFT shape

```text
PHASESHIFT Desktop (Electron)
  renderer: existing PulseGrid UI, adapted
  main process: window lifecycle, secure IPC, updates, file permissions
  audio engine: renderer-owned Web Audio graph
  typed clients
      |                         |
      v                         v
Local app services          PHASESHIFT-AI service
  library/index               analysis and inference jobs
  audio file access            model manager
  app settings                 transition/set recommendations
  service discovery            CPU + optional accelerator providers
                                  |
                                  v
                            PHASESHIFT-MODELS
```

The audio renderer remains the sole owner of live playback and mixing. AI returns results and proposals. Existing transition checks remain in force, and the DJ approves or edits proposed automation before Auto Play uses it.

## Recommended implementation sequence

### Phase 0 — Baseline and preservation
- Record the upstream commit used as the fork baseline.
- Run the existing JavaScript syntax checks and Node tests.
- Run the Python compile check and a Windows smoke test with Python 3.12 and FFmpeg.
- Capture the existing mixer and set-planning behaviour as regression scenarios.
- Do not make broad UI or audio-engine changes during this phase.

### Phase 1 — Windows desktop shell
- Add Electron and TypeScript tooling to the PHASESHIFT application repository.
- Load the existing mixer UI in a secure Electron renderer.
- Disable Node integration in the renderer; use a narrow, typed preload bridge.
- Keep audio playback in the renderer and verify device selection, recording, keyboard shortcuts and window lifecycle.
- Provide a native launcher; Docker must not be required for users.

### Phase 2 — Local app service
- Move file/library operations behind a documented local service interface.
- Establish durable library metadata and migration strategy.
- Preserve existing local data and define backup/export behaviour.
- Bind local services to loopback only and authenticate requests.

### Phase 3 — AI service extraction
- Move track analysis and set-planning calls behind the versioned PHASESHIFT-AI API.
- Preserve existing bass-set-maker rules and audit outputs while wrapping them with API contracts.
- Add job IDs, progress, cancellation, structured errors and capability reporting.
- CPU is mandatory; GPU providers are optional and require real inference smoke tests.

### Phase 4 — Model manager and advanced features
- Implement manifest validation, source/licence review, SHA-256 verification, staging, activation and rollback.
- Add advanced analysis and stem separation only as optional installable capabilities.
- Do not bundle model weights until redistribution rights and installer size are understood.

## First test gates

- Two decks can play simultaneously without dropouts.
- Crossfader, EQ, filter, FX and master limiter remain functional.
- Cue, loop, sync, phase alignment and manual takeover remain functional.
- Audio device changes and Windows sleep/resume do not leave the engine unusable.
- Recording produces a playable file.
- Track analysis and set planning work with the supported Python version.
- Transition audit still blocks unsafe plans and requires listening confirmation where appropriate.
- AI service unavailable: manual mixing and the library remain usable.
- Model download failure or invalid checksum: current active model remains intact.
- GPU provider failure: job falls back to CPU where possible.

## Known unknowns to resolve before implementation

- Confirm actual Windows support for the pitch AudioWorklet and scratch behaviour.
- Inspect every third-party dependency and exact licence before shipping an installer.
- Decide how library audio files and browser-persisted metadata migrate into a durable desktop library.
- Determine whether the existing Python planner should remain embedded as a library/worker or be fully wrapped as an AI service module.
- Define audio-device selection and low-latency requirements for the first supported release.

## Scope guard

This assessment does not approve an automatic migration of all PulseGrid code into PHASESHIFT. The fork remains a separately traceable upstream-derived codebase. Changes should be incremental, tested and documented, with upstream MIT notices preserved.
