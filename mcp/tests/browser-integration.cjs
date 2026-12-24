'use strict';
// 端到端验证本地队列、油猴脚本与浏览器的双向同步。模拟全部平台请求和 SSH。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { call } = require('../client.cjs');
const { start, readKey } = require('../daemon.cjs');
const { createQueue } = require('../queue.cjs');

test('浏览器配对后无卡准备、抢原实例、抢新实例和克隆抢卡', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-mcp-browser-'));
  const steps = [], errors = [];
  let server, browser, queue;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      queue?.close();
      if (server) await new Promise(resolve => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  server = await start({ dir, listenPort: 0, createQueue: () => {
    queue = createQueue({ dir, run: async ({ command, host, port, onOutput }) => {
      const row = rows.find(r => r.proxy_host === host && r.ssh_port === port);
      const task = command.match(/test-script-([a-z]+)/)?.[1];
      steps.push(['ssh', task, row?.uuid, row?.status, row?.start_mode, port]);
      onOutput('测试输出-' + task + '\n');
      return { exitCode: 0 };
    } });
    return queue;
  } });
  const listenPort = server.address().port;
  const rpc = (op, args = {}) => call(op, args, { dir, listenPort });
  const pair = readKey(dir, 'pair');
  assert.equal((await rpc('status')).paired, false);
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const ssh = { proxy_host: 'connect.test.seetacloud.com', ssh_port: 12345, ssh_password: 'not-for-mcp' };
  const rows = [{ ...ssh, uuid: 'test-existing', name: '原实例', status: 'shutdown', machine_id: 'machine0', region_sign: 'bj1',
    stopped_at: new Date(Date.now() - 3600000).toISOString(), req_gpu_amount: 1 }];
  let lastChange = 0, pendingShutdown;
  function timestamp() {
    lastChange = Math.max(Date.now(), lastChange + 1);
    return new Date(lastChange).toISOString();
  }
  const arch = { chip_corp: 'nvidia', cpu_arch: 'x86' };
  const sku = 'RTX 4090';
  const disk = 50 * 1024 ** 3;
  const machines = [{ ...arch, machine_id: 'machine1', max_instance_disk_size: disk,
    gpu_name: sku, gpu_idle_num: 1, region_sign: 'bj1', on_line: 1, highest_cuda_version: '12.8' }];
  let preview, cloneOrder;
  const pagePath = 'https://www.autodl.com/console/instance/list';
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (req.url() === pagePath) return route.fulfill({ contentType: 'text/html', body: '<html><body></body></html>' });
    const body = req.postDataJSON();
    let data;
    switch (url.pathname) {
      case '/api/v1/instance':
        if (pendingShutdown) {
          steps.push(['read', pendingShutdown.uuid, pendingShutdown.status]);
          pendingShutdown = undefined;
        }
        data = { list: rows, result_total: rows.length }; break;
      case '/api/v1/region/list': data = [{ data_center: 'bj', region_name: '北京', region_sign: 'bj1', visible: 'all', used_for: 'all' }]; break;
      case '/api/v1/instance/snapshot':
        data = { instance_uuid: url.searchParams.get('instance_uuid'), expand_data_disk_size: 0,
          machine_info_snapshot: { gpu_name: sku, max_instance_disk_size: disk },
          image: { ...arch, image_type: 'public', image_name: 'base-1', cuda_version: '12.4' } };
        break;
      case '/api/v1/machine/gpu_type': data = [{ ...arch, gpu_name: sku }]; break;
      case '/api/v1/image/all': data = [{ label_name: '测试', children: [{ label_name: { ...arch, uuid: 'base-1', v: '12.4' } }] }]; break;
      case '/api/v1/image/private/get': data = []; break;
      case '/api/v1/user/machine/list': data = { result_total: machines.length, list: machines }; break;
      case '/api/v1/order/price/preview':
        preview = body;
        data = { origin_price: 2200, discount_list: [
          { product_type: 'instance', origin_price: 2200, total_reduction: 220 }] }; break;
      case '/api/v1/order/instance/create/payg':
        data = 'test-new';
        steps.push(['create', data]);
        rows.push({ ...ssh, ssh_port: 12346, uuid: data, name: body.instance_info.instance_name,
          machine_id: 'machine1', started_at: timestamp(), status: 'running', start_mode: 'gpu' }); break;
      case '/api/v1/order/instance/clone/payg':
        data = 'test-clone';
        cloneOrder = body;
        steps.push(['clone', body.instance_uuid, data]);
        rows.push({ ...ssh, ssh_port: 12348, uuid: data, name: body.instance_info.instance_name,
          machine_id: body.instance_info.machine_id, region_sign: 'bj1', req_gpu_amount: body.instance_info.req_gpu_amount,
          started_at: timestamp(), status: 'running', start_mode: 'gpu',
          additional_info: { copy_data_disk_after_clone_status: 'Pending' } }); break;
      case '/api/v1/instance/power_on':
      case '/api/v1/instance/power_off': {
        const row = rows.find(r => r.uuid === body.instance_uuid);
        const on = url.pathname.endsWith('power_on');
        if (on) {
          steps.push(['on', body.instance_uuid, body.payload]);
          // 第二次开机使用不同 SSH 端口，防止沿用已关机的无卡会话。
          Object.assign(row, { status: 'running', started_at: timestamp(), start_mode: body.payload || 'gpu',
            ssh_port: body.payload === 'non_gpu' ? ssh.ssh_port : 12347 });
        } else {
          steps.push(['off', body.instance_uuid, row.start_mode]);
          Object.assign(row, { status: 'shutdown', stopped_at: timestamp() });
          pendingShutdown = row;
        }
        data = null; break;
      }
      default: errors.push('意外访问 ' + url.pathname); return route.abort();
    }
    await route.fulfill({ json: { code: 'Success', data } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept(dialog.type() === 'prompt' ? pair : undefined));
  await page.exposeFunction('relay', async ({ url, method, data, headers }) => {
    try {
      assert.equal(url, 'http://127.0.0.1:17836/sync');
      assert.equal(method, 'POST');
      const payload = JSON.stringify({ data, headers });
      for (const privateText of [pair, 'not-for-mcp', 'test-browser-session', 'test-script-']) {
        assert.ok(!payload.includes(privateText), '不应把配对码、SSH 密码或登录凭证发给队列');
      }
      const res = await fetch('http://127.0.0.1:' + listenPort + '/sync', { method, headers, body: data, redirect: 'error' });
      const responseText = await res.text();
      assert.equal(res.status, 200, '队列拒绝同步 ' + res.status);
      assert.ok(!responseText.includes('test-script-') && !responseText.includes(pair), '命令或配对码不应发送到浏览器');
      return { status: res.status, responseText, finalUrl: url,
        responseHeaders: [...res.headers].map(([k, v]) => k + ': ' + v).join('\r\n') };
    } catch (error) { errors.push(error.message); throw error; }
  });
  await page.goto(pagePath);
  await page.evaluate(() => {
    localStorage.setItem('token', 'test-browser-session');
    localStorage.setItem('user', JSON.stringify({ id: 1 }));
    window.GM_getValue = (key, fallback) => JSON.parse(localStorage.getItem('gm:' + key) || 'null') ?? fallback;
    window.GM_setValue = (key, value) => localStorage.setItem('gm:' + key, JSON.stringify(value));
    window.GM_addValueChangeListener = window.GM_notification = () => {};
    window.GM_xmlhttpRequest = ({ url, method, data, headers, onload, onerror }) =>
      window.relay({ url, method, data, headers }).then(onload, onerror);
  });
  await page.addScriptTag({ path: path.join(__dirname, '../../autodl-helper.user.js') });
  const host = page.locator('#autodl-helper-host');
  const button = name => host.getByRole('button', { name, exact: true });
  await host.locator('button.launcher').click();
  await button('设置').click();
  await button('连接 MCP').click();

  async function syncUntil(read, done) {
    for (let i = 0; i < 24; i++) {
      await page.waitForTimeout(100);
      assert.deepEqual(errors, []);
      const result = await read();
      if (done(result)) return result;
      if (['failed','review','uncertain','cancelled'].includes(result.status)) assert.fail(result.message || result.status);
      await button('立即同步').click();
    }
    assert.fail('同步未达到预期状态');
  }
  const { catalog } = await syncUntil(() => rpc('catalog'), r => r.connected && r.catalog?.images?.length);
  assert.ok(catalog.gpus.includes(sku));
  const waitFor = (id, status) => syncUntil(() => rpc('status', { id }), r => r.status === status);
  const shared = { confirmPaid: true, waitMinutes: 5, runMinutes: 10 };
  const batch = await rpc('submit', { ...shared, requestId: 'first', mode: 'batch', name: '离线批处理',
    prepare: { command: 'test-script-download', verify: 'test-script-verify', runMinutes: 4 },
    target: { kind: 'existing', uuid: rows[0].uuid }, command: 'test-script-batch' });
  assert.equal(batch.stage, 'prepare');
  const result = await waitFor(batch.id, 'succeeded');
  assert.equal(result.stage, 'gpu');
  assert.equal(result.exitCode, 0);
  assert.match((await rpc('logs', { id: batch.id })).text, /测试输出-download[\s\S]*测试输出-verify[\s\S]*测试输出-batch/);
  assert.equal(rows[0].status, 'shutdown');
  assert.deepEqual(steps.splice(0), [
    ['on', 'test-existing', 'non_gpu'],
    ['ssh', 'download', 'test-existing', 'running', 'non_gpu', 12345],
    ['ssh', 'verify', 'test-existing', 'running', 'non_gpu', 12345],
    ['off', 'test-existing', 'non_gpu'], ['read', 'test-existing', 'shutdown'],
    ['on', 'test-existing', undefined],
    ['ssh', 'batch', 'test-existing', 'running', 'gpu', 12347],
    ['off', 'test-existing', 'gpu'], ['read', 'test-existing', 'shutdown']
  ]);
  const { id } = await rpc('submit', { ...shared, requestId: 'second', mode: 'interactive', name: '离线交互',
    target: { kind: 'new', config: { gpus: [sku], gpuCount: 1, regions: catalog.regions, image: catalog.images[0], maxGpuPriceYuan: 2 } } });
  await waitFor(id, 'ready');
  assert.deepEqual(steps, [['create', 'test-new']]);
  await rpc('exec', { id, requestId: 'step-1', command: 'test-script-interactive' });
  assert.equal((await waitFor(id, 'ready')).exitCode, 0);
  assert.equal(rows[1].status, 'running');
  await rpc('finish', { id, success: true });
  await waitFor(id, 'succeeded');
  assert.equal(rows[1].status, 'shutdown');
  assert.deepEqual(steps, [['create', 'test-new'], ['ssh', 'interactive', 'test-new', 'running', 'gpu', 12346],
    ['off', 'test-new', 'gpu'], ['read', 'test-new', 'shutdown']]);
  await t.test('已关机源克隆至异机，数据盘复制成功后才执行 SSH，结束仅关闭副本', async () => {
    steps.length = 0;
    preview = undefined;
    const source = structuredClone(rows[0]);
    machines.unshift({ ...machines[0], machine_id: source.machine_id });
    assert.equal((await rpc('status')).supportsClone, true);
    const clone = await rpc('submit', { ...shared, requestId: 'third', mode: 'batch', name: '离线克隆',
      target: { kind: 'clone', sourceUuid: source.uuid, config: { gpus: [sku], gpuCount: 1, maxGpuPriceYuan: 2 } },
      command: 'test-script-clone' });
    const copying = await syncUntil(() => rpc('status', { id: clone.id }), r => r.uuid === 'test-clone' && r.boot);
    assert.equal(copying.status, 'copying');
    assert.equal(copying.stage, 'gpu');
    assert.deepEqual(steps, [['clone', source.uuid, 'test-clone']]);
    assert.equal(cloneOrder.instance_info.instance_name, 'ADLH-MCP-' + clone.id);
    assert.equal(cloneOrder.instance_info.machine_id, 'machine1');
    assert.equal(cloneOrder.instance_info.copy_data_disk_after_clone, true);
    assert.equal(cloneOrder.instance_info.expand_data_disk, 0);
    assert.ok(preview);
    assert.deepEqual(cloneOrder.price_info, preview);
    const replica = rows.find(r => r.uuid === copying.uuid);
    replica.additional_info.copy_data_disk_after_clone_status = 'Succeed';
    assert.equal((await waitFor(clone.id, 'succeeded')).exitCode, 0);
    assert.deepEqual(steps, [['clone', source.uuid, 'test-clone'], ['ssh', 'clone', 'test-clone', 'running', 'gpu', 12348],
      ['off', 'test-clone', 'gpu'], ['read', 'test-clone', 'shutdown']]);
    assert.deepEqual(rows[0], source);
  });
  assert.deepEqual(errors, []);
});
