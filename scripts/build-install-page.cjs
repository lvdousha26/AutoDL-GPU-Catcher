'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const { VERSION, NAME } = require('../autodl-helper.user.js');
const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
/** 离线安装入口，不加载账号，也不执行嵌入的用户脚本。 */
function renderInstallPage(source) {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${NAME} v${VERSION} · 本地安装</title>
<style>body{font:16px/1.7 system-ui,'Microsoft YaHei',sans-serif;max-width:900px;margin:36px auto;padding:0 24px;color:#203047;background:#f5f8fc}main{padding:26px;background:white;border:1px solid #dce4ee;border-radius:14px}h1{font-size:25px}button{font:inherit;background:#225bd6;color:white;border:0;border-radius:8px;padding:10px 18px;cursor:pointer}textarea{width:100%;box-sizing:border-box;height:310px;font:12px/1.5 Consolas,monospace;padding:12px;border:1px solid #cbd6e3;border-radius:8px}a{color:#225bd6}.hint{color:#5b6c80}#status{min-height:28px}</style>
<main><h1>${NAME} <small>v${VERSION}</small></h1>
<p>Windows 推荐双击同目录的 <strong>一键更新.cmd</strong>，在油猴中确认更新，然后刷新 AutoDL 页面。无需复制代码，不会开机或下单。</p>
<p><a href="./autodl-helper.user.js">直接打开 v${VERSION} 用户脚本</a> · 仅显示源码时请使用上面的一键更新文件。</p>
<details><summary>备用方式 · 手动复制到油猴编辑器</summary>
<button id="copy" type="button">复制完整脚本</button><p id="status" role="status"></p>
<textarea id="source" readonly aria-label="完整用户脚本">${escape(source)}</textarea>
<p class="hint">在油猴管理面板编辑原条目，选中全部旧代码并粘贴，按 Ctrl+S 保存。</p></details>
<p>默认仅开启系统桌面通知。保活默认关闭，启用前请停用其他保活程序。<strong>启动任务会按配置自动操作实例，无卡开机也会计费。</strong></p>
<p><a href="QUICKSTART.zh-CN.md">安装、保活、筛选配置与 LIBERO 环境说明</a> · <a href="https://www.autodl.com/console/instance/list" target="_blank" rel="noopener">打开 AutoDL 控制台</a> · <a href="https://www.tampermonkey.net/" target="_blank" rel="noopener">Tampermonkey 官方下载</a></p>
</main><script>
document.getElementById('copy').addEventListener('click', async () => {
 const source = document.getElementById('source'), status = document.getElementById('status');
 try { await navigator.clipboard.writeText(source.value); }
 catch {
   source.focus(); source.select();
   let copied = false;
   try { copied = document.execCommand('copy'); } catch { /* 浏览器禁用复制时保留选区。 */ }
   if (!copied) { status.textContent = '代码已选中，可按 Ctrl+C，或直接双击同目录的一键更新.cmd。'; return; }
 }
 status.textContent = '已复制完整脚本。请到油猴编辑器粘贴并保存。';
});
</script></html>`;
}

if (require.main === module) {
  const source = fs.readFileSync(path.join(root, 'autodl-helper.user.js'), 'utf8');
  fs.writeFileSync(path.join(root, 'INSTALL.html'), renderInstallPage(source), 'utf8');
  console.log(`Built INSTALL.html · v${VERSION}`);
}

module.exports = { renderInstallPage };
