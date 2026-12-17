@echo off
cd /d "%~dp0"
title comm-gantt Tailscale Funnel 確認・復旧

rem ダッシュボードが落ちていたら起動する
powershell -NoProfile -Command "if (-not (Get-NetTCPConnection -LocalPort 7010 -State Listen -ErrorAction SilentlyContinue)) { Start-Process -FilePath node.exe -ArgumentList 'server.mjs' -WorkingDirectory '%~dp0' -WindowStyle Hidden; Start-Sleep 3 }"

rem Funnel（固定URLでの外部公開）を再設定する。--bg の設定は再起動後も残る。
"C:\Program Files\Tailscale\tailscale.exe" funnel --bg 7010
echo.
echo 固定URL: https://joypack-ledger.tail7e4b4e.ts.net/
echo 通常は自動で有効なので、このファイルを実行する必要はありません。
echo （外部から見えなくなったときの復旧用）
pause
