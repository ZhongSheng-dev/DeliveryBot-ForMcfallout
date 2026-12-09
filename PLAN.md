# DeliveryBot 完整開發規劃文件

## 1. 專案目標與已確認需求總覽

- **專案路徑**：`<DeliveryBot 專案目錄>`（實作規劃書）
- **目標伺服器**：McFallout（Minecraft `1.21.11`）
- **定位**：完全獨立運作的跨分流儲物搬運機器人
- **操作介面**：獨立輕量 WebUI（預設 `127.0.0.1:3738`，無需額外前端建置工具）
- **帳號選擇**：獨立從共用快取挑選帳號，顯示真實遊戲 ID（而非僅顯示 `default` 或指紋）
- **傳送規則**：
  - 支援 `/homes <名稱>` 與 `/warp <名稱>`
  - 使用者會在取貨點與放置點預先設定 home，執行時預設呼叫 `/homes start`（起始點）與 `/homes end`（放置點）
  - 執行 `/homes` 之前**必須**依設定切換目標分流 `/ts <分流>`，並嚴格驗證目前分流吻合才進行傳送與開箱
  - 到達 home 後確保該點可安全移動（呼叫 `astarfly`）或若已在互動半徑內直接開啟箱子
- **搬運內容預設與自訂**：
  - 預設：只搬運「裝滿物資的界伏盒」（可細分設定為「非空有貨即搬」或「27 格全滿」，跳過空盒）
  - 若使用者額外輸入目標 `item id`（一或多個），則切換為搬運指定物品（若明確填寫 `shulker_box` 等即可搬指定盒子）
- **數量單位規定**：
  - `1 大箱 = 54 盒`（例如指定搬運 `30 大箱`，換算目標數量為 `54 * 30 = 1620` 盒）
  - 同時支援直接輸入「盒數 / 個數」與「組數（×64）」
- **終界箱 +27 格擴充**：
  - 伺服器支援手持 `ender_chest` 蹲下左鍵快速開啟 27 格終界箱視窗；飛行時優先按住 Shift 下降後左鍵，避免先解除飛行
  - 單趟可結合主背包約 34~35 格與終界箱 27 格，達到約 61~62 盒/趟（1 大箱 54 盒可單趟完成，30 大箱 1620 盒約 27 趟完成）
- **拓撲與漏斗擴充支援**：
  - 支援 `1 對 1`、`多對 1`、`1 對多`、`多對多`
  - 支援模式：搬到完、目標滿箱、搬指定數量、持續守候、維持目標箱水位
  - 支援自訂暫存（Preset）：設定後可選擇直接執行或命名暫存，支援搜尋、套用（可切換搬到完／目標滿箱）與刪除
  - 來源箱或目標箱經常連接漏斗擴充，需具備暫空重檢、暫滿待機/輪換與即時視窗槽位容錯

---

## 2. 獨立架構模組規劃

DeliveryBot 採完全獨立的專案結構與套件依賴，不依賴任何外部專案：

| 功能領域 | 模組位置 | 核心責任 |
| --- | --- | --- |
| 獨立帳號管理與登入 | `lib/auth/accountManager.js` | `.runtime/accounts/` 獨立 Microsoft Device Code 登入、可選外部快取讀取與 PID 鎖定 |
| 帳號驗證 HTTP 診斷 | `lib/auth/authDiagnostics.js` | IPv4 路由、微軟 auth 端點監控、網路錯誤碼分類與階段記錄 |
| 分流解析與傳送狀態機 | `lib/connection/shardTravel.js` | `shardFromTabHeader`, `ensureShard`（`/ts`）, `travelToEndpoint`（`/homes`, `/warp`）, `profileReady` 等待與斷線診斷 |
| 3D 飛行尋路 | `lib/connection/flightNavigator.js` | 1.21.11 協議相容飛行尋路與防拉回重試 |
| 安全開箱與批次轉運 | `lib/inventory/containerTransfer.js` | Burst-Then-Verify 批次 Shift-Click、淨差額驗證與安全關箱 |
| 界伏盒判斷與篩選 | `lib/inventory/shulkerInspector.js`, `lib/inventory/itemFilter.js` | 1.21.11 Data Component 與 NBT 界伏盒解析、終界箱保護 |
| 終界箱擴充 | `lib/inventory/enderChestManager.js`, `lib/inventory/enderChestProbe.js` | 手持終界箱蹲下仰望開啟 27 格擴充容量 |
| 套件與 Patch 基準 | `package.json` 與 `patches/` | Node `>=22`, `mineflayer@4.39.0`, `minecraft-data@3.117.0`, `minecraft-protocol@1.68.0`, `prismarine-item@1.18.0`, `vec3@0.2.0` |

