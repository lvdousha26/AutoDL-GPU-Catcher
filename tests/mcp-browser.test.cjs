'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { advanceMcp, ApiError, Engine, fresh, setKeeper, clonePayload } = require('../autodl-helper.user.js');

const now = Date.parse('2026-12-01T10:00:00+08:00');
const iso = t => new Date(t).toISOString();
const existing = { kind: 'existing', uuid: 'existing' };
const create = () => ({ kind: 'new', config: {
  gpus: ['RTX 4090'], gpuCount: 1, regions: [{ id: 'bj', name: '北京', signs: ['bj1'] }],
  driver: { mode: 'any' }, image: { type: 'base', uuid: 'base' },
  maxGpuPriceYuan: 2, minExpandGb: 0, expandGb: 0
} });

function fixture(target = existing) {
  const job = { id: '5cdfeb69-2a9c-4dfe-a3a0-7db71222f371', name: '测试', target, runMs: 60000, expiresAt: now + 300000 };
  const rows = target.kind === 'existing' ? [{ uuid: target.uuid, status: 'shutdown', stopped_at: iso(now - 360000) }] : [];
  const effects = [], normal = fresh();
  const api = {
    instances: async () => structuredClone(rows),
    machines: async () => [{ machine_id: 'm1', gpu_name: 'RTX 4090', region_sign: 'bj1', gpu_idle_num: 1 }],
    quote: async () => ({ gpuHourlyMilli: 2000 }),
    create: async task => { effects.push(['create', task.marker]); return 'created'; },
    powerOn: async (...args) => { effects.push(['on', ...args]); },
    powerOff: async (...args) => { effects.push(['off', ...args]); }
  };
  const f = { job, api, effects, normal, rows, time: now, state: {}, account: 'owner',
    run(action = 'acquire', allowCreate = !f.state.id) {
      const state = structuredClone(f.state);
      return advanceMcp({ state, api, job: { ...job, action, allowCreate }, account: f.account, confirmOrder: async () => !f.cancelled,
        now: () => f.time, read: () => normal, save: () => { f.state = structuredClone(state); } });
    },
    running(overrides = {}, index = 0) {
      rows[index] = { uuid: 'created', machine_id: 'm1', name: 'ADLH-MCP-' + job.id, ...rows[index],
        status: 'running', start_mode: 'gpu', started_at: { Valid: true, Time: iso(f.time) },
        proxy_host: 'connect.example.autodl.com', ssh_port: '12345', ssh_password: 'never-persist', ...overrides };
    }
  };
  return f;
}

const GiB = 1024 ** 3;
function cloneFixture() {
  const { image, regions, ...config } = create().config;
  const f = fixture({ kind: 'clone', sourceUuid: 'source', config });
  const region_sign = regions[0].signs[0];
  f.rows.push({ uuid: 'source', status: 'shutdown', stopped_at: iso(now - 360000), machine_id: 1,
    region_sign, req_gpu_amount: 1, expand_data_disk_size: 0 });
  f.api.snapshot = async () => ({ instance_uuid: 'source', image: { image_type: 'public', image_name: image.uuid },
    machine_info_snapshot: { gpu_name: 'RTX 3090', max_instance_disk_size: 50 * GiB } });
  f.api.regions = async () => [{ region_sign, region_name: regions[0].name, visible: 'all', used_for: 'all' }];
  f.machine = { machine_id: 2, region_sign, gpu_name: 'RTX 4090', gpu_idle_num: 1, cpu_per_gpu: 8,
    max_instance_disk_size: 50 * GiB, max_data_disk_expand_size: 100 * GiB };
  f.api.machines = async () => [f.machine];
  f.api.clone = async (task, machine) => {
    f.effects.push(['clone', task.sourceUuid, machine.machine_id]);
    return 'created';
  };
  f.copy = status => f.running({ machine_id: '2', additional_info: { copy_data_disk_after_clone_status: status } }, 1);
  return f;
}

