# BiliBiliLocalCacheManager

用于扫描、搜索、播放、导出和安全管理本地哔哩哔哩缓存的桌面应用。项目基于 Electron 44、内置 Chromium 和 React/TypeScript；桌面界面通过受限的 IPC 与独立 .NET 11 Host 通信，不在渲染进程中开放 Node.js。不再提供或维护独立 CLI，历史已发布产物保留。

## 需求与规划

[2026-09-22 桌面需求基线](docs/requirements/2026-09-22-desktop-baseline.md) 已经用户确认，配套有 [验收清单](docs/requirements/2026-09-22-desktop-acceptance.md)、[实施计划](docs/requirements/2026-09-22-desktop-implementation-plan.md) 和 [统一术语](CONTEXT.md)。CLI 退出、跨页/跨视频选择、分 P 回收站及转码确认已实现；实际自动验证、性能记录与仍待完成的真实桌面验收见 [实施记录](docs/requirements/2026-09-23-implementation-status.md)。实现不等于已经正式发布。

## 主要能力

- 从 `根目录/avid/分段目录/entry.json` 建立缓存索引，识别新版 DASH、中期 DASH、旧版 Lua 和混合结构。单个 `entry.json` 上限为 4 MiB（含 BOM）。扫描会跳过超限文件、链接元数据和带前导零的 AV 目录，在报告中列出原因并继续扫描其他条目。可读取但无法绑定物理身份的分 P 会显示原因并禁止移动。移入回收站前会重新核对目录身份和原始元数据指纹。
- 默认按标题、UP 主、Bvid 或 Avid 搜索，分 P 名称可选开启，并报告损坏条目、未完成分段和不可访问目录。AV 号支持 `42` 和 `av42` 两种输入。
- 对大缓存库使用带会话索引令牌的分页摘要；只有聚焦某条缓存时才分页解析分段和播放结构，列表采用有界虚拟渲染
- 视频与分 P 选择互斥；同一查询中跨页保留选择，分 P 可跨视频选择，并可查看完整已选清单
- 视频和分 P 表头的复选框作用于当前页，部分勾选时显示半选状态。搜索无匹配时，可清除搜索词并从当前索引恢复列表。
- 使用选定的系统默认播放器、mpv 或 VLC 播放，失败不自动更换；按列表和 P 序号准备，多项生成本地 UTF-8 M3U8，只启动一次播放器。系统默认播放要求已关联支持 M3U8 的程序
- 所有 MP4 导出统一为新批次/视频/分 P 目录，整批成功才发布且不覆盖旧内容。优先转封装，转码前需明确确认，可复用本次 Host 会话中有可信处理来源的导出产物。不同画质分别作为候选，只拼接所选画质内的分片。单文件 MP4 直接复制前检查容器及媒体流，需要可用的 FFprobe。
- 分别统计原始缓存、转码缓存和应用回收站占用。转码占用和预计可回收空间按同一次文件枚举计算，取消可中断目录枚举和逐文件保护检查。如果转码缓存根目录或其上级路径被普通文件占用，概览会显示测量警告，清理操作也会报告路径错误。实际清理时会重新核对文件和保护状态。
- 「存储概览」显示原始缓存和转码缓存所在磁盘对当前用户的可用空间。同一磁盘的余量只算一份。导出 MP4 前会再检查导出目录和转码缓存所在磁盘，任一处可用空间低于 1 GB（1,024 MB）时可取消或继续。读不到余量时显示未知。提醒不会触发清理，实际所需空间取决于媒体和处理方式。
- 整视频或所选分 P 可移入应用回收站、恢复和精确撤销。列表显示条目的恢复状态及原因，全选只勾选本页可恢复条目。Windows 永久清空需输入确认文字并复核完整集合
- 回收站条目标识超过整批清空预算时，可以分页查看并分批恢复。每次翻页会重新核对内容，此时清空按钮禁用。
- 只记住一个目录；新配置默认启动扫描，可关闭，已有配置保留原选择及历史缺省，存储统计与回收站按页面懒加载
- 设置转码产物保留期与容量上限，并执行非阻塞后台维护
- 导出包含运行时、设置摘要、FFmpeg、转码缓存统计和最近事件的诊断 ZIP。转码统计不可用时，该节记录脱敏后的原因并省略未知数值，其余信息仍可导出。最近事件会替换已知缓存路径、用户主目录、URL 与常见命名凭据。

