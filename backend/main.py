"""FastAPI backend: job-based transcription with pause/resume/cancel.

Each upload becomes a Job. Workers run in isolated subprocesses so we can
SIGSTOP/SIGCONT for true immediate pause and SIGTERM for instant cancel.
Multiple subscribers (CLI panels, browser tabs) share the same Job — events
fan out via per-subscriber asyncio queues with full history replay.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext, suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import AsyncIterator, Optional

from fastapi import Body, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, StreamingResponse

MODEL_SIZE = os.environ.get("WHISPER_MODEL", "large-v3")
# Live jobs get their own default: large models run slower than real time on
# CPU and can never keep up with a stream, so file and live can't share one.
LIVE_MODEL_SIZE = os.environ.get("WHISPER_LIVE_MODEL", "small")
DEVICE = os.environ.get("WHISPER_DEVICE", "cpu")
COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE", "int8")

# Selectable Whisper models, ordered small → large. Each job picks one; the
# env defaults above are only the pre-selected values in the UI/CLI.
#
# `rtf` is the CPU-int8 real-time factor used for ETA — seconds of compute per
# second of audio. `live_chunk` is the smallest live chunk that still keeps up,
# and `live_viable` says whether live mode is achievable at all: a chunk must
# transcribe faster than the next one arrives, so any model whose rtf exceeds
# 1.0 falls further behind no matter how the chunk size is tuned.
#
# medium and large-v3 figures are measured on this machine (Apple Silicon, CPU
# int8, beam_size=5, VAD on); the rest are scaled estimates.
MODEL_CATALOG: dict[str, dict] = {
    "tiny":     {"params": "39M",   "size": "75 MB",  "rtf": 0.08, "live_chunk": 4,  "live_viable": True,  "note": "最快，準度低"},
    "base":     {"params": "74M",   "size": "145 MB", "rtf": 0.12, "live_chunk": 5,  "live_viable": True,  "note": "快，準度普通"},
    "small":    {"params": "244M",  "size": "480 MB", "rtf": 0.25, "live_chunk": 8,  "live_viable": True,  "note": "速度與準度折衷，直播預設"},
    "medium":   {"params": "769M",  "size": "1.5 GB", "rtf": 0.6,  "live_chunk": 15, "live_viable": True,  "note": "準度較好，直播仍跟得上"},
    "large-v2": {"params": "1550M", "size": "2.9 GB", "rtf": 1.7,  "live_chunk": 20, "live_viable": False, "note": "高準度，僅適合轉檔案"},
    "large-v3": {"params": "1550M", "size": "2.9 GB", "rtf": 1.9,  "live_chunk": 20, "live_viable": False, "note": "最準，轉檔案預設"},
}


# Default live chunk size. At or above the `live_chunk` of `small` (the live
# default) and `medium`, so a live job started with everything untouched
# already keeps up with the stream instead of falling behind and warning.
DEFAULT_CHUNK_SECONDS = 15.0
MIN_CHUNK_SECONDS = 1.0
MAX_CHUNK_SECONDS = 300.0


def live_chunk_hint(model: str) -> int:
    """Recommended minimum live chunk seconds for `model` (default 6)."""
    return int(MODEL_CATALOG.get(model, {}).get("live_chunk", 6))


def _hf_cache_root() -> Path:
    """Where huggingface_hub stores snapshots, honouring HF_HOME / HF_HUB_CACHE."""
    explicit = os.environ.get("HF_HUB_CACHE") or os.environ.get("HUGGINGFACE_HUB_CACHE")
    if explicit:
        return Path(explicit).expanduser()
    hf_home = os.environ.get("HF_HOME")
    if hf_home:
        return Path(hf_home).expanduser() / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def model_is_cached(model: str) -> bool:
    """True when the model weights are fully downloaded and ready to load.

    huggingface_hub only links `model.bin` into a snapshot once the blob has
    finished downloading — a partial fetch leaves a `*.incomplete` blob and no
    symlink. So the presence of a resolvable, non-empty `model.bin` is exactly
    the "ready, no download needed" signal we want to surface in the UI.
    """
    repo_dir = _hf_cache_root() / f"models--Systran--faster-whisper-{model}"
    snapshots = repo_dir / "snapshots"
    if not snapshots.is_dir():
        return False
    for snap in snapshots.iterdir():
        try:
            weights = snap / "model.bin"
            if weights.exists() and weights.stat().st_size > 0:
                return True
        except OSError:
            continue
    return False


def _model_repo_dir(model: str) -> Path:
    return _hf_cache_root() / f"models--Systran--faster-whisper-{model}"


def model_disk_bytes(model: str) -> int:
    """Bytes this model currently occupies in the HF cache.

    Only `blobs/` is measured: snapshots are symlinks into it, so walking the
    whole repo dir would double-count. In-flight downloads land in
    `*.incomplete` blobs, which is exactly what makes this usable as a
    progress signal while a download runs.
    """
    blobs = _model_repo_dir(model) / "blobs"
    if not blobs.is_dir():
        return 0
    total = 0
    for f in blobs.iterdir():
        try:
            total += f.stat().st_size
        except OSError:
            continue
    return total


def _catalog_bytes(model: str) -> int:
    """Approximate download size from the catalog's human string ("1.5 GB")."""
    raw = str(MODEL_CATALOG.get(model, {}).get("size", "")).strip().upper()
    unit = 1024 ** 3 if raw.endswith("GB") else 1024 ** 2
    try:
        return int(float(raw.rstrip("BGM ").strip()) * unit)
    except ValueError:
        return 0


# Model downloads run as killable subprocesses (same reasoning as the
# transcription workers): huggingface_hub's fetch is a blocking call with no
# cancellation hook, so a thread could not be stopped once started. Interrupted
# downloads resume from what's already in the cache on the next attempt.
_DOWNLOADS_LOCK = threading.Lock()
# model -> {"proc", "status", "error", "downloaded", "total"}
_DOWNLOADS: dict[str, dict] = {}


def _download_state(model: str) -> dict:
    with _DOWNLOADS_LOCK:
        return dict(_DOWNLOADS.get(model) or {})


