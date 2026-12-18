# Context Window Slider（上下文窗口滑块）

在 ZCode 中**仅对当前会话临时**调整当前模型的上下文窗口（64K–1M，5 档）。输入框下方有 `上下文 512K` 状态胶囊，两种调法：

- **悬浮弹层模式**（v0.3.0，需一次性 ZCode 补丁）：点胶囊就地弹出 5 个档位按钮，**不开侧边栏**。
- **侧边栏模式**（官方扩展 API，零风险兜底）：点胶囊或侧栏启动器打开滑块面板。补丁失效（如 ZCode 更新后）时自动回落到这个模式。

## 功能

- **当前会话临时生效**（v0.2.0）
  - 拖动滑块后，把当前会话正在使用的模型 `contextWindow` 临时写入 `provider_config.json`，约 1 秒内对新请求生效。
  - 写入前会记录该模型原来的配置快照；切换会话、切换模型、点击“恢复原配置”、停用/更新插件或重启 ZCode 时，自动恢复原配置（不会永久改掉模型设置）。
  - 同一会话内切换模型或重新聚焦时，会恢复并重新应用到当前聚焦会话对应的模型；每个会话的临时档位只保存在插件内存中（重启即失效）。
  - 异常退出有兜底：临时覆盖前会把快照写入插件数据目录的 `temp-state.json`，下次激活插件时先恢复原配置。
- **状态胶囊**（`composer.status`）：显示当前会话模型的上下文窗口；临时生效时显示 `上下文 256K·临时`，自动跟随会话/模型/配置变化。
- **悬浮档位弹层**（v0.3.0）：点状态胶囊，在输入框旁就地弹出档位按钮卡片（`64K / 128K / 256K / 512K / 1M`，含当前模型、临时标记、恢复按钮），通过插件内的本地服务（`127.0.0.1:52318`）读写、复用同一套临时配置逻辑。需一次性 ZCode 补丁（见“悬浮弹层补丁”）。
- **滑块面板**（扩展 view，侧边栏兜底）：与“思考强度”滑块同款视觉，5 个档位：`64K / 128K / 256K / 512K / 1M`（64000 / 128000 / 256000 / 512000 / 1000000 tokens）。
- **恢复原配置**：取消当前会话的临时覆盖，恢复模型原有配置（包括模型原本就有的自定义覆盖）。
- CLI 兜底：`node bin/context-window.mjs list|get|set|reset ...`（注意：CLI 直接修改模型配置，是永久写入，不是会话临时）。

## 原理与限制

- 修改的是 `~/.zcode/v2/provider_config.json` 中 `config.modelConfigRules.providerModelRules[]` 对应 `providerId + modelId` 规则的 `config.properties.contextWindow`。
- ZCode host 与 agent runtime 都以约 1 秒间隔轮询该文件；写入后约 1 秒内下一次模型请求即采用新的上下文预算 / 自动压缩阈值，无需重启 ZCode。
- **限制**：ZCode 4.2.1 没有“会话级 contextWindow”字段，模型配置本质上是全局的。因此临时值只会在当前聚焦会话期间写入；如果此时有另一个会话**同时运行**并共用同一个模型，它也会看到这个临时值（切换焦点后立即恢复原值）。单会话/顺序使用不受影响。
- **侧边栏模式**通过官方扩展 API（`extension.engines.zcode: "^1.4.0"`、`commands`、`views`、`slots`）实现，不修改 `app.asar`，ZCode 更新后照常工作。
- **悬浮弹层模式**需要一次性修改 `app.asar`（放宽 shell CSP 的 `connect-src` + 注入 `renderer/assets/ctx-popover.js`）。ZCode 更新会覆盖该补丁 → 悬浮弹层失效，但插件本身与侧边栏模式仍在；重新跑一次 apply 脚本即可恢复。
- 这是客户端侧预算，不会改变服务端模型的真实上限。

## 悬浮弹层补丁（一次性）

