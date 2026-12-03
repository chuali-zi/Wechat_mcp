@echo off
setlocal
node "%~dp0build\mcp\server.cjs" %*
exit /b %errorlevel%