def start_model_download(model: str) -> dict:
    with _DOWNLOADS_LOCK:
        current = _DOWNLOADS.get(model)
        if current and current["status"] == "running":
            raise HTTPException(409, f"{model} is already downloading")
        python_bin = str(PYTHON_BIN) if PYTHON_BIN.exists() else sys.executable
        # stderr folded into stdout: one pipe can't deadlock on a full buffer,
        # and any non-NDJSON noise doubles as the error tail below.
        proc = subprocess.Popen(
            [python_bin, str(DOWNLOAD_WORKER_PATH)],
            cwd=str(BACKEND_DIR),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            bufsize=1,
            text=True,
        )
        proc.stdin.write(json.dumps({"model": model}) + "\n")
        proc.stdin.flush()
        proc.stdin.close()
        entry = {"proc": proc, "status": "running", "error": None,
                 "downloaded": 0, "total": _catalog_bytes(model)}
        _DOWNLOADS[model] = entry

    def _update(**fields) -> bool:
        """Apply fields to this model's entry; False once it's been superseded."""
        with _DOWNLOADS_LOCK:
            entry = _DOWNLOADS.get(model)
            if not entry or entry["proc"] is not proc:
                return False
            entry.update(fields)
            return True

    def _pump() -> None:
        noise: list[str] = []
        last_error: Optional[str] = None
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                noise.append(line)
                del noise[:-5]  # only the tail is useful for diagnosis
                continue
            if event.get("type") == "progress":
                if not _update(downloaded=event.get("downloaded", 0),
                               total=event.get("total") or _catalog_bytes(model)):
                    return
            elif event.get("type") == "error":
                last_error = event.get("message")
        code = proc.wait()
        with _DOWNLOADS_LOCK:
            entry = _DOWNLOADS.get(model)
            if not entry or entry["proc"] is not proc:
                return  # superseded by a newer download
            if entry["status"] == "cancelled":
                return
            if code == 0:
                entry["status"] = "done"
            else:
                entry["status"] = "error"
                entry["error"] = last_error or (noise[-1] if noise else f"exit code {code}")

    threading.Thread(target=_pump, name=f"meet-dl-{model}", daemon=True).start()
    return {"status": "running"}


def cancel_model_download(model: str) -> dict:
    with _DOWNLOADS_LOCK:
        entry = _DOWNLOADS.get(model)
        if not entry or entry["status"] != "running":
            raise HTTPException(409, f"{model} is not downloading")
        entry["status"] = "cancelled"
        proc = entry["proc"]
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    return {"status": "cancelled"}


def resolve_model(raw: Optional[str], default: str = MODEL_SIZE) -> str:
    """Validate a per-job model override, falling back to the configured default.

    Unknown names are rejected rather than passed through: an unrecognised
    model would otherwise only fail deep inside the worker, after the job has
    already been created and the UI has switched to the detail view.
    """
    if raw is None or not raw.strip():
        return default
    name = raw.strip()
    if name not in MODEL_CATALOG:
        raise HTTPException(400, f"unknown model: {name}")
    return name

BACKEND_DIR = Path(__file__).resolve().parent
WORKER_PATH = BACKEND_DIR / "worker.py"
LIVE_WORKER_PATH = BACKEND_DIR / "live_worker.py"
DOWNLOAD_WORKER_PATH = BACKEND_DIR / "download_worker.py"
PYTHON_BIN = BACKEND_DIR / ".venv" / "bin" / "python"
DEFAULT_LIVE_LISTEN_URL = os.environ.get("MEET_LIVE_LISTEN_URL", "tcp://0.0.0.0:9999?listen=1")

# Outputs dir is dynamic at runtime: env > persisted config > repo default.
# The frontend can change it via /api/outputs-dir; the CLI's --outputs-dir
# pre-seeds it via MEET_OUTPUTS_DIR. Either way the value lives here and is
# persisted to CONFIG_PATH so the next backend (or CLI without flags) reuses it.
CONFIG_DIR = Path(os.environ.get("MEET_CONFIG_DIR", str(Path.home() / ".meet")))
CONFIG_PATH = CONFIG_DIR / "config.json"
DEFAULT_OUTPUTS_DIR = (BACKEND_DIR.parent / "outputs").resolve()


def _load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _save_config(cfg: dict) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


def _resolve_initial_outputs_dir() -> Path:
    env = os.environ.get("MEET_OUTPUTS_DIR")
    if env:
        return Path(env).expanduser().resolve()
    persisted = _load_config().get("outputs_dir")
    if persisted:
        return Path(persisted).expanduser().resolve()
    return DEFAULT_OUTPUTS_DIR


_OUTPUTS_LOCK = threading.Lock()
_OUTPUTS_DIR = _resolve_initial_outputs_dir()
_OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)
# Persist whatever we resolved so the CLI (without --outputs-dir) and the
# frontend (without an explicit override) see the same dir on the next boot.
try:
    _cfg = _load_config()
    if _cfg.get("outputs_dir") != str(_OUTPUTS_DIR):
        _cfg["outputs_dir"] = str(_OUTPUTS_DIR)
        _save_config(_cfg)
except OSError:
    pass
_RESERVED_NAMES: set[str] = set()


def get_outputs_dir() -> Path:
    with _OUTPUTS_LOCK:
        return _OUTPUTS_DIR


def set_outputs_dir(path: Path) -> Path:
    global _OUTPUTS_DIR
    resolved = path.expanduser().resolve()
    resolved.mkdir(parents=True, exist_ok=True)
    with _OUTPUTS_LOCK:
        _OUTPUTS_DIR = resolved
    cfg = _load_config()
    cfg["outputs_dir"] = str(resolved)
    _save_config(cfg)
    return resolved


def resolve_job_base_dir(raw: Optional[str]) -> Path:
    """Resolve an optional per-job output folder, falling back to the global default.

    The frontend (or CLI) may attach an `output_dir` to each job request — we
    expand `~`, resolve to absolute, and ensure the directory exists. When
    `raw` is falsy we route the job into the global `_OUTPUTS_DIR`.
    """
    if raw and raw.strip():
        base = Path(raw.strip()).expanduser().resolve()
        base.mkdir(parents=True, exist_ok=True)
        return base
    return get_outputs_dir()


def reserve_job_dir(base: Optional[Path] = None) -> Path:
    """Reserve and create a fresh `{YYYYMMDDHHmmss}-{idx}/` directory inside `base`.

    Reservations are tracked in-memory (keyed by absolute path) so two jobs
    created in the same second don't collide — even when each job picks its
    own base folder.
    """
    while True:
        ts = time.strftime("%Y%m%d%H%M%S")
        outputs = base if base is not None else get_outputs_dir()
        with _OUTPUTS_LOCK:
            idx = 1
            while True:
                name = f"{ts}-{idx}"
                path = outputs / name
                key = str(path)
                if key not in _RESERVED_NAMES and not path.exists():
                    _RESERVED_NAMES.add(key)
                    path.mkdir(parents=True, exist_ok=True)
                    return path
                idx += 1


def job_file(job_dir: Path, type_: str, ext: str) -> Path:
    """`{job_dir}/{type}.{ext}` — caller picks the type name (transcript, recording, ...)."""
    return job_dir / f"{type_}.{ext.lstrip('.').lower() or 'bin'}"

app = FastAPI(title="Meet Transcribe")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def estimate_eta(duration_sec: float, model: str, device: str, compute: str) -> float:
    rtf = MODEL_CATALOG.get(model, {}).get("rtf", 0.6)
    if device == "cuda":
        rtf *= 0.15 if compute in ("float16", "float32") else 0.3
    return duration_sec * rtf


def _copy_upload_sync(src, dst) -> None:
    """Stream upload file → temp file. Runs in a worker thread so the event loop stays free."""
    try:
        shutil.copyfileobj(src, dst)
        dst.flush()
    finally:
        dst.close()


def probe_duration(path: str) -> Optional[float]:
    try:
        out = subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", path],
            stderr=subprocess.DEVNULL, timeout=10,
        )
        return float(out.decode().strip())
    except (subprocess.SubprocessError, ValueError, FileNotFoundError):
        return None


