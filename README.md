# ZCode Context Window Slider（上下文窗口滑块）

ZCode 插件：**仅对当前会话临时**调整当前模型的上下文窗口（64K–1M，5 档：64000 / 128000 / 256000 / 512000 / 1000000）。

两种调法：

- **悬浮弹层**（需一次性 ZCode 补丁）：点输入框下方 `上下文 512K` 状态胶囊，就地弹出 5 个档位按钮，不开侧边栏。
- **侧边栏面板**（官方扩展 API，零风险兜底）：点胶囊或侧栏启动器打开滑块面板；补丁失效（如 ZCode 更新后）时自动回落到这个模式。

临时值只对当前会话生效：切换会话/模型、点「恢复原配置」、停用插件或重启 ZCode 都会自动恢复原配置。原理与限制详见 [context-window-slider/README.md](context-window-slider/README.md)。

## 仓库结构

仓库根目录即插件市场（含 `marketplace.json`）：

```
marketplace.json                  市场清单
context-window-slider/            插件源码
  .zcode-plugin/plugin.json       插件清单（commands / views / slots）
  extension/                      扩展主进程（配置适配器 + 本地服务）与侧边栏面板 UI
  bin/                            CLI 兜底工具（永久写入配置，慎用）
  asar-patch/                     一次性 app.asar 补丁（悬浮弹层）与回滚脚本
```

## 在另一台电脑安装

前提：已安装 ZCode；Node.js（仅打补丁步骤需要）。

1. 克隆本仓库到任意位置，例如 `D:\zcode-context-window-slider`：

   ```
   git clone <仓库地址> D:\zcode-context-window-slider
   ```

2. 在 ZCode 打开 **插件市场 → 添加 → 添加插件市场**，粘贴克隆目录的路径。
3. 在市场里找到 **上下文窗口滑块**（Context Window Slider），点击安装。
4. 打开任意会话，确认输入框下方出现 `上下文 512K` 胶囊——侧边栏模式即可使用。
5. 要启用悬浮弹层：
   - 完全退出 ZCode（含托盘）；
   - **以管理员身份**运行补丁：右键 `context-window-slider\asar-patch\apply-popover-patch.cmd` → 「以管理员身份运行」（或在管理员命令窗口里执行 `node apply-popover-patch.mjs --apply`）。补丁要覆写 `Program Files` 下的 `app.asar`，普通权限会写入失败；
   - 重开 ZCode，点胶囊就地弹出档位按钮。

补丁脚本自动识别 ZCode 安装目录（`%PROGRAMFILES%`、`%LOCALAPPDATA%\Programs`、`D:\Program Files` 等）；识别不到时可显式指定：

```
node apply-popover-patch.mjs --zcode-dir "C:\Path\To\ZCode"          # 预览（dry-run，不改任何东西）
node apply-popover-patch.mjs --zcode-dir "C:\Path\To\ZCode" --apply  # 应用
```

应用前会自动把原 `app.asar` / `app.asar.unpacked` 备份为 `*.popover-bak`；回滚运行 `rollback-popover-patch.cmd`。脚本可重复运行（已打过补丁时自动跳过已改部分，幂等安全）。

## 更新

- ZCode 更新后，插件与侧边栏模式照常工作；悬浮弹层可能因新版本覆盖 `app.asar` 而失效，重跑一次 apply 脚本即可。
- 拉取新的插件代码后：在市场页刷新该市场，再对插件点更新。

## 注意

- 补丁修改 `app.asar`（放宽 shell CSP 放行 `http://127.0.0.1:52318` + 注入 `renderer/assets/ctx-popover.js`），属客户端侧改动，随时可回滚。
- 打补丁与回滚都要写 `Program Files` 下的文件，**必须管理员权限**：普通双击会写入失败（EPERM），悬浮弹层打不上，插件自动降级为侧边栏模式（功能不受影响，只是没有就地弹层）。
- 临时上下文窗口是客户端侧预算设置，不会改变服务端模型的真实上限。
- 个人插件，非 ZCode 官方产品。