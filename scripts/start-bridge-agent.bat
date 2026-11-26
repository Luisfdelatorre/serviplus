@echo off
title Serviplus Aldelo Cloud Bridge Agent
color 0A

echo =======================================================
echo    SERVIPLUS - AGENTE DE SINCRONIZACION ALDELO CLOUD
echo =======================================================
echo.

:: Verificar existencia de node
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js no esta instalado o no esta en el PATH.
    echo Por favor instale Node.js LTS desde https://nodejs.org
    pause
    exit /b 1
)

:: Ir a la raiz del proyecto
cd /d "%~dp0\.."

echo [INFO] Directorio de trabajo: %CD%
echo [INFO] Iniciando Cloud Bridge Client hacia Linode...
echo.

:loop
node server/cloudBridgeClient.js
echo.
echo [AVISO] El agente se ha detenido o ha caido. Reintentando en 5 segundos...
timeout /t 5
goto loop