@dataclass
class Job:
    id: str
    filename: str
    file_path: str
    output_path: str
    language: Optional[str]
    vad: bool
    beam_size: int
    model: str = MODEL_SIZE
    status: str = "queued"   # queued | running | paused | done | error | cancelled
    created_at: float = field(default_factory=time.time)
    estimate: Optional[dict] = None
    info: Optional[dict] = None
    segments: list[dict] = field(default_factory=list)
    events: list[dict] = field(default_factory=list)  # full replay log
    subscribers: list[asyncio.Queue] = field(default_factory=list)
    process: Optional[subprocess.Popen] = None
    error: Optional[str] = None
    live: bool = False
    listen_url: Optional[str] = None
    chunk_seconds: float = DEFAULT_CHUNK_SECONDS
    record_path: Optional[str] = None
    record_kind: Optional[str] = None  # "audio" | "video"
    # False for an OBS job that only records: no model is loaded and no
    # transcript is written — the recording can be transcribed afterwards.
    transcribe: bool = True
    # Set on a job that transcribes another job's recording.
    source_job_id: Optional[str] = None
    # Whether `file_path` is ours to delete when the job ends: an upload's temp
    # copy is, another job's recording is not.
    delete_source: bool = True
    # Extra recording files (reconnects) to join after `file_path` before transcribing.
    extra_sources: list[str] = field(default_factory=list)
    saved_at: float = 0.0  # monotonic time of the last _save_job
    ffmpeg_log_count: int = 0

    def summary(self) -> dict:
        last_end = self.segments[-1]["end"] if self.segments else 0
        progress = 0.0
        if self.estimate and self.estimate.get("duration_seconds", 0) > 0:
            progress = min(1.0, last_end / self.estimate["duration_seconds"])
        return {
            "id": self.id,
            "filename": self.filename,
            "status": self.status,
            "created_at": self.created_at,
            "language": self.language,
            "model": self.model,
            "duration_seconds": (self.estimate or {}).get("duration_seconds"),
            "segment_count": len(self.segments),
            "progress": progress,
            "error": self.error,
            "live": self.live,
            "listen_url": self.listen_url,
            "record_path": self.record_path,
            "record_kind": self.record_kind,
            "output_path": self.output_path,
            "transcribe": self.transcribe,
            "source_job_id": self.source_job_id,
        }


JOBS: dict[str, Job] = {}


# Dedicated thread pool for long-lived worker I/O (readline on each subprocess
# stdout + the final proc.wait()). The default asyncio executor is shared with
# every other to_thread / run_in_executor caller — including FastAPI's sync
# endpoint handlers — and is sized at `min(32, cpu_count() + 4)`. On a 4-core
# box that's only 8 threads, which can be filled by ~4 concurrent live jobs
# (each holding one thread on readline + occasional wait). Giving worker I/O
# its own roomy pool lets a dozen+ live streams coexist with batch file jobs
# without starving request handling.
_WORKER_IO_EXECUTOR = ThreadPoolExecutor(
    max_workers=int(os.environ.get("MEET_WORKER_IO_THREADS", "64")),
    thread_name_prefix="meet-worker-io",
)


# Emitted several times a second for the live waveform. Replaying a whole
# meeting's worth of these to every new subscriber would be absurd, so they
# go straight to current subscribers and are never kept.
_TRANSIENT_EVENT_TYPES = {"level"}

# ffmpeg repeats itself on a damaged stream (one line per bad packet), so an
# hours-long live job could otherwise grow its replay history without bound.
# Past this many lines, ffmpeg output still reaches live subscribers but is no
# longer kept for replay or persisted.
MAX_FFMPEG_LOG_EVENTS = 200


# --- Job history on disk ---------------------------------------------------
# Jobs live in memory, so a backend restart used to wipe the sidebar even
# though every transcript was still on disk. Each job's metadata and replay
# log is mirrored to CONFIG_DIR/jobs/{id}.json and reloaded at startup; a
# worker's stderr goes to CONFIG_DIR/logs/{id}.log so a crash is explainable.
# Both live under CONFIG_DIR rather than the outputs folder, which belongs to
# the user's transcripts and recordings.
JOBS_DIR = CONFIG_DIR / "jobs"
LOGS_DIR = CONFIG_DIR / "logs"
_PERSISTED_FIELDS = (
    "id", "filename", "output_path", "language", "vad", "beam_size", "model",
    "status", "created_at", "error", "live", "listen_url", "chunk_seconds",
    "record_path", "record_kind", "transcribe", "source_job_id",
)
# Segments arrive continuously; between state changes, save at most this often.
_SAVE_INTERVAL_SECONDS = 5.0
_INTERRUPTED_ERROR = "後端重新啟動時任務仍在進行，已中斷（已轉出的段落保留在逐字稿檔中）"


def _job_record_path(job_id: str) -> Path:
    return JOBS_DIR / f"{job_id}.json"


def worker_log_path(job_id: str) -> Path:
    return LOGS_DIR / f"{job_id}.log"


def _save_job(job: Job) -> None:
    """Mirror a job to disk. Best effort: history must never fail a job."""
    data = {name: getattr(job, name) for name in _PERSISTED_FIELDS}
    data["events"] = job.events
    path = _job_record_path(job.id)
    try:
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)  # atomic: a crash mid-write keeps the old copy
    except (OSError, TypeError, ValueError):
        pass
    job.saved_at = time.monotonic()


def _forget_job(job_id: str) -> None:
    for path in (_job_record_path(job_id), worker_log_path(job_id)):
        with suppress(OSError):
            path.unlink()


def _load_saved_jobs() -> None:
    """Restore the job history written by previous backends.

    A job that was still active when its backend died cannot be resumed —
    its worker is gone — so it comes back as an error. Its closing state is
    stamped with the last event's time, not now, so the UI's elapsed-time
    clocks don't count the downtime.
    """
    if not JOBS_DIR.is_dir():
        return
    for path in JOBS_DIR.glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            job = Job(file_path="", **{k: data[k] for k in _PERSISTED_FIELDS if k in data})
        except (OSError, ValueError, TypeError):
            continue
        for event in data.get("events") or []:
            if not isinstance(event, dict):
                continue
            job.events.append(event)
            t = event.get("type")
            if t == "segment":
                job.segments.append(event)
            elif t == "estimate":
                job.estimate = event
            elif t == "info":
                job.info = event
            elif t == "ffmpeg_log":
                job.ffmpeg_log_count += 1
        if job.status not in _TERMINAL_STATUSES:
            stamps = [e["ts"] for e in job.events if isinstance(e.get("ts"), (int, float))]
            job.status = "error"
            job.error = _INTERRUPTED_ERROR
            job.events.append({"type": "state", "status": "error", "error": job.error,
                               "ts": max(stamps, default=job.created_at)})
            _save_job(job)
        JOBS[job.id] = job