> **核心工程原則**：
> 1. 帳號快取獨立存放於 `.runtime/accounts/`，首次登入透過 Microsoft Link (`https://www.microsoft.com/link`) 完成授權。
> 2. 啟動搬運任務前透過 `.runtime/locks/` PID 鎖檢查同帳號是否正被另一個 DeliveryBot 執行個體占用。

---

## 3. 跨分流傳送與分流強制驗證規格

### 3.1 端點資料模型

每個起始點（`source`）或目標點（`target`）端點包含：

```json
{
  "id": "src-1",
  "label": "起始倉庫",
  "shard": "1",
  "travelType": "homes",
  "travelTarget": "start",
  "dimension": "overworld",
  "chests": [
    { "x": -120, "y": 64, "z": 350, "label": "收盒大箱1" }
  ]
}
```

- `travelType`：`"homes"` | `"warp"`（亦保留 `"none"` 僅用於同座標除錯）。
- `travelTarget`：`homes` 預設起始為 `"start"`、放置為 `"end"`，可自由修改；若為 `warp` 則填寫公傳名稱。

### 3.2 `/homes` + `/ts` 嚴格執行流程

1. **前置安全檢查**：確認 `bot.currentWindow === null`；若有殘留視窗先呼叫 `closeWindow` 並等待關閉完成後再移動。
2. **讀取目前分流**：透過 tablist header 解析目前分流編號（複用 `shardFromTabHeader` 邏輯）。
3. **強制切換分流**：若當前分流 !== 端點設定的 `shard`（或尚未確認）：
   - 執行 `bot.chat('/ts ' + endpoint.shard)`
   - 等待 `shardObservation.confirmed === true`、`observedShard === endpoint.shard` 且伺服器 `profileReady` 就緒（參考 `probeConnection.js` 中的 `/ts` 重試與退避機制）。
4. **執行 `/homes` 傳送**：
   - 分流確認吻合後，記錄當前位置修訂版號（`positionRevision`），發送 `/homes <travelTarget>`（例如 `/homes start` 或 `/homes end`）。
   - 若當前已處於正確 `shard` 且距離該端點任一目標箱 `<= 12` 格且位置已確認，可設定「同點免重複傳送」選項以節省傳送冷卻；跨分流或距離較遠時必須完整執行傳送。
5. **傳送後強制雙重驗證**：
   - 等待玩家座標更新並連續穩定（避免還在傳送黑畫面或舊分流座標）。
   - **再次檢查** tablist 分流是否仍等於 `endpoint.shard` 且 `bot.game.dimension` 與 `endpoint.dimension` 一致（防止 `/homes` 觸發跨分流失敗或被反彈回原分流）。
   - 驗證失敗時禁止開啟任何箱子，直接記錄錯誤代碼並重試上限次數後安全暫停。

### 3.3 `/warp` 執行流程

- 使用 `probeConnection.js` 的 `ensureLocation` 流程：先 `ensureShard` 確保分流，再發送 `/warp <name>`，同樣等待座標穩定與分流復核，並處理分流反彈（`shardBounceRecoveries`）。

### 3.4 到達後移動與開箱

- 若目標箱距離機器人眼睛 `<= 4.5` 格（可調互動半徑）且不卡視野，直接原地開箱。
- 若超出互動半徑（例如 home 設在箱子區旁邊幾格），呼叫 `pathfinder.astarfly` 飛往箱子附近安全可站立位置後再開箱。
- 針對雙層大箱（Double Chest），若主座標格被遮擋或滿格互動異常，支援自動嘗試該大箱的相鄰另一半方塊。

---

## 4. 終界箱（+27 格）擴充機制規格

### 4.1 開啟與安全保護

