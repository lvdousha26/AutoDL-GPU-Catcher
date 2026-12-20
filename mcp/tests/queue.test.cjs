'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createQueue } = require('../queue.cjs');

const MINUTE = 60_000;
const flush = () => new Promise(resolve => setImmediate(resolve));
const existing = { kind: 'existing', uuid: 'existing-1' };
const input = { name: '训练', mode: 'batch', target: existing, requestId: 'train-1',
  command: 'python train.py', waitMinutes: 5, runMinutes: 10, confirmPaid: true };

// 只向注入的假执行器派发命令。每个测试独占一个新目录，用同一目录验证重启。
function fixture(t, run = async () => ({ exitCode: 0 })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-mcp-queue-'));
  const pair = { account: '1:', client: randomUUID() }, calls = [];
  let now = Date.now(), id, queue;
  function restart() {
    queue?.close();
    queue = createQueue({ dir, now: () => now, run: opts => { calls.push(opts); return run(opts); } });
  }
  t.after(() => {
    queue?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  restart();
  const rpc = (op, args = {}) => queue.rpc(op, { id, ...args });
  const sync = (report, overrides = {}) => queue.sync({ ...pair, ...(report && { report }), ...overrides });
  const submit = (options = {}) => queue.rpc('submit', { ...input, ...options });
  const session = { uuid: existing.uuid, boot: now };
  const endpoint = { host: 'connect.test.seetacloud.com', port: 12345 };
  const report = (phase, details = {}) => sync({ id, phase, ...session, ...(phase === 'ready' && endpoint), ...details });
  function acquire(options) {
    sync();
    id = submit(options).id;
    const { job } = sync();
    assert.equal(job.id, id);
    assert.equal(job.action, 'acquire');
    return id;
  }
  return { calls, rpc, sync, submit, acquire, report, restart, status: () => rpc('status'),
    advance: minutes => { now += minutes * MINUTE; } };
}

test('未配对或未确认费用时拒绝挂单，重试同一个请求不能创建第二个任务', t => {
  const f = fixture(t);
  assert.throws(() => f.submit());
  f.sync();
  assert.throws(() => f.submit({ confirmPaid: false }));
  const { id } = f.submit();
  assert.equal(f.submit().id, id);
  assert.throws(() => f.submit({ command: 'python other.py' }));
  assert.equal(f.sync().job.id, id);
  assert.equal(f.sync().job.allowCreate, false);
});

for (const exitCode of [0, 17, 124, 137]) {
  test('批处理退出码 ' + exitCode + ' 后等待关机回读，重复就绪回报不重跑', async t => {
    const f = fixture(t, async ({ onOutput }) => { onOutput('训练结束'); return { exitCode }; });
    f.acquire();
    f.report('ready');
    await flush();
    assert.equal(f.report('ready').job.action, 'stop');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].command, input.command);
    assert.match(JSON.stringify(f.rpc('logs')), /训练结束/);
    assert.equal(f.status().status, 'stopping');
    f.report('stopped');
    assert.equal(f.status().exitCode, exitCode);
    assert.equal(f.status().status, exitCode === 0 ? 'succeeded' : 'failed');
  });
}

test('新实例派发只携带抢卡条件，脚本留在本地直到实例就绪', async t => {
  const f = fixture(t);
  const target = { kind: 'new', config: { gpus: ['RTX 4090'], gpuCount: 1, maxGpuPriceYuan: 2.5,
    regions: [{ id: 'west', name: '西北', signs: ['west1'] }], image: { type: 'base', uuid: 'base-1' } } };
  f.sync();
  const { id } = f.submit({ target });
  const { job } = f.sync();
  assert.equal(job.id, id);
  assert.equal(job.target.config.maxGpuPriceYuan, 2.5);
  assert.ok(!JSON.stringify(job).includes(input.command));
  assert.equal(f.calls.length, 0);
  f.sync({ id, phase: 'ready', uuid: 'created-1', boot: Date.now(), host: 'connect.test.seetacloud.com', port: 12345 });
  await flush();
  assert.equal(f.calls.length, 1);
});

test('拒绝接管其他实例，必须核对后才能继续派发', async t => {
  const f = fixture(t);
  f.acquire();
  f.report('ready', { uuid: 'other-instance' });
  await flush();
  assert.equal(f.calls.length, 0);
  assert.equal(f.status().status, 'review');
  assert.throws(() => f.submit({ requestId: 'other-job' }));
  const activeId = f.status().id;
  f.rpc('cancel');
  assert.equal(f.sync(undefined, { activeId }).review, activeId);
  f.rpc('acknowledge', { checked: true });
  assert.equal(f.sync(undefined, { activeId }).cleared, activeId);
  assert.equal(f.submit({ requestId: 'other-job' }).status, 'queued');
});