def _emit(job: Job, event: dict) -> None:
    # Wall-clock stamp so a client joining (or re-joining) mid-job can rebuild
    # elapsed recording / processing time from the replayed history.
    event.setdefault("ts", time.time())
    t = event.get("type")
    keep = t not in _TRANSIENT_EVENT_TYPES
    if t == "ffmpeg_log":
        job.ffmpeg_log_count += 1
        if job.ffmpeg_log_count == MAX_FFMPEG_LOG_EVENTS + 1:
            job.events.append({"type": "ffmpeg_log", "ts": event["ts"],
                               "line": "（ffmpeg 輸出過多，之後的訊息不再保留於歷史紀錄）"})
        keep = job.ffmpeg_log_count <= MAX_FFMPEG_LOG_EVENTS
    if keep:
        job.events.append(event)
    if t == "segment":
        job.segments.append(event)
    elif t == "estimate":
        job.estimate = event
    elif t == "info":
        job.info = event
    if t == "state" or (keep and time.monotonic() - job.saved_at >= _SAVE_INTERVAL_SECONDS):
        _save_job(job)
    for q in list(job.subscribers):
        try:
            q.put_nowait(event)
        except Exception:
            pass


def _emit_state(job: Job) -> None:
    _emit(job, {"type": "state", "status": job.status, "error": job.error})


# Fire-and-forget tasks must stay referenced: the event loop only keeps a
# weak reference, so an unreferenced job task can be garbage-collected
# mid-run and leave its job stuck in "running" forever.
_BACKGROUND_TASKS: set[asyncio.Task] = set()


def _spawn(coro) -> None:
    task = asyncio.create_task(coro)
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)


async def _run_worker(job: Job, script: Path, config: dict) -> None:
    """Spawn a worker subprocess, feed it `config`, relay its events until it exits.

    Reads until EOF rather than stopping at the first `done`/`error` event: a
    live worker reports a failed chunk as a warning and keeps going, and a
    reader that stopped early would leave it blocked on a full stdout pipe.
    Any failure on our side (spawn, output file) still ends the job in a
    terminal state — otherwise it would stay "running" and block deletion.
    """
    loop = asyncio.get_running_loop()
    proc: Optional[subprocess.Popen] = None
    try:
        python_bin = str(PYTHON_BIN) if PYTHON_BIN.exists() else sys.executable
        log_fh = _open_worker_log(job.id)
        try:
            proc = subprocess.Popen(
                [python_bin, str(script)],
                cwd=str(BACKEND_DIR),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                # A file, not a pipe: nobody has to drain it, and a traceback
                # survives for the error message below.
                stderr=log_fh or subprocess.DEVNULL,
                start_new_session=True,
                bufsize=1,
                text=True,
            )
        finally:
            if log_fh:
                log_fh.close()  # the child holds its own copy
        job.process = proc
        proc.stdin.write(json.dumps(config) + "\n")
        proc.stdin.flush()
        proc.stdin.close()

        job.status = "running"
        _emit_state(job)

        # A record-only job writes no transcript: leaving an empty
        # transcript.md behind would look like a transcription that found nothing.
        out_cm = open(job.output_path, "w", encoding="utf-8") if job.transcribe else nullcontext()
        with out_cm as out_fh:
            while True:
                line = await loop.run_in_executor(_WORKER_IO_EXECUTOR, proc.stdout.readline)
                if not line:
                    break
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if event.get("type") == "segment" and out_fh is not None:
                    out_fh.write(event["text"] + "\n")
                    out_fh.flush()
                elif event.get("type") == "error":
                    job.error = event.get("message")
                _emit(job, event)
    except Exception as exc:
        if not job.error:
            job.error = f"{type(exc).__name__}: {exc}"
        if proc is not None and proc.poll() is None:
            _signal_worker(job, signal.SIGKILL)
    finally:
        # `proc.wait()` is synchronous — running it on the event loop would
        # freeze every other job's SSE pump while the worker exits.
        rc = await loop.run_in_executor(_WORKER_IO_EXECUTOR, proc.wait) if proc else None
        # Cancellation already set status to "cancelled" — don't overwrite.
        if job.status not in ("cancelled", "error"):
            job.status = "done" if rc == 0 else "error"
            if rc != 0 and not job.error:
                tail = _worker_log_tail(job.id)
                job.error = f"worker exited with code {rc}" + (f"\n{tail}" if tail else "")
        _emit_state(job)
        # Keep the log only when it says something.
        with suppress(OSError):
            log = worker_log_path(job.id)
            if log.stat().st_size == 0:
                log.unlink()


def _open_worker_log(job_id: str):
    try:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)
        return open(worker_log_path(job_id), "wb")
    except OSError:
        return None


def _worker_log_tail(job_id: str, lines: int = 8) -> str:
    """Last lines of a worker's stderr — for a traceback, the exception itself."""
    try:
        text = worker_log_path(job_id).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return "\n".join([line for line in text.splitlines() if line.strip()][-lines:])


async def _run_job(job: Job) -> None:
    try:
        if job.extra_sources:
            await _join_sources(job)
        # probe_duration spawns ffprobe synchronously — push it off-loop so it
        # never starves a parallel live job's SSE pump.
        duration = await asyncio.to_thread(probe_duration, job.file_path)
        if duration is not None:
            _emit(job, {
                "type": "estimate",
                "duration_seconds": duration,
                "eta_seconds": estimate_eta(duration, job.model, DEVICE, COMPUTE_TYPE),
                "model": job.model, "device": DEVICE, "compute": COMPUTE_TYPE,
            })
        await _run_worker(job, WORKER_PATH, {
            "file_path": job.file_path,
            "language": job.language,
            "vad": job.vad,
            "beam_size": job.beam_size,
            "model": job.model, "device": DEVICE, "compute": COMPUTE_TYPE,
        })
    finally:
        if job.delete_source:
            with suppress(OSError):
                os.unlink(job.file_path)


