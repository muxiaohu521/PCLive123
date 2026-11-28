# ================================================================
#  PCLive Portable Build Script
#  便携版构建脚本 - 解压即用，无需安装
#  用法: powershell -ExecutionPolicy Bypass -File build_portable.ps1
# ================================================================
param(
    [switch]$CleanOnly,          # 仅清理
    [switch]$SkipViteBuild,      # 跳过前端构建(已有 dist/)
    [string]$OutputName = "PCLive"  # 输出文件夹名称
)

$ErrorActionPreference = "Continue"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectRoot = Split-Path -Parent $scriptDir

# ================================================================
# 0. 路径定义
# ================================================================
$ElectronDir  = Join-Path $projectRoot "node_modules\electron\dist"
$DistDir      = Join-Path $projectRoot "dist"
$ElectronSrc  = Join-Path $projectRoot "electron"
$OutputRoot   = Join-Path $projectRoot "PCLive-portable"
$OutputDir    = Join-Path $OutputRoot $OutputName
$ResourcesDir = Join-Path $OutputDir "resources"
$NodeModules  = Join-Path $projectRoot "node_modules"

# ================================================================
# 1. 环境检查
# ================================================================
Write-Host "================================================================" -ForegroundColor Cyan
Write-Host "  PCLive Portable Build Script" -ForegroundColor Cyan
Write-Host "================================================================" -ForegroundColor Cyan
Write-Host ""

Write-Host "[STEP 0] Checking environment..." -ForegroundColor Yellow

# ============================================================
# 自动检测 / 下载 Node.js
# ============================================================
function Install-NodeJs {
    $nodeToolsDir = Join-Path $projectRoot "tools\node"
    if (-not (Test-Path $nodeToolsDir)) {
        New-Item -ItemType Directory -Force -Path $nodeToolsDir | Out-Null
    }

    # 获取最新 LTS 下载地址
    $nodeUrl = "https://nodejs.org/dist/v20.18.1/node-v20.18.1-win-x64.zip"
    try {
        $index = Invoke-RestMethod "https://nodejs.org/download/release/index.json" -TimeoutSec 15
        $lts = $index | Where-Object { $_.lts -ne $false -and $_.files -contains "win-x64-zip" } | Select-Object -First 1
        if ($lts) { $nodeUrl = "https://nodejs.org/dist/$($lts.version)/node-$($lts.version)-win-x64.zip" }
    } catch {}

    $zipFile = Join-Path $nodeToolsDir "node.zip"

    Write-Host "  正在下载 Node.js (约 30MB)..." -ForegroundColor Cyan
    try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $nodeUrl -OutFile $zipFile -TimeoutSec 300 -ErrorAction Stop
    } catch {
        Write-Host "  [ERROR] Node.js 下载失败: $_" -ForegroundColor Red
        return $false
    }

    Write-Host "  正在解压..." -ForegroundColor Cyan
    try {
        Get-ChildItem -Path $nodeToolsDir -Exclude "*.zip" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Expand-Archive -Path $zipFile -DestinationPath $nodeToolsDir -Force
        Remove-Item -Path $zipFile -Force -ErrorAction SilentlyContinue
    } catch {
        Write-Host "  [ERROR] 解压失败: $_" -ForegroundColor Red
        return $false
    }

    # 找到解压后的 node.exe
    $extracted = Get-ChildItem -Path $nodeToolsDir -Directory | Where-Object { Test-Path "$($_.FullName)\node.exe" } | Select-Object -First 1
    if ($extracted) { $script:nodeBinDir = $extracted.FullName; return $true }
    if (Test-Path "$nodeToolsDir\node.exe") { $script:nodeBinDir = $nodeToolsDir; return $true }

    Write-Host "  [ERROR] 未找到解压后的 node.exe" -ForegroundColor Red
    return $false
}

function Get-NodeBin {
    $nodeBin = $null
    # 优先使用 E:\tools\app\node 中版本号最高的 Node.js（优先最新版）
    $preferRoot = "E:\tools\app\node"
    if (Test-Path $preferRoot) {
        $best = Get-ChildItem -LiteralPath $preferRoot -Directory -ErrorAction SilentlyContinue |
            Where-Object { Test-Path (Join-Path $_.FullName "node.exe") } |
            Sort-Object -Descending -Property @{
                Expression = {
                    $m = [regex]::Match($_.Name, "v(\d+)\.(\d+)\.(\d+)")
                    if ($m.Success) { [version]($m.Groups[1].Value + "." + $m.Groups[2].Value + "." + $m.Groups[3].Value) }
                    else { [version]"0.0.0" }
                }
            } |
            Select-Object -First 1
        if ($best) { $nodeBin = $best.FullName }
        elseif (Test-Path (Join-Path $preferRoot "node.exe")) { $nodeBin = $preferRoot }
    }
    if (-not $nodeBin) {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if ($nodeCmd) { $nodeBin = Split-Path $nodeCmd.Source -Parent }
    }
    if (-not $nodeBin) {
        $localNode = Join-Path $projectRoot "tools\node"
        if (Test-Path "$localNode\node.exe") { $nodeBin = $localNode }
        else {
            $found = Get-ChildItem -Path $localNode -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path "$($_.FullName)\node.exe" } | Select-Object -First 1
            if ($found) { $nodeBin = $found.FullName }
        }
    }
    return $nodeBin
}

