@echo off
chcp 65001 >nul
echo ========================================================
echo   雲端共同記帳 — Google 試算表後端一鍵準備小幫手
echo ========================================================
echo.
clip < "%~dp0gas\Code.gs"
echo [OK] 已將 gas\Code.gs 完整後端程式碼複製到剪貼簿！
echo [OK] 正在為您開啟全新 Google 試算表 (https://sheets.new)...
start "" "https://sheets.new"
echo.
echo 接下來只需 3 步：
echo   1. 在剛打開的試算表點選上方「擴充功能 ^> Apps Script」
echo   2. 全選刪除原本的幾行字，按 Ctrl+V 貼上並按 Ctrl+S 儲存
echo   3. 上方下拉選單選 setupLedger 點「執行」(記下執行記錄裡的通行碼)，
echo      再點右上角「部署 ^> 新增部署作業 ^> 網頁應用程式」(誰可以存取選「所有人」)！
echo.
pause
