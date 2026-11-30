# 一键重启

会话头部右侧多一个圆按钮，换完插件直接点它重启桌面端——不用再去屏幕右下角的托盘菜单里翻「重启」。

## 怎么用

1. 点一下按钮：它变成红色的「再点一次重启」，4 秒内不再点就自动取消。
2. 在 4 秒内再点一次：页面先显示「正在重启…」，接着 App 退出并重新打开。
3. 快捷键 `Ctrl+Alt+Shift+R` 效果相同，同样要点两次才真的重启。

按钮放在会话头部右侧的那排工具入口里，和自带的提醒入口同一套尺寸：28px 圆形、图标态不占额外宽度，只有「待确认 / 重启中 / 失败」时才展开成带文字的胶囊。

## 它到底做了什么

桌面端的重启原本由 Electron 外壳负责（托盘菜单里那一项）。插件跑在外壳的 Node 宿主里，拿不到 `app.relaunch()`：父进程通道只认 `shutdown`，没有重启动词。所以这个插件从外面重现托盘那次操作：

1. 页面 `POST /app-restart/restart`（必须带 `x-app-restart: 1` 头，且来源必须是宿主自己的地址）；
2. 宿主写一个 PowerShell 助手到 `$DSH_HOME/app-restart/restart.ps1`，用独立进程组派出去，自己不等结果；
3. 助手等 1.2 秒让页面画出「正在重启」，然后请 App 关闭；3 秒内没关，就强制结束同一可执行镜像的进程；
4. 确认旧进程没了，再启动一次 `DeepSeek Harness.exe`。

助手独立成组，是因为重启会连带结束宿主自己：用进程树强杀会把助手一起带走。

## 边界

- **只在桌面 App 里有效**。`dsh web` 打开的页面没有外壳可重启，按钮会显示失败原因（`not-the-desktop-app`）。
- 重启会结束当前页面与正在进行的轮次；会话记录、排队消息、草稿都在磁盘上，重开还在。
- 「请 App 关闭」之后通常还是走强制结束：外壳只隐藏窗口时进程不会退出，所以正常路径是硬杀。写入磁盘的会话事件是逐条提交的，重启不会回滚已提交的部分。
- 从反向代理域名或别的来源打开的页面会被拒绝（`cross-origin-restart`）。
- 诊断日志：`$DSH_HOME/app-restart/restart.log`（本机 `D:\deepseek_data\app-restart\restart.log`），逐行记录请求、请关闭、强制结束、重新启动和失败原因。助手脚本 `restart.ps1` 在同一个目录，可以直接手动跑：
  ```
  powershell -NoProfile -ExecutionPolicy Bypass -File "$env:DSH_HOME\app-restart\restart.ps1" -TargetProcessId <pid> -ExecutablePath "D:\depseek\DeepSeek Harness.exe" -LogPath "$env:DSH_HOME\app-restart\restart.log"
  ```

## 和「刷新」的区别

刷新（同类插件做的）只换页面里的插件代码，宿主进程不动；这个插件重启整个 App，宿主侧改动的插件代码才会真正重新加载。
