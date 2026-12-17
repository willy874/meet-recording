---
name: recording
description: 用 Meet 接收 OBS 串流錄影（可只錄影、不即時轉逐字稿），錄完讓使用者選 Whisper 模型，把錄影檔轉成逐字稿檔案。也能把先前錄好的錄影任務補轉逐字稿。觸發情境：「開 OBS 錄一場會議」「幫我錄影，錄完再轉逐字稿」「只錄影不要逐字稿」「把剛剛的錄影轉成逐字稿」「用 large-v3 重轉上次的錄影」等。只要摘要、不需要錄影或轉檔時改用 manuscript-to-summary。
---

# Recording

把「OBS 錄影 → 錄完選模型 → 匯出逐字稿」串成一條流程。錄影時不載入模型，所以不吃 CPU，錄完可以用最準的模型（large-v3）慢慢轉。

所有 Meet 操作都在共用模組：[`../../shared/meet-service/README.md`](../../shared/meet-service/README.md)。先讀它，本文件以「共用模組 §N」引用其中段落，`MEET` 也定義在那裡。

## 流程

### Step 1 — 判斷起點

- 使用者要**開始錄一場** → Step 2。
- 使用者要**轉先前的錄影**（「剛剛那場」「上次的錄影」）→ 共用模組 §1 啟動服務後，`$MEET jobs --recordings --limit 5`：
  - 只有一筆、或使用者的描述能明確對應一筆 → 直接用，跳到 Step 5。
  - 多筆 → `AskUserQuestion` 挑選（列任務名稱、建立時間、錄影檔路徑，最新的在前），然後跳到 Step 5。
  - 沒有 → 告知使用者找不到錄影任務，問要不要現在開始錄。

### Step 2 — 決定存放位置

- 使用者指定了資料夾 → 用它。
- 使用者提到 manuscript-to-summary 的專案（例：「錄 cms 的會議」）→ 執行 `python3 "$MEET_PROJECT/.claude/skills/manuscript-to-summary/scripts/kw.py" resolve <hint>`，有 `match` 就用 `kw.py info <id>` 的 `data_dir`，之後摘要時逐字稿已在該專案下。
- 都沒有 → 不指定，用服務目前的預設資料夾。

### Step 3 — 啟動服務並開始錄影

1. 共用模組 §1：`$MEET ensure [--outputs-dir <Step 2 的資料夾>] --open`。
2. 共用模組 §2：`$MEET --base-url <base_url> record --label "<會議名稱或日期>"`。
   - 預設只錄影（mkv）。使用者說「只要聲音」用 `--kind audio`；說「要邊錄邊看字幕」加 `--transcribe`（即時逐字稿用的是小模型，錄完仍可在 Step 5 用大模型重轉）。
3. 回覆使用者：Web UI 位址、錄影檔會存到哪裡、OBS 的設定步驟與 URL（`obs_url`）、結束錄影的方式（共用模組 §2 第 4 點）。

### Step 4 — 等錄影結束

依共用模組 §3，以背景執行 `$MEET --base-url <base_url> wait <錄影任務 id>`，等通知回來。

- 錄影任務的 `cancelled` 是正常結束（使用者按了停止監聽）。
- `record_path` 的檔案不存在或 `recording_seconds` 為 `null`／0 → 告知使用者沒有錄到內容（常見原因：OBS 沒有連上 `obs_url`），問要不要重錄。

### Step 5 — 選模型並轉成逐字稿

依共用模組 §4：用 `recording_seconds` 跑 `models --duration`，以 `AskUserQuestion` 讓使用者選模型，再 `transcribe`，並以背景 `wait` 等轉錄任務結束。

Step 1 直接跳來這裡時，`recording_seconds` 用 `curl -s <base_url>/api/jobs/<id>` 取得。

### Step 6 — 回報

依共用模組 §5 取得 `output_path`，簡短回覆：

- 錄影檔路徑（重連產生多段時列出全部）
- 逐字稿檔案路徑、使用的模型與語言、花費時間
- 若切換過 outputs-dir（`outputs_dir_persisted: true`），提醒使用者並附上原路徑
- 最後問一句要不要接著用 manuscript-to-summary 整理成會議摘要；使用者同意就把逐字稿路徑交給該 skill（它會從 Step 1 決定專案開始）。

## 範例觸發語

- 「開 OBS 錄今天的週會，只錄影就好，錄完我再選模型轉逐字稿」
- 「幫我錄一場，錄完用 large-v3 轉成逐字稿」
- 「把剛剛那場錄影轉成逐字稿」
- 「上次直播的逐字稿不準，用大模型重轉一次錄影」