## 桌面架构

Electron 44 自带运行所需的 Chromium，不依赖系统浏览器。桌面包还携带针对目标平台自包含发布的 .NET 11 Host，因此最终用户不需要安装 Node.js 或 .NET Runtime。

安全边界如下：

- `contextIsolation` 与渲染器 sandbox 启用，`nodeIntegration` 关闭。
- Preload 只暴露显式允许的 API；任意导航、窗口创建和权限请求默认拒绝。
- 渲染器资源通过只映射打包目录的 `blcm://` 自定义安全协议加载，不授予 `file://` 额外权限。
- 打包时关闭 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS` 和主进程调试参数，并限制应用只能从 ASAR 加载；Windows 包同时启用 ASAR 完整性校验。
- 缓存和媒体操作在独立 Host 进程中执行，主进程通过逐行 JSON RPC 调用。
- Host v3 响应在主进程边界做运行时结构校验；扫描返回有界问题明细，播放/导出返回结构化逐项失败。过期索引令牌不会触发隐式重扫，必须由用户显式重新扫描。
- 桌面应用仅支持单实例；第二次启动会聚焦已有窗口。
- Linux 构建固定使用 Chromium 的 X11/Ozone 后端；在 Wayland 桌面中依赖 XWayland 兼容层，不启用原生 Wayland 后端。

## 0.4.0 桌面发布目标

| 平台 | 架构与桌面环境 | 发布形式与范围 |
| --- | --- | --- |
| Windows 10 / 11 | x64 | 第一优先级，发布 NSIS 安装器与免安装 zip |
| Ubuntu 24.04 及更高版本 | x64，GNOME，XWayland | Linux 第一优先级，发布 deb |
| Debian 13 | x64，GNOME 或 KDE，XWayland | 目标支持，发布 deb |
| Fedora 43 | x64，至少 GNOME 或 KDE，XWayland | 目标支持，发布 rpm |

表中的桌面环境是兼容与发布目标；自动化覆盖范围和真实桌面会话测试的区别见“开发与验证”。

在真实机器或完整虚拟机上验证桌面兼容性时，按 [桌面兼容性验收清单](docs/desktop-compatibility.md) 记录结果。Fedora 43 至少选择 GNOME 或 KDE 之一完成整套检查。

以下环境不在支持承诺内：原生 Wayland 会话、Alpine/musl、NixOS、Flatpak、Linux ARM64、macOS，以及上表未列出的 Linux 桌面组合。Linux 用户必须能运行 XWayland；应用会显式选择 Chromium 的 X11/Ozone 后端。

### Linux 运行依赖与安全限制

Linux 桌面包内置 `linux-x64` 自包含 Host，但 **FFmpeg 不随 Linux 包分发**。deb 声明 `ffmpeg` 依赖，rpm 声明 Fedora 官方 `ffmpeg-free` 依赖。播放准备和 MP4 导出要求系统 `PATH` 中存在可执行的 `ffmpeg` 与 `ffprobe`，建议在启动前验证：

```bash
ffmpeg -version
ffprobe -version
```

Ubuntu 与 Debian 使用系统 `ffmpeg` 包；Fedora 43 的官方 `ffmpeg-free` 同时提供 `ffmpeg` 和 `ffprobe`，但支持的编解码器范围较窄。若媒体需要额外编解码器，请使用与系统包管理器兼容的可信软件源。

Linux 当前禁用不可逆删除：

- 桌面端不能永久清空应用回收站。
- 移入应用回收站、列出和恢复仍受支持。

这一限制会持续到 Unix 物理目录身份校验达到与 Windows 句柄绑定删除相同的安全保证。

## 可靠性与数据安全

扫描不会因为单个损坏条目中断，具体问题明细默认最多保留 100 条，统计总数不受此限制。

页面渲染异常时保留应用顶层的选择和后台任务跟踪，可重试显示当前页面或切换页面。整个界面或初始化异常的恢复由主进程核对：IPC 请求及原生对话框尚未结束时不能重载；重载不重试原操作，也不解除结果未知操作的核对要求。

确认弹窗会管理初始焦点、Tab/Shift+Tab 循环及关闭后的焦点恢复，并隔离后台快捷键；删除确认默认聚焦取消。缓存标题可用键盘打开分 P 详情，方向键和 Home/End 可跨虚拟列表中的未挂载行导航。

应用自身移动或恢复缓存后，可基于无扫描问题且完整覆盖目录的旧索引，仅重新扫描受影响的 AV 并捕获其分 P 身份；其它分 P 继续使用原身份，执行文件操作时仍重新验证。旧令牌立即失效，新索引原子发布。存在损坏、被过滤的未完成条目或缺少 metadata 等情况时回退完整扫描；手动刷新始终完整扫描，以发现外部文件变化。该优化不持久化文件操作授权，测量见 [查询与刷新性能记录](docs/query-performance.md)。

扫描进度区分目录扫描和分 P 身份校验，并展示已处理数量；没有真实百分比时显示不定进度。诊断 ZIP 的 `recent-events.json` 包含 `ScanTiming`，分别记录等待、索引构建、快照发布和首屏摘要耗时。默认 Host 在索引构建时绑定分 P 身份。不同缓存分布的测量方法与结果见 [查询与刷新性能记录](docs/query-performance.md)。

诊断页中的任务历史保留最近 30 天内的 100 项播放、导出和回收站操作，记录最终状态、成功/失败数量、已发布的输出路径及前 20 项失败明细。记录保存在 Electron 用户数据目录的 `task-history.json`，启动和读取/更新时清理过期记录；这与下次启动是否恢复缓存目录的设置独立。路径和失败明细仅保存在本机，不加入诊断 ZIP。异常退出后未确认的任务标记为“结果待核对”，不会从历史重试；播放成功表示已交给播放器，不表示已播放完成。历史文件损坏或来自较新版本时保留原文件，界面显示说明；写入失败不会改变已经取得的操作结果。

桌面展示扫描问题及定位入口。已枚举的分 P 目录在读取元数据时消失，会计入不可访问目录；目录仍在、仅缺少 `entry.json` 时继续跳过。播放失败可以仅重试未成功项目。导出失败或取消后会清理本批临时输出。如果文件被占用，或 Host 无法确认暂存目录的身份，可在操作明细中查看需要核对的位置。导出失败后可重试完整批次。长操作采用 10 分钟无进展超时，扫描、媒体处理与文件复制持续推进时可超过 10 分钟；取消与超时都会向 Host 发送取消请求。

取消请求不等于操作已经取消：桌面等待 Host 返回最终结果。30 秒仍无结果时显示“结果待确认”，继续跟踪且禁止重复执行有副作用的操作，不强制终止 Host。若 Host 退出导致结果无法确认，请先核对输出文件或缓存状态，再通过“已核对结果”解除限制；已提交的导出和已启动的播放仍按成功结果展示。

搜索保留 350 毫秒防抖，新查询会取消同一窗口的旧搜索。查询失败或取消后，如果列表保留了上次的结果，界面会标明结果来源。点击“重试查询”可重试当前条件和请求的页码。进度续期按固定阶段和计数器最高值判断，等待、重复、回退或其他请求的事件不续期。

播放准备和导出期间可以继续浏览、搜索、查看详情；任务仍使用提交时的索引和目标快照。新的副作用操作、重入和目录切换会被阻止。变更搜索条件、重扫或切换目录会清空界面选择，不改变已提交任务。

导出统一写入 `cache-export/视频标题_AV号/P001_分P名称.mp4`，重名批次使用 `cache-export (2)`。每批使用单独新建的暂存目录。Windows 在创建目录时取得句柄，Linux 通过父目录的本机文件系统事件核对创建过程，再持有目录句柄。若 Linux 无法核实创建事件，导出会停止并提示核对位置。在网络共享上，其他主机直接作出的变更可能无法通过本机事件观测。

分 P 在发布前校验失败时，整批回滚。即时报告和重启后的任务历史均可查看该项的标题、AV 号、分 P 和具体原因。运行中出现新的转码需求时，本批不发布，显示原因和影响，确认后重试完整批次。窗口绑定确认会话不能跨索引、跨目标或借用旧播放缓存绕过许可。没有可信处理来源的历史产物会安全重建。

播放列表及其转码产物的保护记录在重启后仍生效，期限至少 6 小时或队列总时长加 1 小时，不受会话 64 项保护上限影响。保护到期后按维护策略清理；暂停播放器超出期限时，应用无法通过系统文件关联获知实际播放位置。

播放准备期间，每分钟将本批已准备产物的保护期限续至至少 6 小时后；准备失败或取消后停止续期，但不缩短已有保护。交给播放器前重新计算整队播放保护。续期失败会停止本批准备，并展示原因，不启动播放器。

需要转封装的媒体写入当前用户的本地应用数据目录。桌面端默认保留 30 天、总空间上限 10 GB；清理只处理受管目录中的过期或超限产物，并保护正在生成、最近创建、最近复用和刚交给播放器的文件。产物根据处理配置、缓存结构、规范化源路径、大小和修改时间生成指纹；源媒体在处理期间发生变化时，本次结果会被丢弃。

Windows 使用仓库 `ffmpeg-bundle.json` 指定并校验的 FFmpeg bundle。Linux 始终把 FFmpeg 视为系统依赖，不下载 Windows bundle。

打包后的桌面应用在启动 Host 前会移除开发、测试、Host 路径、FFmpeg 下载覆盖以及 .NET 启动钩子/分析器等运行时注入变量；Windows 的本地 FFmpeg 归档覆盖也必须与内置清单的 SHA-256 匹配。这样，继承自启动终端的环境变量不能替换或注入打包应用执行的 Host 与 FFmpeg。

应用回收站使用版本化身份元数据。Windows 永久清理会进行物理句柄、卷与文件 ID 复核，并保留可恢复的清理日志直到删除提交；桌面端还要求永久清理请求显式绑定当前缓存根目录，并携带界面所显示的完整、非空条目集合。Core 会在取得同根目录跨进程变更锁后再次核对该集合；目录变化、列表过期、损坏、身份不匹配或未来 SchemaVersion 的条目都会使整批操作被安全拒绝。

新配置默认启用启动扫描；“记住缓存目录”与“启动时自动扫描”仍是独立选项。已有配置中的明确值和历史缺省不会被新默认值覆盖；旧版需要迁移确认的目录仍先由用户选择。没有已记住的有效目录时不会自行找目录扫描，保存的搜索词也不会绕过关闭启动扫描的选择。当前会话中已验证但不记住的目录可继续使用，下次启动时忘记。

## 项目结构

- `BiliBiliLocalCacheManager.Core/`：索引、搜索、扫描报告和安全删除逻辑
- `BiliBiliLocalCacheManager.Playback/`：缓存结构识别、媒体整理、FFmpeg 与产物生命周期
- `BiliBiliLocalCacheManager.Desktop/`：Electron 主进程、Preload、React 渲染器和前端测试
- `BiliBiliLocalCacheManager.Desktop.Host/`：桌面应用的 .NET JSON-lines Host
- `BiliBiliLocalCacheManager.Desktop.Host.Tests/`：桌面 Host 协议、持久化和诊断脱敏契约测试
- `BiliBiliLocalCacheManager.Core.Tests/`、`Playback.Tests/`：.NET 回归测试

## 开发与验证

开发环境：

- .NET SDK 11 或更高版本。仓库不锁定 SDK 版本，构建使用本机已安装的最新 SDK
- Node.js 24 与仓库锁定的 npm 依赖

验证 .NET 与 Electron：

```powershell
dotnet restore BiliBiliLocalCacheManager.slnx
dotnet build BiliBiliLocalCacheManager.slnx --configuration Release --no-restore
# Windows
dotnet test BiliBiliLocalCacheManager.slnx --configuration Release --no-build --filter "Category!=FFmpegIntegration"
# Linux
dotnet test BiliBiliLocalCacheManager.slnx --configuration Release --no-build --filter "Category!=FFmpegIntegration&Category!=WindowsOnly"

