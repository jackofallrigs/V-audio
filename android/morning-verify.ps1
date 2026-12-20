# Morning device verification for the V audio overhaul.
# Usage:  .\morning-verify.ps1            (install APK, launch, watch engine log)
#         .\morning-verify.ps1 -SkipInstall
# Run from the android\ folder. Phone must be connected with USB debugging on.

param([switch]$SkipInstall)

$ErrorActionPreference = 'Stop'
$adb = Join-Path $PSScriptRoot '..\android-sdk\platform-tools\adb.exe'
if (-not (Test-Path $adb)) { $adb = 'adb' }
$apk = Join-Path $PSScriptRoot 'app\build\outputs\apk\debug\app-debug.apk'
$pkg = 'com.wpaudio'

Write-Host '== 1. device check ==' -ForegroundColor Cyan
$devs = & $adb devices | Select-Object -Skip 1 | Where-Object { $_.Trim() -ne '' }
if (-not $devs) { Write-Host 'NO DEVICE. Connect the phone (USB debugging on) and rerun.' -ForegroundColor Red; exit 1 }
$devs | ForEach-Object { Write-Host "  $_" }

if (-not $SkipInstall) {
    Write-Host '== 2. install APK ==' -ForegroundColor Cyan
    & $adb install -r $apk
    if ($LASTEXITCODE -ne 0) { Write-Host 'INSTALL FAILED' -ForegroundColor Red; exit 1 }
}

Write-Host '== 3. fresh launch ==' -ForegroundColor Cyan
& $adb shell am force-stop $pkg
& $adb logcat -c
& $adb shell monkey -p $pkg -c android.intent.category.LAUNCHER 1 | Out-Null

Write-Host '== 4. waiting 90s for engine boot + session probe ==' -ForegroundColor Cyan
Write-Host '   (auto cookie import fires on the first signed-out probe)'
Start-Sleep -Seconds 90

Write-Host '== 5. engine log ==' -ForegroundColor Cyan
$log = & $adb logcat -d -s wpaudio-engine
$log | Out-File (Join-Path $PSScriptRoot 'morning-verify.log') -Encoding utf8

$keys = $log | Select-String -Pattern 'session |import|LOGGED|probe|library'
if ($keys) { $keys | Select-Object -Last 25 | ForEach-Object { Write-Host $_.Line } }
else { Write-Host '(no session/import lines found - check morning-verify.log)' -ForegroundColor Yellow }

Write-Host ''
Write-Host 'Full log saved to morning-verify.log'
Write-Host 'Expect: "session UNKNOWN -> LOGGED_IN" or "session LOGGED_OUT -> LOGGED_IN"'
Write-Host 'After import: "session import: injected N/M cookies from session.json"'