test('MCP 克隆只接受关机且无冲突的普通源实例，不允许替换地区、镜像或跳过限价', async () => {
  for (const change of [
    f => { f.rows[0].status = 'running'; },
    f => { f.rows[0].status = 'shutdown_by_running_error'; },
    f => { delete f.rows[0].machine_id; },
    f => { f.job.target.sourceUuid = f.rows[0].uuid = 'pro-source'; },
    f => setKeeper(f.normal, f.account, ['source'], 13),
    f => f.normal.tasks.push({ account: f.account, status: 'active', instanceUuid: 'source' }),
    f => { f.job.target.config.image = create().config.image; },
    f => { f.job.target.config.regions = create().config.regions; },
    f => { f.job.target.config.maxGpuPriceYuan = 0; }
  ]) {
    const f = cloneFixture();
    change(f);
    assert.equal((await f.run()).phase, 'review', String(change));
    assert.deepEqual(f.effects, []);
  }
});

test('MCP 克隆排除同主机、跨地区、超额扩容及 CPU 不足的候选，按实际报价筛选', async () => {
  const f = cloneFixture();
  Object.assign(f.job.target.config, { minGpuPriceYuan: 1.5, minCpuCores: 8 });
  f.api.machines = async () => [
    { machine_id: '1' }, { region_sign: 'other' }, { max_instance_disk_size: 49 * GiB }, { cpu_per_gpu: 7 }
  ].map(m => ({ ...f.machine, ...m }));
  const quotes = [];
  f.api.quote = async (_, m) => { quotes.push(m.machine_id); return { gpuHourlyMilli: m.price }; };
  await f.run();
  assert.deepEqual(quotes, []);
  assert.deepEqual(f.effects, []);
  f.api.machines = async () => [1499, 2001, 2000].map((price, i) => ({ ...f.machine, price, machine_id: 2 + i }));
  await f.run();
  assert.deepEqual(quotes, [2, 3, 4]);
  assert.deepEqual(f.effects, [['clone', 'source', 4]]);
});

test('MCP 克隆按授权上限筛选，只为容纳源盘的缺口扩容，报价和下单容量一致', async () => {
  const f = cloneFixture(), disks = [];
  f.job.target.config.expandGb = 10;
  f.machine.max_instance_disk_size = 47 * GiB;
  f.api.quote = async (task, machine) => {
    disks.push(clonePayload(task, machine).price_info.expand_data_disk);
    return { gpuHourlyMilli: 2000 };
  };
  f.api.clone = async (task, machine) => {
    disks.push(clonePayload(task, machine).instance_info.expand_data_disk);
    return 'created';
  };
  await f.run();
  assert.deepEqual(disks, [3 * GiB, 3 * GiB]);
});

test('MCP 克隆报价后源机已启动或任务被取消则不发订单，也不关闭源机', async () => {
  for (const change of [f => { f.rows[0].status = 'running'; }, f => { f.cancelled = true; }]) {
    const f = cloneFixture();
    f.api.quote = async () => { change(f); return { gpuHourlyMilli: 2000 }; };
    await f.run();
    assert.deepEqual(f.effects, []);
    assert.ok(!f.state.requestedAt);
  }
});

test('MCP 克隆响应丢失不重购，按标记找回副本，复制超过启动时限后仍等数据盘成功才交付 SSH', async () => {
  const f = cloneFixture();
  f.job.runMs = 600000;
  f.api.clone = async () => { f.effects.push('clone'); throw new ApiError('超时', 'NetworkError', true); };
  await f.run();
  await f.run();
  f.copy('Pending');
  const pending = await f.run();
  assert.equal(pending.phase, 'waiting');
  assert.equal(pending.boot, now);
  assert.equal(pending.uuid, 'created');
  assert.equal(pending.host, undefined);
  assert.equal(pending.port, undefined);
  f.time += 310000;
  assert.equal((await f.run('hold')).phase, 'waiting');
  f.rows[1].additional_info.copy_data_disk_after_clone_status = 'Succeed';
  const ready = await f.run('hold');
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.uuid, 'created');
  assert.equal(ready.port, 12345);
  assert.deepEqual(f.effects, ['clone']);
});

test('MCP 克隆期间保活不能占用源机，MCP 自身仍可继续抢卡', async t => {
  const f = cloneFixture();
  globalThis.GM_getValue = () => ({ state: f.state });
  t.after(() => { delete globalThis.GM_getValue; });
  await f.run();
  assert.throws(() => setKeeper(f.normal, f.account, ['source'], 13), /保活/);
  assert.deepEqual(f.effects, [['clone', 'source', 2]]);
});

