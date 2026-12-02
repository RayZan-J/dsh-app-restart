# dsh-app-restart

在 [DeepSeek Harness](https://github.com/deepseek-ai) 桌面端的会话头部点亮一个重启按钮。

[English](README.md)

外壳原本只有右下角托盘菜单里的「重启」。改宿主侧插件要反复重启，就得反复跑那一趟。这个插件把同一个动作搬进窗口：会话头部右侧 28px 图标，和自带入口同一套尺寸。

| 操作 | 结果 |
| --- | --- |
| 第一下 | 按钮变红显示「再点一次重启」，4 秒内不点自动取消 |
| 第二下 | 页面显示「正在重启…」，随后 App 关闭并重新打开 |
| `Ctrl+Alt+Shift+R` | 和点击一样只是「待确认」，误按不会重启 |

重启会结束当前页面，所以按两下是刻意的：不存在误触就重启的路径。

## 安装

在 DSH 里打开 **Plugins → Add plugin**，填以下之一：

- `dsh-app-restart` —— 从 npm 装
- `RayZan-J/dsh-app-restart` —— 直接从仓库装
- 本地克隆目录的绝对路径

启用这个 bundle 后，刷新一次页面，按钮才会加载。

## 它是怎么做的

插件跑在外壳的 Node 宿主里，拿不到 `app.relaunch()`——父进程通道只接受它发起的关闭请求。所以这个插件从外面复现托盘那一项：

1. 页面 `POST /app-restart/restart`，带 `x-app-restart` 头。桌面窗口本身不带 `Origin`：外壳用 `dsh-app://app` 提供页面，转发到宿主监听端口前会删掉这个头；
   宿主先过 DSH 自己的准入闸门（`connection.requestRejection`）：Host / Origin 围栏，加上本宿主签发的浏览器凭据。外壳的代理会带上那枚 cookie，所以按钮照常放行；拿不到凭据的请求在安排任何动作之前就被拒。
2. 宿主把助手写到 `$DSH_HOME/app-restart/`（`restart.ps1` 加一份说明本次请求的 `restart.json`），用 `cmd /c start` 派出去——这样助手有自己的控制台和父链，活得比自己长；
3. 助手等一会儿、请 App 关闭、把同一可执行镜像剩下的进程停掉，再启动一次；
4. 每一步都追加到 `$DSH_HOME/app-restart/restart.log`。

## 边界

- **只对桌面 App 有效**。`dsh web` 打开的页面没有外壳可重启，按钮会显示 `not-the-desktop-app`，什么也不做。
- 重启会结束当前页面和正在跑的轮次；会话记录、排队消息、草稿在磁盘上，重开还在。
- 「请 App 关闭」通常还是落到强制结束：只隐藏窗口的外壳不会退出进程表。会话事件是逐条提交的，重启不会回滚已写入的部分。
- 从反代域名打开的页面会被拒绝（`cross-origin-restart`）；只有宿主自己的来源，或桌面窗口那种不带来源的请求，能重启它。
- 未经 DSH 准入的调用一律拒绝：没有本宿主签发的浏览器凭据，路由直接返回 401/403（`not-admitted`），助手不会被启动。你自己在宿主地址上打开的页面带着那枚凭据，按钮照常可用。
- App 没回来就手动启动，日志会写明卡在哪一步。助手也可以手动跑，参数由同目录的 `restart.json` 给出：

  ```
  powershell -NoProfile -ExecutionPolicy Bypass -File "$env:DSH_HOME\app-restart\restart.ps1"
  ```

## 许可

MIT