async def _join_sources(job: Job) -> None:
    """Join a recording and its reconnect parts into one temp audio file.

    A live job writes a new numbered file on every reconnect (see
    live_worker.record_path_for), so its recording can be several files.
    Only audio is kept — 16 kHz mono, which is all whisper reads anyway.
    On success `file_path` becomes the temp file, which is ours to delete.
    """
    sources = [job.file_path, *job.extra_sources]
    fd, tmp = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    args = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
    for src in sources:
        args += ["-i", src]
    inputs = "".join(f"[{i}:a:0]" for i in range(len(sources)))
    args += ["-filter_complex", f"{inputs}concat=n={len(sources)}:v=0:a=1[a]",
             "-map", "[a]", "-ac", "1", "-ar", "16000", tmp]
    _emit(job, {"type": "preparing", "message": f"合併 {len(sources)} 段錄影的音訊中…",
                "sources": sources})
    try:
        proc = await asyncio.to_thread(
            subprocess.run, args, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    except OSError as exc:
        proc = None
        detail = str(exc)
    if proc is None or proc.returncode != 0:
        with suppress(OSError):
            os.unlink(tmp)
        if proc is not None:
            detail = (proc.stderr or "").strip()[-800:] or f"ffmpeg exited with code {proc.returncode}"
        # Fall back to the first part alone rather than failing the job.
        _emit(job, {"type": "warning",
                    "message": f"無法合併重連後的錄影，只轉錄第一段：{detail}"})
        return
    job.file_path = tmp
    job.delete_source = True


async def _run_live_job(job: Job) -> None:
    await _run_worker(job, LIVE_WORKER_PATH, {
        "listen_url": job.listen_url,
        "language": job.language,
        "vad": job.vad,
        "beam_size": job.beam_size,
        "chunk_seconds": job.chunk_seconds,
        "record_path": job.record_path,
        "record_kind": job.record_kind,
        "transcribe": job.transcribe,
        "model": job.model, "device": DEVICE, "compute": COMPUTE_TYPE,
    })


@app.get("/api/health")
def health() -> dict:
    return {
        "ok": True,
        "model": MODEL_SIZE, "live_model": LIVE_MODEL_SIZE,
        "device": DEVICE, "compute": COMPUTE_TYPE,
        "models": list(MODEL_CATALOG),
        "outputs_dir": str(get_outputs_dir()),
        "default_live_listen_url": DEFAULT_LIVE_LISTEN_URL,
    }


@app.get("/api/models")
def list_models() -> dict:
    """Catalog of selectable models, flagged with whether weights are on disk.

    `cached: false` means the first job using that model pays a one-off
    download (medium ≈1.5 GB, large-v3 ≈3 GB) before any audio is processed.
    """
    return {
        "default": MODEL_SIZE,
        "live_default": LIVE_MODEL_SIZE,
        "device": DEVICE,
        "compute": COMPUTE_TYPE,
        "models": [_model_entry(name, meta) for name, meta in MODEL_CATALOG.items()],
    }


def _model_entry(name: str, meta: dict) -> dict:
    state = _download_state(name)
    downloading = state.get("status") == "running"
    total = state.get("total") or _catalog_bytes(name)
    downloaded = state.get("downloaded") or 0
    return {
        "id": name,
        "params": meta["params"],
        "size": meta["size"],
        "note": meta["note"],
        "rtf": meta["rtf"],
        "live_chunk": meta["live_chunk"],
        "live_viable": meta["live_viable"],
        "cached": model_is_cached(name),
        "disk_bytes": model_disk_bytes(name),
        "downloading": downloading,
        # Byte counts come from the worker's tqdm hook; until the first bar
        # exists we fall back to the catalog size so the UI has a denominator.
        "downloaded_bytes": downloaded if downloading else 0,
        "download_total_bytes": total if downloading else 0,
        "download_progress": min(1.0, downloaded / total) if downloading and total else 0.0,
        "download_error": state.get("error"),
        "in_use": name in _models_in_use(),
    }


def _models_in_use() -> set[str]:
    """Models belonging to jobs that could still load weights off disk."""
    return {j.model for j in list(JOBS.values()) if j.status in ("queued", "running", "paused")}


@app.post("/api/models/{model}/download")
def download_model_endpoint(model: str) -> dict:
    if model not in MODEL_CATALOG:
        raise HTTPException(404, f"unknown model: {model}")
    if model_is_cached(model):
        return {"ok": True, "status": "done"}
    return {"ok": True, **start_model_download(model)}


@app.post("/api/models/{model}/download/cancel")
def cancel_model_download_endpoint(model: str) -> dict:
    if model not in MODEL_CATALOG:
        raise HTTPException(404, f"unknown model: {model}")
    return {"ok": True, **cancel_model_download(model)}


@app.delete("/api/models/{model}")
def delete_model(model: str) -> dict:
    """Remove a model's weights from the HF cache to reclaim disk."""
    if model not in MODEL_CATALOG:
        raise HTTPException(404, f"unknown model: {model}")
    if _download_state(model).get("status") == "running":
        raise HTTPException(409, f"{model} is downloading; cancel it first")
    if model in _models_in_use():
        raise HTTPException(409, f"{model} is in use by an active job")
    repo = _model_repo_dir(model)
    if not repo.exists():
        raise HTTPException(404, f"{model} is not downloaded")
    freed = model_disk_bytes(model)
    try:
        shutil.rmtree(repo)
    except OSError as exc:
        raise HTTPException(500, f"cannot delete {model}: {exc}") from exc
    with _DOWNLOADS_LOCK:
        _DOWNLOADS.pop(model, None)
    return {"ok": True, "freed_bytes": freed}


@app.get("/api/outputs-dir")
def read_outputs_dir() -> dict:
    return {"outputs_dir": str(get_outputs_dir())}


@app.post("/api/outputs-dir")
def update_outputs_dir(payload: dict = Body(...)) -> dict:
    raw = (payload or {}).get("path")
    if not isinstance(raw, str) or not raw.strip():
        raise HTTPException(400, "path is required")
    try:
        resolved = set_outputs_dir(Path(raw.strip()))
    except OSError as exc:
        raise HTTPException(400, f"cannot use path: {exc}") from exc
    return {"outputs_dir": str(resolved)}


@app.post("/api/outputs-dir/pick")
def pick_outputs_dir() -> dict:
    """Open a native folder picker on the machine running the backend.

    Returns the chosen absolute path (without persisting it) so the UI can
    preview/confirm before saving. Returns 204-ish empty path if cancelled.
    """
    start = str(get_outputs_dir())
    chosen: Optional[str] = None
    if sys.platform == "darwin":
        script = (
            'POSIX path of (choose folder with prompt "選擇輸出資料夾"'
            f' default location POSIX file "{start}")'
        )
        try:
            out = subprocess.run(
                ["osascript", "-e", script],
                capture_output=True, text=True, timeout=300,
            )
            if out.returncode == 0:
                chosen = out.stdout.strip().rstrip("/")
            elif "User canceled" in (out.stderr or "") or out.returncode == 1:
                chosen = None
            else:
                raise HTTPException(500, f"osascript failed: {out.stderr.strip()}")
        except FileNotFoundError as exc:
            raise HTTPException(500, "osascript not available") from exc
    else:
        try:
            import tkinter  # noqa: WPS433
            from tkinter import filedialog  # noqa: WPS433
            root = tkinter.Tk()
            root.withdraw()
            root.attributes("-topmost", True)
            picked = filedialog.askdirectory(initialdir=start, title="選擇輸出資料夾")
            root.destroy()
            chosen = picked or None
        except Exception as exc:  # tk not installed, no display, etc.
            raise HTTPException(500, f"native folder picker unavailable: {exc}") from exc
    return {"path": chosen or ""}


def _open_dir_in_file_manager(path: Path) -> None:
    """Open `path` in the desktop file manager of the machine running the backend.

    Only ever called with a directory (see `reveal_path`): `open`/`xdg-open` on a
    *file* would launch it in its default application, which — with CORS wide
    open on localhost — any web page could abuse. Handing them a folder just
    pops a Finder/Explorer window.
    """
    if sys.platform == "darwin":
        cmd = ["open", str(path)]
    elif sys.platform.startswith("win"):
        cmd = ["explorer", str(path)]
    else:
        cmd = ["xdg-open", str(path)]
    try:
        subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except FileNotFoundError as exc:
        raise HTTPException(500, f"cannot open file manager: {cmd[0]} not found") from exc


@app.post("/api/reveal")
def reveal_path(payload: dict = Body(...)) -> dict:
    """Open a folder on the host machine. Directories only — see `_open_dir_in_file_manager`."""
    raw = (payload or {}).get("path")
    if not isinstance(raw, str) or not raw.strip():
        raise HTTPException(400, "path is required")
    target = Path(raw.strip()).expanduser()
    try:
        target = target.resolve()
    except OSError as exc:
        raise HTTPException(400, f"cannot resolve path: {exc}") from exc
    if not target.exists():
        raise HTTPException(404, f"folder does not exist: {target}")
    if not target.is_dir():
        raise HTTPException(400, "only folders can be opened")
    _open_dir_in_file_manager(target)
    return {"ok": True, "path": str(target)}


@app.post("/api/jobs/{job_id}/reveal")
def reveal_job_dir(job_id: str) -> dict:
    """Open the folder holding this job's transcript / recording."""
    job = JOBS.get(job_id) or _404()
    job_dir = Path(job.output_path).parent
    if not job_dir.is_dir():
        raise HTTPException(404, f"folder does not exist: {job_dir}")
    _open_dir_in_file_manager(job_dir)
    return {"ok": True, "path": str(job_dir)}


@app.post("/api/jobs")
async def create_job(
    file: UploadFile = File(...),
    language: Optional[str] = Form(None),
    vad: bool = Form(True),
    beam_size: int = Form(5),
    model: Optional[str] = Form(None),
    output_dir: Optional[str] = Form(None),
) -> dict:
    if not file.filename:
        raise HTTPException(400, "missing filename")

    model_name = resolve_model(model)
    _check_beam_size(beam_size)

    try:
        base_dir = resolve_job_base_dir(output_dir)
    except OSError as exc:
        raise HTTPException(400, f"cannot use output_dir: {exc}") from exc

    suffix = Path(file.filename).suffix or ".bin"
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    try:
        # Copy off the event loop so large uploads don't freeze in-flight SSE
        # streams (e.g. a live OBS job already running in parallel).
        await asyncio.to_thread(_copy_upload_sync, file.file, tmp)
        job_dir = reserve_job_dir(base_dir)
    except BaseException:
        # No job will ever own this upload, so nothing else would delete it.
        with suppress(OSError):
            os.unlink(tmp.name)
        raise
    finally:
        await file.close()

    job_id = uuid.uuid4().hex[:12]
    job = Job(
        id=job_id,
        filename=file.filename,
        file_path=tmp.name,
        output_path=str(job_file(job_dir, "transcript", "md")),
        language=language,
        vad=vad,
        beam_size=beam_size,
        model=model_name,
    )
    JOBS[job_id] = job
    _save_job(job)
    _spawn(_run_job(job))
    return {"id": job_id, "model": model_name}


def _check_beam_size(beam_size: int) -> None:
    if beam_size < 1:
        raise HTTPException(400, "beam_size must be at least 1")


def _normalize_listen_url(url: str) -> str:
    """For tcp:// and udp:// inputs, ensure ffmpeg runs in listener mode.

    Without ``?listen=1`` ffmpeg interprets the URL as a *client* and tries
    to connect to it, which immediately fails with rc=195 — a very common
    foot-gun when users copy the OBS-side URL into meet's form.
    """
    lower = url.lower()
    if (lower.startswith("tcp://") or lower.startswith("udp://")) and "listen=" not in lower:
        sep = "&" if "?" in url else "?"
        return f"{url}{sep}listen=1"
    return url


_LIVE_ACTIVE_STATUSES = {"queued", "running", "paused"}
_TERMINAL_STATUSES = {"done", "error", "cancelled"}


def _listen_endpoint(url: str) -> Optional[tuple[str, int]]:
    """Extract a (host, port) tuple from a listen URL, ignoring scheme/query.

    Returns None if no port can be parsed — those URLs are treated as
    "non-port-bound" and skipped from collision checks.
    """
    try:
        from urllib.parse import urlparse
        parsed = urlparse(url)
        host = parsed.hostname or ""
        port = parsed.port
        if port is None:
            return None
        # Normalize wildcard binds so 0.0.0.0:9999 and :::9999 collide with
        # 127.0.0.1:9999 (they would in practice on the same machine).
        if host in ("", "0.0.0.0", "::", "[::]"):
            host = "*"
        return (host, port)
    except (ValueError, ImportError):
        return None


def _conflicting_live_job(listen_url: str) -> Optional[Job]:
    """Return an active live job already bound to the same listen endpoint, if any."""
    endpoint = _listen_endpoint(listen_url)
    if endpoint is None:
        return None
    for job in list(JOBS.values()):
        if not job.live or job.status not in _LIVE_ACTIVE_STATUSES:
            continue
        other = _listen_endpoint(job.listen_url or "")
        if other is None:
            continue
        # Wildcard binds on the same port collide with any host on that port.
        same_port = other[1] == endpoint[1]
        same_host = other[0] == endpoint[0] or "*" in (other[0], endpoint[0])
        if same_port and same_host:
            return job
    return None


def _suggest_free_listen_url(base_url: str = DEFAULT_LIVE_LISTEN_URL, max_step: int = 200) -> str:
    """Bump the port in `base_url` until it no longer collides with an active live job.

    Pure logical check against in-memory JOBS — does not probe the OS, since
    ffmpeg will surface a real bind error when the worker actually starts.
    """
    endpoint = _listen_endpoint(base_url)
    if endpoint is None:
        return base_url
    host, port = endpoint
    for offset in range(max_step):
        candidate_port = port + offset
        candidate = _replace_port(base_url, candidate_port)
        if _conflicting_live_job(candidate) is None:
            return candidate
    return base_url


def _replace_port(url: str, new_port: int) -> str:
    from urllib.parse import urlparse, urlunparse
    parsed = urlparse(url)
    host = parsed.hostname or ""
    netloc = f"{host}:{new_port}"
    if parsed.username:
        userinfo = parsed.username + (f":{parsed.password}" if parsed.password else "")
        netloc = f"{userinfo}@{netloc}"
    return urlunparse(parsed._replace(netloc=netloc))


@app.get("/api/live/suggest")
def suggest_listen_url(base: Optional[str] = None) -> dict:
    """Return a listen URL whose port is not in use by any active live job.

    Frontend calls this when opening the "OBS 直播" tab so that two streams
    can coexist as long as they pick different ports.
    """
    base_url = _normalize_listen_url(base or DEFAULT_LIVE_LISTEN_URL)
    suggested = _suggest_free_listen_url(base_url)
    return {"listen_url": suggested, "based_on": base_url}


@app.post("/api/live")
async def create_live_job(
    listen_url: str = Form(DEFAULT_LIVE_LISTEN_URL),
    language: Optional[str] = Form(None),
    vad: bool = Form(True),
    beam_size: int = Form(5),
    chunk_seconds: float = Form(DEFAULT_CHUNK_SECONDS),
    label: Optional[str] = Form(None),
    model: Optional[str] = Form(None),
    record: bool = Form(False),
    record_kind: str = Form("audio"),
    record_format: str = Form("m4a"),
    output_dir: Optional[str] = Form(None),
    transcribe: bool = Form(True),
) -> dict:
    listen_url = _normalize_listen_url(listen_url)
    if not transcribe and not record:
        raise HTTPException(400, "transcribe=false only records, so record must be true")
    # A record-only job never loads a model; don't validate or show one.
    model_name = resolve_model(model, LIVE_MODEL_SIZE) if transcribe else ""
    _check_beam_size(beam_size)
    # The worker slices the stream into chunk_seconds of PCM; zero or negative
    # would make that slicing loop spin forever on empty chunks.
    if not MIN_CHUNK_SECONDS <= chunk_seconds <= MAX_CHUNK_SECONDS:
        raise HTTPException(
            400, f"chunk_seconds must be between {MIN_CHUNK_SECONDS:g} and {MAX_CHUNK_SECONDS:g}")
    try:
        base_dir = resolve_job_base_dir(output_dir)
    except OSError as exc:
        raise HTTPException(400, f"cannot use output_dir: {exc}") from exc
    conflict = _conflicting_live_job(listen_url)
    if conflict is not None:
        suggested = _suggest_free_listen_url(listen_url)
        raise HTTPException(
            status_code=409,
            detail={
                "code": "listen_port_in_use",
                "message": (
                    f"Listen endpoint already in use by an active live job "
                    f"({conflict.id}: {conflict.filename}). Pick a different port."
                ),
                "conflict_job_id": conflict.id,
                "conflict_listen_url": conflict.listen_url,
                "suggested_listen_url": suggested,
            },
        )
    job_id = uuid.uuid4().hex[:12]
    job_dir = reserve_job_dir(base_dir)
    record_path: Optional[str] = None
    kind = record_kind if record_kind in {"audio", "video"} else "audio"
    if record:
        ext = (record_format or "").lstrip(".").lower()
        if kind == "audio":
            if ext not in {"m4a", "mp3", "wav"}:
                ext = "m4a"
        else:
            if ext not in {"mkv", "mp4", "ts", "flv", "mov"}:
                ext = "mkv"
        record_path = str(job_file(job_dir, "recording", ext))
    job = Job(
        id=job_id,
        filename=label or (f"OBS Live · {listen_url}" if transcribe else f"OBS 錄影 · {listen_url}"),
        file_path="",
        output_path=str(job_file(job_dir, "transcript", "md")),
        language=language,
        vad=vad,
        beam_size=beam_size,
        model=model_name,
        live=True,
        listen_url=listen_url,
        chunk_seconds=chunk_seconds,
        record_path=record_path,
        record_kind=kind if record else None,
        transcribe=transcribe,
    )
    JOBS[job_id] = job
    _save_job(job)
    _spawn(_run_live_job(job))
    return {
        "id": job_id, "listen_url": listen_url, "chunk_seconds": chunk_seconds,
        "record_path": record_path, "record_kind": job.record_kind,
        "transcribe": transcribe,
        "model": model_name or None,
        "recommended_chunk_seconds": live_chunk_hint(model_name) if transcribe else None,
    }


def recording_parts(record_path: str) -> list[str]:
    """A live job's recording files in stream order: the first, then each reconnect's.

    Mirrors live_worker.record_path_for: ``recording.mkv``, ``recording.2.mkv``, …
    """
    parts = [record_path] if Path(record_path).is_file() else []
    root, ext = os.path.splitext(record_path)
    n = 2
    while Path(f"{root}.{n}{ext}").is_file():
        parts.append(f"{root}.{n}{ext}")
        n += 1
    return parts


def _fresh_transcript_path(job_dir: Path, model: str) -> Path:
    """`transcript.md`, or — when the folder already has one — `transcript.{model}.md`, `-2`…"""
    candidates = [job_dir / "transcript.md", job_dir / f"transcript.{model}.md"]
    candidates += (job_dir / f"transcript.{model}-{n}.md" for n in range(2, 1000))
    with _OUTPUTS_LOCK:
        for path in candidates:
            key = str(path)
            busy = any(j.output_path == key and j.status not in _TERMINAL_STATUSES
                       for j in list(JOBS.values()))
            if not path.exists() and key not in _RESERVED_NAMES and not busy:
                _RESERVED_NAMES.add(key)
                return path
    raise HTTPException(409, f"no free transcript file name left in {job_dir}")


@app.post("/api/jobs/{job_id}/transcribe")
async def transcribe_recording(
    job_id: str,
    model: Optional[str] = Form(None),
    language: Optional[str] = Form(None),
    vad: bool = Form(True),
    beam_size: int = Form(5),
) -> dict:
    """Transcribe a finished job's recording into its own folder, as a new file job.

    The usual follow-up to a record-only OBS job; also works to re-transcribe a
    live job's recording with a larger model than live mode can keep up with.
    """
    src = JOBS.get(job_id) or _404()
    if not src.record_path:
        raise HTTPException(400, "this job has no recording to transcribe")
    if src.status not in _TERMINAL_STATUSES:
        raise HTTPException(409, "the recording is still being written; stop the job first")
    parts = recording_parts(src.record_path)
    if not parts:
        raise HTTPException(404, f"recording not found: {src.record_path}")
    model_name = resolve_model(model)
    _check_beam_size(beam_size)
    output_path = _fresh_transcript_path(Path(src.output_path).parent, model_name)

    new_id = uuid.uuid4().hex[:12]
    job = Job(
        id=new_id,
        filename=f"逐字稿 · {src.filename}",
        file_path=parts[0],
        output_path=str(output_path),
        language=language if language is not None else src.language,
        vad=vad,
        beam_size=beam_size,
        model=model_name,
        record_path=src.record_path,
        record_kind=src.record_kind,
        source_job_id=src.id,
        delete_source=False,
        extra_sources=parts[1:],
    )
    JOBS[new_id] = job
    _save_job(job)
    _spawn(_run_job(job))
    return {"id": new_id, "model": model_name, "output_path": str(output_path),
            "sources": parts}


@app.get("/api/jobs")
def list_jobs() -> dict:
    items = [j.summary() for j in sorted(list(JOBS.values()), key=lambda j: -j.created_at)]
    return {"jobs": items}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "job not found")
    detail = {**job.summary(), "estimate": job.estimate, "info": job.info, "segments": job.segments}
    if job.live and job.record_path and job.status in _TERMINAL_STATUSES:
        # Real length of what was recorded (all reconnect parts), for the
        # "transcribe this recording" ETA. Only once the files are final.
        durations = [probe_duration(p) for p in recording_parts(job.record_path)]
        known = [d for d in durations if d]
        detail["recording_seconds"] = sum(known) if known else None
    return detail