test('MCP 克隆首次启动超过三分钟按抢卡期限核对，取消后迟到的副本也能收尾', async () => {
  for (const scenario of ['slow', 'expired', 'cancelled']) {
    const f = cloneFixture();
    await f.run();
    if (scenario === 'cancelled') {
      await f.run('stop');
      f.time += 181000;
      f.rows.push({ uuid: 'created', name: 'ADLH-MCP-' + f.job.id, machine_id: '2', status: 'creating' });
      assert.equal((await f.run('stop')).phase, 'stopping');
      f.time += 9000;
    } else f.time += scenario === 'expired' ? 310000 : 181000;
    f.copy('Success');
    const report = await f.run();
    assert.equal(report.phase, scenario === 'slow' ? 'ready' : 'stopping');
    const actions = [['clone', 'source', 2]];
    if (scenario !== 'slow') actions.push(['off', 'created', f.account]);
    assert.deepEqual(f.effects, actions);
  }
});

test('MCP 克隆在核实源机时收到撤单，不发出付费请求', async () => {
  const f = cloneFixture(), list = f.api.instances;
  let reads = 0;
  f.api.instances = () => {
    if (++reads === 2) f.cancelled = true;
    return list();
  };
  await f.run();
  assert.equal(reads, 2);
  assert.equal((await f.run('stop')).phase, 'cancelled');
  assert.deepEqual(f.effects, []);
});

test('MCP 克隆复制失败、取消或超时，只向已核实的副本请求一次关机', async () => {
  for (const reason of ['failed', 'stop', 'timeout']) {
    const f = cloneFixture();
    await f.run();
    f.copy('Running');
    assert.equal((await f.run()).phase, 'waiting');
    if (reason === 'timeout') f.time += f.job.runMs;
    if (reason === 'failed') f.rows[1].additional_info.copy_data_disk_after_clone_status = 'Failed';
    assert.equal((await f.run(reason === 'stop' ? 'stop' : 'hold')).phase, 'stopping', reason);
    await f.run('stop');
    f.time += 1000;
    Object.assign(f.rows[1], { status: 'shutdown', stopped_at: iso(f.time) });
    assert.equal((await f.run('stop')).phase, 'stopped');
    assert.deepEqual(f.effects, [['clone', 'source', 2], ['off', 'created', f.account]]);
  }
});

test('MCP 克隆返回源 UUID 时禁止接管，即使名称与目标主机都匹配也不关源机', async () => {
  for (const uuid of ['source', 'SOURCE']) {
    const f = cloneFixture();
    f.api.clone = async () => uuid;
    assert.equal((await f.run()).phase, 'review');
    f.running({ machine_id: '2', stopped_at: null });
    assert.equal((await f.run('stop')).phase, 'review');
    assert.deepEqual(f.effects, []);
  }
});

function prepareFixture(target) {
  const f = fixture(target);
  f.job.stage = 'prepare';
  return f;
}

test('无卡准备只开一次，准备完成核对关机后，新任务才能使用新的 GPU 启动记录', async () => {
  const f = prepareFixture();
  const check = async (action, phase) => {
    const report = await f.run(action);
    assert.equal(report.stage, 'prepare');
    assert.equal(report.phase, phase);
    return report;
  };
  await check('acquire', 'waiting');
  await check('acquire', 'waiting');
  f.running({ start_mode: 'non_gpu', is_non_gpu: true });
  const prepared = await check('hold', 'ready');
  assert.equal(prepared.host, 'connect.example.autodl.com');
  await check('stop', 'stopping');
  await check('stop', 'stopping');
  f.time += 5000;
  Object.assign(f.rows[0], { status: 'shutdown', stopped_at: iso(f.time) });
  await check('stop', 'stopped');
  assert.deepEqual(f.effects, [['on', existing.uuid, 'owner', 'non_gpu'], ['off', existing.uuid, 'owner']]);
  f.state = {};
  Object.assign(f.job, { id: '13b6be48-b20d-4eb4-b353-873830197905', previousBoot: prepared.boot, stage: 'gpu' });
  assert.equal((await f.run()).phase, 'waiting');
  f.time += 1000;
  f.running({ is_non_gpu: false, ssh_port: 23456 });
  const gpu = await f.run();
  assert.equal(gpu.phase, 'ready');
  assert.equal(gpu.boot, f.time);
  assert.equal(gpu.port, 23456);
  assert.equal(gpu.uuid, prepared.uuid);
  assert.deepEqual(f.effects[2], ['on', existing.uuid, 'owner']);
});

