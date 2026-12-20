# AutoDL 抢卡脚本

**简体中文** | [English](README.en.md)

![Version](https://img.shields.io/badge/version-1.3.0-2563eb)

在 AutoDL 控制台抢开机、创建或克隆普通容器实例。还可以为长期关机的实例开启**无卡保活**，降低实例因连续关机而被释放的风险。

## Codex MCP（可选）

通过[本地 MCP 服务](docs/CODEX-MCP.md)排队抢新实例或为已有实例抢开机。可批量运行一段前台脚本，也可让 Codex 分步执行命令并主动结束。插件核对本轮启动记录后申请关机。默认关闭，需保持浏览器登录，断线或休眠可能延迟关机。

## 安装

1. 在 Chrome / Edge 安装 [Tampermonkey](https://www.tampermonkey.net/)。
2. 点击 [本地脚本](autodl-helper.user.js) 或打开 [INSTALL.html](INSTALL.html) 复制代码，在油猴页面核对版本并确认安装。
3. 登录 [AutoDL 控制台](https://www.autodl.com/console/instance/list)，刷新页面，点击右下角 **AutoDL 抢卡**。

已有旧版时，请更新油猴中的原条目以保留任务和设置，避免同时运行两份脚本。如果第二步只显示代码，复制全部代码，在油猴管理面板中打开原条目或添加新脚本，替换代码后按 **Ctrl+S**。

没有入口时，按油猴提示开启“允许用户脚本”或“开发者模式”，再刷新。

## 无卡保活

保活默认关闭。先停用同一账号的其他保活脚本或云端定时任务，再打开 **AutoDL 抢卡 → 保活**，勾选目标实例，设置 **连续关机天数**（1–13 天），点击 **启用保活** 并确认费用。

- [普通容器](https://www.autodl.com/docs/instance_data/)连续关机 15 天会被释放，默认设为 13 天。[潮汐算力](https://www.autodl.com/docs/wave/)仅保留 7 天，请提前调低阈值，例如 5 天。
- 启用后脚本会尽快检查，空闲时每小时检查一次。到期实例逐台[无卡开机](https://www.autodl.com/docs/save_money/)。确认运行至少 60 秒后，脚本会核实仍是本次无卡启动的实例，再将其关机。
- **刷新列表** 只查询状态。**停止保活** 会阻止下一次开机，已开始的保活仍会继续核验和关机。同一实例不能同时保活和抢开机或克隆。
- **无卡开机会计费。** 保持当前账号登录、AutoDL 页面打开、电脑唤醒。若执行中断或状态不明，请立即到控制台检查运行状态、费用和释放倒计时。重要数据请另行备份。

详见[保活与抢卡操作指南](QUICKSTART.zh-CN.md)。

## 抢卡

- 在 **抢开机** 中选择已有实例后启动。处于无卡模式的实例会先关机，再尝试 GPU 开机。
- 在 **抢新实例** 中选择多个地区后，上下拖动已选地区名称或用箭头调整顺序。相同 GPU 型号下，排在前面的地区优先。选好卡数、筛选条件和镜像后，命名并启动任务。每个任务创建一台实例。
- 在 **抢开机** 中选择 **克隆** 方式，复制系统盘和数据盘。源实例会先关机。

## 通知与运行

默认开启系统桌面通知，可在 **设置 → 测试提醒** 验证。刷新页面后任务会恢复。

点击启动后会自动操作并按平台规则计费。抢到后实例仍会计费，取消任务不会关闭已经创建的实例。

## 致谢

本项目从 [JuntaoTang/AutoDL-GPU-Catcher](https://github.com/JuntaoTang/AutoDL-GPU-Catcher) 派生。感谢上游作者 JuntaoTang 和原项目 [Fo-OLLL/autodl-card-helper](https://github.com/Fo-OLLL/autodl-card-helper) 的作者 Fo-OLLL。