@app.get("/api/jobs/{job_id}/events")
async def job_events(job_id: str) -> StreamingResponse:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "job not found")

    async def stream() -> AsyncIterator[bytes]:
        # Snapshot the history and subscribe in one step, with no await in
        # between: an event emitted in a gap would land in both the replay
        # and the queue, and the client would show that segment twice.
        queue: asyncio.Queue = asyncio.Queue()
        history = list(job.events)
        job.subscribers.append(queue)
        try:
            for event in history:
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8")
            yield f"data: {json.dumps({'type': 'state', 'status': job.status, 'error': job.error})}\n\n".encode("utf-8")
            if job.status in _TERMINAL_STATUSES:
                return  # nothing more will ever arrive; don't hold the connection open
            while True:
                event = await queue.get()
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8")
                if event.get("type") == "state" and event.get("status") in _TERMINAL_STATUSES:
                    break
        finally:
            try:
                job.subscribers.remove(queue)
            except ValueError:
                pass

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def _signal_worker(job: Job, sig: int) -> None:
    """Signal the worker process group (covers worker + any ffmpeg child)."""
    if job.process and job.process.poll() is None:
        try:
            os.killpg(os.getpgid(job.process.pid), sig)
        except (ProcessLookupError, PermissionError):
            pass


# The job-control endpoints below are `async def` on purpose: they call
# `_emit`, which feeds asyncio.Queues that are only safe to touch from the
# event loop thread. As sync endpoints they ran in a threadpool, and an SSE
# client could miss the wake-up (e.g. never see its "paused" state).


