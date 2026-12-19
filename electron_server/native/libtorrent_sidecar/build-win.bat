@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul

REM One-shot Windows build for the libtorrent streaming sidecar.
REM Produces: electron_server\libs\libtorrent\win\x64\nas_torrent.exe (+ DLLs)

set "ROOT=%~dp0..\..\.."
set "SIDECAR=%~dp0"
set "VCPKG_ROOT=%ROOT%\third_party\vcpkg"
set "VCPKG_INSTALLED=%ROOT%\third_party\vcpkg_installed"
set "VS_CMAKE=C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin"
set "VS_NINJA=C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja"
set "OUT=%ROOT%\libs\libtorrent\win\x64"
set "BUILD_DIR=%SIDECAR%build"

echo [1/4] Checking vcpkg...
if not exist "%VCPKG_ROOT%\vcpkg.exe" (
  echo   bootstrapping vcpkg...
  pushd "%VCPKG_ROOT%"
  call bootstrap-vcpkg.bat -disableMetrics
  popd
)

echo [2/4] Installing dependencies (libtorrent, boost-beast, openssl)...
set "PATH=%VS_CMAKE%;%VS_NINJA%;%PATH%"
set "VCPKG_FORCE_SYSTEM_BINARIES=1"
pushd "%SIDECAR%"
call "%VCPKG_ROOT%\vcpkg.exe" install --triplet x64-windows --x-install-root="%VCPKG_INSTALLED%"
if errorlevel 1 (echo vcpkg install FAILED & popd & exit /b 1)
popd

echo [3/4] Configuring + building with CMake...
if exist "%BUILD_DIR%" rmdir /S /Q "%BUILD_DIR%"
"%VS_CMAKE%\cmake.exe" -S "%SIDECAR%" -B "%BUILD_DIR%" -G "Visual Studio 18 2026" -A x64 ^
  -DCMAKE_PREFIX_PATH="%VCPKG_INSTALLED%\x64-windows"
if errorlevel 1 (echo cmake configure FAILED & exit /b 1)
"%VS_CMAKE%\cmake.exe" --build "%BUILD_DIR%" --config Release
if errorlevel 1 (echo cmake build FAILED & exit /b 1)

echo [4/4] Copying artifacts to %OUT%...
if not exist "%OUT%" mkdir "%OUT%"
copy /Y "%BUILD_DIR%\Release\nas_torrent.exe" "%OUT%\nas_torrent.exe" >nul
copy /Y "%VCPKG_INSTALLED%\x64-windows\bin\*.dll" "%OUT%\" >nul

echo DONE. nas_torrent.exe is in %OUT%
endlocal
