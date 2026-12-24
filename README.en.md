# AutoDL GPU Catcher

[简体中文](README.md) | **English**

![Version](https://img.shields.io/badge/version-1.6.2-2563eb)

A userscript for starting, creating and cloning AutoDL standard container instances when GPUs become available. Optional keepalive reduces the risk of losing stopped instances to AutoDL's retention limits.

Drag the floating button to move it. Open the panel and drag its title bar to position it separately. Release to save, press Escape during a drag to cancel, or choose **重置位置** in the header to restore both defaults.

## Optional Codex MCP

MCP can clone a **stopped standard instance** onto another host in the same region. Set a per-GPU price limit. Paid disk expansion defaults to zero. The queue waits for the data disk copy to succeed before running commands and only shuts down the verified replica. Manual cloning in the panel retains its existing shutdown behavior.

The [local MCP service](docs/CODEX-MCP.md) can queue a GPU startup or a new instance, run a foreground script or a series of commands over SSH, and shut down the same session. For a stopped instance, you can download and verify weights in a GPU-free session first. The queue waits for shutdown confirmation before requesting a GPU on the same instance. Set distinct `project` values to run up to three projects concurrently. Each can incur charges. Jobs within a project run in order. Pairing is off by default. Keep the AutoDL tab open and check the console after interruptions.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) in Chrome or Edge.
2. On Windows, extract the [v1.6.2 package](https://github.com/lvdousha26/AutoDL-GPU-Catcher/releases/download/v1.6.2/AutoDL-GPU-Catcher-v1.6.2.zip) and double-click **一键更新.cmd** (requires Node.js). Confirm the update in Tampermonkey. The local link expires after 30 minutes. [INSTALL.html](INSTALL.html) also offers a manual fallback.
3. Sign in to the [AutoDL console](https://www.autodl.com/console/instance/list), refresh the page, and click **AutoDL 抢卡** in the bottom-right corner.

To keep existing tasks and settings, update the original Tampermonkey entry. Avoid running two copies. If step 2 only shows source code, copy it into the existing entry or a new script in the Tampermonkey dashboard and press **Ctrl+S**.

If the button does not appear, enable **Allow user scripts** or **Developer mode** as prompted by Tampermonkey, then refresh the page.

## Keepalive without a GPU

Keepalive is off by default. Disable any other local or cloud keepalive jobs for this account first. Open **AutoDL 抢卡 → 保活**, select the instances, set the number of days to wait after shutdown (1–13), click **启用保活** and confirm the charges.

- AutoDL releases [ordinary instances](https://www.autodl.com/docs/instance_data/) after 15 consecutive days offline. The default threshold is 13 days. [Tidal instances (潮汐算力)](https://www.autodl.com/docs/wave/) have a 7-day limit. Choose a shorter threshold such as 5 days for those instances.
- The script checks soon after activation and hourly when idle. It starts eligible instances one at a time in [GPU-free mode](https://www.autodl.com/docs/save_money/). After at least 60 seconds of confirmed uptime, it verifies the same GPU-free session before shutting it down.
- **刷新列表** refreshes the list without making changes. **停止保活** prevents further starts and lets the current cycle finish safely. Keepalive and GPU startup or cloning tasks cannot target the same instance at the same time.
- **GPU-free sessions incur charges.** Stay signed in with the same account, keep an AutoDL tab open and keep the computer awake. If interrupted or unsure of the outcome, immediately check instance status, charges and the release countdown in the console. Back up important data separately.

## GPU tasks

- **Start an existing instance (抢开机)** — Select your instances and start the task. Instances running without a GPU are shut down before attempting GPU startup.
- **Create a new instance (抢新实例)** — Drag the selected region names or use the arrows to put preferred regions first. The script ranks GPU models first, then regions. Choose the GPU count, filters, and image, then name and start the task. Each task creates one instance.
- **Clone an instance (克隆)** — Select the clone option under 抢开机 to copy the system and data disks. The source instance is shut down first.

## Notifications and runtime

Desktop notifications are enabled by default. Use **设置 → 测试提醒** to test them. Keep the browser running and the computer awake. Tasks resume after refreshing the page.

Starting a task authorizes automatic instance operations and normal platform charges. Instances continue to incur charges after a task succeeds. Cancelling a task does not shut down an instance that has already been created.

## Acknowledgements

This project is a fork of [JuntaoTang/AutoDL-GPU-Catcher](https://github.com/JuntaoTang/AutoDL-GPU-Catcher). Thanks to JuntaoTang for the upstream project and to Fo-OLLL for the original [autodl-card-helper](https://github.com/Fo-OLLL/autodl-card-helper).