@app.post("/api/jobs/{job_id}/pause")
async def pause_job(job_id: str) -> dict:
    job = JOBS.get(job_id) or _404()
    if job.live:
        # SIGSTOP would freeze ffmpeg too, which stops draining the socket —
        # the sender then drops the connection (see live_worker.py, note 1).
        raise HTTPException(409, "live jobs cannot be paused; stop the stream instead")
    if job.status == "running":
        _signal_worker(job, signal.SIGSTOP)
        job.status = "paused"
        _emit_state(job)
    return {"ok": True, "status": job.status}


@app.post("/api/jobs/{job_id}/resume")
async def resume_job(job_id: str) -> dict:
    job = JOBS.get(job_id) or _404()
    if job.status == "paused":
        _signal_worker(job, signal.SIGCONT)
        job.status = "running"
        _emit_state(job)
    return {"ok": True, "status": job.status}


@app.post("/api/jobs/{job_id}/cancel")
async def cancel_job(job_id: str) -> dict:
    job = JOBS.get(job_id) or _404()
    if job.status in ("running", "paused"):
        if job.status == "paused":
            _signal_worker(job, signal.SIGCONT)
        # SIGINT (not SIGTERM) so any ffmpeg child in the worker's process
        # group flushes its trailer (moov atom for fragmented MP4/m4a)
        # instead of dying abruptly with a half-written container.
        _signal_worker(job, signal.SIGINT)
        job.status = "cancelled"
        _emit_state(job)
        # Block until the worker (and its ffmpeg child) actually exit. For live
        # jobs this releases the listen port (e.g. tcp://0.0.0.0:9999) before
        # the next job tries to bind it — otherwise the next ffmpeg fails fast
        # with "Address already in use" and the new job appears to crash.
        proc = job.process
        if proc is not None:
            loop = asyncio.get_running_loop()
            try:
                await loop.run_in_executor(_WORKER_IO_EXECUTOR, lambda: proc.wait(timeout=5))
            except subprocess.TimeoutExpired:
                _signal_worker(job, signal.SIGKILL)
                with suppress(subprocess.TimeoutExpired):
                    await loop.run_in_executor(_WORKER_IO_EXECUTOR, lambda: proc.wait(timeout=2))
    return {"ok": True, "status": job.status}


