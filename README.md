# PrismClash

<h3 align="center">基于 <a href="https://github.com/xishang0128/sparkle">Sparkle</a> 定制的 <a href="https://github.com/MetaCubeX/mihomo">Mihomo</a> GUI</h3>

<p align="center">
  <a href="https://github.com/darkbfly/PrismClash"><img src="https://img.shields.io/badge/PrismClash-GitHub-blue?logo=github"></a>
  <a href="https://github.com/MetaCubeX/mihomo"><img src="https://img.shields.io/badge/Core-Mihomo-informational"></a>
</p>

## 特性

- [x] **多端口订阅隔离**：可为不同订阅创建独立 Mihomo 实例与监听端口
- [x] **WinDivert 进程分流**（Windows）：无需开启系统代理或 Tun，直接按进程名/路径/目录通配符将指定程序（含子进程）流量导向目标端口，支持 IPv4 / IPv6
- [x] **规则级实时统计**：每条代理分流规则支持独立开关展示蓝色速度曲线图（默认关闭）、总流量、TCP/UDP 连接数、命中进程数及最近连接目标
- [x] **本地备份与 WebDAV 备份**：支持一键导出/导入本地 `.zip` 配置备份（兼容原版 Sparkle 备份格式），同时保留 WebDAV 云端备份与恢复
- [x] **默认管理员运行**（Windows）：打包产物内嵌 `requireAdministrator`，开箱支持 WinDivert 与 Tun 等高权限功能
- [x] 开箱即用，内置稳定版和预览版 Mihomo 内核
- [x] 多种配色主题可选，强大的覆写与 Sub-Store 集成

## 开发

本项目为基于 Sparkle 的定制分支，欢迎自行 fork 使用或修改。

### 环境要求

- **Node.js**: >= 20.0.0 (推荐使用 LTS 版本)
- **pnpm**: >= 9.0.0 (必需)
- **Git**: 最新版本

### 技术架构

PrismClash 基于 Electron + React + TypeScript 构建，Windows 进程分流 Sidecar 使用 Go + WinDivert 构建。

#### 前端技术栈

- **React 19** - 用户界面框架
- **TypeScript** - 类型安全的 JavaScript
- **HeroUI (NextUI)** - UI 组件库
- **Tailwind CSS** - 原子化 CSS 框架
- **Monaco Editor** - 代码编辑器

#### 后端技术栈

- **Electron** - 应用主进程
- **Mihomo Core** - 代理内核
- **WinDivert Sidecar** (`native/divert`) - Windows 进程级流量分流（Go）
- **sysproxy-go** - 系统代理集成

### 快速开始

1. **克隆项目**

```bash
git clone https://github.com/darkbfly/PrismClash.git
cd PrismClash
```

2. **安装依赖**

```bash
pnpm install
```

3. **处理 Electron 安装问题**（如果遇到 pnpm dev 等命令无法成功运行）

```bash
# 如果 Electron 没有正确安装，执行以下命令
cd node_modules/electron
node install.js
cd ../..
```

4. **启动开发服务器**

```bash
pnpm dev
```

### 注意事项

windows 开发时可能会出现页面白屏，关闭 tun（虚拟网卡）即可

### 项目结构

```
PrismClash/
├── src/
│   ├── main/               # Electron 主进程
│   │   ├── core/           # 内核与多实例管理
│   │   ├── config/         # 配置管理
│   │   ├── resolve/        # 托盘、备份、Webhook 等解析器
│   │   ├── sys/            # 系统集成（含 WinDivert 调度）
│   │   └── utils/          # 工具函数
│   ├── renderer/           # Electron 渲染进程（前端界面）
│   │   ├── src/
│   │   │   ├── assets/     # 静态资源
│   │   │   ├── components/ # React 组件
│   │   │   ├── pages/      # 页面组件（含多端口实例、进程分流）
│   │   │   ├── hooks/      # 自定义 hooks
│   │   │   ├── routes/     # 路由配置
│   │   │   └── utils/      # 前端工具
│   │   └── index.html      # 渲染进程入口 HTML
│   ├── preload/            # Electron 预加载脚本（进程间通信桥梁）
│   │   ├── index.ts        # 预加载脚本主文件
│   │   └── index.d.ts      # 预加载脚本类型定义
│   └── shared/             # 共享资源
│       └── types           # 全局类型定义
├── native/
│   └── divert/             # Go + WinDivert 进程分流 Sidecar
├── scripts/                # 构建与工具脚本
├── resources/              # 运行时图标与资源文件
├── build/                  # 打包图标与安装器配置
├── extra/                  # 额外资源（内核、Sidecar）
├── dist/                   # 构建输出目录
├── build-exe.ps1           # Windows 快捷编译脚本
├── electron-builder.yml    # 打包配置
├── package.json            # 项目配置
└── README.md               # 项目说明
```