- **伺服器特性**：McFallout 支援「手持終界箱（`ender_chest`）蹲下左鍵快速開啟」，不需在地上放置即可開啟 27 格個人終界箱視窗。
- **保留保護**：
  - 在搬運循環開始前掃描玩家主背包與快捷欄（slots `9..44`），定位一顆 `ender_chest`（建議固定或優先保留在快捷欄特定格位如 slot 36~44）。
  - 所有卸貨、裝箱、清理流程**嚴格跳過該保留的終界箱物品**，絕不將手持用的終界箱放入目標箱或終界箱自己內部。
- **快速開啟動作協議（Phase 1 需先實測探測確認）**：
  1. 確認無其他開啟中的容器視窗。
  2. 裝備 `ender_chest` 至主手（`equip` / `setQuickBarSlot`）。
  3. 啟用蹲下 `bot.setControlState('sneak', true)`。
  4. 觸發空氣左鍵封包（Mineflayer 層級需透過實測確認伺服器判定的正確封包：`swingArm` / `arm_animation` 或 `block_dig` left-click action），並同時監聽 `windowOpen`（預期 `minecraft:generic_9x3`，`inventoryStart === 27`）。
  5. 取得視窗後解除蹲下（`bot.setControlState('sneak', false)`）。
- **失敗處理策略**：可於設定選擇：
  - `fallback_inventory_only`（預設）：若背包無 `ender_chest` 或連續開箱失敗，記錄警告後自動降級只用主背包 34~35 格繼續搬運。
  - `strict_required`：終界箱不可用時立即安全停機並透過 WebUI 告警。

### 4.2 啟用終界箱時的單趟吞吐流程

1. **取貨階段（起始點 `/homes start` 或 `/warp`）**：
   - 依剩餘目標數量 `remainingTarget` 計算本趟最大可拿上限 `tripBudget = Math.min(freeMainSlots + freeEnderSlots, remainingTarget)`。
   - **步驟 A**：開啟來源箱，先裝填主背包可用格（保留工具與 `ender_chest` 格），最多拿取 `Math.min(tripBudget, freeMainSlots)`，關箱。
   - **步驟 B**：若 `ender_chest` 還有剩餘配額且主背包拿到了物資，蹲下左鍵開啟終界箱，將主背包剛裝入的符合條件物資轉進終界箱最多 27 格（同時記住終界箱內已預載數量），關終界箱。
   - **步驟 C**：若 `remainingTarget` 扣除終界箱暫存量與背包餘量後仍有餘額且來源箱未確認耗盡，再開一次來源箱把騰空的主背包補滿（不超過剩餘目標數量），關箱。
2. **傳送跨線**：確認已關箱後切換分流 `/ts` 與傳送 `/homes end`（或 `/warp`）。
3. **卸貨階段（放置點 `/homes end` 或 `/warp`）**：
   - **步驟 A**：開啟目標箱，將主背包符合本次搬運項目的物資全部投入（遇滿箱依漏斗規則待機或換箱），關箱。
   - **步驟 B**：若終界箱內尚有這次搬運帶來的物資，蹲下左鍵開啟終界箱，將終界箱內物資拉回主背包空位（分批若必要），關終界箱。
   - **步驟 C**：再開目標箱將第二批物資卸空，關箱完成此趟並結算成功數量。

---

## 5. 物品過濾、界伏盒判定與單位換算規格

### 5.1 預設物品模式 vs 自訂 `item id`

- **預設模式：`filled_shulker_box`**（未填入目標 `item id` 時自動啟用）
  - 目標類型涵蓋 `shulker_box` 與全 16 色 `*_shulker_box`。
  - 盒內物品讀取邏輯（同時相容 1.21.11 Data Components 與舊版 NBT）：
    1. 檢查 `item.components` 中 `type === 'container'`（Mineflayer 1.21+ Data Component 格式）取得內部槽位物品陣列。
    2. 若無則回退檢查 `item.nbt?.value?.BlockEntityTag?.value?.Items?.value?.value`。
    3. 同時記錄若兩者皆無法解析時的異常告警，絕不把未知資料的盒子誤判成空盒或滿盒。
  - 提供兩種判定水準（預設 `non_empty` 或由 UI 下拉選擇）：
    - `non_empty`（建議預設）：盒內至少有 1 格含有任何物品即視為有貨界伏盒並搬運；完全無內部物品的空盒跳過不搬。
    - `strict_full_27`（嚴格滿盒）：盒內 27 格皆非空且每格 `count >= stackSize`（例如每格都達 64 個，或不可堆疊物達 1 個）。