补丁脚本在 `asar-patch/`，做三件事：放宽 shell CSP 放行 `http://127.0.0.1:52318`、向 `renderer/index.html` 注入 `ctx-popover.js`、把 `ctx-popover.js` 放进 `renderer/assets/`；重打包时**保留全部解包的原生模块**（sharp / node-pty / keyring 等 `.node/.dll/.exe`；脚本按实际数量统计并校验）。ZCode 的 asar 完整性校验 fuse 已禁用，重打包安全。

- 预览（不改任何东西）：`node asar-patch/apply-popover-patch.mjs`
- 应用（**先完全退出 ZCode**，含托盘；**需管理员权限**——补丁覆写 `Program Files` 下的 `app.asar`，普通权限会 EPERM 写入失败、弹层打不上并自动降级侧边栏）：右键「以管理员身份运行」`asar-patch/apply-popover-patch.cmd`，或在管理员命令窗口执行 `node asar-patch/apply-popover-patch.mjs --apply`
- 脚本自动识别 ZCode 安装目录（`%PROGRAMFILES%`、`%LOCALAPPDATA%\Programs`、`D:\Program Files` 等）；识别不到时用 `--zcode-dir "C:\Path\To\ZCode"` 或环境变量 `ZCODE_DIR` 指定。需要 Node.js（首次运行自动安装 `@electron/asar`）。
- 回滚：同样需管理员权限——右键「以管理员身份运行」`asar-patch/rollback-popover-patch.cmd`（从 `app.asar.popover-bak` 还原）
- 应用前会自动把原 `app.asar` / `app.asar.unpacked` 备份为 `*.popover-bak`。

## 安装（任意电脑）

仓库根目录即插件市场（含 `marketplace.json`）。在目标电脑上：

1. 克隆本仓库（或拷贝整个目录）到任意位置，例如 `D:\zcode-context-window-slider`。
2. 打开 **插件市场 → 添加 → 添加插件市场**，粘贴该目录路径。
3. 在市场里找到 **上下文窗口滑块**，点击安装（安装后可在 **设置 → 插件** 管理）。
4. 打开任意会话，输入框下方状态栏出现 `上下文 512K` 胶囊。
5. **要悬浮弹层**：完全退出 ZCode（含托盘）→ **以管理员身份**运行 `asar-patch\apply-popover-patch.cmd`（右键→以管理员身份运行；需 Node.js；自动识别 ZCode 安装目录。普通权限写不进 `Program Files` 下的 `app.asar`，会失败并降级侧边栏）→ 重开 ZCode，点胶囊就地弹出档位按钮。
6. **不打补丁也能用**：点胶囊或侧栏启动器打开侧边栏滑块面板（官方 API，零风险）。
7. 切换到另一个会话再切回来，或点“恢复原配置”，可验证原配置会自动恢复。

若扩展 API 版本不兼容或未加载，在 **设置 → 插件 → 扩展日志** 查看 `context-window-slider` 的日志/问题。

## 更新适配

- ZCode 更新后插件保持安装；扩展 API 不兼容时 host 会给出 `incompatible` 提示，只需按新 API 调整 `plugin.json` 的 `engines.zcode` 或适配 `extension/main.mjs`。
- 如果 ZCode 修改了 `provider_config.json` 的 schema（当前校验 `schemaVersion === 1`），面板会显示读取错误并拒绝写入，不会破坏配置；按新 schema 更新 `extension/config-adapter.mjs` 即可。
- 如果 UI 结构或扩展 API 变化，只需更新插件源文件并提升 `.zcode-plugin/plugin.json` 的 `version`，在市场页刷新该市场后点击更新。

## 开发与验证

- 本地语法/适配器测试（在源码目录执行）：
  - `node --check extension/config-adapter.mjs`
  - `node --check extension/main.mjs`
  - `node bin/context-window.mjs list`
- 修改档位：编辑 `extension/config-adapter.mjs` 中的 `LEVELS`，同步更新 `extension/view/index.html` 的 `DEFAULT_LEVELS`（面板首次加载会以主进程返回的 `levels` 为准）。
