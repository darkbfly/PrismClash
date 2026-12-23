param(
    [switch]$FullPackage,
    [switch]$SkipNative,
    [switch]$KillRunning
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Set-Location -LiteralPath $PSScriptRoot

function Ensure-ModernNode {
    $minMajor = 18
    $currentVer = $null
    if (Get-Command node -ErrorAction SilentlyContinue) {
        $raw = (node -v 2>$null) -replace '^v', ''
        if ($raw -match '^(\d+)\.') {
            $currentVer = [int]$Matches[1]
        }
    }

    if ($currentVer -and $currentVer -ge $minMajor) {
        Write-Host "==> 使用 Node.js v$(node -v -replace '^v','')" -ForegroundColor DarkGray
        return
    }

    $candidates = @()
    if (Test-Path 'D:\nvm') {
        Get-ChildItem 'D:\nvm' -Directory -Filter 'v*' -ErrorAction SilentlyContinue | ForEach-Object {
            if ($_.Name -match '^v(\d+)\.(\d+)\.(\d+)') {
                $exe = Join-Path $_.FullName 'node.exe'
                if ((Test-Path -LiteralPath $exe) -and ([int]$Matches[1] -ge $minMajor)) {
                    $candidates += [PSCustomObject]@{
                        Dir     = $_.FullName
                        Version = [version]"$($Matches[1]).$($Matches[2]).$($Matches[3])"
                    }
                }
            }
        }
    }
    $piNodeDir = Join-Path $env:LOCALAPPDATA 'pi-node\current'
    if (Test-Path -LiteralPath (Join-Path $piNodeDir 'node.exe')) {
        $piRaw = (& (Join-Path $piNodeDir 'node.exe') -v 2>$null) -replace '^v', ''
        if ($piRaw -match '^(\d+)\.(\d+)\.(\d+)' -and [int]$Matches[1] -ge $minMajor) {
            $candidates += [PSCustomObject]@{
                Dir     = $piNodeDir
                Version = [version]"$($Matches[1]).$($Matches[2]).$($Matches[3])"
            }
        }
    }

    $picked = $candidates | Sort-Object Version -Descending | Select-Object -First 1
    if (-not $picked) {
        throw "当前 Node.js 版本过低（需要 >= v$minMajor），且未在 D:\nvm 或 pi-node 中找到可用版本。"
    }

    $env:PATH = "$($picked.Dir);$env:PATH"
    Write-Host "==> 当前默认 Node 版本过低，已临时切换为 $($picked.Dir) (v$($picked.Version))" -ForegroundColor Yellow
}

Ensure-ModernNode

# 避免 pnpm 11 在构建前自动触发 pnpm install 及 prepare 联网下载资源
if (-not $env:pnpm_config_verify_deps_before_run) {
    $env:pnpm_config_verify_deps_before_run = 'false'
}
if (-not $env:SKIP_PREPARE) {
    $env:SKIP_PREPARE = '1'
}

function Invoke-LocalBin {
    param(
        [string]$BinName,
        [string[]]$BinArgs
    )
    $localCmd = Join-Path $PSScriptRoot "node_modules\.bin\$BinName.cmd"
    if (Test-Path -LiteralPath $localCmd) {
        & $localCmd @BinArgs
    } else {
        pnpm exec $BinName @BinArgs
    }
}

$stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

function Run-Step {
    param(
        [string]$Title,
        [scriptblock]$Action
    )
    Write-Host "`n==> $Title" -ForegroundColor Cyan
    & $Action
    if ($LASTEXITCODE -ne 0) {
        throw "步骤失败（exit code = $LASTEXITCODE）: $Title"
    }
}

# 检查是否已有进程占用 dist\win-unpacked
$unpackedRoot = (Join-Path $PSScriptRoot 'dist\win-unpacked').ToLower()
$alwaysNames = @('PrismClash', 'prismclash-divert', 'prismclash-service', 'sparkle-service')
$sharedNames = @('mihomo', 'mihomo-alpha')
$restartPrismClashService = $false
$restartPrismClashApp = $false

if ($KillRunning -and (Get-Process -Name 'PrismClash' -ErrorAction SilentlyContinue)) {
    $restartPrismClashApp = $true
}

$svc = Get-Service -Name 'PrismClashService' -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -eq 'Running') {
    if ($KillRunning) {
        $restartPrismClashService = $true
        Write-Host "==> 正在停止系统服务 PrismClashService（编译完成后会自动重新启动）..." -ForegroundColor Yellow
        Stop-Service -Name 'PrismClashService' -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
    }
}

$running = @()
$running += Get-Process -Name $alwaysNames -ErrorAction SilentlyContinue
$running += Get-Process -Name $sharedNames -ErrorAction SilentlyContinue | Where-Object {
    # 仅匹配当前仓库 dist\win-unpacked 下的内核；权限受限无法读路径时也纳入提示/清理
    if (-not $_.Path) { return $true }
    $_.Path.ToLower().StartsWith($unpackedRoot)
}