$nodeBinDir = Get-NodeBin
if (-not $nodeBinDir) {
    Write-Host "  Node.js 未检测到，正在自动下载..." -ForegroundColor Yellow
    if (Install-NodeJs) {
        $nodeBinDir = Get-NodeBin
        Write-Host "  Node.js 安装完成: $nodeBinDir" -ForegroundColor Green
    } else {
        Write-Host ""
        Write-Host "  ========================================" -ForegroundColor Red
        Write-Host "    [ERROR] Node.js 下载失败！" -ForegroundColor Red
        Write-Host "  ========================================" -ForegroundColor Red
        Write-Host ""
        Write-Host "    请手动安装 Node.js (推荐 LTS 版本):" -ForegroundColor Yellow
        Write-Host "      下载地址: https://nodejs.org/" -ForegroundColor Gray
        Write-Host "      安装命令: winget install OpenJS.NodeJS.LTS" -ForegroundColor Gray
        Write-Host ""
        exit 1
    }
}

$env:Path = "$nodeBinDir;$env:Path"
$nodeVer = node --version 2>$null
Write-Host "  Node.js: $nodeVer" -ForegroundColor Green

# 检查 npm
$npmVer = npm --version 2>$null
if (-not $npmVer) {
    Write-Host ""
    Write-Host "  ========================================" -ForegroundColor Red
    Write-Host "    [ERROR] npm 未找到！" -ForegroundColor Red
    Write-Host "  ========================================" -ForegroundColor Red
    Write-Host ""
    Write-Host "    npm 通常随 Node.js 一起安装。" -ForegroundColor Yellow
    Write-Host "    请重新安装 Node.js: https://nodejs.org/" -ForegroundColor Gray
    Write-Host ""
    exit 1
}
Write-Host "  npm:     v$npmVer" -ForegroundColor Green

# 检查 Electron dist
if (-not (Test-Path $ElectronDir)) {
    Write-Host "  ERROR: Electron dist not found at: $ElectronDir" -ForegroundColor Red
    Write-Host "  Run: npm install" -ForegroundColor Yellow
    exit 1
}
Write-Host "  Electron: OK ($ElectronDir)" -ForegroundColor Green

# 检查 dist (前端构建产物)
if (-not (Test-Path (Join-Path $DistDir "index.html"))) {
    Write-Host "  WARNING: dist/ not built yet, will run vite build" -ForegroundColor Yellow
    $SkipViteBuild = $false
} else {
    Write-Host "  dist/:    OK" -ForegroundColor Green
}

Write-Host "  Environment check passed!" -ForegroundColor Green

Write-Host ""

# ================================================================
# 2. 清理旧产物
# ================================================================
Write-Host "[STEP 1] Cleaning old build..." -ForegroundColor Yellow

