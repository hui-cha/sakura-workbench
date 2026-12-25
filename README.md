# OpenCode Agent 工作台

一个 Rust 本地 Web 工具，用来查看 OpenCode 共享服务里各个 Agent 正在做什么，以及直接回复会话。

这是个人项目，Git 远端仅用于在自己的电脑之间同步工作台代码。开发和提交前请遵循 [仓库规约](AGENTS.md)。

## 启动

需要 Rust/Cargo 和 `PATH` 中可用的 OpenCode V2 CLI。Windows 可直接在 PowerShell 启动，无需 WSL。

在仓库目录里运行：

```powershell
cargo run --locked
```

等终端打印工作台地址后，浏览器打开 <http://127.0.0.1:8787>。如果端口已被占用，可以停止旧实例后重启，或运行 `cargo run --locked -- 8788` 并访问 <http://127.0.0.1:8788>。收件箱、协作任务和定时任务按端口保存；继续使用原端口可读取原有记录。用 `Ctrl+C` 停止。

如果页面打开后提示 OpenCode 连接失败，在终端运行 `opencode api get /api/info` 检查共享服务。若报告共享服务未运行，运行 `opencode service start` 后再刷新页面。

如果启动或保存时提示数据目录「拒绝访问」，检查 `OPENCODE_BOARD_DATA_DIR` 是否指向当前进程可写的目录。Windows PowerShell 中可在启动前用 `$env:OPENCODE_BOARD_DATA_DIR = Join-Path $env:LOCALAPPDATA 'sakura-workbench'` 指定一个本地目录。更改目录后，工作台会从新目录读取记录。

## 看板范围

- 「协作任务」从独立表单创建，可不关联目录，也可关联多个普通目录或 Git 仓库。主 Agent 按目标规划角色、目录和依赖，确认后派工，再由独立会话验收。已有工作区记忆按关联目录带入；任务卡中的共享记录保存在本地 `collaboration-{port}.json`，后续角色会读到，也可指定角色优先接收。未分配目录的角色使用 `collaboration-{port}.work/` 下的任务专用目录。暂停只影响后续派工；返工由用户决定。
- 每项协作任务有独立讨论板，顶部显示角色进度、依赖与停工原因。主人可「发布并提醒」或「仅发布」；Agent 可用 `request` 请同伴答复，普通进度不主动提醒。指定角色尚未派工时，主 Agent 可先说明现状；已派工角色空闲且无排队消息时，才收到讨论轮次。每板最多 120 条；验收通过 30 天后自动清理，未验收任务的讨论话题 90 天未更新也会清理。任务卡可手动清理留言，验收、阻塞提问和 OpenCode 会话记录独立保留。
- 「讨论设置」里的「允许 Agent 自动确认约定」按任务保存，默认关闭。开启后，主 Agent 或话题发起的角色可在相关角色明确同意后标记约定，并留下确认人和依据。此设置不改变任务审批或权限。

要让 Agent 在执行中使用讨论板，在 OpenCode V2 的用户插件目录安装随仓库提供的插件（浏览器端讨论板无需插件）：

Linux/macOS：

```sh
mkdir -p "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins"
install -m 644 plugins/sakura-discussion-board.mjs "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/sakura-discussion-board.js"
```

Windows（PowerShell）：

```powershell
$configHome = if ($env:XDG_CONFIG_HOME) { $env:XDG_CONFIG_HOME } else { Join-Path $HOME '.config' }
$pluginDir = Join-Path $configHome 'opencode\plugins'
New-Item -ItemType Directory -Force $pluginDir | Out-Null
Copy-Item plugins/sakura-discussion-board.mjs (Join-Path $pluginDir 'sakura-discussion-board.js')
```

已经打开的 OpenCode 位置可用 `/reload` 重新加载插件。
- 顶部「收件箱」汇总待授权、待回答的会话，以及最近收到的 100 条本轮完成／失败事件。待处理事项会在 OpenCode 处理后移除；完成／失败记录保存在本机 `inbox-{port}.json`，已读状态保存在当前浏览器。工作台未收到的事件不会补记，断线和休眠本身不会记为失败。

- 「记忆本」把个人和工作区记忆按条保存在 `~/.local/share/opencode-agent-board/memory/`（Windows 上为 `%USERPROFILE%\.local\share\opencode-agent-board\memory\`，也支持 `OPENCODE_BOARD_DATA_DIR`）。每个 `mem_*.md` 的文件头是 `---` 包围的 JSON 元数据，下面是 Markdown 正文。聊天中的「引用记忆」只附加到下一条发送的消息；附加内容会进入 OpenCode 会话上下文，删除本地条目不会改写已发消息。

- 「任务调度 → 定时任务」可按浏览器显示的时区创建一次性、每日或每周任务。工作台运行时，每次触发会在指定工作区用所选模型开启独立会话；上一轮未结束时跳过本次触发。关闭浏览器不影响调度，工作台停止时错过的时间不会补跑。任务定义和最近执行状态保存在 `~/.local/share/opencode-agent-board/`（Windows 上为 `%USERPROFILE%\.local\share\opencode-agent-board\`，可用 `OPENCODE_BOARD_DATA_DIR` 指定其他目录）。

- 点「新建会话」可浏览本机目录、粘贴绝对路径或 `~/` 路径跳转，也可在当前目录创建文件夹。Windows 上可点盘符切换磁盘，也可直接输入 `D:` 跳到该盘根目录。选择默认模型或搜索该目录可用的模型后，创建会打开空白会话，发送第一条消息才开始运行。

- 可按工作区筛选。会话按创建时间固定排序，状态直接显示在卡片上。过去 72 小时内有对话执行记录的空闲会话显示「等你继续」，其余空闲会话归为「其他会话」，可勾选或搜索查看。当前打开的会话在筛选和刷新时保留。
- 点击会话卡片左侧的箭头展开子 Agent；子 Agent 缩进显示，卡片及详情标注父会话。搜索和活动筛选会展开匹配项的父级。
- 卡片通过 OpenCode 事件显示推理、生成回复、编辑文件、运行命令等阶段；部分工具会显示目标文件或任务描述。未收到阶段信号时不推测。
- 顶部每约 3 秒采样本机 CPU、内存和 OpenCode 共享服务进程的 CPU 与常驻内存。进程指标不包含其子进程，远端模型的 CPU、GPU 和内存不在本机采样范围内。
- 卡片显示当前模型和会话累计输入／输出 Token；详情还显示推理和缓存读写。切换过模型的会话，其累计 Token 可能来自多个模型。
- 点卡片可看最近 50 条会话记录中的对话与工具活动，发送消息、答复普通表单，或批准一次／拒绝授权。忙碌会话的消息排队；条件表单或外部步骤可以在原客户端处理。
- Agent 回复里的工作区相对链接可以直接打开，包括历史消息里的链接。图片和 PDF 在浏览器打开，Markdown 渲染为网页，Office 文档可下载。文件须位于当前会话的工作区内。
- 主列表显示近 72 小时有对话或刚创建的空白会话，以及正在运行或待处理的会话；父会话可为子 Agent 提供上下文。更早的未归档对话可通过「找回旧会话」搜索并继续。
- 活动阶段通过事件流推送。连接中断时，快照继续定期更新，事件流自动重连。
- 只监听 `127.0.0.1`，使用同源请求并沿用 `opencode api` 的本地连接配置。独立启动的 `--standalone` 会话不会自动纳入。
