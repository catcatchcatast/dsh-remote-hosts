# 2026-11-23 远程插件公开整理

远端主机重新加入时，已打开页面通过官方重连机制重新订阅会话事件、运行状态和工作区。覆盖断线时打开页面、恢复已有答题卡及单次答复。

远程会话目录在断线后通过官方会话服务刷新，读取期间发生的变化沿用官方合并逻辑。页面已收到完整目录时，首次连接直接使用该目录。支持批量投影的浏览器按会话、按原始序号接收完整状态变化。验收包括两页共享目录、迟到响应、控制序号回退，以及同一远端会话的可见正文和回复计时。

本候选整合官方 0.2.2-rc.5 接口适配、计划侧栏读取与预览生命周期修复。源码由已验收的接口与远程模块组成，两个公开包具有独立的更新版本号。

公开打包沿用单实例接口依赖，远程包将接口包声明为精确 peer dependency（由安装配置提供的依赖）。安装说明要求同时提供两个归档。构建输入模块保持源码身份，统一生成远程包内部模块。

自有代码使用 Apache-2.0，保留远程模块、输入历史、媒体辅助模块及 HTML 解析依赖的原始许可。官方计划读取测试夹具附带 DeepSeek MIT 原文。

私有运行记录、真实主机配置、个人目录和本机部署脚本在本地证据目录保存。已封存且未被公开入口引用的访客分享宿主文件含固定私网配置，因此从本次源码和安装包中排除。源码注释统一指向本公开记录，生成文件的来源路径使用仓库相对路径。


工作区行移动时，透明包装层允许鼠标命中可见行；保留原生行操作、排序和动画。

按工作区查看最近更新时，复用官方侧栏的会话订阅。切换选中行继续使用原有工作区顺序，成员更新时间变化时重新核对组序。单列表、工作区树和手动排序沿用官方实现。变更记录 CHG-20261125-095408-sidebar-hit-3a74d1f6。

切换会话时，侧栏电脑标签复用同一份目录的远端成员检查结果。本机标识直接识别，新增或移除远端会话及工作区仍会更新电脑状态。

Windows 桌面端现可通过远程主机设置重启本机或已连接的桌面端。复用现有鉴权连接和动态端口发现，在原登录桌面重新打开应用。

# 2026-12-01 远程预览、表格兼容与流消费停滞自愈对齐

- 对齐官方 `0.2.2-rc.5` `officeKit` 预览路由（`officeKit/render`、`officeKit/generation`），并在聊天正文支持点击 `file:///` 链接直接按当前会话归属打开侧栏文件预览，同时保留远端正文图片通过 `/api/remote-hosts/file-preview` 安全取图。
- 增加基于 `Proxy(NativeBlob)` 的侧栏 Excel 自定义数字格式兼容层（处理小数位 `0`/`#` 混排等 SSF 不支持格式），保持原生 `File` / `FormData` 的 `instanceof Blob` 语义完整。
- 清理已废弃的旧版外部额度查询路由。
- 在 `dsh-remote-hosts` 传输与前端冷路径增加零热路径开销的流消费停滞自愈（仅在未消费缓冲 `0 -> 1` 时惰性检测停滞，超时后取消服务端流、清空缓冲、写入脱敏诊断并按冷却与滑窗限流自动触发 `session.resync()`），辅以 `turn/start` / `turn/end` 运行态兜底及被动脱敏 `unhandledrejection` 记录。

# 2026-12-02 远程主机架构提效重构（原语 A/B/C + P9）

- 统一 `lazyCarrier` 传输健康状态机：远端服务端口拒连或流断连时立即切入 `reconnecting` / `offline`（不等待 SSH 隧道退出），并复用既有 `/api/browser-host-hub-rc1/streams` WebSocket 推送 `host/inventory`，消除侧栏与设置页的 4 秒高频 HTTP 轮询；多条聚合流共享单领导者指数退避门（0.5s→30s），人工重连或点选会话立即唤醒。
- 桌面端与固定端口 SSH 载体重构为单条 SSH 合并 `-L` 隧道与轻量读 `bootstrap-*.json`（持久化本地端口提示，不存凭据），消除远端冷启 Node 与二次握手。
- 新增 `BrowserHostHub` 物化目录仓库与磁盘索引缓存（`directory-cache.js`）：后端启动异步预热、冷启动渐进直出完整目录不截断、未脏权威主机内存直返避免重复扫盘，并修正离线回退误滤归档会话导致的条数漂移。
- Windows 桌面重启封装（`desktop-restart.mjs`）增加一次性预编译 DLL 缓存，消除每次重启重复编译耗时。

# 2026-12-02 关停手机端 + 纯桌面极致高效全链路重构（LOAD155）

- **方案 A 退役手机端**：常规运行时默认不加载、不打包 4 个纯手机端模块（`mobile-controller-compat-rc1`、`mobile-session-sync-rc1`、`mobile-stream-compat-rc1`、`file-upload-compat-rc1`），保留源码供 `DSH_INCLUDE_MOBILE=1` 与显式配置按需恢复；兼容已有配置中的空 `{}` 占位项；`mobile-interactions-compat-rc1` 在纯桌面模式仅保留跨主机审批/提问状态，不启额外 WebSocket 与桥接。彻底消除 24×7 每 5 秒全量 `session.list({})` 轮询及历史事件数组内存泄漏。
- **传输层与热更安全**：`http-carrier` 改为每主机复用单条 `/api/remote.mux` WebSocket 多路复用全部流（开流 0 RTT）；`lazyCarrier` 按失效实例去重并清理领导者中止监听，修复单次掉线触发多流退避雪崩；SSH 隧道去除 `-v` 并改为静默本地端口探活与快速失败；`BrowserHostHub` 修复 HMR 卸载旧载体时的 0ms 自旋死循环，改为受控退避与及时退出。
- **后端热路径与 Windows 启动提速**：`mobile-bootstrap-rc1` 将 Windows 19 次串行 PowerShell 调用合并为 1 次 Base64 UTF-8 批处理（彻底免疫中文 GBK 代码页偏差），且发布后立即退出 Worker 释放 V8 Isolate；`diagnostics` 改为内存环形缓冲 + 500ms 异步批量落盘；`directory-cache` 异步落盘 + 按组合 ID 索引实现 $O(1)$ 事件增量维护；`applyAggregateIncrement` 就地增量更新；`file-preview-cache` 元数据 LRU + `utimes` 节流；`html-resources` / `subagent-catalog` 有界并发。
- **前端零卡顿与压缩打包**：`InputRecall`、`workspace-path-menu`、`workspace-recency`、`model-catalog`、`chat-file-images`、`excel-format-compat` 与 `RemoteHostsSection` 全面消除流式输出期间的无效 React 重渲染、重复 `sessions.list` 扫描与 30 秒冗余轮询；开启 `minify: true` 后前端产物缩小 45%–47%。