if ($running) {
    if ($KillRunning) {
        Write-Host "==> 正在结束运行中的进程..." -ForegroundColor Yellow
        $running | Select-Object Name, Id | Format-Table -AutoSize
        $running | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
    } else {
        Write-Host "检测到以下进程正在运行，可能会锁定输出文件：" -ForegroundColor Yellow
        $running | Select-Object Name, Id | Format-Table -AutoSize
        Write-Host "请先退出 PrismClash，或使用 -KillRunning 参数自动结束。" -ForegroundColor Yellow
        exit 1
    }
}

# 停止占用 dist\win-unpacked 下 WinDivert64.sys 的内核驱动服务（仅在 -KillRunning 时自动执行）
$driver = Get-CimInstance Win32_SystemDriver -ErrorAction SilentlyContinue | Where-Object {
    $_.Name -like '*WinDivert*' -and $_.State -eq 'Running' -and $_.PathName -and $_.PathName.ToLower().Contains($unpackedRoot)
}
if ($driver) {
    if ($KillRunning) {
        foreach ($drv in $driver) {
            Write-Host "==> 正在停止内核驱动服务 $($drv.Name)（释放 WinDivert64.sys）..." -ForegroundColor Yellow
            & sc.exe stop $drv.Name | Out-Host
        }
        Start-Sleep -Seconds 1
    } else {
        Write-Host "检测到 WinDivert 驱动服务正在运行并锁定输出文件：" -ForegroundColor Yellow
        $driver | Select-Object Name, State, PathName | Format-Table -AutoSize
        Write-Host "请先在管理员 PowerShell 执行 sc.exe stop WinDivert，或使用 -KillRunning 参数。" -ForegroundColor Yellow
        exit 1
    }
}

if (-not $SkipNative) {
    Run-Step "编译 prismclash-service.exe" { node scripts/build-service.ts }
    Run-Step "编译 prismclash-divert.exe"  { node scripts/build-divert.ts }
    Run-Step "编译 prismclash-run.exe"     { node scripts/build-run.ts }
}

$electronBuilderArgs = @('--publish', 'never', '--win')
$localElectronDist = Join-Path $PSScriptRoot 'node_modules\electron\dist'
if (Test-Path -LiteralPath (Join-Path $localElectronDist 'electron.exe')) {
    Write-Host "==> 使用本地 Electron 目录：$localElectronDist（跳过联网下载）" -ForegroundColor DarkGray
    $electronBuilderArgs += "-c.electronDist=$localElectronDist"
}

if ($FullPackage) {
    Run-Step "编译 Electron 并打包 NSIS / 7z 安装包" {
        Invoke-LocalBin 'electron-vite' @('build')
        if ($LASTEXITCODE -ne 0) { return }
        Invoke-LocalBin 'electron-builder' $electronBuilderArgs
    }
} else {
    Run-Step "编译 Electron (electron-vite build)" { Invoke-LocalBin 'electron-vite' @('build') }
    Run-Step "生成未打包目录 (electron-builder --dir)" {
        $dirArgs = $electronBuilderArgs + '--dir'
        Invoke-LocalBin 'electron-builder' $dirArgs
    }
}

if ($restartPrismClashService) {
    Write-Host "`n==> 正在恢复启动系统服务 PrismClashService..." -ForegroundColor Cyan
    try {
        Start-Service -Name 'PrismClashService' -ErrorAction Stop
        Write-Host "    PrismClashService 已启动" -ForegroundColor Green
    } catch {
        Write-Host "    自动启动 PrismClashService 失败（请以管理员权限运行或手动启动）：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

if ($restartPrismClashApp) {
    $appExe = Join-Path $PSScriptRoot 'dist\win-unpacked\PrismClash.exe'
    if (Test-Path -LiteralPath $appExe) {
        Write-Host "`n==> 正在重新启动 PrismClash.exe..." -ForegroundColor Cyan
        Start-Process -FilePath $appExe -WorkingDirectory (Split-Path -Parent $appExe)
    }
}

$stopwatch.Stop()
Write-Host "`n==> 编译完成！耗时 $([math]::Round($stopwatch.Elapsed.TotalSeconds, 1)) 秒" -ForegroundColor Green

$outputs = @(
    'dist\win-unpacked\PrismClash.exe',
    'dist\win-unpacked\resources\files\prismclash-divert.exe',
    'dist\win-unpacked\resources\files\prismclash-run.exe',
    'dist\win-unpacked\resources\files\prismclash-service.exe'
)
foreach ($rel in $outputs) {
    $full = Join-Path $PSScriptRoot $rel
    if (Test-Path -LiteralPath $full) {
        $item = Get-Item -LiteralPath $full
        $sizeMB = [math]::Round($item.Length / 1MB, 2)
        Write-Host ("  - {0}  ({1} MB, {2})" -f $rel, $sizeMB, $item.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'))
    }
}