- **自訂模式：`custom_items`**
  - 使用者一旦填寫一個或多個 `item id`（例如 `stone,deepslate` 或 `white_shulker_box`），即改為精準匹配該 `item id` 列表（忽略預設「必須有貨界伏盒」限制，讓使用者想搬空盒或散裝方塊都能直接搬）。

### 5.2 數量與箱數換算

- 統一於設定儲存換算後的 `targetItemCount` 同時保留原始輸入欄位 `{ unit, rawAmount }` 供顯示與修改：
  - `double_chests`（大箱）：`1 大箱 = 54 盒/格`，`targetItemCount = rawAmount * 54`（例：`30 大箱` = `1620 盒`）
  - `items`（盒 / 個）：`targetItemCount = rawAmount`
  - `stacks`（組）：`targetItemCount = rawAmount * 64`
- 最後一趟取貨時，必須以 `targetItemCount - transferredCount - carriedCount` 精準截斷可拿數量，防止多拿超額物資留在身上。

---

## 6. 搬運拓撲、任務模式與漏斗擴充容錯設計

### 6.1 支援拓撲

1. **1 對 1（`one_to_one`）**：1 個來源箱對應 1 個目標箱（含雙層大箱視為同一容器）。
2. **多對 1（`many_to_one`）**：多個來源端點／箱子依序或輪流抽空，全數送往同一個目標端點箱子。支援同一 `/homes start` 旁的多個大箱，也支援不同分流的多個來源點輪詢。
3. **1 對多（`one_to_many`）**：從單一來源箱出發，依序投放到多個目標端點／箱子。提供兩種投放策略：
   - `fill_sequential`（預設）：依目標清單順序塞滿第 1 箱再切第 2 箱。
   - `route_by_item`：為不同目標箱設定物品白名單（或界伏盒內主力物品分類），按物品分流投箱。
4. **多對多（`many_to_many`）**：多個來源箱依序或輪流取貨，投放到多個目標箱（支援同分流多箱與跨分流多端點），同時結合來源暫空切換與目標暫滿輪換。

### 6.2 任務模式

1. **搬到完（`drain_once`）**：所有來源箱確認抽空（含漏斗冷卻確認）且背包／終界箱卸空後任務完成。
2. **目標滿箱（`fill_target`）**：所有設定的目標箱確認滿格後即完成任務；若來源先徹底枯竭則安全停止並回報來源已耗盡（身上若還有未卸載的餘貨絕不丟棄）。
3. **搬指定數量（`target_count`）**：搭配大箱／盒／組單位換算，精準完成設定總數即安全結束；若來源先徹底枯竭則回報「來源不足，已搬運 X / Y」。
4. **持續守候（`continuous_watch`）**：來源暫空時不結束任務，進入可設定間隔的省資源待機並定期檢視來源／漏斗補充；適合掛機收菜機、刷怪塔或自動打包線。
5. **維持水位（`keep_stock`）**：定時巡檢目標箱數量，低於下限門檻才去來源端拉貨補到上限水位。

### 6.3 漏斗擴充箱子專屬容錯狀態機

- **來源箱暫空處理（上方漏斗持續補貨）**：
  - 某來源箱在當次開箱找不到任何目標物時，標記為「疑似暫空」而非立即判死。
  - 在 `many_to_one` 中優先切換至下一個還有貨的來源箱；若所有來源箱都暫空，原地（保持關箱或重開檢查）等待 `sourceRefillWaitMs`（預設 `4000ms`），連續 `sourceEmptyConfirmCount`（預設 `3` 次）總量均無新增且無進貨趨勢，才認定為正式空箱（`continuous_watch` 模式則轉為長間隔巡檢）。