test('无卡关机回读或后续抢卡前出现更新的启动记录时暂停', async () => {
  const f = prepareFixture();
  await f.run();
  f.running({ start_mode: 'non_gpu', is_non_gpu: true });
  const { boot } = await f.run('hold');
  await f.run('stop');
  f.time += 30000;
  Object.assign(f.rows[0], { status: 'shutdown', started_at: iso(now + 15000), stopped_at: iso(f.time) });
  assert.equal((await f.run('stop')).phase, 'review');
  const gpu = fixture();
  gpu.time = f.time;
  gpu.job.previousBoot = boot;
  gpu.rows[0] = f.rows[0];
  assert.equal((await gpu.run()).phase, 'review');
  assert.deepEqual(gpu.effects, []);
});

test('准备不能租新实例、接管已开实例、绕过保活或丢失本地记录后重发', async () => {
  for (const change of [
    f => { f.job.target = create(); },
    f => f.running({ start_mode: 'non_gpu' }),
    f => f.running(),
    f => setKeeper(f.normal, f.account, [existing.uuid], 13)
  ]) {
    const f = prepareFixture();
    change(f);
    const r = await f.run();
    assert.equal(r.phase, 'review');
    assert.equal(r.stage, 'prepare');
    assert.deepEqual(f.effects, []);
  }
  const lost = prepareFixture();
  assert.equal((await lost.run('acquire', false)).phase, 'review');
  assert.deepEqual(lost.effects, []);
});

test('准备时已有其他无卡实例或保活周期则等待，释放后才无卡开机', async () => {
  const f = prepareFixture();
  f.rows.push({ uuid: 'other', status: 'running', start_mode: 'non_gpu' });
  assert.equal((await f.run()).phase, 'waiting');
  f.rows.pop();
  f.normal.keepers.push({ account: 'owner', uuids: ['other'], cycle: { uuid: 'other' } });
  assert.equal((await f.run()).phase, 'waiting');
  assert.deepEqual(f.effects, []);
  f.normal.keepers.pop();
  await f.run();
  assert.deepEqual(f.effects, [['on', existing.uuid, 'owner', 'non_gpu']]);
});

test('无卡准备开机已发出但还未运行时，保活不能并发占用无卡名额', async t => {
  const f = prepareFixture();
  setKeeper(f.normal, f.account, ['other'], 13);
  f.rows.push({ uuid: 'other', status: 'shutdown', stopped_at: iso(now - 14 * 86400000) });
  await f.run();
  globalThis.GM_getValue = () => ({ state: f.state });
  t.after(() => { delete globalThis.GM_getValue; });
  const engine = new Engine({ api: f.api, read: () => f.normal, update: fn => fn(f.normal), now: () => f.time });
  await engine.keeperStep(f.account);
  assert.equal(f.normal.keepers[0].cycle, null);
  assert.deepEqual(f.effects, [['on', existing.uuid, 'owner', 'non_gpu']]);
});

test('准备阶段不接受有卡或模式矛盾报告，也拒绝在同一任务内切换阶段', async () => {
  for (const change of [
    f => f.running(),
    f => f.running({ start_mode: 'non_gpu', payload: 'gpu' }),
    f => f.running({ start_mode: 'non_gpu', is_non_gpu: false }),
    f => { f.job.stage = 'gpu'; f.running(); }
  ]) {
    const f = prepareFixture();
    await f.run();
    change(f);
    assert.equal((await f.run()).phase, 'review');
    assert.equal(f.effects.length, 1);
  }
  const f = fixture();
  f.job.previousBoot = now;
  await f.run();
  f.running();
  assert.equal((await f.run()).phase, 'review');
});

test('无卡阶段停止前重新核验，已切换 GPU 或重新开机绝不关机', async () => {
  for (const change of [{ start_mode: 'gpu' }, { started_at: iso(now + 1000) }]) {
    const f = prepareFixture();
    await f.run();
    f.running({ start_mode: 'non_gpu' });
    assert.equal((await f.run()).phase, 'ready');
    Object.assign(f.rows[0], change);
    assert.equal((await f.run('stop')).phase, 'review');
    assert.equal(f.effects.length, 1);
  }
});

