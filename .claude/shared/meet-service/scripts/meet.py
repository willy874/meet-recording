#!/usr/bin/env python3
"""Meet 轉錄服務的共用操作（只用標準庫），供 recording / manuscript-to-summary 等 skill 使用。

把「啟動服務 → 開 OBS 錄影 → 等任務結束 → 選模型 → 轉成逐字稿 → 取得檔案」
這些步驟包成子命令；skill 只負責跟使用者互動與決策。

所有子命令輸出 JSON 到 stdout；錯誤時 exit code 1 並輸出 {"error": ...}。
服務位址：--base-url，或環境變數 MEET_URL，預設 http://127.0.0.1:7001。
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from typing import Optional

SCRIPT_DIR = Path(__file__).resolve().parent
# .claude/shared/meet-service/scripts -> repo
REPO_ROOT = Path(os.environ.get("MEET_PROJECT") or SCRIPT_DIR.parents[3]).expanduser().resolve()
DEFAULT_URL = os.environ.get("MEET_URL", "http://127.0.0.1:7001")
TERMINAL = ("done", "error", "cancelled")


class MeetError(Exception):
    pass


# ---------- http ----------

def _request(base: str, method: str, path: str, form: Optional[dict] = None,
             body: Optional[dict] = None, timeout: float = 30) -> dict:
    url = base.rstrip("/") + path
    data = None
    headers = {}
    if form is not None:
        data = urllib.parse.urlencode({k: v for k, v in form.items() if v is not None}).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        raw = e.read().decode(errors="replace")
        try:
            detail = json.loads(raw).get("detail", raw)
        except ValueError:
            detail = raw
        raise MeetError(f"{method} {path} → HTTP {e.code}", detail) from None
    except (urllib.error.URLError, OSError) as e:
        raise MeetError(f"連不到 Meet 服務 {base}：{e}") from None


def get(base: str, path: str, **kw) -> dict:
    return _request(base, "GET", path, **kw)


def post(base: str, path: str, **kw) -> dict:
    return _request(base, "POST", path, **kw)


def health(base: str) -> Optional[dict]:
    try:
        return get(base, "/api/health", timeout=3)
    except MeetError:
        return None


def _port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def _job(base: str, job_id: str) -> dict:
    return get(base, f"/api/jobs/{job_id}")


def _brief(j: dict) -> dict:
    keys = ("id", "filename", "status", "error", "created_at", "live", "transcribe", "model",
            "record_path", "record_kind", "output_path", "source_job_id", "segment_count",
            "recording_seconds")
    return {k: j.get(k) for k in keys if k in j}


# ---------- commands ----------

def cmd_health(a) -> dict:
    h = health(a.base_url)
    return {"up": h is not None, "base_url": a.base_url, **(h or {})}


def cmd_ensure(a) -> dict:
    """確保服務在跑；需要時切換 outputs-dir。回報有沒有改到使用者的設定。"""
    want = str(Path(a.outputs_dir).expanduser().resolve()) if a.outputs_dir else None
    h = health(a.base_url)
    if h is not None:
        out = {"base_url": a.base_url, "started": False, "outputs_dir": h.get("outputs_dir"),
               "previous_outputs_dir": None, "outputs_dir_persisted": False}
        if want and h.get("outputs_dir") != want:
            Path(want).mkdir(parents=True, exist_ok=True)
            res = post(a.base_url, "/api/outputs-dir", body={"path": want})
            out.update(previous_outputs_dir=h.get("outputs_dir"),
                       outputs_dir=res.get("outputs_dir", want),
                       # 寫進服務的 config.json，之後的任務預設也會存到這裡。
                       outputs_dir_persisted=True)
    else:
        cli = REPO_ROOT / "meet-cli"
        if not os.access(cli, os.X_OK):
            raise MeetError(f"找不到可執行的 meet-cli：{cli}（MEET_PROJECT 是否正確？）")
        port = urllib.parse.urlparse(a.base_url).port or 7001
        while not _port_free(port):
            port += 1
        base = f"http://127.0.0.1:{port}"
        args = [str(cli), "--serve", "--port", str(port)]
        if want:
            args += ["--outputs-dir", want]
        log_dir = Path.home() / ".meet" / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_path = log_dir / "skill-serve.log"
        with open(log_path, "ab") as log:
            # 獨立 session：skill 的 shell 結束後服務仍繼續跑。
            subprocess.Popen(args, cwd=str(REPO_ROOT), stdin=subprocess.DEVNULL,
                             stdout=log, stderr=log, start_new_session=True)
        deadline = time.monotonic() + a.timeout
        h = None
        while time.monotonic() < deadline:
            h = health(base)
            if h:
                break
            time.sleep(1)
        if not h:
            raise MeetError(f"Meet 服務 {a.timeout:g} 秒內沒有起來，請看 {log_path}")
        out = {"base_url": base, "started": True, "outputs_dir": h.get("outputs_dir"),
               "previous_outputs_dir": None, "outputs_dir_persisted": False,
               "log": str(log_path)}
    if a.open:
        webbrowser.open(out["base_url"])
    out["web_url"] = out["base_url"]
    return out


def cmd_models(a) -> dict:
    data = get(a.base_url, "/api/models")
    models = []
    for m in data.get("models", []):
        item = {k: m[k] for k in ("id", "params", "size", "note", "rtf", "cached", "downloading")}
        if a.duration:
            item["eta_seconds"] = round(a.duration * m["rtf"])
        models.append(item)
    return {"default": data.get("default"), "live_default": data.get("live_default"),
            "device": data.get("device"), "models": models}


def cmd_record(a) -> dict:
    """開一個 OBS 監聽任務；預設只錄影不轉逐字稿。"""
    fmt = a.format or ("mkv" if a.kind == "video" else "m4a")
    form = {
        "listen_url": a.listen_url,
        "transcribe": "true" if a.transcribe else "false",
        "record": "true",
        "record_kind": a.kind,
        "record_format": fmt,
        "label": a.label,
        "output_dir": a.output_dir,
        "model": a.model if a.transcribe else None,
        "language": a.language if a.transcribe else None,
    }
    if not form["listen_url"]:
        form["listen_url"] = get(a.base_url, "/api/live/suggest").get("listen_url")
    try:
        res = post(a.base_url, "/api/live", form=form)
    except MeetError as e:
        detail = e.args[1] if len(e.args) > 1 else None
        # 監聽埠被另一個進行中的任務占用：改用服務建議的埠重試一次。
        if isinstance(detail, dict) and detail.get("suggested_listen_url"):
            form["listen_url"] = detail["suggested_listen_url"]
            res = post(a.base_url, "/api/live", form=form)
        else:
            raise
    listen = urllib.parse.urlparse(res["listen_url"])
    obs_url = f"{listen.scheme}://127.0.0.1:{listen.port}" if listen.port else None
    return {**res, "obs_url": obs_url, "job_url": a.base_url}


def cmd_stop(a) -> dict:
    return post(a.base_url, f"/api/jobs/{a.job_id}/cancel", timeout=15)


def cmd_jobs(a) -> dict:
    jobs = get(a.base_url, "/api/jobs").get("jobs", [])
    if a.since:
        jobs = [j for j in jobs if j.get("created_at", 0) >= a.since]
    if a.recordings:
        jobs = [j for j in jobs if j.get("live") and j.get("record_path")]
    return {"jobs": [_brief(j) for j in jobs[: a.limit]]}


def _matches(j: dict, kind: str) -> bool:
    if kind == "recording":
        return bool(j.get("live") and j.get("record_path"))
    if kind == "transcript":
        return j.get("transcribe") is not False
    return True


def cmd_wait(a) -> dict:
    """阻塞到任務結束。給 job_id 就等那一筆；給 --since 就等「之後建立的任一筆」結束。"""
    if not a.job_id and a.since is None:
        raise MeetError("需要 job_id 或 --since")
    deadline = time.monotonic() + a.timeout if a.timeout else None
    while True:
        try:
            if a.job_id:
                j = _job(a.base_url, a.job_id)
                if j.get("status") in TERMINAL:
                    return {"jobs": [_brief(j)]}
            else:
                jobs = get(a.base_url, "/api/jobs").get("jobs", [])
                done = [j for j in jobs
                        if j.get("created_at", 0) >= a.since and j.get("status") in TERMINAL
                        and _matches(j, a.kind)]
                if done:
                    # 帶上 recording_seconds 等詳細欄位
                    return {"jobs": [_brief(_job(a.base_url, j["id"])) for j in done]}
        except MeetError:
            pass  # 服務暫時連不上（例如重啟中），繼續等
        if deadline and time.monotonic() > deadline:
            return {"timeout": True, "jobs": []}
        time.sleep(a.interval)


def cmd_transcribe(a) -> dict:
    res = post(a.base_url, f"/api/jobs/{a.job_id}/transcribe",
               form={"model": a.model, "language": a.language})
    return res


def cmd_transcript(a) -> dict:
    j = _job(a.base_url, a.job_id)
    path = j.get("output_path")
    exists = bool(path) and Path(path).is_file()
    return {"job_id": a.job_id, "status": j.get("status"), "transcribe": j.get("transcribe"),
            "output_path": path if exists else None,
            "segment_count": j.get("segment_count"), "error": j.get("error")}


# ---------- main ----------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="meet.py", description=__doc__)
    p.add_argument("--base-url", default=DEFAULT_URL)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("health"); s.set_defaults(fn=cmd_health)

    s = sub.add_parser("ensure", help="確保服務在跑（必要時以 meet-cli --serve 背景啟動）")
    s.add_argument("--outputs-dir")
    s.add_argument("--open", action="store_true", help="開啟 Web UI")
    s.add_argument("--timeout", type=float, default=120)
    s.set_defaults(fn=cmd_ensure)

    s = sub.add_parser("models", help="可用模型；--duration 秒數會附預估轉錄時間")
    s.add_argument("--duration", type=float)
    s.set_defaults(fn=cmd_models)

    s = sub.add_parser("record", help="開 OBS 監聽任務（預設只錄影）")
    s.add_argument("--kind", choices=("video", "audio"), default="video")
    s.add_argument("--format", choices=("mkv", "mp4", "ts", "m4a", "mp3", "wav"))
    s.add_argument("--label")
    s.add_argument("--listen-url")
    s.add_argument("--output-dir")
    s.add_argument("--transcribe", action="store_true", help="同時即時轉逐字稿")
    s.add_argument("--model", help="只在 --transcribe 時使用")
    s.add_argument("--language", help="只在 --transcribe 時使用")
    s.set_defaults(fn=cmd_record)

    s = sub.add_parser("stop", help="停止任務（OBS 監聽任務會收尾錄影檔）")
    s.add_argument("job_id"); s.set_defaults(fn=cmd_stop)

    s = sub.add_parser("jobs", help="列出任務（新的在前）")
    s.add_argument("--since", type=float)
    s.add_argument("--recordings", action="store_true", help="只列有錄影檔的 OBS 任務")
    s.add_argument("--limit", type=int, default=20)
    s.set_defaults(fn=cmd_jobs)

    s = sub.add_parser("wait", help="等任務結束（阻塞）")
    s.add_argument("job_id", nargs="?")
    s.add_argument("--since", type=float, help="等這個 unix 時間之後建立的任務")
    s.add_argument("--kind", choices=("any", "recording", "transcript"), default="any")
    s.add_argument("--interval", type=float, default=5)
    s.add_argument("--timeout", type=float, default=0, help="秒；0 = 不限")
    s.set_defaults(fn=cmd_wait)

    s = sub.add_parser("transcribe", help="把錄影任務的檔案轉成逐字稿（建立新任務）")
    s.add_argument("job_id")
    s.add_argument("--model")
    s.add_argument("--language")
    s.set_defaults(fn=cmd_transcribe)

    s = sub.add_parser("transcript", help="任務的逐字稿檔案路徑")
    s.add_argument("job_id"); s.set_defaults(fn=cmd_transcript)
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    try:
        out = a.fn(a)
    except MeetError as e:
        err = {"error": e.args[0]}
        if len(e.args) > 1:
            err["detail"] = e.args[1]
        print(json.dumps(err, ensure_ascii=False))
        return 1
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