- **目標箱暫滿處理（下方漏斗持續抽空）**：
  - 目標箱無空位且背包尚有待卸貨物時，關箱等待 `targetDrainWaitMs`（預設 `4000ms`）重開檢查漏斗是否抽走騰出空位；只要有進展就持續卸貨並重置待機計時器。
  - 在 `one_to_many` 中，目標 A 暫滿會先切換目標 B、C；若全部目標箱皆暫滿才進入待機重檢循環。
  - 若累計毫無空位進展的時間超過 `maxTargetFullWaitMs`（預設 `120000ms`），依模式決定安全暫停等待人工處理或退回原位（不把物資遺失或亂丟地上）。
- **即時槽位同步保護**：
  - 由於漏斗每秒約移動 2.5 個物品，`window.slots` 在開箱期間會不斷變動。每次拿取或放入單格前，必先即時檢查該格當下 `slot` 物品是否仍符合目標（不依賴進箱初期的舊快照），並以實際背包 delta 結算搬運數量。

---

## 7. 簡易 WebUI 設計規格

- **技術棧**：Node.js 原生 `http` 伺服端 + 單頁靜態 HTML/CSS/Vanilla JS（無須 React / Vite 等額外打包工具）。
- **預設位址**：`http://127.0.0.1:3738`（可透過參數 `--port` 調整）。
- **四大功能分頁**：
  1. **帳號與設定**：
     - 列出獨立登入的本機帳號快取清單（顯示真實遊戲 ID），支援 Microsoft Link 首次登入、設為預設帳號與刪除本機快取。
     - 支援獨立手動設定伺服器 IP/Port、登入與斷線控制。
  2. **任務與數量設定**：
     - 選擇拓撲（1 對 1 / 多對 1 / 1 對多 / 多對多）與模式（搬到完 / 目標滿箱 / 搬指定數量 / 持續守候 / 維持水位）。
     - 物品篩選切換：「預設有貨界伏盒（跳過空盒 / 嚴格 27 格全滿）」或輸入自訂 `item id` 清單。
     - 數量輸入與單位切換（`大箱 ×54` / `盒數` / `組數 ×64`），頁面即時顯示換算後的總數量與預估趟數。
     - 開關「終界箱 +27 格擴充」及失敗降級策略。
     - **自訂暫存（Preset）管理**：設定完成後可選擇直接套用或以自訂名稱暫存（可選覆寫），並可透過關鍵字搜尋、清單點選套用（套用時可選搬到完或目標滿箱）或刪除暫存。
  3. **來源與目標端點編輯器**：
     - 各自填寫分流編號（`shard`）、傳送指令類型（`homes` / `warp`）、名稱（預設起始 `start`、放置 `end`）、維度與一至多個箱子座標 `(x, y, z)`。
     - 在 `多對 1`、`1 對多` 與 `多對多` 下可動態新增/刪除端點或同端點底下的多顆箱子。
  4. **漏斗與防呆微調設定**（折疊進階區）：
     - `sourceRefillWaitMs`、`sourceEmptyConfirmCount`、`targetDrainWaitMs`、`maxTargetFullWaitMs`、互動半徑。
  5. **即時儀表板與操作控制**：
     - SSE（Server-Sent Events）即時推送狀態：目前機器人分流、目前座標、工作階段、背包與終界箱即時負載、已完成 `X / Y 盒`（含等效大箱數與進度條）、耗時與最近 100 筆事件紀錄。
     - 按鈕：「開始任務」、「暫停」、「安全停止（關箱不亂跑）」、「重置進度」。
- **進度持久化**：將設定與已驗證搬運進度保存於 `.runtime/state.json`，斷線重啟後可從上次進度續搬。

---

## 8. 建議專案結構與分階段實作路線

### 目錄結構規劃