test('准备请求取消或离线超时只收尾无卡阶段，不尝试有卡开机', async () => {
  const cancelled = prepareFixture();
  const cancelledReport = await cancelled.run('stop');
  assert.equal(cancelledReport.phase, 'cancelled');
  assert.equal(cancelledReport.stage, 'prepare');
  assert.deepEqual(cancelled.effects, []);
  for (const action of ['stop', 'hold']) {
    const f = prepareFixture();
    await f.run();
    f.running({ start_mode: 'non_gpu' });
    if (action === 'hold') f.time += f.job.runMs;
    assert.equal((await f.run(action)).phase, 'stopping');
    assert.deepEqual(f.effects, [['on', existing.uuid, 'owner', 'non_gpu'], ['off', existing.uuid, 'owner']]);
  }
});

test('查询或报价期间取消时，开机和下单前都要重新验证任务', async () => {
  for (const target of [existing, create()]) {
    const f = fixture(target);
    f.cancelled = true;
    await f.run();
    assert.equal((await f.run('stop')).phase, 'cancelled');
    assert.deepEqual(f.effects, []);
  }
});

test('原实例先持久化申请，任务结束只关本次开机并读回状态', async () => {
  const f = fixture();
  const powerOn = f.api.powerOn;
  f.api.powerOn = (...args) => { assert.equal(f.state.requestedAt, now); return powerOn(...args); };
  assert.equal((await f.run()).phase, 'waiting');
  f.time += 35000;
  await f.run();
  f.running();
  const ready = await f.run();
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.boot, f.time);
  assert.equal(ready.uuid, 'existing');
  assert.equal(ready.host, 'connect.example.autodl.com');
  assert.equal(ready.port, 12345);
  assert.doesNotMatch(JSON.stringify([ready, f.state]), /never-persist/);
  assert.equal((await f.run('hold')).phase, 'ready');
  f.time += 5000;
  assert.equal((await f.run('stop')).phase, 'stopping');
  await f.run('stop');
  Object.assign(f.rows[0], { status: 'shutdown', stopped_at: iso(f.time) });
  assert.equal((await f.run('stop')).phase, 'stopped');
  await f.run();
  assert.deepEqual(f.effects, [['on', 'existing', 'owner'], ['off', 'existing', 'owner']]);
});

test('缺失 SSH 地址时从快照提取端点，不泄露其他字段', async () => {
  const host = 'connect.example.seetacloud.com', port = 33221;
  for (const data of [{ ssh_proxy_host: host, ssh_proxy_port: port }, { socket: { host, port } }, { socket: host + ':' + port }]) {
    const f = fixture();
    await f.run();
    f.running({ proxy_host: null, ssh_port: null });
    let reads = 0;
    f.api.snapshot = async (uuid, account) => {
      assert.equal(account, 'owner');
      assert.equal(uuid, existing.uuid);
      reads++;
      return { ...data, instance_uuid: uuid, password: 'never-persist' };
    };
    const ready = await f.run();
    assert.equal(ready.host, host);
    assert.equal(ready.port, port);
    assert.deepEqual(f.state.row, { host, port });
    assert.doesNotMatch(JSON.stringify([ready, f.state]), /never-persist/);
    assert.equal((await f.run('hold')).host, host);
    assert.equal(reads, 1);
  }
});

test('保活、抢卡、已运行实例、其他账号和任务身份不匹配均拒绝接管', async () => {
  for (const change of [
    f => setKeeper(f.normal, 'owner', ['existing'], 13),
    f => f.normal.tasks.push({ account: 'owner', status: 'active', sourceUuid: 'existing' }),
    f => f.running(), f => f.running({ start_mode: 'non_gpu' }),
    f => { f.state = { id: f.job.id, account: 'another' }; },
    f => { f.state = { id: 'other', account: f.account }; }
  ]) {
    const f = fixture();
    change(f);
    assert.equal((await f.run()).phase, 'review');
    assert.deepEqual(f.effects, []);
  }
});

const inventoryCode = 'MachineGpuNumUpdateFailed';
function rejectPowerOnce(f, error, running = false) {
  const powerOn = f.api.powerOn;
  f.api.powerOn = async (...args) => {
    f.api.powerOn = powerOn;
    await powerOn(...args);
    if (running) f.running({ start_mode: f.job.stage === 'prepare' ? 'non_gpu' : 'gpu' });
    throw error;
  };
}