# --- 强制杀掉所有可能占用文件的进程 ---
# 注意 1：绝不杀 node 进程！IDE/终端依赖 Node.js 运行
# 注意 2：绝不按进程名盲杀 electron.exe —— 那会连带杀掉本机其它 Electron 应用
#        （VS Code / Slack / 其它项目的调试实例），所以必须校验进程可执行文件路径
#        落在本项目目录内才允许结束。
$killNames = @("PCLive", "electron")
$killedAny = $false
$rootPrefix = $projectRoot.TrimEnd('\') + '\'
foreach ($pn in $killNames) {
    foreach ($p in @(Get-Process -Name $pn -ErrorAction SilentlyContinue)) {
        $pPath = $null
        try { $pPath = $p.Path } catch { $pPath = $null }
        if (-not $pPath) { continue }
        if (-not $pPath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            Write-Host "  Skipped: $pn (PID: $($p.Id)) outside project dir" -ForegroundColor DarkGray
            continue
        }
        Write-Host "  Killing: $pn (PID: $($p.Id))" -ForegroundColor Yellow
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        $killedAny = $true
    }
}
if ($killedAny) {
    Start-Sleep -Seconds 2
    Write-Host "  Processes killed, handles released" -ForegroundColor Gray
}

# --- 目录清理函数：先逐文件删除，再删空目录 ---
function Remove-DirForce {
    param([string]$Path)
    if (-not (Test-Path $Path)) { return $true }

    # Step A: 递归删除所有文件（逐个文件，跳过锁定的）
    $allFiles = @(Get-ChildItem $Path -Recurse -File -ErrorAction SilentlyContinue)
    foreach ($f in $allFiles) {
        try {
            # 先去掉只读属性，再用 .NET 删除（比 PowerShell Remove-Item 更可靠）
            [System.IO.File]::SetAttributes($f.FullName, [System.IO.FileAttributes]::Normal)
            [System.IO.File]::Delete($f.FullName)
        } catch {
            # 文件被锁，跳过，后面用改名策略
        }
    }
    Start-Sleep -Milliseconds 300

    # Step B: 删除空目录（从深到浅）
    $allDirs = @(Get-ChildItem $Path -Recurse -Directory -ErrorAction SilentlyContinue | Sort-Object { $_.FullName.Length } -Descending)
    foreach ($d in $allDirs) {
        try {
            [System.IO.Directory]::Delete($d.FullName, $false)
        } catch {}
    }

    # Step C: 尝试删除根目录
    try {
        [System.IO.Directory]::Delete($Path, $true)
        return $true
    } catch {}

    # Step D: 仍有残留 → 改名后删
    $parent = Split-Path $Path -Parent
    $tmp = Join-Path $parent ("_killme_" + (Get-Random))
    try {
        [System.IO.Directory]::Move($Path, $tmp)
        Start-Sleep -Milliseconds 300
        [System.IO.Directory]::Delete($tmp, $true)
        return $true
    } catch {}

    # Step E: 最后手段，逐子项用 .NET 再试一次
    try {
        foreach ($item in (Get-ChildItem $Path -ErrorAction SilentlyContinue)) {
            try {
                if ($item.PSIsContainer) {
                    [System.IO.Directory]::Delete($item.FullName, $true)
                } else {
                    [System.IO.File]::SetAttributes($item.FullName, [System.IO.FileAttributes]::Normal)
                    [System.IO.File]::Delete($item.FullName)
                }
            } catch {}
        }
        [System.IO.Directory]::Delete($Path, $true)
    } catch {}
    
    return (-not (Test-Path $Path))
}

# --- 执行清理 ---
$cleanResult = Remove-DirForce -Path $OutputDir
if ($cleanResult) {
    Write-Host "  Removed: $OutputDir" -ForegroundColor Gray
} else {
    Write-Host "  WARNING: Could not fully delete $OutputDir" -ForegroundColor Yellow
    Write-Host "  (some files locked, will overwrite them)" -ForegroundColor Gray
}

# 清理临时 asar 目录
$tempAsar = Join-Path $projectRoot "_asar_temp"
$null = Remove-DirForce -Path $tempAsar

Write-Host "  Clean OK" -ForegroundColor Green
Write-Host ""

if ($CleanOnly) {
    Write-Host "Clean-only mode, exiting." -ForegroundColor Green
    exit 0
}

# ================================================================
# 3. 前端构建
# ================================================================
if (-not $SkipViteBuild) {
    # 先做类型检查：vite build 只做转译、不做类型校验，类型错误会被静默带进产物。
    # 与 package.json 的 "build": "vue-tsc --noEmit && vite build" 保持一致。
    Write-Host "[STEP 2] Type checking (vue-tsc --noEmit)..." -ForegroundColor Yellow
    Push-Location $projectRoot
    try {
        $vueTscBin = Join-Path $projectRoot "node_modules\vue-tsc\bin\vue-tsc.js"
        if (Test-Path $vueTscBin) {
            node $vueTscBin --noEmit 2>&1 | ForEach-Object { Write-Host "  $_" -ForegroundColor Gray }
            if ($LASTEXITCODE -ne 0) {
                throw "vue-tsc type check failed with code $LASTEXITCODE"
            }
            Write-Host "  Type check OK" -ForegroundColor Green
        } else {
            Write-Host "  WARNING: vue-tsc not found, skipping type check" -ForegroundColor Yellow
        }
    } catch {
        Write-Host "  ERROR: $($_.Exception.Message)" -ForegroundColor Red
        exit 1
    } finally {
        Pop-Location
    }

    Write-Host "[STEP 2] Building frontend (vite)..." -ForegroundColor Yellow

    Push-Location $projectRoot
    try {
        npx vite build 2>&1 | ForEach-Object { Write-Host "  $_" -ForegroundColor Gray }
        if ($LASTEXITCODE -ne 0) {
            throw "vite build failed with code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }

    if (-not (Test-Path (Join-Path $DistDir "index.html"))) {
        Write-Host "  ERROR: vite build did not produce dist/index.html" -ForegroundColor Red
        exit 1
    }
    Write-Host "  Frontend built OK" -ForegroundColor Green
} else {
    Write-Host "[STEP 2] Skipping frontend build (using existing dist/)" -ForegroundColor Yellow
}
Write-Host ""

# ================================================================
# 4. 创建输出目录 + 复制 Electron 运行时
# ================================================================
Write-Host "[STEP 3] Creating output directory and copying Electron runtime..." -ForegroundColor Yellow

New-Item -ItemType Directory -Path $ResourcesDir -Force | Out-Null

# Electron 运行必备文件清单
# 注意：清单必须与 node_modules\electron\dist 的实际内容一致。
# Electron 45 的 dist 已不再提供 libEGL.dll / libGLESv2.dll（ANGLE 已并入 SwiftShader），
# 若仍按旧清单复制，会连续打印 WARNING，并掩盖真正缺失的关键文件。
#
# 分「必需 / 可选」两组：必需文件缺失会导致产物启动失败或渲染/解码异常，
# 因此直接中止构建；只有可选文件缺失才降级为 WARNING。
# （上一版把 libEGL.dll/libGLESv2.dll 列在清单里，缺失时只打 WARNING 就继续，
#  构建照样显示 BUILD COMPLETE —— 这正是问题被掩盖的原因。）
$electronFilesRequired = @(
    "icudtl.dat",              # Unicode/国际化数据 (10 MB, 必需)
    "snapshot_blob.bin",       # V8 快照 (必需)
    "v8_context_snapshot.bin", # V8 上下文快照 (必需)
    "resources.pak",           # UI 资源 (必需)
    "chrome_100_percent.pak",  # UI 资源 100% DPI (必需)
    "chrome_200_percent.pak",  # UI 资源 200% DPI (必需)
    "ffmpeg.dll",              # 音视频编解码 (必需)
    "d3dcompiler_47.dll",      # Direct3D 编译器 (必需)
    "dxcompiler.dll",          # DXC 着色器编译器 (D3D12/Dawn 必需，Electron 45 新增)
    "vk_swiftshader.dll",      # Vulkan 软件渲染 (必需)
    "vulkan-1.dll",            # Vulkan 加载器 (必需)
    "vk_swiftshader_icd.json", # Vulkan 配置 (必需)
    "LICENSE",                 # Electron/MIT 许可证 (分发合规必需，必须随产物分发)
    "LICENSES.chromium.html"   # Chromium 及第三方许可证清单 (分发合规必需)
)
$electronFilesOptional = @(
    "electron_wer.dll"         # Windows 崩溃上报 (可选，缺失不影响启动)
)

# 复制必需文件：缺失即中止构建（不再只打 WARNING 让问题流入产物）
$missingRequired = @()
foreach ($file in $electronFilesRequired) {
    $srcPath = Join-Path $ElectronDir $file
    $dstPath = Join-Path $OutputDir $file
    if (Test-Path $srcPath) {
        Copy-Item $srcPath -Destination $dstPath -Force
        $size = (Get-Item $dstPath).Length
        Write-Host ("  Copied: " + $file.PadRight(30) + [math]::Round($size/1MB,2).ToString().PadLeft(8) + " MB") -ForegroundColor Gray
    } else {
        $missingRequired += $file
    }
}
if ($missingRequired.Count -gt 0) {
    Write-Host "  [ERROR] Electron 运行时必需文件缺失，构建中止：" -ForegroundColor Red
    foreach ($f in $missingRequired) { Write-Host "    - $f" -ForegroundColor Red }
    Write-Host "  请重新安装依赖: npm install（或核对 node_modules\electron\dist 的实际内容）" -ForegroundColor Yellow
    exit 1
}

# 复制可选文件：缺失只告警
foreach ($file in $electronFilesOptional) {
    $srcPath = Join-Path $ElectronDir $file
    $dstPath = Join-Path $OutputDir $file
    if (Test-Path $srcPath) {
        Copy-Item $srcPath -Destination $dstPath -Force
        $size = (Get-Item $dstPath).Length
        Write-Host ("  Copied: " + $file.PadRight(30) + [math]::Round($size/1MB,2).ToString().PadLeft(8) + " MB") -ForegroundColor Gray
    } else {
        Write-Host "  WARNING: optional file not found: $file" -ForegroundColor DarkYellow
    }
}

# 复制 electron.exe -> 重命名为 PCLive.exe
$electronExe = Join-Path $ElectronDir "electron.exe"
if (Test-Path $electronExe) {
    Copy-Item $electronExe -Destination (Join-Path $OutputDir "PCLive.exe") -Force
    Write-Host ("  Copied: " + "electron.exe -> PCLive.exe".PadRight(30) + [math]::Round((Get-Item $electronExe).Length/1MB,2).ToString().PadLeft(8) + " MB") -ForegroundColor Gray
} else {
    Write-Host "  ERROR: electron.exe not found!" -ForegroundColor Red
    exit 1
}

# 只复制 zh-CN 和 en-US locales (节省 ~5MB)
# zh-CN 缺失会导致界面回退到 en-US 或出现空白菜单，属于关键语言包，缺失即中止。
$localesDir = Join-Path $OutputDir "locales"
New-Item -ItemType Directory -Path $localesDir -Force | Out-Null
$neededLocales = @("zh-CN.pak", "en-US.pak")
$copiedLocales = @()
foreach ($locale in $neededLocales) {
    $src = Join-Path (Join-Path $ElectronDir "locales") $locale
    if (Test-Path $src) {
        Copy-Item $src -Destination $localesDir -Force
        $copiedLocales += $locale
    }
}
if ($copiedLocales -notcontains "zh-CN.pak") {
    Write-Host "  [ERROR] locales\zh-CN.pak 缺失，构建中止（界面将无法正常显示中文）" -ForegroundColor Red
    exit 1
}
if ($copiedLocales -notcontains "en-US.pak") {
    Write-Host "  WARNING: locales\en-US.pak 缺失（英文界面不可用，不影响中文）" -ForegroundColor Yellow
}
Write-Host ("  Copied: locales (" + ($copiedLocales -join ", ") + ")") -ForegroundColor Gray

Write-Host "  Electron runtime OK" -ForegroundColor Green
Write-Host ""

# ================================================================
# 5. 收集 app 源文件（直接写到 resources/app/ 目录，Electron 原生支持，无 asar 锁问题）
# ================================================================
Write-Host "[STEP 4] Collecting app source files..." -ForegroundColor Yellow

$appDir = Join-Path $ResourcesDir "app"

# 如果旧 app/ 目录存在，逐文件删除（容错模式）
if (Test-Path $appDir) {
    Get-ChildItem $appDir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object {
        try { [System.IO.File]::Delete($_.FullName) } catch {}
    }
    try { [System.IO.Directory]::Delete($appDir, $true) } catch {
        Write-Host "  WARNING: Old app/ partially locked, will overwrite" -ForegroundColor Yellow
    }
}
New-Item -ItemType Directory -Path $appDir -Force | Out-Null

# --- 5a. 复制 dist/ (Vite 前端构建产物) ---
# 排除清单必须在这里真正生效：Copy-Item -Recurse 会无差别全拷，
# 声明了却不用等于把 .vite 缓存与 sourcemap 一起打进产物。
$distExcludeDirs = @(".vite")      # Vite 缓存目录
$distExcludeExts = @(".map")       # source maps
$distSrc = $DistDir
$distDst = Join-Path $appDir "dist"
New-Item -ItemType Directory -Path $distDst -Force | Out-Null

$distCopied = 0
$distSkipped = 0
foreach ($f in @(Get-ChildItem $distSrc -Recurse -File -ErrorAction SilentlyContinue)) {
    $rel = $f.FullName.Substring($distSrc.Length).TrimStart('\')
    if ($distExcludeExts -contains $f.Extension) {
        $distSkipped++
        continue
    }
    $segments = $rel.Split('\')
    if ($segments.Length -gt 1) {
        $dirSegments = $segments[0..($segments.Length - 2)]
        if (@($dirSegments | Where-Object { $distExcludeDirs -contains $_ }).Count -gt 0) {
            $distSkipped++
            continue
        }
    }
    $target = Join-Path $distDst $rel
    $targetDir = Split-Path $target -Parent
    if (-not (Test-Path $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }
    Copy-Item $f.FullName -Destination $target -Force
    $distCopied++
}
Write-Host ("  Copied: dist/ ({0} files, skipped {1})" -f $distCopied, $distSkipped) -ForegroundColor Gray

# --- 5b. 复制 electron/ (主进程) ---
$electronSrcDir = $ElectronSrc
$electronDst = Join-Path $appDir "electron"
Copy-Item $electronSrcDir -Destination $electronDst -Recurse -Force
Write-Host "  Copied: electron/" -ForegroundColor Gray

# --- 5c. 复制 data/ 数据目录（sources.json, verified_channels.json, ysp_channels.json, cache/） ---
$dataDir = Join-Path $projectRoot "data"
if (Test-Path $dataDir) {
    $dataDest = Join-Path $OutputDir "data"
    Copy-Item $dataDir -Destination $dataDest -Recurse -Force
    Write-Host "  Copied: data/ (sources, verified_channels, ysp_channels, cache)" -ForegroundColor Gray
} else {
    Write-Host "  WARNING: data/ not found, creating empty data directory" -ForegroundColor Yellow
    New-Item -ItemType Directory -Path (Join-Path $OutputDir "data") -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $OutputDir "data" "cache") -Force | Out-Null
}

# --- 5d. 复制 package.json (只保留必要字段) ---
# 编码安全（关键）：必须显式按 UTF-8 读取，并以 UTF-8(无 BOM) 写出。
# Windows PowerShell 5.1 的 Get-Content / Set-Content 默认使用系统 ANSI 代码页(GBK)：
# 读 UTF-8 中文时按 GBK 解码，写回时再按 GBK 编码，大部分字节恰好还原，但 GBK 无法
# 配对的字节会退化成 '?'，生成「非法 UTF-8」的 package.json（实测 E7 AB AF → E7 AB 3F）。
# Electron 45 (Node 22+) 的 package.json 读取器严格校验编码，会直接抛
# "Invalid package config"，主进程在第一个 require 处即崩溃（弹窗 Uncaught Exception）。
$pkgJsonPath = Join-Path $projectRoot "package.json"
$pkgJson = [System.IO.File]::ReadAllText($pkgJsonPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$minimalPkg = @{
    name = $pkgJson.name
    version = $pkgJson.version
    description = $pkgJson.description
    main = $pkgJson.main
}
$dstPkg = Join-Path $appDir "package.json"
$jsonText = $minimalPkg | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText($dstPkg, $jsonText, (New-Object System.Text.UTF8Encoding($false)))

# 写后校验：用严格 UTF-8 解码器复检，任何非法字节序列立即报错，避免打包出无法启动的产物
try {
    $strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
    $null = $strictUtf8.GetString([System.IO.File]::ReadAllBytes($dstPkg))
} catch {
    Write-Host "  [ERROR] package.json 含非法 UTF-8 字节序列，构建中止" -ForegroundColor Red
    exit 1
}
Write-Host "  Copied: package.json (minimal, UTF-8 no BOM)" -ForegroundColor Gray

# --- 5e. 复制运行时 node_modules ---
# 自动递归收集所有传递依赖，不再手动维护列表
Write-Host "  Collecting runtime dependencies (auto-resolve)..." -ForegroundColor Gray

$nmDest = Join-Path $appDir "node_modules"
New-Item -ItemType Directory -Path $nmDest -Force | Out-Null

# 入口模块：主进程 require 的第三方包
$entryModules = @("electron-store")

function Add-DepsToQueue {
    param($pkgFile, $queue, $collected)
    if (-not (Test-Path $pkgFile)) { return }
    try {
        $pkg = Get-Content $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $deps = $pkg.dependencies
        if ($deps) {
            foreach ($key in $deps.PSObject.Properties.Name) {
                if (-not $collected.ContainsKey($key)) {
                    [void]$queue.Add($key)
                }
            }
        }
    } catch {}
}

# 递归收集所有传递依赖（含嵌套 node_modules）
$collected = @{}
$queue = [System.Collections.ArrayList]::new()
foreach ($m in $entryModules) { [void]$queue.Add($m) }

while ($queue.Count -gt 0) {
    $mod = $queue[0]
    $queue.RemoveAt(0)
    if ($collected.ContainsKey($mod)) { continue }
    
    $modPath = Join-Path $NodeModules $mod
    if (-not (Test-Path $modPath)) {
        Write-Host "    WARN: module not found: $mod" -ForegroundColor DarkYellow
        $collected[$mod] = $false
        continue
    }
    
    $collected[$mod] = $true
    
    # 处理根模块的直接依赖
    $pkgFile = Join-Path $modPath "package.json"
    Add-DepsToQueue $pkgFile $queue $collected
    
    # 检查嵌套 node_modules（npm 因版本冲突保留的私有副本）
    # 嵌套模块可能依赖不同于根版本的包，也需要收集
    $nestedNm = Join-Path $modPath "node_modules"
    if (Test-Path $nestedNm) {
        Get-ChildItem $nestedNm -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            $nestedName = $_.Name
            if ($nestedName.StartsWith('@')) {
                # scoped packages
                Get-ChildItem $_.FullName -Directory -ErrorAction SilentlyContinue | ForEach-Object {
                    $scopedName = "$nestedName/$($_.Name)"
                    if (-not $collected.ContainsKey($scopedName)) {
                        [void]$queue.Add($scopedName)
                    }
                    # Also collect their deps
                    $nestedPkg = Join-Path $_.FullName "package.json"
                    Add-DepsToQueue $nestedPkg $queue $collected
                }
            } else {
                if (-not $collected.ContainsKey($nestedName)) {
                    [void]$queue.Add($nestedName)
                }
                # Also collect their deps (may differ from hoisted version)
                $nestedPkg = Join-Path $_.FullName "package.json"
                Add-DepsToQueue $nestedPkg $queue $collected
            }
        }
    }
}

# 复制收集到的模块
$copiedModules = 0
foreach ($mod in $collected.Keys) {
    if (-not $collected[$mod]) { continue }
    $modPath = Join-Path $NodeModules $mod
    $destPath = Join-Path $nmDest $mod
    Copy-Item $modPath -Destination $destPath -Recurse -Force
    $copiedModules++
}

Write-Host ("  Runtime dependencies auto-collected: " + $copiedModules + " packages") -ForegroundColor Green

# --- 5f. 清理 node_modules 中的无运行时垃圾 ---
Write-Host "  Pruning node_modules garbage..." -ForegroundColor Gray

# 删除 .bin 目录（dev 工具包装器，运行时无用）
$binDir = Join-Path $nmDest ".bin"
if (Test-Path $binDir) {
    Remove-Item $binDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "    Removed: .bin/" -ForegroundColor DarkGray
}

# 删除 TypeScript 声明文件（*.d.ts）
$dtsFiles = Get-ChildItem $nmDest -Recurse -Filter "*.d.ts" -ErrorAction SilentlyContinue
$dtsCount = ($dtsFiles | Measure-Object).Count
$dtsFiles | Remove-Item -Force -ErrorAction SilentlyContinue
Write-Host "    Removed: $dtsCount *.d.ts files" -ForegroundColor DarkGray

# 删除 source maps（*.js.map）
$mapFiles = Get-ChildItem $nmDest -Recurse -Filter "*.js.map" -ErrorAction SilentlyContinue
$mapCount = ($mapFiles | Measure-Object).Count
$mapFiles | Remove-Item -Force -ErrorAction SilentlyContinue
Write-Host "    Removed: $mapCount *.js.map files" -ForegroundColor DarkGray

# 删除 markdown 文档和许可证文件
Get-ChildItem $nmDest -Recurse -Filter "*.md" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Get-ChildItem $nmDest -Recurse -Filter "LICENSE*" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Get-ChildItem $nmDest -Recurse -Filter "*.markdown" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Write-Host "    Removed: *.md / LICENSE files" -ForegroundColor DarkGray

# 删除测试目录
Get-ChildItem $nmDest -Recurse -Directory -Filter "test" -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "    Removed: $($_.FullName.Replace($nmDest,'node_modules'))" -ForegroundColor DarkGray
}
Get-ChildItem $nmDest -Recurse -Directory -Filter "tests" -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "    Removed: $($_.FullName.Replace($nmDest,'node_modules'))" -ForegroundColor DarkGray
}

# 删除 example/example 目录
Get-ChildItem $nmDest -Recurse -Directory -Filter "examples" -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
}
Get-ChildItem $nmDest -Recurse -Directory -Filter "example" -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
}

# 删除 .npmignore / .gitignore 等
Get-ChildItem $nmDest -Recurse -Filter ".npmignore" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Get-ChildItem $nmDest -Recurse -Filter ".gitignore" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Get-ChildItem $nmDest -Recurse -Filter ".travis.yml" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

Write-Host "  Pruning complete" -ForegroundColor Gray

# --- 5g. 复制 build/ (应用图标等构建期静态资源) ---
# main.js / float-window.js 都按 __dirname/../build/icon.png 取窗口图标，
# 开发态与打包态路径一致，所以必须把 build/ 一并放进 app/ 目录。
$buildResDir = Join-Path $projectRoot "build"
if (Test-Path $buildResDir) {
    $buildResDst = Join-Path $appDir "build"
    Copy-Item $buildResDir -Destination $buildResDst -Recurse -Force
    $iconFile = Join-Path $buildResDst "icon.png"
    if (Test-Path $iconFile) {
        Write-Host ("  Copied: build/ (icon.png " + (Get-Item $iconFile).Length + " bytes)") -ForegroundColor Gray
    } else {
        Write-Host "  WARNING: build/ copied but icon.png missing (窗口将使用 Electron 默认图标)" -ForegroundColor Yellow
    }
} else {
    Write-Host "  WARNING: build/ not found, 窗口将使用 Electron 默认图标" -ForegroundColor Yellow
}

Write-Host "  App source collected OK" -ForegroundColor Green

# --- 5h. 运行时必需资源守卫（Java 解析服务 / 内置 JRE / FFmpeg） ---
# 便携版直接运行 electron/ 与 data/ 内的资源，以下文件缺失会导致功能静默失效：
#   - electron/shared/build/**.class  Java 解析服务字节码（解析功能核心）
#   - electron/shared/lib/*.jar       解析服务依赖（json-20180813.jar）
#   - electron/jre/bin/java.exe       便携版唯一 java 来源（java-resolver 查找 resourcesPath/jre）
#   - data/ffmpeg/ffmpeg.exe          内置音视频解码与合并
# 任一缺失即中止，避免打出「能启动但解析/下载全废」的残包。
$requiredAssets = @(
    @{ Path = (Join-Path $appDir "electron\shared\build\com\ysplayer\server\ParseServer.class"); Name = "Java 解析服务字节码 (ParseServer.class)" },
    @{ Path = (Join-Path $appDir "electron\shared\lib\json-20180813.jar");                    Name = "Java 解析服务依赖 (json-20180813.jar)" },
    @{ Path = (Join-Path $appDir "electron\jre\bin\java.exe");                                Name = "内置 JRE (jre\bin\java.exe)" },
    @{ Path = (Join-Path $OutputDir "data\ffmpeg\ffmpeg.exe");                                Name = "内置 FFmpeg (data\ffmpeg\ffmpeg.exe)" }
)
$missingAssets = @()
foreach ($a in $requiredAssets) {
    if (-not (Test-Path $a.Path)) { $missingAssets += "$($a.Name)  ->  $($a.Path)" }
}
if ($missingAssets.Count -gt 0) {
    Write-Host "  [ERROR] 运行时必需资源缺失，产物将功能残缺，构建中止：" -ForegroundColor Red
    foreach ($m in $missingAssets) { Write-Host "    - $m" -ForegroundColor Red }
    Write-Host "  请补齐上述资源后重新构建（详见 .gitignore 末尾「必须上传」清单）。" -ForegroundColor Red
    exit 1
}
Write-Host "  Required runtime assets OK (Java service / JRE / FFmpeg)" -ForegroundColor Green

# 统计 app/ 目录大小
$appSize = (Get-ChildItem $appDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Host ("  App directory: " + [math]::Round($appSize/1MB, 2) + " MB (unpacked)") -ForegroundColor Gray
Write-Host ""

# ================================================================
# 6. 清理临时文件
# ================================================================
Write-Host "[STEP 5] Cleaning up temp files..." -ForegroundColor Yellow

# 删除 default_app.asar (Electron 默认应用, 我们不需要)
$defaultAsar = Join-Path $ResourcesDir "default_app.asar"
if (Test-Path $defaultAsar) {
    try { [System.IO.File]::Delete($defaultAsar) } catch {}
    Write-Host "  Removed default_app.asar" -ForegroundColor Gray
}

# 也删除之前版本可能遗留的 app.asar（Electron 会优先加载 app.asar 而非 app/ 目录！）
# 若文件被锁，则尝试清空文件内容后再删，绝不留下旧 asar 干扰新版本
$oldAsar = Join-Path $ResourcesDir "app.asar"
if (Test-Path $oldAsar) {
    # 尝试1: .NET 直接删除
    try { [System.IO.File]::SetAttributes($oldAsar, [System.IO.FileAttributes]::Normal); [System.IO.File]::Delete($oldAsar) } catch {}
    if (-not (Test-Path $oldAsar)) { Write-Host "  Removed old app.asar" -ForegroundColor Gray }
    else {
        # 尝试2: 清空文件内容（绕过只读锁）→ 改名
        try {
            $fs = [System.IO.File]::OpenWrite($oldAsar)
            $fs.SetLength(0)
            $fs.Close()
            [System.IO.File]::Delete($oldAsar)
        } catch {}
        if (-not (Test-Path $oldAsar)) { Write-Host "  Removed old app.asar (truncated first)" -ForegroundColor Gray }
        else {
            # 尝试3: 仍被锁 → 改名，如果改名也失败就强制覆盖内容
            try {
                $renamed = Join-Path $ResourcesDir ("_dead_" + (Get-Random) + ".asar")
                [System.IO.File]::Move($oldAsar, $renamed)
                Write-Host "  Renamed old app.asar away" -ForegroundColor Gray
            } catch {
                # 最后的最后：覆盖内容为无效 asar（Electron 会忽略损坏的 asar，fallback 到 app/）
                try {
                    $fs = [System.IO.File]::Open($oldAsar, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                    $fs.SetLength(0)
                    $fs.Close()
                    Write-Host "  Overwrote locked app.asar with empty content (Electron will use app/ instead)" -ForegroundColor Yellow
                } catch {
                    Write-Host "  WARNING: Could not remove old app.asar — it may shadow the new app/!" -ForegroundColor Red
                }
            }
        }
    }
}

Write-Host "  Cleanup OK" -ForegroundColor Green
Write-Host ""

# ================================================================
# 8. 生成发布包信息
# ================================================================
Write-Host "================================================================" -ForegroundColor Cyan
Write-Host "  BUILD COMPLETE!" -ForegroundColor Green
Write-Host "================================================================" -ForegroundColor Cyan
Write-Host ""

# 统计大小
$allFiles = Get-ChildItem $OutputDir -Recurse -File
$totalSize = ($allFiles | Measure-Object -Property Length -Sum).Sum
$exeSize = (Get-Item (Join-Path $OutputDir "PCLive.exe")).Length
Write-Host "  Output: $OutputDir" -ForegroundColor White
Write-Host ""

# 分类统计
$electronRuntime = $allFiles | Where-Object { $_.FullName -notlike "$ResourcesDir\*" }
$electronSize = ($electronRuntime | Measure-Object -Property Length -Sum).Sum
$appFiles = $allFiles | Where-Object { $_.FullName -like "$ResourcesDir\app\*" }
$appSize = ($appFiles | Measure-Object -Property Length -Sum).Sum

Write-Host "  Size breakdown:" -ForegroundColor White
Write-Host ("    Electron runtime:  " + [math]::Round($electronSize/1MB, 1).ToString().PadLeft(8) + " MB  (Chromium + FFmpeg + DLLs)") -ForegroundColor Gray
Write-Host ("    app/ (unpacked):   " + [math]::Round($appSize/1MB, 1).ToString().PadLeft(8) + " MB  (Frontend + Main Process + Runtime deps)") -ForegroundColor Gray
Write-Host "    ---------------------------------" -ForegroundColor DarkGray
Write-Host ("    TOTAL:             " + [math]::Round($totalSize/1MB, 1).ToString().PadLeft(8) + " MB") -ForegroundColor Green
Write-Host ""

# 列出输出文件
Write-Host "  Files in output:" -ForegroundColor White
Get-ChildItem $OutputDir -File | ForEach-Object {
    $mb = [math]::Round($_.Length/1MB, 2)
    Write-Host ("    " + $_.Name.PadRight(35) + $mb.ToString().PadLeft(8) + " MB") -ForegroundColor Gray
}
Write-Host "    resources/app/ (unpacked directory)" -ForegroundColor Gray
Write-Host ""

# 使用提示
Write-Host "  To distribute: compress the entire '$OutputName' folder into a .zip" -ForegroundColor Cyan
Write-Host "  To run:        double-click PCLive.exe" -ForegroundColor Cyan
Write-Host ""

# ================================================================
# 9. 生成版本信息文件
# ================================================================
# 实际 Electron 版本：从 dist\version 读取，避免硬编码与 node_modules 脱节
$electronVer = "unknown"
$electronVerFile = Join-Path $ElectronDir "version"
if (Test-Path $electronVerFile) { $electronVer = (Get-Content $electronVerFile -Raw).Trim() }
$buildInfo = @"
Build Date: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
Node.js:    $nodeVer
Electron:   $electronVer
App:        $($pkgJson.name) v$($pkgJson.version)
Mode:       Portable (no install required)
"@
# 与 package.json 保持同一编码约定：UTF-8 无 BOM。
# （PS 5.1 的 Out-File -Encoding utf8 会写入 BOM，同脚本里两套编码习惯是下次踩坑的温床）
$buildInfoPath = Join-Path $OutputDir "BUILD_INFO.txt"
[System.IO.File]::WriteAllText($buildInfoPath, $buildInfo, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "  BUILD_INFO.txt written" -ForegroundColor Gray
Write-Host "  Done!" -ForegroundColor Green