@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str) -> dict:
    job = JOBS.get(job_id) or _404()
    if job.status in ("running", "paused", "queued"):
        raise HTTPException(409, "job is still active; cancel it first")
    JOBS.pop(job_id, None)
    # Only the history entry and log go; transcripts and recordings stay.
    _forget_job(job_id)
    return {"ok": True}


@app.get("/api/jobs/{job_id}/output")
def download_output(job_id: str) -> FileResponse:
    job = JOBS.get(job_id) or _404()
    out = Path(job.output_path)
    if not out.exists():
        raise HTTPException(404, "output not ready")
    return FileResponse(str(out), media_type="text/markdown", filename=out.name)


@app.get("/api/jobs/{job_id}/recording")
def download_recording(job_id: str) -> FileResponse:
    job = JOBS.get(job_id) or _404()
    if not job.record_path or not Path(job.record_path).exists():
        raise HTTPException(404, "recording not available")
    name = Path(job.record_path).name
    return FileResponse(job.record_path, filename=name)


def _404():
    raise HTTPException(404, "job not found")


# --- Web UI (production build) --------------------------------------------
# The backend serves the built frontend itself, so everyday use is a single
# port and — crucially — React's production build. The Vite dev server ships
# React's development build, which records a performance entry for nearly
# every re-render and grew the tab by gigabytes over a long live job. Vite
# (`meet-cli --dev`, `npm run dev`) remains for working on the frontend.
#
# Files are resolved per request, so `vite build` takes effect on the next
# page load without restarting the backend.
FRONTEND_DIST = Path(os.environ.get(
    "MEET_FRONTEND_DIST", str(Path(__file__).resolve().parent.parent / "frontend" / "dist")))

_NO_BUILD_HTML = """<!doctype html><meta charset="utf-8"><title>Meet · 逐字稿</title>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;line-height:1.6">
<h2>前端尚未 build</h2>
<p>找不到 <code>{dist}</code>。請在專案根目錄執行 <code>npm start</code>（或 <code>meet-cli --serve</code>，會自動 build），
或手動 <code>cd frontend &amp;&amp; npx vite build</code> 後重新整理此頁。</p>
<p>開發前端時請改用 <code>npm run dev</code>（Vite，<code>http://localhost:7002</code>）。</p>
</body>"""


@app.get("/{path:path}", include_in_schema=False)
def web_ui(path: str):
    # Registered last, so every real API route has already had its chance;
    # an unmatched /api/... stays a JSON 404 instead of becoming the SPA.
    if path == "api" or path.startswith("api/"):
        raise HTTPException(404, "not found")
    root = FRONTEND_DIST.resolve()
    index = root / "index.html"
    if not index.is_file():
        return HTMLResponse(_NO_BUILD_HTML.format(dist=root), status_code=503)
    if path:
        target = (root / path).resolve()
        if target.is_file() and target.is_relative_to(root):
            # Vite fingerprints everything under assets/, so it can be cached
            # forever; anything else (favicon…) is revalidated.
            immutable = target.parent == root / "assets"
            return FileResponse(target, headers={
                "Cache-Control": "public, max-age=31536000, immutable" if immutable else "no-cache",
            })
    # index.html (and any client-side route) must never be cached, or a new
    # build would keep loading the previous build's asset names.
    return FileResponse(index, headers={"Cache-Control": "no-cache"})


# Last, once everything it references (Job, _TERMINAL_STATUSES…) exists.
_load_saved_jobs()