### 可用脚本

#### 开发命令

- `pnpm dev` - 启动开发服务器（前端热重载，后端需要手动重启）
- `pnpm typecheck` - TypeScript 类型检查
- `pnpm typecheck:node` - 主进程类型检查
- `pnpm typecheck:web` - 渲染进程类型检查
- `pnpm lint` - 运行代码检查
- `pnpm format` - 格式化代码

#### 构建命令

- `.\build-exe.ps1` - **Windows 推荐**：仅编译生成 `dist\win-unpacked\PrismClash.exe`（自动检测并切换 `Node >= 18`）
  - `-SkipNative`：跳过 Go service / divert 编译（仅改前端或主进程时提速）
  - `-KillRunning`：自动结束正在运行的 `PrismClash` / `divert` / `service` / `mihomo` 进程
  - `-FullPackage`：执行完整打包（NSIS 安装包 + 7z 便携包）
- `pnpm build:service` - 编译 Windows 服务 `prismclash-service.exe`
- `pnpm build:divert` - 编译 WinDivert Sidecar `prismclash-divert.exe`
- `pnpm build:win` - 构建 Windows 完整安装包与便携包
- `pnpm build:mac` - 构建 macOS 版本
- `pnpm build:linux` - 构建 Linux 版本

#### 其他命令

- `pnpm prepare` - 准备构建环境
- `pnpm postinstall` - 安装 Electron 依赖

### 构建发布

#### 环境准备

根据目标平台准备相应的构建环境：

**Windows 构建：**

```bash
pnpm build:win
```

**macOS 构建：**

```bash
pnpm build:mac
```

**Linux 构建：**

```bash
pnpm build:linux
```

**Linux 系统内核构建：**

```bash
export SPARKLE_SYSTEM_CORE=1
# 可选：默认值为 /usr/bin/sparkle-service
export SPARKLE_SYSTEM_SERVICE=/usr/bin/sparkle-service
pnpm install
pnpm build:linux
```

`SPARKLE_SYSTEM_CORE=1` 默认使用 `/usr/bin/mihomo`，也可指定绝对路径；服务默认使用 `/usr/bin/sparkle-service`。

此模式不下载或打包外部资源，也不引用项目的 pre/postinstall（electron-builder 默认脚本除外）。资源由发行版拆分包提供；服务仅保留连接和初始化，生命周期交由 init 系统管理。

**指定架构：**

```bash
pnpm build:win --x64/--arm64
pnpm build:mac --arm64/--x64
pnpm build:linux --x64/--arm64
```

**指定产物类型：**

```bash
pnpm build:win 7z/nsis
pnpm build:linux deb/rpm/pacman
pnpm build:mac pkg/dmg
```

**指定架构和产物类型：**

```bash
pnpm build:win 7z --x64
pnpm build:mac pkg --arm64
pnpm build:linux deb --x64
```

#### 构建产物

- **Windows**: `.exe` 安装包和 `.7z` 便携版
- **macOS**: `.pkg` 安装包
- **Linux**: `.deb`、`.rpm`、`.pkg.tar.zst(pacman)` 等格式

### 常见问题

#### 包管理器要求

本项目使用 pnpm 作为包管理器。

确保使用 pnpm 9.0.0 或更高版本：

```bash
pnpm --version
```

#### Node.js 版本要求

确保使用 Node.js 20.0.0 或更高版本：

```bash
node --version
```

#### 开发环境问题

- 确保 Node.js 版本 >= 20.0.0
- 使用 pnpm 进行依赖管理

### 贡献指南

1. Fork 本仓库
2. 创建功能分支 (`git checkout -b feature/AmazingFeature`)
3. 提交更改 (`git commit -m 'Add some AmazingFeature'`)
4. 推送分支 (`git push origin feature/AmazingFeature`)
5. 创建 Pull Request

### 开发注意事项

- 请确保代码通过 ESLint 检查
- 提交前运行 `pnpm format` 格式化代码
- 遵循现有的代码风格和命名规范
- 添加新功能时请更新相关文档
- 主进程代码修改后需要重启开发服务器
- 渲染进程代码支持热重载
- 所有命令都使用 pnpm 执行
- 修改类型定义后需要重启 TypeScript 服务
- 预加载脚本修改后需要重启应用

## 致谢

本项目基于 [Sparkle](https://github.com/xishang0128/sparkle) 二次开发，感谢原作者及 [Mihomo](https://github.com/MetaCubeX/mihomo) 社区的贡献。
