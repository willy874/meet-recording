# Meet · 逐字稿轉換工具

把音訊／影片轉成逐字稿，或讓 OBS 推串流進來做**即時轉錄**。前端用瀏覽器看段落即時跳出來，CLI 提供一鍵啟動與機器可讀模式。

- **後端**：FastAPI + [faster-whisper](https://github.com/SYSTRAN/faster-whisper)（CTranslate2，CPU/CUDA 都能跑）
- **前端**：Vite + React 19 + TypeScript
- **傳輸**：`multipart/form-data` 上傳（檔案）或 ffmpeg listener（直播）→ `text/event-stream` 逐段回傳

## 功能總覽

- 🗂 **檔案轉錄**：拖檔上傳，逐段 SSE 回傳；可暫停／繼續／中止；複製全文或下載 `.txt`
- 🔴 **OBS 即時直播轉錄**：meet 跑 ffmpeg listener、OBS 推 TCP/UDP 過來，每 N 秒一段地轉
- 🎬 **同步保留影片檔**：直播時可勾選同時把原串流 stream-copy 一份成 `mkv`/`mp4`/`ts`，**不重編、零 CPU 開銷**
- ⏺ **只錄影、錄完再轉**：OBS 任務可選「只錄影（不轉逐字稿）」，錄影時不載入模型；錄完在任務頁選模型（例如 `large-v3`）把錄影轉成逐字稿
- 📊 **收音監測**：直播時畫出進到 whisper 的音訊波形，串流有進來卻整段靜音會直接跳警告
- 🧠 **多語言**：`zh-TW`／`zh-CN`／`zh`／`en`／`ja`／`ko` 等，或 `auto` 自動偵測；繁／簡會自動帶 initial prompt 偏好正確字形
- 🖥 **CLI 一鍵啟動**：`./meet-cli --serve --open` 把 backend + frontend 拉起來、自動開瀏覽器
- 🔁 **CLI 與 Web 共享 jobs**：CLI 建立的任務在側欄看得到、可從 Web 控制；反之亦然
- 🤖 **機器可讀模式**：`--json` 把 SSE 事件以 NDJSON 印到 stdout，方便接 agent / pipeline

---

## 環境需求

| 工具 | 版本 | 用途 |
|------|------|------|
| **Python** | 3.10+ | 後端 + Whisper |
| **Node.js** | 18+ | 前端 build（開發時另有 dev server） |
| **ffmpeg** | 任意現代版本 | 解碼上傳檔案；直播模式做 listener 與錄影 muxing |

macOS（Homebrew）一行裝完：

```bash
brew install python@3.13 node ffmpeg
```

> 用 [Claude Code](https://claude.com/claude-code) 的話可直接執行 `/init`，會檢查依賴並裝好 `backend/.venv` 與 `frontend/node_modules`。

---

## 下載與初始化

```bash
# 1. 取下來
git clone <repo-url> meet
cd meet

# 2. 後端 venv + 依賴
cd backend
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cd ..

# 3. 前端依賴
cd frontend
npm install
cd ..

# 4.（可選）想全域用 meet-cli，把 repo 根加到 PATH
export PATH="$PWD:$PATH"          # 暫時；寫進 ~/.zshrc 永久
# 或做 symlink
# ln -sf "$PWD/meet-cli" /usr/local/bin/meet-cli
```

**首次跑 Whisper 會下載模型**（轉檔案預設 `large-v3` 約 2.9 GB，直播預設 `small` 約 480 MB），模型快取在 `~/.cache/huggingface/`。模型可以**逐一任務選擇**——Web UI 的「模型」下拉選單、CLI 的 `--model`；沒指定時，轉檔案用 `WHISPER_MODEL`、直播用 `WHISPER_LIVE_MODEL`。哪些已經下載好了，UI 會直接標示，也可以打 `GET /api/models` 查。詳見 [選擇模型](#選擇模型)。

---

## 啟動

### 方式一：CLI 一鍵（推薦）

```bash
./meet-cli --serve --outputs-dir ./outputs --open
```

CLI 會：
1. 起 backend（uvicorn reload，預設 `:7001`），把 `--outputs-dir` 寫進 `MEET_OUTPUTS_DIR`，所有逐字稿／錄影檔都會落到這個資料夾
2. 前端原始碼有變動時自動 `vite build` 成 production 版（`frontend/dist/`），由 backend 直接提供 Web UI——**同一個埠**，不另起前端伺服器
3. 印 banner、自動用系統預設瀏覽器開 Web UI（`--open`）
4. Ctrl-C 時把 backend 收掉

> **為什麼不用 Vite dev server？** dev server 載入的是 React 開發版，它會為幾乎每次元件重繪記一筆 `performance.measure()` 且永不釋放；長時間直播轉錄下瀏覽器分頁會累積到數 GB。日常使用一律走 production build；只有改前端時才用 `--dev`（或 `npm run dev`）。

Banner 長這樣（在支援 OSC-8 的終端機裡 URL 可 Cmd-Click）：

```
╭──────────────── Meet · ready ────────────────╮
│  Web UI  http://localhost:7001              │
│ Backend  http://127.0.0.1:7001              │
│ Outputs  /Users/you/code/meet/outputs       │
│          serve mode — Ctrl-C to stop        │
╰─────────────────────────────────────────────╯
```

### 方式二：npm 指令

```bash
npm start      # = ./meet-cli --serve --share：build（如需要）+ backend，Web UI 在 http://localhost:7001
npm run build  # 只重新 build 前端（backend 不用重啟，重新整理頁面即生效）
```

### 方式三：開發前端（Vite，熱重載）

只在**修改前端**時使用；React 開發版長時間轉錄會吃大量瀏覽器記憶體（dev 模式已每 10 秒自動清掉累積的 performance 紀錄做為保險）。

```bash
npm run dev                       # backend :7001 + Vite :7002（或 ./meet-cli --serve --dev）
```

或手動分開啟動：

```bash
# Terminal A — 後端
cd backend
./run.sh                          # http://localhost:7001
# 自訂環境變數例：
# WHISPER_MODEL=large-v3 WHISPER_DEVICE=cuda WHISPER_COMPUTE=float16 ./run.sh
# MEET_OUTPUTS_DIR=/path/to/outputs ./run.sh

# Terminal B — 前端
cd frontend
npm run dev                       # http://localhost:7002
```

Vite 已將 `/api` proxy 到 `http://localhost:7001`，前端不需處理 CORS。

---

## 使用流程

### A. 檔案轉錄

1. 開 `http://localhost:7001`（用 `--dev` 開發時是 `:7002`）
2. 左欄「+ 新轉錄」→ 上方分頁停在「**檔案上傳**」
3. 選音訊／影片檔（任何 ffmpeg 認得的格式都行：mp3 / m4a / wav / mp4 / mkv …）
4. 選語言（預設**繁體中文**）、視需要開關 VAD 過濾靜音
5. 「開始轉錄」→ 段落即時冒出，可隨時 ⏸ 暫停、▶ 繼續、⏹ 終止
6. 完成後「複製全文」或「下載 .txt」；檔案落在 `outputs/{job_id}.txt`

### B. OBS 即時直播轉錄

> 重點順序：**先在 meet 按「開始監聽」，再去 OBS 按「開始錄製」**。  
> meet 是 listener、OBS 是 connector，meet 沒先聽好，OBS 一接就 `Connection refused`。

#### B-1. meet 端

1. 「+ 新任務」→ 切到「**OBS 錄製**」分頁
2. 選模式：
   - 「**錄製＋即時逐字稿**」：邊收串流邊轉字幕
   - 「**只錄影（不轉逐字稿）**」：只把串流存成檔案，不載入模型、不需要設語言／模型／chunk；錄完再轉（見 [B-6](#b-6-只錄影錄完再轉逐字稿)）
3. 「監聽 URL」維持預設 `tcp://0.0.0.0:9999?listen=1`（後端會自動補 `?listen=1`，少打也沒關係）
4. 即時逐字稿模式：語言、chunk 秒數（預設 15）、視需要勾「**☑ 同步保留影片檔**」並選格式；只錄影模式：選錄製格式（預設影片 mkv）
5. 按「**開始監聽**」（只錄影模式為「**開始錄影**」）
6. 任務出現在左欄，看到 `🔴 直播模式 · 已就緒`（或 `🎬 只錄影模式 · 已就緒`）就是 ffmpeg 已 listen 在 9999

#### B-2. OBS 端（一次設定即可）

打開 OBS → 設定 → 輸出：

| 欄位 | 設定值 |
|------|--------|
| 輸出模式 | **進階** |
| 分頁 | **錄製** |
| 類型 | **自訂輸出 (FFmpeg)** |
| FFmpeg 輸出類型 | **輸出到 URL** |
| 檔案路徑或 URL | `tcp://127.0.0.1:9999`　← **`tcp://`，不要加 `?listen=1`** |
| 容器格式 | `mpegts` |
| 視訊編碼器 | `libx264`（或留預設） |
| 音訊編碼器 | `aac` |
| 音訊位元率 | `128` 以上 |
| 音訊軌道 | 勾你要的（通常是 1） |

> 如果只想轉語音、節省 CPU，可在「視訊位元率」改低（例 500），或乾脆只勾音訊軌、視訊不編。

按確定。

#### B-3. 開錄

OBS 主視窗右下「**開始錄製**」（不是「開始直播」，因為設定在「錄製」分頁）。回到瀏覽器：逐字稿一段一段冒出來。

結束時：
- 想保留逐字稿與錄影：**先在 OBS 按「停止錄製」**，meet 會再等一段寬限期（預設 60 秒）看 OBS 會不會回來，沒有的話才進入 `done`，影片會 mux 完整
- 直接喊停：在 meet 頁面按「**⏹ 停止監聽**」也行（但若有錄影、用 mp4 容器可能 moov atom 沒寫完整 → 用 mkv 較安全）

#### B-3b. 斷線與重連

OBS 中途斷掉（網路抖一下、你去改場景重開推流）不會結束任務：監聽埠會維持開著
`MEET_LIVE_RECONNECT_GRACE` 秒（預設 60），OBS 自動重連進來就接著轉，UI 會顯示「已重新連線 N 次」。
重連後的錄影／錄音沒辦法續寫同一個容器，所以會另存成 `recording.2.mkv`、`recording.3.mkv`……

轉錄跟不上串流時**不會再拖慢或掐斷 OBS**：來不及轉的音訊排在 meet 的記憶體裡（上限
`MEET_LIVE_MAX_BACKLOG` 秒，預設 600，超過丟最舊的），UI 會顯示落後幾秒。

#### B-3c. 收音監測與靜音警告

直播頁面會畫一條波形，量的就是**實際送進 whisper 的那份 PCM**——所以它顯示有聲音，
逐字稿就一定有東西可以轉；它是平的，逐字稿就一定是空的。藍色是有訊號，紅色是靜音，
歷史保留最近 24 秒，一眼就看得出聲音是從哪一刻斷掉的。

連續靜音超過 `MEET_LIVE_SILENCE_ALERT` 秒（預設 5）會跳出警告。注意這跟「OBS 斷線」
是兩回事：斷線會顯示「等待重新連線」，而這裡講的是**串流好好的、影格照送，但音訊全是 0**。
最常見的原因是 OBS 的音訊來源停止供應樣本——macOS 的螢幕／應用程式音訊擷取
（ScreenCaptureKit）在系統輸出裝置變更時就會這樣，例如串流途中接上藍牙耳機。
解法不必重開 OBS：對該音訊來源按右鍵 →「屬性」→「確定」，擷取就會重建。

CLI 的 `--json` 模式收得到 `audio_silent` 事件（靜音開始與結束各一筆），
波形本身則不會印出去，以免洗版。

#### B-4. 驗證連線（可選）

在 terminal：

```bash
lsof -nP -iTCP:9999
```

應該看到兩條 `ESTABLISHED`：

```
ffmpeg  ...  127.0.0.1:9999->127.0.0.1:NNNNN (ESTABLISHED)
obs     ...  127.0.0.1:NNNNN->127.0.0.1:9999 (ESTABLISHED)
```

#### B-5. 進階：其他協定

只要 ffmpeg 編譯時有對應 protocol，就能換：

| 協定 | meet 端監聽 URL | OBS 端輸出 URL | 備註 |
|------|------------|------------|------|
| TCP MPEG-TS（預設） | `tcp://0.0.0.0:9999?listen=1` | `tcp://127.0.0.1:9999` | 最相容，零依賴 |
| UDP MPEG-TS | `udp://0.0.0.0:9999?listen=1` | `udp://127.0.0.1:9999` | 封包丟失不重傳，僅同機建議 |
| SRT | `srt://0.0.0.0:9999?mode=listener` | `srt://127.0.0.1:9999`（OBS「直播」分頁） | 需要 ffmpeg 編入 libsrt（`ffmpeg -protocols \| grep '^srt$'` 確認） |

換協定方法：在 meet 表單改 URL，或啟動時帶 `MEET_LIVE_LISTEN_URL`／CLI `--listen-url`。

#### B-6. 只錄影，錄完再轉逐字稿

直播時為了跟上串流只能用小模型；只錄影則完全不跑 Whisper，錄完可以用最準的模型慢慢轉。

1. 錄影任務結束後（停止監聽，或 OBS 停止錄製後等寬限期結束），任務頁會出現「**把錄影轉成逐字稿**」面板
2. 選模型（選單會依實際錄影長度列出預估時間、是否已下載）與語言 → 按「**轉成逐字稿**」
3. 會建立一個新的檔案轉錄任務（側欄名稱為「逐字稿 · …」），逐字稿存在錄影同一個資料夾的 `transcript.md`
4. 中途重連而分成多段的錄影（`recording.mkv`、`recording.2.mkv`…）會先合併音訊再轉

即時逐字稿模式有同步保留錄影時，任務頁也有「用其他模型重新轉錄錄影…」：結果存成 `transcript.<模型>.md`，原本的逐字稿保留。

Claude Code 裡可用 `/recording` skill 一路跑完：開錄 → 等錄完 → 選模型 → 匯出逐字稿（可接著用 `/manuscript-to-summary` 做摘要）。

---

## 選擇模型

模型是**每個任務各自決定**的：Web UI「新轉錄」表單裡的「模型」下拉（檔案轉錄與 OBS 直播都有），CLI 用 `--model`。後端的 `WHISPER_MODEL`（轉檔案）與 `WHISPER_LIVE_MODEL`（直播）只決定預設值。

下拉選單會標示哪些模型還沒下載（含檔案大小）；選了沒下載的模型，任務開頭會先卡在下載，UI 會事先提醒。

以下數字實測於 Apple Silicon、CPU + `int8`、`beam_size=5`、開 VAD、中文語音。`rtf` 是「處理 1 秒音訊要花幾秒」，**超過 1.0 就代表比實時還慢**：

| 模型 | 大小 | rtf | 轉檔案 | 直播（`--live`） |
|------|------|-----|--------|------------------|
| `tiny` | 75 MB | ~0.08 | 最快，準度低 | ✅ chunk 4s 以上 |
| `base` | 145 MB | ~0.12 | 快 | ✅ chunk 5s 以上 |
| `small` | 480 MB | ~0.25 | 折衷 | ✅ **直播預設**，chunk 8s 以上 |
| `medium` | 1.5 GB | ~0.6 | 較準 | ✅ chunk 15s 以上 |
| `large-v2` | 2.9 GB | ~1.7 | 高準度 | ❌ 比實時慢 |
| `large-v3` | 2.9 GB | ~1.9 | **轉檔案預設**，最準 | ❌ 比實時慢 |

**簡單講：直播預設 `small`（想更準可換 `medium` + chunk 15s），事後轉檔案預設 `large-v3`。**

### 直播的 chunk 秒數怎麼選

每個 chunk 必須在下一個 chunk 到齊前轉完，所以關鍵比值是「處理時間 ÷ chunk 秒數」，得低於 1.0。chunk 太短會輸，因為每段都有固定成本（載入呼叫、VAD、prompt），攤在越少音訊上越不划算。`medium` 實測：

| chunk 秒數 | 處理時間 | 比值 | 結果 |
|------------|----------|------|------|
| 6（原預設） | ~5.9s | 0.98 | ⚠️ 會落後 |
| 10 | ~7.1s | 0.71 | 勉強 |
| **15** | ~9.1s | 0.61 | ✅ 穩 |
| 20 | ~11.4s | 0.57 | ✅ 穩，但延遲高 |

代價是延遲：一段字幕最晚會在說完後一個 chunk 才出現。`medium` 用 **15 秒**最平衡。

這招救不了 `rtf > 1.0` 的模型。運算量隨音訊長度等比成長，所以 `large-v3` 不管 chunk 設 6/10/15/20 秒，比值都落在 1.83–2.14——延遲只會越積越多，不會收斂。CLI 會印 warning，Web UI 會跳紅色提示並提供一鍵換成可即時的模型。

## 同步保留影片檔（直播模式）

勾「☑ 同步保留影片檔」後，後端用**單一 ffmpeg、雙 output** 完成：

```
ffmpeg -i tcp://0.0.0.0:9999?listen=1 \
  -map 0   -c copy   outputs/{job_id}.mkv     ← stream-copy，0% 重編
  -map 0:a -ac 1 -ar 16000 -f s16le pipe:1    ← 給 whisper
```

| 格式 | 適用 | 註記 |
|---|---|---|
| **mkv**（推薦） | 大多數情況 | 串流被中斷／你按停止監聽，檔案仍可播；最寬容 |
| mp4 | iPhone / QuickTime 相容性最好 | 若 ffmpeg 沒乾淨結束，moov atom 可能沒寫完整、需 `ffmpeg -i broken.mp4 -c copy fixed.mp4` 救 |
| ts | 適合進一步處理／串流分段 | 不適合直接給人看 |

完成（或中止）後 Web UI 會出現「下載錄影」按鈕；也可直接抓 `outputs/{job_id}.{mkv|mp4|ts}`。
中途斷線重連過的話，每次連線各自一個檔（`recording.mkv`、`recording.2.mkv`…）。

---

## CLI 參數速查

完整給 AI／script 用的版本見 [`CLI.md`](./CLI.md)（en-US）。常用：

```bash
# 一鍵：起 backend + frontend，瀏覽器自動打開，逐字稿落到 ./outputs
./meet-cli --serve --outputs-dir ./outputs --open

# 跑單個檔案，TUI 面板顯示進度
./meet-cli ./meeting.mp3 -l zh-TW

# 給 agent / pipeline 用，stdout 就是 NDJSON
./meet-cli ./meeting.mp3 --json -o transcript.txt

# 直接從 CLI 開直播任務（也會顯示 TUI；OBS 那邊照同樣方式推）
./meet-cli --live --label "週會"
./meet-cli --live --listen-url 'srt://0.0.0.0:9999?mode=listener'

# 只錄影不轉逐字稿（預設 mkv），錄完到 Web UI 任務頁轉逐字稿
./meet-cli --live --no-transcribe --label "週會"
```

| 參數 | 用途 |
|---|---|
| `file` | 要轉的檔案；用 `--live` / `--serve` 時可省略 |
| `-l, --language CODE` | `zh-TW`／`zh-CN`／`zh`／`en`／`ja`／`ko` …／`auto`（預設 `zh-TW`） |
| `--no-vad` | 關 VAD 靜音過濾 |
| `--beam-size N` | beam search 大小（預設 5） |
| `-m, --model NAME` | 這個任務用哪個模型：`tiny`／`base`／`small`／`medium`／`large-v2`／`large-v3`（預設沿用後端的 `WHISPER_MODEL`）。詳見 [選擇模型](#選擇模型) |
| `-o, --output PATH` | 把終版逐字稿寫到指定文字檔 |
| `--live` | 直播模式 |
| `--listen-url URL` | 直播 listener URL（預設 `tcp://0.0.0.0:9999?listen=1`） |
| `--chunk-seconds N` | 直播 chunk 秒數（預設 15） |
| `--label TEXT` | 直播任務在側欄顯示的標籤 |
| `--record FORMAT` | 直播時同步保留原始檔：音訊 `m4a`／`mp3`／`wav`，影片 `mkv`／`mp4`／`ts` |
| `--no-transcribe` | 直播只錄影、不轉逐字稿（未給 `--record` 時用 `mkv`） |
| `--serve` | servers-only；不建任何 job，由 Web UI 控制 |
| `--outputs-dir DIR` | 後端逐字稿／錄影輸出目錄（注入 `MEET_OUTPUTS_DIR`） |
| `--web` | 同時提供 Web UI（backend 直接提供 production build，原始碼有變會自動重 build） |
| `--dev` / `--web-port N` | 改用 Vite dev server（熱重載、React 開發版，只供開發前端；imply `--web`），預設 port `7002` |
| `--open` | 啟動完用系統預設瀏覽器開 Web UI（imply `--web`） |
| `--json` | NDJSON 輸出（取代 TUI） |
| `--host` / `--port` | 接到非預設 backend；可搭 `--no-autostart` |

---

## 環境變數

| 變數 | 預設 | 說明 |
|------|------|------|
| `WHISPER_MODEL` | `large-v3` | 轉檔案的**預設**模型；每個任務都可用 UI 的「模型」下拉或 CLI `--model` 個別覆寫 |
| `WHISPER_LIVE_MODEL` | `small` | 直播的**預設**模型（必須比實時快，`large-*` 不行） |
| `WHISPER_DEVICE` | `cpu` | 有 NVIDIA GPU 可改 `cuda` |
| `WHISPER_COMPUTE` | `int8` | CPU 用 `int8` 最快；CUDA 建議 `float16` |
| `PORT` | `7001` | 後端 port |
| `MEET_HOST` | `127.0.0.1` | CLI 預設要連的 backend host |
| `MEET_PORT` | `7001` | CLI 預設要連的 backend port |
| `MEET_OUTPUTS_DIR` | `<repo>/outputs` | 後端寫逐字稿／錄影的目錄 |
| `MEET_LIVE_LISTEN_URL` | `tcp://0.0.0.0:9999?listen=1` | 直播 listener 預設 URL |
| `MEET_LIVE_RECONNECT_GRACE` | `60` | 直播斷線後保留監聽埠等待重連的秒數；設 `0` 表示斷了就結束 |
| `MEET_LIVE_MAX_BACKLOG` | `600` | 轉錄落後時最多在記憶體暫存幾秒音訊，超過就丟掉最舊的 |
| `MEET_LIVE_SILENCE_ALERT` | `5` | 連續靜音幾秒後跳出「收不到聲音」警告 |
| `MEET_LIVE_SILENCE_PEAK` | `0.003` | 判定為靜音的振幅門檻（約 -50 dBFS）；環境底噪會誤觸發時調高 |
| `MEET_WEB_PORT` | `7002` | CLI `--dev`（Vite dev server）預設 port |
| `MEET_FRONTEND_DIST` | `<repo>/frontend/dist` | backend 提供 Web UI 的 build 目錄 |

---

## API 參考

後端是 job-based。所有狀態、事件都繞著 `Job` 走。

### `GET /api/health`

```json
{
  "ok": true,
  "model": "large-v3", "live_model": "small", "device": "cpu", "compute": "int8",
  "models": ["tiny", "base", "small", "medium", "large-v2", "large-v3"],
  "outputs_dir": "/Users/you/code/meet/outputs",
  "default_live_listen_url": "tcp://0.0.0.0:9999?listen=1"
}
```

`model` 是**預設**模型；`models` 是可選清單。

### `GET /api/models` — 模型清單

```json
{
  "default": "large-v3", "live_default": "small", "device": "cpu", "compute": "int8",
  "models": [
    {
      "id": "medium", "params": "769M", "size": "1.5 GB",
      "note": "預設，直播用這個",
      "rtf": 0.6, "live_chunk": 15, "live_viable": true, "cached": true
    }
  ]
}
```

| 欄位 | 說明 |
|------|------|
| `rtf` | 處理 1 秒音訊要花幾秒（CPU int8 實測／推估） |
| `live_chunk` | 直播建議的最小 chunk 秒數 |
| `live_viable` | `false` = 比實時慢，直播無解，只適合轉檔案 |
| `cached` | 權重是否已下載完成（`false` 代表首次使用要先等下載） |
| `disk_bytes` | 目前佔用的本機空間（含取消下載留下的殘檔） |
| `downloading` / `download_progress` | 是否正在下載、進度 0–1 |
| `downloaded_bytes` / `download_total_bytes` | 下載中的即時位元組數（來自 worker 的 tqdm 回報） |
| `download_error` | 上次下載失敗的原因，成功或未下載時為 `null` |
| `in_use` | 是否有 queued/running/paused 的任務綁在這個模型上（此時不能卸載） |

### 模型下載 / 卸載

| 端點 | 說明 |
|------|------|
| `POST /api/models/{model}/download` | 背景下載權重；已下載直接回 `{"status": "done"}`，重複呼叫回 409 |
| `POST /api/models/{model}/download/cancel` | 中止下載；已下載的部分留著，下次下載會續傳 |
| `DELETE /api/models/{model}` | 刪除本機權重，回 `{"freed_bytes": N}`；下載中或有任務在用回 409 |

下載跑在 `download_worker.py` 子程序（可被 signal 中止），進度由 huggingface_hub 的 tqdm hook
以 NDJSON 回報給後端。Web UI 在「模型」下拉選單旁的 **模型管理** 按鈕裡操作。

### `POST /api/jobs` — 建立檔案轉錄任務

`multipart/form-data`：

| 欄位 | 型別 | 預設 | 說明 |
|------|------|------|------|
| `file` | File | — | 必填 |
| `language` | string | （空）= `zh-TW` | `zh-TW`／`zh-CN`／`zh`／`en`／…／`auto`／空 |
| `vad` | bool | `true` | VAD 靜音過濾 |
| `beam_size` | int | `5` | beam search |
| `model` | string | 後端 `WHISPER_MODEL` | 這個任務用的模型；不在 `/api/models` 清單內回 400 |

回 `{"id": "<job_id>", "model": "medium"}`。

### `POST /api/live` — 建立直播任務

`multipart/form-data`：

| 欄位 | 型別 | 預設 | 說明 |
|------|------|------|------|
| `listen_url` | string | `tcp://0.0.0.0:9999?listen=1` | tcp/udp 缺 `?listen=1` 會自動補 |
| `language` | string | （同上） | |
| `vad` | bool | `true` | |
| `beam_size` | int | `5` | |
| `chunk_seconds` | float | `15.0` | 滾動 chunk 秒數 |
| `model` | string | 後端 `WHISPER_LIVE_MODEL` | 這個任務用的模型；不在清單內回 400 |
| `label` | string | — | 顯示標籤 |
| `record` | bool | `false` | 是否同步保留影片檔 |
| `record_kind` | string | `audio` | `audio`（只留音軌）/ `video`（影片含音訊） |
| `record_format` | string | `m4a` / `mkv` | 音訊：`m4a` / `mp3` / `wav`；影片：`mkv` / `mp4` / `ts` / `flv` / `mov` |
| `transcribe` | bool | `true` | `false` = 只錄影：不載入模型、不產生逐字稿，`record` 必須為 `true`（否則 400）；`model`／`language`／`chunk_seconds` 會被忽略 |

回 `{"id": "...", "listen_url": "...", "chunk_seconds": ..., "record_path": "...", "transcribe": true, "model": "medium", "recommended_chunk_seconds": 15}`（只錄影時 `model`、`recommended_chunk_seconds` 為 `null`）。

`recommended_chunk_seconds` 是該模型建議的最小 chunk；送出的 `chunk_seconds` 比它小就代表可能追不上串流。

### `GET /api/jobs`、`GET /api/jobs/{id}`

列表 / 詳細。詳細含 `estimate`／`info`／`segments`／`live`／`listen_url`／`record_path`／`transcribe`／`source_job_id`；已結束且有錄影的直播任務另含 `recording_seconds`（ffprobe 量的實際錄影長度，含重連的分段）。

### `POST /api/jobs/{id}/transcribe` — 把錄影轉成逐字稿

把一個**已結束**直播任務的錄影建立成新的檔案轉錄任務。`multipart/form-data`：`model`（預設 `WHISPER_MODEL`）、`language`（預設沿用原任務）、`vad`、`beam_size`。

- 逐字稿存在錄影同一個資料夾：`transcript.md`，已存在時改用 `transcript.<model>.md`（再撞名加 `-2`…）
- 重連產生的多段錄影會先用 ffmpeg 合併音訊（事件 `preparing`），合併失敗時只轉第一段並發 `warning`
- 原錄影檔不會被刪除；新任務的 `source_job_id` 指回原任務
- 沒有錄影回 400、任務還在進行回 409、錄影檔不見回 404

回 `{"id": "...", "model": "large-v3", "output_path": "...", "sources": ["…/recording.mkv", "…/recording.2.mkv"]}`。

### `GET /api/jobs/{id}/events` — SSE 串流

每筆 `data:` 行是一筆 JSON：

```jsonc
// 檔案模式才有：上傳後 ffprobe 取出時長 × 模型 RTF 的粗估
{ "type": "estimate", "duration_seconds": 754.3, "eta_seconds": 452.6,
  "model": "medium", "device": "cpu", "compute": "int8" }

// 直播模式才有：模型載入完、ffmpeg 已 listen
{ "type": "listening", "url": "tcp://0.0.0.0:9999?listen=1",
  "chunk_seconds": 15.0, "sample_rate": 16000, "record_path": null }

// 模型分析音訊 header 之後
{ "type": "info", "language": "zh", "language_probability": 0.99, "duration": 754.3 }

// 一段一筆
{ "type": "segment", "start": 0.0, "end": 3.2, "text": "…" }

// 直播模式才有：轉錄落後／追上（lagging=false 代表追上了）
{ "type": "backlog", "seconds": 42.0, "lagging": true }

// 直播模式才有：OBS 斷線（開始等重連）／重新連上（record_path 是這次連線的錄影檔）
{ "type": "disconnected", "attempt": 0, "grace_seconds": 60.0, "rc": 0 }
{ "type": "reconnected", "attempt": 1, "record_path": "outputs/…/recording.2.mkv" }

// 直播模式才有：某一段轉錄失敗，任務繼續（不是終止）
{ "type": "warning", "message": "transcribe error: …" }

// 任務狀態變化
{ "type": "state", "status": "running|paused|done|error|cancelled", "error": null }

// 終止
{ "type": "done" }
{ "type": "error", "message": "..." }
```

訂閱前已產生的事件會 **完整 replay**，可中途連入不漏資訊。任務已結束時，replay 完就關閉連線。

### 控制

| 端點 | 動作 |
|------|------|
| `POST /api/jobs/{id}/pause` | SIGSTOP worker process group（直播任務回 409：凍結 ffmpeg 會讓 OBS 斷線） |
| `POST /api/jobs/{id}/resume` | SIGCONT |
| `POST /api/jobs/{id}/cancel` | SIGINT、status → `cancelled`（直播的 ffmpeg 會先寫完錄影檔尾） |
| `GET /api/jobs/{id}/output` | 下載 `.txt` |
| `GET /api/jobs/{id}/recording` | 下載直播時的影片檔（須有勾 `record`） |

---

## 故障排除

| 症狀 | 原因 / 解法 |
|------|------|
| `Couldn't open 'http://127.0.0.1:9999', Connection refused` | OBS URL 開頭錯了，要 `tcp://` 不是 `http://` |
| `Couldn't open 'tcp://127.0.0.1:9999', Connection refused` | meet 還沒按「開始監聽」，listener 不在；先建任務再開 OBS |
| meet 任務直接 `error: ffmpeg exited rc=195` | meet 的監聽 URL 少了 `?listen=1`（後端已自動補；若還出現代表 URL 用了不能 listen 的協定，例如 SRT 沒 libsrt） |
| 串流跑一跑 OBS 自己斷線／一直掉幀 | 舊版 meet 在轉錄時會停止讀取 ffmpeg 的 PCM pipe，反壓一路頂回 OBS（實測送端被壓到 0.8×）。已修正為獨立的讀取執行緒；若仍發生，先確認不是 OBS 端的網路或編碼器過載 |
| 直播段落都是空的或亂碼 | 麥克風沒進 OBS／視訊軌道沒勾／音訊位元率太低；用 OBS 內建「監聽」確認來源有聲音 |
| 段落邊界切到字 | `chunk_seconds` 過小（`medium` 建議 15 以上）；太短反而碎 |
| `outputs/` 沒看到檔案 | CLI 沒帶 `--outputs-dir` 或後端是別人起的；`/api/health` 看 `outputs_dir` 真實位置 |
| 想知道 OBS 有沒有「同時錄到本地」 | `pgrep -lf obs-ffmpeg-mux`；自訂 FFmpeg 「輸出到 URL」模式下不會跑 mux 程序、不會有本地檔 |
| Whisper 模型下載慢／斷 | 改小模型試（`WHISPER_MODEL=small`），或先手動 `huggingface-cli` 下載 |
| 前端打開 `localhost:7002` 沒回應 | `:7002` 只有 `--dev` / `npm run dev` 才會起；日常 Web UI 在 `:7001`。若是 dev 模式：vite 預設 bind `localhost`（IPv6），用 `127.0.0.1` 連可能不通，改用 `localhost` |
| 長時間轉錄瀏覽器記憶體飆到數 GB | 用的是 Vite dev server（React 開發版）。改用 `npm start` / `meet-cli --serve`（production build）；舊版前端另有每秒整頁重繪的問題，已一併修正 |
| 打開 Web UI 看到「前端尚未 build」 | `npm run build`（需先在 `frontend/` 跑過 `npm install`），再重新整理 |

---

## 專案結構

```
meet/
├── meet-cli              symlink → backend/meet-cli（從 repo 根直接跑用）
├── backend/
│   ├── main.py           FastAPI app（/api/health、/api/jobs、/api/live、SSE）
│   ├── worker.py         檔案轉錄子程序（NDJSON on stdout）
│   ├── live_worker.py    直播子程序：spawn ffmpeg listener、滾動 chunk → whisper、可同步寫影片檔
│   ├── download_worker.py 模型下載子程序（snapshot_download + tqdm 進度 → NDJSON）
│   ├── cli.py            CLI 進入點（rich TUI、JSON、--serve、--live、--open）
│   ├── meet-cli          bash wrapper，自動找 .venv 與 cli.py
│   ├── requirements.txt
│   └── run.sh            uvicorn reload 模式啟動，預設 PORT=7001
├── frontend/
│   ├── src/
│   │   ├── App.tsx       側欄、檔案上傳、OBS 直播、SSE 解析、控制按鈕
│   │   ├── App.css
│   │   └── main.tsx
│   ├── vite.config.ts    /api proxy 至 :7001
│   └── package.json
├── inputs/               （建議放要轉的檔；內容 .gitignore 不會 commit）
├── outputs/              逐字稿 .txt + 直播影片檔 .mkv/.mp4 …（同上）
├── .claude/
│   ├── skills/           Claude Code skills（recording、manuscript-to-summary、init、update…）
│   └── shared/meet-service/  skill 共用的 Meet 操作（scripts/meet.py：啟動服務、錄影、等待、轉錄）
├── README.md             ← 你正在看
└── CLI.md                CLI 完整參考（給 AI agent 讀，en-US）
```

---

## 備註

- 模型在第一次呼叫轉錄時才會載入並常駐；首次請求較慢屬正常。第二次起就快。
- 後端 `CORSMiddleware` 預設 `*`，部署到公開環境請收斂來源。
- 上傳檔暫存在系統 `tempfile`，請求結束自動刪。直播任務不產生上傳暫存。
- 暫停／取消用 process group signals（killpg），所以連 ffmpeg 子程序也會跟著被收。
- 後端被關掉（Ctrl-C、`--reload`、當掉）時，worker 會偵測到父程序消失並自行結束；直播的 ffmpeg 會先寫完錄影檔尾，監聽埠也會釋放。
- 任務清單保存在 `~/.meet/jobs/{id}.json`（跟著 `MEET_CONFIG_DIR`），後端重啟後仍看得到；重啟當下還在跑的任務會標成 `error`（已中斷），已轉出的段落都在。從側欄移除任務只刪這筆紀錄，逐字稿與錄影檔不動。
- worker 的 stderr 寫到 `~/.meet/logs/{id}.log`（空的會自動刪）；worker 異常結束時，錯誤訊息會附上 log 最後幾行。
- 直播任務的 `ffmpeg_log` 事件只保留前 200 筆在歷史紀錄裡，之後仍即時推送但不再重播，避免串流異常時記憶體無限成長。
- `backend/run.sh` 預設只綁 `127.0.0.1`（API 沒有驗證且能開資料夾）；要讓區網連入請設 `HOST=0.0.0.0`。