```text
DeliveryBot/
├── README.md
├── PLAN.md
├── package.json
├── start-deliverybot.bat
├── patches\                      # Minecraft 1.21.11 協議必要 patch
├── lib\
│   ├── config\
│   │   ├── taskConfig.js         # 任務設定驗證（含多對多、殘留規則與上限）
│   │   ├── queueStore.js         # 多工作佇列持久化與警示分析
│   │   └── presetStore.js        # 自訂範本命名儲存、搜尋、套用與刪除
│   ├── auth\
│   │   └── accountManager.js     # 獨立 Microsoft 登入快取與 PID 鎖定檢查
│   ├── connection\
│   │   ├── shardTravel.js        # /ts 切換驗證、/homes、/warp 與斷線重連
│   │   └── flightNavigator.js    # 封裝 pathfinder.astarfly 抵達箱子旁
│   ├── inventory\
│   │   ├── shulkerInspector.js   # 1.21.11 components + NBT 界伏盒滿盒/有貨判定
│   │   ├── itemFilter.js         # 預設滿盒 vs 自訂 item id + 大箱/盒/組單位換算
│   │   ├── enderChestManager.js  # 手持終界箱蹲下左鍵快速開啟與 27 格裝卸
│   │   └── containerTransfer.js  # 安全開關箱、漏斗即時 window.slots 同步抽放
│   ├── scheduler\
│   │   ├── topologyPlanner.js    # 1 對 1 / 多對 1 / 1 對多與模式控制狀態機
│   │   └── deliveryRunner.js     # 單趟取貨->終界箱->傳送->卸貨主迴圈與斷點保存
│   └── webui\
│       └── server.js             # HTTP API + SSE 即時監控後端（預設 3738）
├── public\
│   └── index.html                # 簡易 WebUI 單頁介面
├── scripts\
│   ├── list-accounts.js          # 列出本機帳號快取與衝突狀態
│   ├── login-account.js          # CLI Microsoft Device Code 登入
│   ├── presets.js                # 自訂範本 CLI（新增、搜尋、套用、刪除）
│   ├── probe-enderchest-open.js  # 實測驗證終界箱蹲下左鍵開啟封包用
│   └── delivery-webui.js         # WebUI 啟動入口
├── tests\                        # 無伺服器離線單元測試（Mock Bot / Window）
└── .runtime\                     # 本機帳號快取、暫存設定、佇列、斷點進度與執行日誌
```

### 分階段實作路線

1. **Phase 1：骨架、獨立帳號、跨分流傳送與終界箱開啟探測**
   - 建立 `package.json`（套用相依與 patch），實作 `accountManager.js`（獨立帳號登入、本機快取與鎖定檢查）。
   - 實作 `shardTravel.js`（`/ts` 分流切換 + `/homes` + `/warp` + 嚴格 tablist 分流復核）。
   - 撰寫 `scripts/probe-enderchest-open.js`，先實機測試確認 McFallout 手持終界箱蹲下左鍵快速開啟的精確 Mineflayer 觸發方式與成功判定。
2. **Phase 2：界伏盒解析、終界箱雙倉轉運與漏斗容錯**
   - 實作 `shulkerInspector.js`（同時單元測試 1.21.11 `components` 與 NBT 案例）、`itemFilter.js`（含 `1 大箱 = 54 盒` 換算）與 `containerTransfer.js`（動態重讀 slots）。
   - 實作 `enderChestManager.js`，完成「主背包 + 終界箱 27 格」兩段裝貨與兩段卸貨流程及保留保護。
3. **Phase 3：拓撲排程器與五種模式**
   - 實作 `topologyPlanner.js` 與 `deliveryRunner.js`，完整支援 `1 對 1`、`多對 1`、`1 對多`、`多對多`、搬到完/目標滿箱/指定數量/持續守候/維持水位、以及漏斗暫空重檢與暫滿待機輪換。
4. **Phase 4：簡易 WebUI 與整合測試**
   - 建置 `lib/webui/server.js`、`public/index.html` 與 `start-deliverybot.bat`。
   - 補齊 `tests/*.test.js`（涵蓋帳號讀取、大箱換算、界伏盒解析、`/ts` + `/homes` 分流驗證、終界箱打包不超拿、漏斗滿空待機重檢與多箱切換），跑通全數離線測試後再進行實服小量測試（例如先測 1 箱或 10 盒，再測 30 大箱）。

---

## 9. 新對話接續建議

當你在新對話（建議直接將工作區開在 DeliveryBot 目錄）開始時，可以直接貼上這段話接續實作：

> 請先閱讀 `README.md` 與 `PLAN.md`，按照 Phase 1 開始建立 DeliveryBot 基礎架構與單元測試；如果有需要確認 McFallout 終界箱蹲下左鍵開啟封包的部分，請先做好探測腳本讓我實測。
