<div align="center">

# 📦 DeliveryBot

**Minecraft 1.21.11 跨分流物資搬運機器人**

獨立執行、免遊戲內指令操作 —— 用本機 WebUI 管理搬運工作，長時間自動化搬運也能安心交給它。

[![Minecraft](https://img.shields.io/badge/Minecraft-1.21.11-44BD32?style=flat-square)](https://www.minecraft.net/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D%2022-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)
[![WebUI](https://img.shields.io/badge/WebUI-127.0.0.1%3A3738-6C5CE7?style=flat-square)](http://127.0.0.1:3738)

[快速上手](#-快速上手) · [搬運模式](#-搬運模式) · [終界箱擴容](#-終界箱擴容) · [進階設定](#️-進階設定) · [常見問題](#-常見問題)

</div>

---

> **30 秒看懂**
>
> 1. 登入 Microsoft 帳號 → 2. 設定來源箱與目標箱 → 3. 試跑檢查（不動物品）→ 4. 加入佇列或單次執行 → 5. 在「監控」看狀態燈。
>
> 支援多對多箱體、終界箱擴容至 **62 格**、多工作佇列、交接殘留收尾與斷線自動重連，適合需要長時間、自動化管理物資的伺服器環境。

## ✨ 功能一覽

| 功能 | 說明 |
| :--- | :--- |
| 🔀 **跨分流搬運** | 不同分流之間傳送、搬運物資 |
| 🗄️ **多對多箱體** | 多個來源箱、目標箱，自動依序處理 |
| 📦 **終界箱擴容** | 手持終界箱多 27 格，單趟最高 62 格 |
| 📋 **多工作佇列** | 依序執行、拖曳排序、循環執行 |
| 🧹 **智慧殘留收尾** | 交接時自動處理背包與終界箱殘留物資 |
| 🖥️ **本機 WebUI** | 瀏覽器管理帳號、工作、佇列與執行狀態 |
| 🔄 **自動重連** | 斷線後自動重新連線 |
| 🔔 **Discord 通知** | 設定 Webhook 接收執行通知 |

---

## ⚙️ 安裝與啟動

### 系統需求

- **Node.js 22 或以上**

### 1. 安裝依賴

在專案目錄執行：

```bash
npm install
```

### 2. 啟動 WebUI

預設控制台：`http://127.0.0.1:3738`

| 平台 | 啟動方式 |
| :--- | :--- |
| Windows | 雙擊 `start-deliverybot.bat` |
| 命令列 | 執行 `npm run webui` |

啟動成功後，用瀏覽器開啟上述網址即可進入控制台。

---

## 🚀 快速上手

### 步驟 1 — 登入 Microsoft 帳號

1. 進入 WebUI「帳號與設定」分頁
2. 點擊「登入 Microsoft 帳號」
3. 開啟畫面提供的 `microsoft.com/link` 連結
4. 輸入畫面顯示的 8 碼驗證碼
5. 完成授權後，帳號快取會自動儲存至本機 `.runtime/accounts/`，並設為預設帳號

> [!TIP]
> 建議使用無痕視窗完成登入，避免瀏覽器自動帶入未擁有 Minecraft Java 版的其他 Microsoft 帳號。

### 步驟 2 — 建立搬運工作

進入「工作編輯」分頁，設定：

- **來源端點**：來源分流、傳送指令、箱子座標
- **目標端點**：目標分流、傳送指令、箱子座標
- **搬運模式**：選擇需要的搬運方式
- **物品篩選**：設定需要搬運的物品

傳送指令可使用伺服器支援的 `/homes`、`/warp` 等指令。每個箱子座標填寫一列；機器人已在線上時，可用「填入位置」自動取得目前位置。

**交接殘留處理**

| 設定 | 行為 |
| :--- | :--- |
| 保留預設 | 放回最後拿空的來源箱 |
| 自訂暫放位置 | 指定殘留物品暫存箱的座標 |

### 步驟 3 — 試跑檢查（選填）

點擊「試跑檢查」，機器人會依序：

1. 傳送至各個來源端點
2. 測試開啟來源箱
3. 傳送至各個目標端點
4. 測試開啟目標箱

> [!NOTE]
> 試跑檢查只確認箱體是否可達、可正常開啟，**不會移動任何物品**。

### 步驟 4 — 加入佇列或單次執行

| 方式 | 怎麼做 |
| :--- | :--- |
| **多工作依序搬運** | 點擊「加入佇列」 |
| **單一工作直接執行** | 點擊「套用單次執行」 |

在「工作佇列」分頁可以：拖曳調整順序、單獨啟用／停用、設定循環執行、設定失敗處理策略（預設為停機）、將常用設定儲存為範本。

### 步驟 5 — 啟動與監控

進入「監控」分頁：

- 「開始佇列」：依序執行工作佇列
- 「單次執行」：執行目前套用的單一工作

**頂端狀態燈**

| 顏色 | 狀態 |
| :--- | :--- |
| 🟣 藍紫流光 | 正常運行 |
| 🟡 琥珀色 | 等待／暫停 |
| 🔵 青藍色 | 連線／停止中 |
| 🟢 翠綠色 | 執行完成 |
| 🔴 赤紅色 | 發生異常 |

**執行期間的控制**

| 操作 | 說明 |
| :--- | :--- |
| 做完本工作暫停 | 完成目前工作及收尾後，暫停佇列 |
| 跳過此工作 | 結束目前工作，接續執行下一項 |
| 收尾後停止 | 將身上及終界箱內的殘留物資放回指定位置，再斷線 |
| 安全停止 | 立即中斷目前動作並斷線 |

---

## 🔄 搬運模式

| 模式 | 識別名稱 | 什麼時候結束 |
| :--- | :--- | :--- |
| 清空來源箱 | `drain_once` | 所有來源箱清空後結束 |
| 塞滿目標箱 | `fill_target` | 所有目標箱皆無剩餘空位後結束 |
| 搬運固定數量 | `target_count` | 搬運達到指定數量後停止 |
| 有貨就搬 | `continuous_watch` | 來源箱清空後，週期性重新檢查是否有新物資 |
| 目標補貨 | `keep_stock` | 定期檢查目標庫存，低於設定門檻時自動補貨 |

### 搬運固定數量（`target_count`）

| 單位 | 換算 |
| :--- | :--- |
| 大箱 | 1 大箱 = 54 盒 |
| 組 | 1 組 = 64 個 |
| 盒／個 | 指定實際物品數量 |

> [!WARNING]
> 使用 `continuous_watch` 時，來源箱清空後會定期重新檢查。若將此模式放在工作佇列前段，建議設定趟數或時間上限，避免後續工作長時間無法執行。

---

## 📦 終界箱擴容

**單趟最高可運用 62 格儲存空間。**

當背包攜帶 1 個 `ender_chest` 時，DeliveryBot 會自動嘗試使用終界箱額外取得 27 格儲存空間。

> [!TIP]
> 建議將終界箱放在快捷欄，並確保頭頂上方有足夠空間，以便機器人仰望開啟終界箱。

```mermaid
flowchart LR
    A[拿滿主背包] --> B[存入終界箱]
    B --> C[再次拿滿主背包]
    C --> D[卸出主背包]
    D --> E[取出終界箱物品]
    E --> F[全部卸出]
```

**安全機制**

- ✅ 不會將終界箱本體誤當成一般物品投入箱內
- ✅ 沒有攜帶終界箱時，自動降級為僅使用主背包
- ✅ 終界箱無法正常開啟時，也會自動降級為一般搬運模式

---

## 🛠️ 進階設定

一般使用者直接透過 WebUI 完成設定即可。如需調整伺服器資訊、連線參數或本機環境，再修改設定檔。

### 設定檔

| 路徑 | 用途 |
| :--- | :--- |
| `config/app.example.json` | 預設設定範本 |
| `config/app.json` | 本機實際設定 |
| `.runtime/` | 本機執行資料及帳號快取 |

個人設定及帳號快取均存放於本機，相關路徑已列入 `.gitignore`。

將 `config/app.example.json` 複製為 `config/app.json`，即可修改伺服器位址、Minecraft 版本及 WebUI 埠號。

### 環境變數

| 環境變數 | 用途 |
| :--- | :--- |
| `DELIVERYBOT_HOST` | WebUI 主機設定 |
| `DELIVERYBOT_PORT` | WebUI 埠號 |
| `DELIVERYBOT_MC_HOST` | Minecraft 伺服器位址 |
| `DELIVERYBOT_MC_PORT` | Minecraft 伺服器埠號 |
| `DELIVERYBOT_MC_VERSION` | Minecraft 版本 |
| `DELIVERYBOT_RUNTIME_ROOT` | 執行資料目錄 |
| `DELIVERYBOT_EXTERNAL_CACHE_ROOTS` | 外部帳號快取目錄 |

### 斷線重連與通知

在 WebUI「帳號與設定」分頁可以調整：

- 斷線自動重連：開啟／關閉
- 重連退避時間：10 秒／30 秒／60 秒
- 近距略過傳送距離
- Discord Webhook 通知

### 外部帳號快取（選填）

如需讀取其他目錄中的標準 `prismarine-auth` 快取檔，可在 `config/app.json` 的 `accounts.externalCacheRoots` 設定額外路徑。預設為空，保持帳號環境完全獨立。

---

## ⌨️ 常用指令

| 指令 | 用途 |
| :--- | :--- |
| `npm run webui` | 啟動 WebUI 控制台 |
| `npm run login` | 在終端機進行 Microsoft 裝置碼登入 |
| `npm run accounts` | 列出本機可用帳號及鎖定狀態 |
| `npm run probe:enderchest -- --help` | 查看終界箱開啟方式實測工具的使用說明 |
| `npm test` | 執行離線單元測試 |

---

## ❓ 常見問題

<details>
<summary><strong>Q1. 登入失敗，顯示 HTTP 404？</strong></summary>

通常代表剛完成授權的 Microsoft 帳號沒有可用的 Minecraft Java 版遊戲檔案。

**解決方式：** 使用無痕視窗重新登入，並確認選擇的是已擁有 Minecraft Java 版的正確帳號。

</details>

<details>
<summary><strong>Q2. 啟動失敗，顯示 <code>account_in_use_*</code>？</strong></summary>

代表相同帳號目前正被另一個 DeliveryBot 執行個體使用。

**解決方式：**

- 停止另一個正在執行的 DeliveryBot
- 或改用其他尚未被占用的帳號

</details>

<details>
<summary><strong>Q3. 終界箱自動降級？</strong></summary>

請確認：

- 背包內有攜帶 1 個 `ender_chest`
- 終界箱可以正常開啟
- 頭頂上方沒有方塊阻擋仰望開啟

</details>

<details>
<summary><strong>Q4. 搬運過程中異常斷線？</strong></summary>

建議先檢查：

1. 進入「監控」分頁，查看下方事件紀錄
2. 確認是否有伺服器踢出訊息或其他錯誤
3. 檢查箱子周圍的飛行路徑是否存在障礙物
4. 確認伺服器是否允許機器人使用相關傳送指令

</details>

---

## 📄 授權條款

本專案依據 [MIT License](./LICENSE) 授權釋出。

**Copyright (c) 2026 Zhongsheng**

本專案鼓勵使用者在合理可行的情況下，於引用、修改或散布本專案時保留原始作者資訊及 GitHub 專案連結。完整英文授權條文、額外來源標註聲明及繁體中文參考譯文，請參閱 [LICENSE](./LICENSE)。

## ⚠️ 免責聲明

本專案以「現況」（AS IS）提供，不附帶任何明示或默示之擔保。作者不保證本專案的正確性、穩定性、安全性或特定用途適用性。使用者應自行評估使用本專案可能產生的風險，並自行承擔相關使用責任。

在適用法律允許的最大範圍內，作者不對因使用或無法使用本專案所產生的任何損害承擔責任。本專案可能隨時更新、修改或停止維護，恕不保證持續提供更新或技術支援。使用本專案前，請詳閱 LICENSE 授權文件。

---

<div align="center">

### ☕ Support the Project

如果覺得 DeliveryBot 有幫助，歡迎支持開發！

<a href="https://ko-fi.com/liz82258" target="_blank">
  <img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Support me on Ko-fi" />
</a>

</div>
