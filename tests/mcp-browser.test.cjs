'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { advanceMcp, ApiError, fresh, setKeeper } = require('../autodl-helper.user.js');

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
