# DSH Remote Hosts

在官方 DeepSeek Harness 界面中管理多台电脑的工作区、会话和文件。多机之间与手机端统一通过 **Tailscale 私有网 + HTTPS `58942` 标准多机网关** 直连，并复用同一套一次性 **二维码 / 配对链接 / `.dsh-pair.json` 配对文件** 完成配对。本次公开候选面向 **DSH 0.2.2-rc.5**，提供两个配套安装包。

| 安装包 | 功能 |
| --- | --- |
| `dsh-remote-hosts` 0.2.0-rc.2 | 标准 HTTPS `58942` 多机网关（Tailscale WhoIs 门禁、每设备 `peer` 密钥、防环路）、二维码/链接/文件一键配对、多机工作区与会话路由、扁平最近侧栏、文件预览与受控远程重启 |
| `dsh-runtime-interface` 0.1.0-rc.2 | 官方服务接口适配、多路复用 `/api/remote.mux` 传输、事件与身份转换，以及远程插件所需的公共能力 |

## 核心特性

- **统一 HTTPS `58942` 网关直连**：每台电脑监听本机 Tailscale IP 的 `58942` 端口（TLS 1.2+），经 Tailscale WhoIs + `allowedNodes` 白名单与每设备独立 `peer` 密钥鉴权，自动携带 `X-DSH-Gateway-Scope: local` 防环路。
- **二维码 / 配对链接 / 配对文件一键配对**：120 秒一次性 `peer` 级配对码（`dsh-peer://pair?...`），手机扫码、电脑粘贴链接或导入 `.dsh-pair.json` 文件即可自动换取密钥落盘并即刻上线，支持跨机为已连接的远端主机直接出码。
- **多机统一工作区与会话**：聚合多机工作区与会话目录，支持可读主机后缀 ID（`<id>__<host>`）、官方计划侧栏、智能体团队远程路由、受控远程重启、以及音视频/HTML/Word/Excel/大文档预览（7 天临时预览缓存自动回收）。

## 安装

使用官方 DSH 0.2.2-rc.5 的插件管理入口，将两个配套归档在同一次操作中添加到目标配置。需要 CLI 时，可在归档所在目录运行：

```powershell
dsh plugin --profile desktop add ./dsh-runtime-interface-0.1.0-rc.2.tgz ./dsh-remote-hosts-0.2.0-rc.2.tgz --ignore-scripts --node-linker=hoisted
```

Linux Web 服务将 `desktop` 替换为实际配置名称。接口包是远程包的精确配套依赖，安装或升级时两个归档应保持配套。热加载完成后，刷新客户端界面（`Ctrl+R`）即可加载新前端模块。

### 1. 配置持久历史标识（首次安装）

新配置首次启动前，为接口层生成一次持久历史标识（运行 `node -e "console.log(require('node:crypto').randomUUID())"`），填入该配置目录的 `cordis.patch.yml`：

```yaml
- id: runtime-interface
  config:
    historyEpoch:
      datasetId: "生成的 UUID"
      sequenceFormatGeneration: 4
      generation: 1
- id: remote-hosts
  config:
    modules:
      rc1-host-carriers:
        targets: []
      browser-host-hub-rc1: {}
      remote-hosts-settings-rc1: {}
```

升级现有配置时保留原有的 `historyEpoch`。

### 2. 开启本机 `58942` 标准 HTTPS 网关（被连端）

如需让其他电脑或手机连接本机：

1. 本机加入同一 Tailscale 网络，并运行 `tailscale cert <本机节点>.<tailnet>.ts.net` 生成 TLS 证书与私钥，保存到 `~/.dsh-mobile/gateway-tls/`。
2. 在本机 `~/.dsh/plugins/remote-hosts/targets.json` 中配置 `standardGateway`（或在桌面设置页启用）：
   ```json
   {
     "version": 1,
     "targets": [],
     "removed": [],
     "standardGateway": {
       "enabled": true,
       "host": "100.x.x.x",
       "port": 58942,
       "tagRemoteWorkspaces": true,
       "tlsCertFile": "~/.dsh-mobile/gateway-tls/<node>.ts.net.crt",
       "tlsKeyFile": "~/.dsh-mobile/gateway-tls/<node>.ts.net.key",
       "requireTailscale": true,
       "allowedNodes": ["<允许接入的 Tailscale 节点名>"],
       "authFile": "~/.dsh-mobile/gateway-auth.json"
     }
   }
   ```
   *(注：JSON 内路径请写实际绝对路径，`host` 填本机 Tailscale IP。)*
3. 在本机防火墙放行 Tailscale 网段（`100.64.0.0/10`）访问本机 TCP `58942` 端口。

### 3. 多机与手机配对连接

1. **在被连电脑上出码**：打开「设置 → 远程主机」，点击 **「配对设备（二维码 / 文件）」**（120 秒一次性有效）：
   - **手机端**：直接扫码即可自动接入；
   - **另一台电脑**：点击 **「复制配对链接」**（`dsh-peer://pair?...`）或 **「下载配对文件」**（导出 `<hostId>.dsh-pair.json`）。
2. **在发起连接电脑上接入**：确认本机 Tailscale 节点名已在对方 `allowedNodes` 白名单内，打开「设置 → 远程主机」→ 点击 **「添加主机」** → 粘贴配对链接或点击 **「导入配对文件」** 选中 `.dsh-pair.json` → 点击 **「配对并连接」**，后端会自动兑换 `peer` 密钥保存到 `~/.dsh-mobile/peer-keys/<id>.token` 并立即建立直连，无需重启。

MKV 按浏览器可解码格式生成临时预览副本，依赖目标电脑可用的 FFmpeg。Office 转换使用官方提供的 LibreOffice 能力。文件地址继续标识所属电脑及原路径。

## 开发与验证

使用 Node.js 24.21 或更新的 24.x、pnpm 11.19.0：

```sh
pnpm install
pnpm build
```

契约测试使用官方安装提供的 SDK。将 `DSH_OFFICIAL_021_ROOT` 设置为包含 `node_modules/@deepseek-ai/dsh/package.json` 的安装根目录，然后运行 `pnpm test`。该环境变量沿用现有接口层命名，当前测试目标为 0.2.2-rc.5。

`packages/remote-hosts/module-sources.json` 列出内嵌源码模块，由远程插件的构建脚本统一生成。公开目录含完整手写源码、前端构建产物和相对路径源码映射。

## 许可

自有代码沿用 Apache-2.0。第三方 MIT、Apache-2.0 和 BSD-2-Clause 原文与归属说明随源码和安装包保留。详见 LICENSE、NOTICE、THIRD-PARTY-NOTICES.md，以及远程包内的专项声明。

公开整理记录见 [docs/PUBLIC-CHANGES.md](docs/PUBLIC-CHANGES.md)。