test('只有明确库存不足才在 15 秒后重试开机，无卡准备与 GPU 均可在退避期间取消', async () => {
  for (const make of [fixture, prepareFixture]) for (const cancel of [false, true]) {
    const f = make();
    rejectPowerOnce(f, new ApiError('never-forward', inventoryCode, false));
    const first = await f.run();
    assert.equal(first.phase, 'waiting');
    assert.equal(f.state.requestedAt, undefined);
    assert.doesNotMatch(JSON.stringify([first, f.state]), /never-forward/);
    f.time += 14_999;
    assert.equal((await f.run()).phase, 'waiting');
    assert.equal(f.effects.length, 1);
    if (cancel) assert.equal((await f.run('stop')).phase, 'cancelled');
    f.time++;
    assert.equal((await f.run()).phase, cancel ? 'cancelled' : 'waiting');
    assert.equal(f.effects.length, cancel ? 1 : 2);
    if (!cancel) {
      assert.deepEqual(f.effects[1], f.effects[0]);
      assert.equal(f.state.requestedAt, f.time);
      assert.equal(f.state.accepted, true);
    }
  }
});

test('其他开机错误立即人工核对，保留申请且不转发错误原文，不因关机或运行中重发或接管', async () => {
  const errors = [
    new ApiError('never-forward', inventoryCode, true),
    new ApiError('never-forward', inventoryCode, null),
    Object.assign(new Error('never-forward'), { code: inventoryCode, uncertain: false }),
    new ApiError('never-forward', 'NetworkError', true),
    ...['TORecharge', 'TORealName', 'AuthorizeFailed', 'AccountChanged', 'HTTP401', 'HTTP403', 'Other'].map(code =>
      new ApiError('never-forward', code, false))
  ];
  for (const make of [fixture, prepareFixture]) for (const error of errors) for (const running of [false, true]) {
    const f = make();
    rejectPowerOnce(f, error, running);
    for (const action of ['acquire', 'acquire', 'stop']) {
      const report = await f.run(action);
      assert.equal(report.phase, 'review', error.code);
      assert.equal(report.host, undefined);
      assert.equal(f.state.requestedAt, now);
      assert.ok(!f.state.accepted && !f.state.boot);
      assert.doesNotMatch(JSON.stringify([report, f.state]), /never-forward|never-persist/);
      f.time += 31_000;
    }
    assert.equal(f.effects.length, 1);
  }
});

test('刷新后开机申请缺少受理记录，即便取消或查询失败也立即人工核对', async () => {
  for (const make of [fixture, prepareFixture]) for (const action of ['acquire', 'hold', 'stop']) {
    const f = make();
    let saved;
    f.api.powerOn = async () => { saved = structuredClone(f.state); };
    await f.run();
    f.state = saved; // 模拟已持久化请求但未收到响应时刷新。
    f.time += 31_000;
    if (action === 'hold') f.api.instances = async () => { throw Error('查询失败'); };
    if (action === 'stop') f.running({ start_mode: f.job.stage === 'prepare' ? 'non_gpu' : 'gpu' });
    assert.equal((await f.run(action)).phase, 'review');
    assert.equal(f.state.requestedAt, now);
    assert.ok(!f.state.accepted && !f.state.boot);
    assert.deepEqual(f.effects, []);
  }
});

test('实例运行但未分配 SSH 地址时保持等待，拿到有效端点后才报告 ready', async () => {
  const f = fixture();
  await f.run();
  f.running({ proxy_host: null, ssh_port: null });
  f.api.snapshot = async () => ({ instance_uuid: 'existing' });
  const pendingReport = await f.run();
  assert.equal(pendingReport.phase, 'waiting');
  assert.equal(pendingReport.host, undefined);
  assert.match(pendingReport.message, /SSH 地址/);
  f.rows[0].proxy_host = 'connect.example.autodl.com';
  f.rows[0].ssh_port = 22345;
  const ready = await f.run('hold');
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.port, 22345);
});