Push-Location BiliBiliLocalCacheManager.Desktop
npm ci
npm run check
Pop-Location
```

本地开发桌面应用：

```powershell
dotnet build BiliBiliLocalCacheManager.Desktop.Host/BiliBiliLocalCacheManager.Desktop.Host.csproj
Push-Location BiliBiliLocalCacheManager.Desktop
npm ci
npm run dev
Pop-Location
```

端到端测试使用锁定在项目中的 Playwright 和 Electron，不依赖 Codex 的运行环境。从干净 checkout 安装依赖后执行：

```powershell
npm --prefix BiliBiliLocalCacheManager.Desktop ci
npm --prefix BiliBiliLocalCacheManager.Desktop run test:e2e
```

默认构建 Host、Host 测试夹具和前端，并验证界面恢复、重启历史和键盘交互。重启历史用例会改动隔离目录内的暂存导出文件，触发真实的发布前校验失败。已有这些构建时可加 `-- --skip-build`。Linux 需要 X11/XWayland 或 `xvfb-run --auto-servernum`，以及可用的 Chromium sandbox。CI 在 Windows 和 Ubuntu/Xvfb 执行默认套件。日志、JSON 和截图位于 `artifacts/e2e/`，失败时上传 CI 产物；成功后清理合成缓存。大库验证可选 `-- --suite=requirements --count=10000`，不作为默认的机器耗时门槛。

Windows ZIP 安装包的 CI 自检会直接运行其中的单文件 Host，验证长路径下的扫描、移入、恢复和 MP4 导出。导出用例还会核对发布文件的字节，并验证损坏源文件触发回滚后暂存目录已清理、原有批次仍完整。本地发布使用 `-RunFfmpegIntegrationTests` 时也会执行这项媒体导出回归。

真实 FFmpeg 集成测试默认关闭。Windows 可从共享清单准备经过 SHA-256 校验的固定归档，然后显式运行：

```powershell
$archive = ./scripts/prepare-ffmpeg-integration.ps1 -EnvironmentFile ""
$env:BILIBILI_RUN_FFMPEG_INTEGRATION_TESTS = "1"
$env:BILIBILI_LOCAL_CACHE_MANAGER_FFMPEG_ARCHIVE_PATH = $archive
dotnet test BiliBiliLocalCacheManager.Playback.Tests/BiliBiliLocalCacheManager.Playback.Tests.csproj --configuration Release --filter "Category=FFmpegIntegration"
```

`.github/workflows/ci.yml` 使用最新的 .NET 11 SDK（`11.0.x`）与 Node.js 24 构建和测试 .NET/Electron，并在 Windows 2025 与 Ubuntu 24.04 runner 上分别打包、检查 Electron fuses、运行打包后自检。自检会加载真实渲染器、读取隔离设置、通过 Preload/IPC 调用内置 Host，并扫描一条临时缓存夹具。Ubuntu 24.04 还使用 Xvfb smoke 源码构建。Debian 13 与 Fedora 43 容器会分别安装实际 deb/rpm，再以 Xvfb smoke 强制 X11 路径。`ci-required` 汇总检查只有在隐私检查、完整构建/测试/打包矩阵和发行版安装包自检全部成功时才通过。真实 GNOME/KDE XWayland 会话可按桌面兼容性清单单独验证。

排查 .NET 测试失败时，在该次 GitHub Actions 运行的 Artifacts 中下载 `dotnet-test-results-<rid>-attempt-<n>`。各测试项目的 TRX 记录失败用例、断言和耗时。VSTest 检测到卡死并中止运行时，再查看 `Sequence_*.xml` 中标为 `Completed="False"` 的用例。报告保留 7 天。

## 下载与发布

正式发布覆盖 `win-x64` 与 `linux-x64`，必须在对应原生操作系统上构建，不支持从 Windows 交叉生成 Linux Electron 包。

- `BiliBiliLocalCacheManager-<版本>-windows-x64.exe`：Windows NSIS 桌面安装器
- `BiliBiliLocalCacheManager-<版本>-windows-x64.zip`：Windows 免安装桌面包
- `BiliBiliLocalCacheManager-<版本>-linux-x64.deb`：Linux deb 桌面包
- `BiliBiliLocalCacheManager-<版本>-linux-x64.rpm`：Linux rpm 桌面包
- `latest.yml` 和安装器的 `.exe.blockmap` 供 Windows NSIS 更新使用，也纳入发布校验值。
- `SHA256SUMS-<rid>.txt`：本地脚本生成的当前平台校验值；GitHub Release 会合并为 `SHA256SUMS.txt`

在设置中点击“检查更新”可查询最新正式版，启动时保持离线。Windows NSIS 安装版支持分步确认下载和重启安装，要求主程序和安装器均具有有效且一致的发布者签名。签名检查失败时请通过官方发布页手动更新。Windows ZIP、Linux DEB/RPM 和开发版可从设置打开发布页手动更新。

当前流水线没有仓库内置的代码签名证书；本地脚本与未配置发布密钥的 CI 所生成的 Windows 可执行文件默认未签名，可能触发 SmartScreen。维护者可通过 GitHub Actions secrets `WINDOWS_CSC_LINK` 与 `WINDOWS_CSC_KEY_PASSWORD` 提供 electron-builder 兼容的证书；一旦配置证书，构建会强制签名主程序、内置 Host 与安装器，签名失败即终止。SHA-256 校验值可检查下载完整性，但不能替代 Authenticode 发布者身份验证。

在当前原生平台生成对应产物：

```powershell
pwsh ./scripts/build-release.ps1 -Version 0.7.0
```

Windows Release 可加 `-RunFfmpegIntegrationTests`，该选项与 `-SkipTests` 互斥。产物写入 `artifacts/release/`。推送 `v0.6.0` 形式的正式标签会触发 `.github/workflows/release.yml`。Windows 与 Linux 包构建完成、更新元数据校验通过并生成 SHA-256 清单后，工作流直接发布 GitHub Latest。带 `-rc.1`、`-beta.1` 等后缀的标签发布为预览版。以前以正式标签发布的预览版仍可按验收流程晋升。[验收记录说明](docs/acceptance/README.md)

发布前必须同步更新 `Directory.Build.props`、`BiliBiliLocalCacheManager.Desktop/package.json` 和 `CHANGELOG.md` 中的版本信息。

## 许可证

本项目采用 [MIT License](LICENSE)。桌面发布产物包含许可证文本。

## 仓库历史与隐私说明

本公开仓库由原私有仓库的当前源码快照迁移而来。原私有仓库的历史元数据包含不应公开的个人隐私信息，因此公开迁移时删除旧历史并重新初始化。后续提交统一使用 GitHub `noreply` 邮箱，仓库检查会拒绝不符合要求的提交。
