@echo off
chcp 65001 >nul
title DeliveryBot WebUI (Port 3738)
cd /d "%~dp0"

set "WEBUI_PORT=3738"
set "WEBUI_URL=http://127.0.0.1:%WEBUI_PORT%"

echo ========================================================
echo  DeliveryBot 跨分流物資搬運機器人控制台
echo  網址: %WEBUI_URL%
echo  提示: 關閉此視窗即會安全停止 WebUI 與搬運任務
echo ========================================================

echo [1/2] 檢查並清理舊的重複 DeliveryBot WebUI 程序...
powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'delivery-webui\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

echo [2/2] 啟動 DeliveryBot WebUI 並開啟瀏覽器...
if not "%DELIVERYBOT_NO_BROWSER%"=="1" start "" /min cmd /c "timeout /t 2 /nobreak >nul && start "" %WEBUI_URL%"
node scripts/delivery-webui.js --port %WEBUI_PORT%

echo.
echo DeliveryBot WebUI 已結束 (ExitCode=%ERRORLEVEL%)。
if not "%DELIVERYBOT_NO_PAUSE%"=="1" pause
