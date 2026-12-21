# PrismClash 项目约定

## Windows 默认编译方式

- 当用户要求「编译」「编译 exe」或进行构建验证时，**默认不打包 NSIS 安装包和 7z 便携包**，仅编译并生成 `dist\win-unpacked\PrismClash.exe`（使用 `electron-builder --dir`）。
- 推荐命令（Windows PowerShell）：
  ```powershell
  pnpm run build:service; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  pnpm run build:divert; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  pnpm run build:run; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  pnpm exec electron-vite build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  pnpm exec electron-builder --publish never --win --dir
  ```
- 仅当用户明确要求生成安装包（`setup.exe`）、便携包（`portable.7z`）或发布包时，才执行完整的 `pnpm run build:win`。
- 清理 `dist` 目录前注意不要误删非构建产物目录（如调试数据目录）。
