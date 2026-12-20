'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { advanceMcp, ApiError, Engine, fresh, setKeeper } = require('../autodl-helper.user.js');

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
    running(overrides = {}) {
      rows[0] = { uuid: 'created', machine_id: 'm1', name: 'ADLH-MCP-' + job.id, ...rows[0],
        status: 'running', start_mode: 'gpu', started_at: { Valid: true, Time: iso(f.time) },
        proxy_host: 'connect.example.autodl.com', ssh_port: '12345', ssh_password: 'never-persist', ...overrides };
    }
  };
  return f;
}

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

test('只有明确未受理才允许重试原实例开机，未知请求不得重放', async () => {
  for (const uncertain of [true, false]) {
    const f = fixture(), powerOn = f.api.powerOn;
    f.api.powerOn = () => { throw new ApiError('开机失败', 'MachineGpuNumUpdateFailed', uncertain); };
    await f.run();
    f.api.powerOn = powerOn;
    await f.run();
    assert.equal(f.effects.length, uncertain ? 0 : 1);
  }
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
