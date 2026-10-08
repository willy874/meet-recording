#!/usr/bin/env python3
"""manuscript-to-summary 的專案與字典管理工具（只用標準庫）。

專案資料放在 $MEET_PROJECTS_DIR（預設 <repo>/projects/，已 gitignore），
每個專案一個子目錄：project.json / keyword-index.json / logs/ / data/。

字典的硬規則（只增不覆蓋、禁止恆等項、key 跨分類唯一、key 數防丟失）
都在這裡由程式保證，LLM 只負責產出「要新增的條目」。

所有子命令輸出 JSON 到 stdout；錯誤時 exit code 1 並輸出 {"error": ...}。
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import sys
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = SKILL_DIR.parents[2]  # .claude/skills/<skill> -> repo
TEMPLATES_DIR = SKILL_DIR / "templates"

# 不論專案設定為何，一定存在的分類
LIST_CATEGORIES = ("modules_touched",)
FIXED_MAP_CATEGORIES = ("tech_stack_hints",)
PENDING_MARKERS = ("推測", "待確認")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")


class KwError(Exception):
    pass


# ---------- paths / io ----------

def projects_root() -> Path:
    env = os.environ.get("MEET_PROJECTS_DIR")
    return Path(env).expanduser().resolve() if env else REPO_ROOT / "projects"


def project_dir(pid: str) -> Path:
    d = projects_root() / pid
    if not (d / "project.json").is_file():
        raise KwError(f"專案不存在：{pid}（{d}/project.json 找不到）")
    return d


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json_atomic(path: Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def load_project(pid: str) -> dict:
    return read_json(project_dir(pid) / "project.json")


def load_index(pid: str) -> dict:
    p = project_dir(pid) / "keyword-index.json"
    return read_json(p) if p.is_file() else {}


def map_categories(project: dict) -> list[str]:
    cats = list(project.get("dictionary_categories") or [])
    return cats + [c for c in FIXED_MAP_CATEGORIES if c not in cats]


def all_projects() -> list[dict]:
    root = projects_root()
    if not root.is_dir():
        return []
    out = []
    for d in sorted(root.iterdir()):
        pj = d / "project.json"
        if d.is_dir() and pj.is_file():
            try:
                cfg = read_json(pj)
            except ValueError as e:
                raise KwError(f"{pj} 不是合法 JSON：{e}")
            out.append({"id": d.name, "name": cfg.get("name", d.name),
                        "aliases": cfg.get("aliases", []),
                        "match_paths": cfg.get("match_paths", [])})
    return out


def count_keys(index: dict, cats: list[str]) -> int:
    n = sum(len(index.get(c) or {}) for c in cats)
    return n + sum(len(index.get(c) or []) for c in LIST_CATEGORIES)


# ---------- commands ----------

def cmd_list(_a) -> dict:
    return {"projects_root": str(projects_root()), "projects": all_projects()}


def cmd_resolve(a) -> dict:
    projects = all_projects()
    hint = (a.hint or "").strip().lower()
    if hint:
        exact = [p for p in projects
                 if hint == p["id"].lower() or hint in (x.lower() for x in p["aliases"])]
        if len(exact) == 1:
            return {"match": exact[0]["id"], "reason": "hint", "candidates": projects}
        fuzzy = exact or [p for p in projects if hint in p["name"].lower() or hint in p["id"]]
        if len(fuzzy) == 1:
            return {"match": fuzzy[0]["id"], "reason": "hint", "candidates": projects}
        if fuzzy:
            return {"match": None, "reason": "hint_ambiguous", "candidates": fuzzy}

    cwd = Path(a.cwd or os.getcwd()).expanduser().resolve()
    by_path = []
    for p in projects:
        for mp in p["match_paths"]:
            base = Path(mp).expanduser().resolve()
            if cwd == base or base in cwd.parents:
                by_path.append(p)
                break
    if len(by_path) == 1:
        return {"match": by_path[0]["id"], "reason": "cwd", "candidates": projects}
    if len(projects) == 1 and not hint:
        return {"match": projects[0]["id"], "reason": "only_project", "candidates": projects}
    return {"match": None, "reason": "ask_user", "candidates": by_path or projects}


def cmd_init(a) -> dict:
    if not ID_RE.match(a.id):
        raise KwError("專案 id 只能用小寫英數與 -，例如 k36-cms")
    d = projects_root() / a.id
    if d.exists():
        raise KwError(f"專案已存在：{d}")
    (d / "logs").mkdir(parents=True)
    (d / "data").mkdir()
    cfg = read_json(TEMPLATES_DIR / "project.json")
    cfg["id"] = a.id
    cfg["name"] = a.name or a.id
    write_json_atomic(d / "project.json", cfg)
    idx = read_json(TEMPLATES_DIR / "keyword-index.json")
    for c in map_categories(cfg):
        idx.setdefault(c, {})
    write_json_atomic(d / "keyword-index.json", idx)
    return {"created": str(d), "next": "請補齊 project.json 的 context / aliases / match_paths / dictionary_categories"}


def cmd_info(a) -> dict:
    d = project_dir(a.id)
    cfg = read_json(d / "project.json")
    return {"id": a.id, "dir": str(d), "data_dir": str(d / "data"),
            "logs_dir": str(d / "logs"), "index_path": str(d / "keyword-index.json"),
            "project": cfg}


def cmd_next_log(a) -> dict:
    logs = project_dir(a.id) / "logs"
    logs.mkdir(exist_ok=True)
    date = a.date or dt.date.today().strftime("%Y%m%d")
    if not re.fullmatch(r"\d{8}", date):
        raise KwError("--date 格式需為 YYYYMMDD")
    p = logs / f"{date}.md"
    n = 2
    while p.exists():
        p = logs / f"{date}-{n}.md"
        n += 1
    return {"path": str(p)}


def cmd_merge(a) -> dict:
    d = project_dir(a.id)
    project = read_json(d / "project.json")
    cats = map_categories(project)
    old = load_index(a.id)
    patch = read_json(Path(a.patch)) if a.patch != "-" else json.loads(sys.stdin.read())

    unknown = [k for k in patch if k != "meta" and k not in cats and k not in LIST_CATEGORIES]
    if unknown:
        raise KwError(f"patch 含未定義分類 {unknown}；可用分類：{cats + list(LIST_CATEGORIES)}"
                      "（新分類請先加進 project.json 的 dictionary_categories）")

    new = json.loads(json.dumps(old))  # deep copy
    new.setdefault("meta", read_json(TEMPLATES_DIR / "keyword-index.json").get("meta", {}))
    for c in cats:
        new.setdefault(c, {})
    for c in LIST_CATEGORIES:
        new.setdefault(c, [])

    report = {"added": {}, "skipped_existing": [], "conflicts": [],
              "skipped_identity": [], "removed_identity": [], "cross_category_duplicates": []}

    # 既有恆等項清除
    for c in cats:
        for k in [k for k, v in new[c].items() if k == v]:
            del new[c][k]
            report["removed_identity"].append({"category": c, "key": k})

    owner = {}
    for c in cats:
        for k in new[c]:
            if k in owner:
                report["cross_category_duplicates"].append({"key": k, "categories": [owner[k], c]})
            else:
                owner[k] = c

    for c in cats:
        for k, v in (patch.get(c) or {}).items():
            k, v = str(k).strip(), str(v).strip()
            if not k or not v:
                continue
            if k == v:
                report["skipped_identity"].append({"category": c, "key": k})
            elif k in owner:
                existing = new[owner[k]][k]
                entry = {"key": k, "category": owner[k], "existing": existing}
                if existing != v or owner[k] != c:
                    report["conflicts"].append({**entry, "proposed": v, "proposed_category": c})
                else:
                    report["skipped_existing"].append(entry)
            else:
                new[c][k] = v
                owner[k] = c
                report["added"].setdefault(c, []).append(k)

    for c in LIST_CATEGORIES:
        seen = set(new[c])
        for item in patch.get(c) or []:
            item = str(item).strip()
            if item and item not in seen:
                new[c].append(item)
                seen.add(item)
                report["added"].setdefault(c, []).append(item)

    before, after = count_keys(old, cats), count_keys(new, cats)
    floor = before - len(report["removed_identity"])
    if after < floor:
        raise KwError(f"key 數異常減少（{before} -> {after}），已中止寫入")
    report["key_count"] = {"before": before, "after": after}

    if a.dry_run:
        report["dry_run"] = True
        return report
    idx_path = d / "keyword-index.json"
    if idx_path.is_file():
        shutil.copy2(idx_path, idx_path.with_suffix(".json.bak"))
    write_json_atomic(idx_path, new)
    report["written"] = str(idx_path)
    return report


def _find_key(index: dict, cats: list[str], key: str) -> str | None:
    return next((c for c in cats if key in (index.get(c) or {})), None)


def cmd_pending(a) -> dict:
    project = load_project(a.id)
    idx = load_index(a.id)
    items = [{"category": c, "key": k, "value": v}
             for c in map_categories(project)
             for k, v in (idx.get(c) or {}).items()
             if any(m in str(v) for m in PENDING_MARKERS)]
    return {"pending": items}


def _edit_entry(pid: str, key: str, value: str | None) -> dict:
    d = project_dir(pid)
    cats = map_categories(read_json(d / "project.json"))
    idx = load_index(pid)
    c = _find_key(idx, cats, key)
    if c is None:
        raise KwError(f"字典中找不到 key：{key}")
    old_value = idx[c][key]
    if value is None:
        del idx[c][key]
    elif value == key:
        raise KwError("value 與 key 相同（恆等項），請改用 reject 刪除")
    else:
        idx[c][key] = value
    shutil.copy2(d / "keyword-index.json", d / "keyword-index.json.bak")
    write_json_atomic(d / "keyword-index.json", idx)
    return {"category": c, "key": key, "old": old_value, "new": value}


def cmd_confirm(a) -> dict:
    return _edit_entry(a.id, a.key, a.value)


def cmd_reject(a) -> dict:
    return _edit_entry(a.id, a.key, None)


# ---------- cli ----------

def main() -> int:
    p = argparse.ArgumentParser(prog="kw.py", description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list", help="列出所有專案")
    s = sub.add_parser("resolve", help="決定本次使用的專案")
    s.add_argument("hint", nargs="?")
    s.add_argument("--cwd", help="比對 match_paths 用的目錄（預設為目前目錄）")
    s = sub.add_parser("init", help="從 templates 建立新專案")
    s.add_argument("id")
    s.add_argument("--name")
    s = sub.add_parser("info", help="專案設定與各路徑")
    s.add_argument("id")
    s = sub.add_parser("next-log", help="回傳下一個可用的摘要檔路徑")
    s.add_argument("id")
    s.add_argument("--date", help="YYYYMMDD，預設今天")
    s = sub.add_parser("merge", help="把 patch（只含新增條目）合併進字典")
    s.add_argument("id")
    s.add_argument("--patch", required=True, help="patch JSON 路徑，- 代表 stdin")
    s.add_argument("--dry-run", action="store_true")
    s = sub.add_parser("pending", help="列出標記為推測／待確認的條目")
    s.add_argument("id")
    s = sub.add_parser("confirm", help="修正某個 key 的 value")
    s.add_argument("id")
    s.add_argument("key")
    s.add_argument("value")
    s = sub.add_parser("reject", help="刪除某個 key")
    s.add_argument("id")
    s.add_argument("key")

    a = p.parse_args()
    handler = globals()["cmd_" + a.cmd.replace("-", "_")]
    try:
        out = handler(a)
    except (KwError, OSError, ValueError) as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        return 1
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
