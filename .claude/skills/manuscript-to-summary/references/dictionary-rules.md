# 字典規則

## 結構

```json
{
  "meta": { "purpose": "..." },
  "<project.json dictionary_categories 的每個分類>": { "<誤聽>": "<正確用語>" },
  "modules_touched": ["<已出現過的模組／頁面名>"],
  "tech_stack_hints": { "<陷阱主題>": "<一句話描述>" }
}
```

- 對應類分類由各專案 `project.json` 的 `dictionary_categories` 決定；`modules_touched`（清單）與 `tech_stack_hints`（對應）每個專案都有。
- 要新增分類時先改 `project.json`，`kw.py merge` 會拒絕未定義的分類。

## 由 `kw.py merge` 保證的規則（不用手動檢查）

- **只增不覆蓋**：已存在的 key 一律跳過；值不同時列在 `conflicts` 回報。
- **key 跨分類唯一**：同一個 key 只能存在於一個分類。
- **禁止恆等項**：key 與 value 相同的條目不寫入；既有恆等項會被清除並列在 `removed_identity`。
- **防丟失**：key 數無故減少時中止寫入；每次寫入前備份為 `keyword-index.json.bak`。

## 需要 LLM 判斷的規則（產出 patch 前自查）

1. **真的是「誤聽 → 正確」嗎？** 口語贅字（「對對對」、「然後」）不要進字典。
2. **value 是專案內公認用語嗎？** 無法確認就**不要進字典**，改在摘要中標「(推測)」。若仍想記錄，value 必須帶「（推測）」或「（待確認）」字樣，`kw.py pending` 才撈得到。
3. **分類要選最專屬的**：人名只進 `people`，站台代號只進站台分類，技術陷阱進 `tech_stack_hints`。
4. **`tech_stack_hints` 每條一句話**：「主題：行為／陷阱」。長故事屬於摘要，不屬於字典。
5. **不要記錄日期專屬資訊**：字典是跨會議共享的，單次 Q&A 細節留在摘要。

## 處理 `conflicts`

merge 不會覆蓋既有值。若判斷舊值確實有錯，在回報中列給使用者，經同意後用 `kw.py confirm <id> <key> <新值>` 修正。