test('同一实例重启后，旧任务不能把其他会话的关机当作成功', async t => {
  const f = fixture(t);
  f.acquire();
  f.report('ready');
  await flush();
  f.report('stopped', { boot: f.status().boot + 1000 });
  assert.equal(f.status().status, 'review');
});

test('交互模式等待显式执行与结束，同一命令重试只派发一次', async t => {
  const f = fixture(t);
  f.acquire({ mode: 'interactive', command: undefined });
  const step = { requestId: 'step-1', command: 'pwd' };
  assert.throws(() => f.rpc('exec', step));
  f.report('ready');
  assert.equal(f.calls.length, 0);
  f.rpc('exec', step);
  await flush();
  assert.throws(() => f.rpc('exec', { ...step, command: 'other command' }));
  f.rpc('exec', step);
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.status().status, 'ready');
  f.rpc('finish', { success: true });
  assert.equal(f.report('ready').job.action, 'stop');
  f.report('stopped');
  assert.equal(f.status().status, 'succeeded');
});

test('账号或浏览器身份变化不能领取任务，不能冒充就绪状态', async t => {
  const f = fixture(t), id = f.acquire();
  for (const wrong of [{ account: '2:' }, { client: randomUUID() }]) {
    assert.throws(() => f.sync(undefined, wrong));
    assert.throws(() => f.sync({ id, phase: 'ready', uuid: existing.uuid, boot: Date.now(),
      host: 'connect.test.seetacloud.com', port: 12345 }, wrong));
  }
  await flush();
  assert.equal(f.calls.length, 0);
});

test('SSH 明确没有启动作业时申请关机并保留失败原因', async t => {
  const f = fixture(t, async () => { throw Object.assign(new Error(), { notStarted: true }); });
  f.acquire();
  f.report('ready');
  await flush();
  assert.equal(f.sync().job.action, 'stop');
  f.report('stopped');
  assert.equal(f.status().status, 'failed');
  assert.match(f.status().message, /SSH/);
});

test('连接中断且远端结果不明时，不视为执行成功，不重复派发', async t => {
  const f = fixture(t, async () => { throw new Error('连接中断'); });
  f.acquire();
  f.report('ready');
  await flush();
  assert.equal(f.report('ready').job.action, 'hold');
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.status().status, 'uncertain');
  assert.notEqual(f.status().exitCode, 0);
  f.advance(11);
  assert.equal(f.report('ready').job.action, 'stop');
  f.report('stopped');
  assert.equal(f.status().status, 'failed');
});

test('等待超时后不再执行命令，已交付的申请需要浏览器核对', t => {
  const f = fixture(t), id = f.acquire();
  f.advance(6);
  assert.equal(f.sync({ id, phase: 'waiting' }).job.action, 'stop');
  assert.equal(f.calls.length, 0);
});

test('只派发队首任务，关机回读完成才释放下一项，旧回报不能启动新命令', async t => {
  const f = fixture(t);
  f.acquire();
  const second = f.submit({ requestId: 'train-2', target: { kind: 'existing', uuid: 'existing-2' } });
  f.report('ready');
  await flush();
  assert.equal(f.sync().job.action, 'stop');
  assert.equal(f.rpc('status', { id: second.id }).status, 'queued');
  f.report('stopped');
  const next = f.sync().job;
  assert.equal(next.id, second.id);
  assert.equal(next.action, 'acquire');
  f.report('ready');
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.rpc('status', { id: second.id }).status, 'waiting');
});

test('运行时限到达，未显式结束的交互任务也需关机', t => {
  const f = fixture(t);
  f.acquire({ mode: 'interactive', command: undefined });
  f.report('ready');
  f.advance(11);
  assert.equal(f.report('ready').job.action, 'stop');
  f.report('stopped');
  assert.notEqual(f.status().status, 'succeeded');
});

test('取消已发出的抢卡任务后，即使收到就绪回报也不执行命令', async t => {
  const f = fixture(t);
  f.acquire();
  f.rpc('cancel');
  assert.equal(f.report('ready').job.action, 'stop');
  await flush();
  assert.equal(f.calls.length, 0);
  f.report('stopped');
  assert.equal(f.status().status, 'cancelled');
});

test('重启后恢复已派发记录，等待关机核对时不再执行批处理', async t => {
  const f = fixture(t);
  f.acquire();
  f.report('ready');
  await flush();
  f.restart();
  assert.equal(f.report('ready').job.action, 'stop');
  await flush();
  assert.equal(f.calls.length, 1);
  f.report('stopped');
  assert.equal(f.status().status, 'succeeded');
});

test('执行中重启后保留不确定状态，对相同启动记录不再下发命令', async t => {
  const f = fixture(t, ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('监控中止')), { once: true });
  }));
  f.acquire();
  f.report('ready');
  await flush();
  assert.equal(f.status().status, 'running');
  f.restart();
  assert.equal(f.report('ready').job.action, 'hold');
  await flush();
  assert.equal(f.status().status, 'uncertain');
  assert.equal(f.calls.length, 1);
});
