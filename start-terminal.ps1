# Regrow Trade Terminal — Arrancador Unificado (Windows)
# Levanta el Motor Python (FastAPI :8000) y la Terminal Web (Next.js :3000)

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$EngineDir = Join-Path $Root "services\engine"
$WebDir = Join-Path $Root "apps\web"
$PythonExe = Join-Path $EngineDir ".venv\Scripts\python.exe"

if (-not (Test-Path $PythonExe)) {
    Write-Host "No se encontró el entorno virtual en $PythonExe. Créalo con: python -m venv services\engine\.venv" -ForegroundColor Red
    exit 1
}

Write-Host "Iniciando Regrow Engine (http://127.0.0.1:8000)..." -ForegroundColor Cyan
Start-Process powershell -ArgumentList "-NoExit", "-Command", "Set-Location '$EngineDir'; & '$PythonExe' api_server.py"

Start-Sleep -Seconds 2

Write-Host "Iniciando Regrow Terminal Web (http://localhost:3000)..." -ForegroundColor Green
Start-Process powershell -ArgumentList "-NoExit", "-Command", "Set-Location '$WebDir'; npm run dev"

Start-Sleep -Seconds 3
Start-Process "http://localhost:3000/terminal"
Write-Host "Regrow Trade Terminal en marcha." -ForegroundColor Green
