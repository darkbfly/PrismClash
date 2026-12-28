# PrismClash 项目约定

## Windows 默认编译方式

- 当用户要求「编译」「编译 exe」或进行构建验证时，**默认不打包 NSIS 安装包和 7z 便携包**，仅编译并生成 `dist\win-unpacked\PrismClash.exe`（使用 `electron-builder --dir`）。
- **跳过资源重复下载**：本地 `extra/` 资源已齐全时，构建原生 sidecar 优先直接调用 `node scripts/build-*.ts`，避免 `pnpm run` 触发 `postinstall`/`prepare` 重复下载；如需通过 `pnpm` 执行构建脚本，先设置 `$env:SKIP_PREPARE = '1'`（仅首次拉取仓库或需更新内置 mihomo/geo 资源时不设该变量）。
- 推荐命令（Windows PowerShell）：
  ```powershell
  $env:SKIP_PREPARE = '1'
  node scripts/build-service.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  node scripts/build-divert.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  node scripts/build-run.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  pnpm exec electron-vite build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  pnpm exec electron-builder --publish never --win --dir
  ```
- 仅修改 `native/divert` 并做快速验证时，直接执行 `node scripts/build-divert.ts`（如需跑单测则在 `native/divert` 下执行 `go test ./...`）。
- 仅当用户明确要求生成安装包（`setup.exe`）、便携包（`portable.7z`）或发布包时，才执行完整的 `pnpm run build:win`。
- 清理 `dist` 目录前注意不要误删非构建产物目录（如调试数据目录）。