test('克隆副本锁定 UUID 后名称或宿主机编号变化不误判人工核对', async () => {
  const f = cloneFixture();
  f.job.runMs = 600000;
  await f.run();
  f.copy('Pending');
  f.rows[1].name = ''; // 平台未采用 46 字符标记名
  f.rows[1].machine_id = '999'; // 复制完成后调度到了别的宿主机
  const pendingReport = await f.run();
  assert.equal(pendingReport.phase, 'waiting');
  assert.equal(pendingReport.uuid, 'created');
  assert.equal(pendingReport.boot, now);
  f.rows[1].additional_info.copy_data_disk_after_clone_status = 'Succeed';
  assert.equal((await f.run()).phase, 'ready');
});

test('旧启动时间即便在误差范围内，也不能早于最近一次关机', async () => {
  const f = fixture();
  f.rows[0].stopped_at = iso(now - 10000);
  await f.run();
  f.running({ started_at: iso(now - 15000) });
  assert.equal((await f.run('stop')).phase, 'review');
  assert.deepEqual(f.effects, [['on', existing.uuid, 'owner']]);
});

test('停机前检查新旧启动、关机、模式、实例及任务冲突，拒绝误关', async () => {
  for (const change of [
    f => f.running({ started_at: iso(now + 1000) }),
    f => f.running({ stopped_at: iso(now + 1000) }),
    f => f.running({ start_mode: 'non_gpu' }),
    f => { f.rows[0].uuid = 'else'; },
    f => setKeeper(f.normal, 'owner', ['existing'], 13),
    f => f.normal.tasks.push({ account: 'owner', status: 'active', instanceUuid: 'existing' })
  ]) {
    const f = fixture();
    await f.run();
    f.running();
    await f.run();
    change(f);
    assert.equal((await f.run('stop')).phase, 'review');
    assert.equal(f.effects.length, 1);
  }
});

test('运行超时关机，断线后不重发，未读回时进入人工核对', async () => {
  const f = fixture();
  await f.run();
  f.running();
  await f.run();
  f.time += f.job.runMs;
  f.api.powerOff = async () => { f.effects.push('off'); throw Error('模拟超时'); };
  assert.equal((await f.run('hold')).phase, 'stopping');
  assert.equal((await f.run('stop')).phase, 'stopping');
  f.time += 181000;
  assert.equal((await f.run('stop')).phase, 'review');
  assert.equal(f.effects.length, 2);
});

test('抢新实例复用引擎报价和上限，刷新不重购，取消时完成关机', async () => {
  const f = fixture(create());
  f.api.quote = async () => ({ gpuHourlyMilli: 2001 });
  await f.run();
  assert.equal(f.effects.length, 0);
  f.api.quote = async () => ({ gpuHourlyMilli: 2000 });
  const createOrder = f.api.create;
  f.api.create = task => { assert.equal(f.state.requestedAt, now); return createOrder(task); };
  await f.run();
  await f.run();
  assert.equal((await f.run('stop')).phase, 'stopping');
  f.running();
  assert.equal((await f.run('stop')).phase, 'stopping');
  assert.deepEqual(f.effects, [['create', 'ADLH-MCP-' + f.job.id], ['off', 'created', 'owner']]);
});

test('订单响应丢失时用本轮唯一标记核验，拒绝多个匹配', async () => {
  for (const duplicates of [false, true]) {
    const f = fixture(create());
    f.api.create = async () => { f.effects.push('create'); throw new ApiError('超时', 'NetworkError', true); };
    await f.run();
    await f.run();
    f.running();
    if (duplicates) f.rows.push({ ...f.rows[0], uuid: 'second' });
    assert.equal((await f.run()).phase, duplicates ? 'review' : 'ready');
    assert.deepEqual(f.effects, ['create']);
  }
});

test('无本地授权、等待超时、取消、hold、无价格上限均不下单', async () => {
  for (const [action, allowCreate, change, expected] of [
    ['acquire', false, () => {}, 'review'], ['hold', true, () => {}, 'waiting'],
    ['stop', true, () => {}, 'cancelled'], ['acquire', true, f => { f.time = f.job.expiresAt; }, 'cancelled'],
    ['acquire', true, f => { f.job.target.config.maxGpuPriceYuan = 0; }, 'review'],
    ['acquire', true, f => f.running(), 'review']
  ]) {
    const f = fixture(create());
    change(f);
    assert.equal((await f.run(action, allowCreate)).phase, expected);
    assert.deepEqual(f.effects, []);
  }
});
