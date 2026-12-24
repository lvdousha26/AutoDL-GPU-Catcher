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
    if (options?.prepare) pair.prepareV1 = true;
    if (options?.target?.kind === 'clone') pair.cloneV1 = true;
    sync();
    id = submit(options).id;
    const { job } = sync();
    if (options?.prepare) {
      assert.notEqual(job.id, id);
      assert.equal(job.stage, 'prepare');
    } else assert.equal(job.id, id);
    assert.equal(job.action, 'acquire');
    return id;
  }
  return { calls, rpc, sync, submit, acquire, report, restart, firstBoot: now, status: () => rpc('status'),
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

const clone = { kind: 'clone', sourceUuid: 'source-1',
  config: { gpus: ['RTX 5090'], gpuCount: 1, maxGpuPriceYuan: 3.24 } };

test('旧插件不可提交或领取克隆，同一请求不能替换源实例', t => {
  const f = fixture(t);
  f.sync(undefined, { prepareV1: true });
  assert.equal(f.status().supportsClone, false);
  assert.throws(() => f.submit({ target: clone }), /克隆抢卡/);
  f.sync(undefined, { cloneV1: true });
  assert.equal(f.status().supportsClone, true);
  const { id } = f.submit({ target: clone });
  assert.equal(f.submit({ target: clone }).id, id);
  assert.throws(() => f.submit({ target: { ...clone, sourceUuid: 'other' } }));
  assert.equal(f.sync().job, null);
  const { job } = f.sync(undefined, { cloneV1: true });
  assert.equal(job.id, id);
  assert.equal(job.allowCreate, true);
  assert.equal(job.target.sourceUuid, clone.sourceUuid);
  assert.equal(job.target.config.expandGb, 0);
  assert.ok(!JSON.stringify(job).includes(input.command));
});

test('克隆复制跨越抢卡期限与队列重启，收到 ready 后才执行一次并扣除复制耗时', async t => {
  const f = fixture(t);
  const id = f.acquire({ target: clone });
  assert.equal(f.status().sourceUuid, clone.sourceUuid);
  assert.equal(f.status().uuid, undefined);
  f.sync({ id, phase: 'waiting', uuid: 'copy-1' });
  assert.equal(f.status().uuid, 'copy-1');
  f.advance(1);
  const copy = { uuid: 'copy-1', boot: f.firstBoot + MINUTE };
  assert.equal(f.report('waiting', copy).job.action, 'hold');
  assert.equal(f.status().status, 'copying');
  assert.equal(f.status().runUntil, copy.boot + input.runMinutes * MINUTE);
  f.restart();
  f.advance(input.waitMinutes);
  assert.equal(f.report('waiting', copy).job.allowCreate, false);
  await flush();
  assert.equal(f.calls.length, 0);
  f.report('ready', copy);
  await flush();
  assert.equal(f.calls[0].timeoutMs, (input.runMinutes - input.waitMinutes) * MINUTE);
  assert.equal(f.report('ready', copy).job.action, 'stop');
  f.report('stopped', copy);
  assert.equal(f.status().status, 'succeeded');
  assert.equal(f.calls.length, 1);
});

for (const reason of ['超时', '取消', '复制失败']) {
  test('克隆复制中' + reason + '只等待副本关机，迟到的 ready 不启动 SSH', async t => {
    const f = fixture(t), copy = { uuid: 'copy-1' };
    f.acquire({ target: clone, mode: 'interactive', command: undefined });
    f.report('waiting', copy);
    assert.throws(() => f.rpc('exec', { requestId: 'step', command: 'pwd' }));
    if (reason === '取消') f.rpc('cancel');
    else if (reason === '超时') f.advance(input.runMinutes);
    else f.report('stopping', { ...copy, message: reason });
    assert.equal(f.report('ready', copy).job.action, 'stop');
    f.report('stopped', copy);
    assert.equal(f.status().status, reason === '取消' ? 'cancelled' : 'failed');
    if (reason === '复制失败') assert.match(f.status().message, /复制失败/);
    await flush();
    assert.equal(f.calls.length, 0);
  });
}

test('克隆拒绝源实例、异常副本、变更副本或启动记录', async t => {
  for (const [before, after] of [
    [null, { uuid: clone.sourceUuid }], [null, { uuid: 'pro-copy' }],
    [{ uuid: 'copy-1', boot: undefined }, { uuid: 'copy-2' }],
    [{ uuid: 'copy-1' }, { uuid: 'copy-1', boot: Date.now() + 10000 }],
    [{ uuid: 'copy-1' }, { phase: 'stopped', uuid: clone.sourceUuid }]
  ]) {
    const f = fixture(t);
    f.acquire({ target: clone });
    if (before) f.report('waiting', before);
    f.report('ready', after);
    assert.equal(f.status().status, 'review');
    await flush();
    assert.equal(f.calls.length, 0);
  }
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

const prepare = { command: 'python download.py', verify: 'python verify.py', runMinutes: 2 };
function prepared(t, run, options = {}) {
  const f = fixture(t, run);
  const id = f.acquire({ ...options, prepare });
  const { job } = f.sync();
  assert.equal(job.target.uuid, existing.uuid);
  assert.equal(job.runMs, prepare.runMinutes * MINUTE);
  for (const command of [prepare.command, prepare.verify]) assert.ok(!JSON.stringify(job).includes(command));
  const prep = (phase, details) => f.report(phase, { id: job.id, stage: 'prepare', ...details });
  async function download() {
    prep('ready');
    await flush();
    assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].command.includes(prepare.command));
  }
  async function verify() {
    prep('ready');
    await flush();
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls[1].command.includes(prepare.verify));
    assert.equal(prep('ready').job.action, 'stop');
  }
  return { ...f, id, prep, download, verify };
}

test('旧插件不能申请或接收无卡任务，幂等重试必须保留完整的准备配置', t => {
  const f = fixture(t);
  f.sync();
  assert.throws(() => f.submit({ prepare }));
  f.sync(undefined, { prepareV1: true });
  const { id } = f.submit({ prepare });
  assert.equal(f.submit({ prepare }).id, id);
  assert.throws(() => f.submit());
  assert.throws(() => f.submit({ prepare: { ...prepare, verify: 'true' } }));
  assert.equal(f.sync().job, null);
  const { job } = f.sync(undefined, { prepareV1: true });
  assert.equal(job.stage, 'prepare');
  assert.equal(job.allowCreate, true);
});

for (const mode of ['batch', 'interactive']) {
  test(mode + ' 先无卡下载及校验，确认关机后在原实例申请 GPU，忽略迟到的准备回执', async t => {
    const f = prepared(t, undefined, mode === 'batch' ? {} : { mode, command: undefined });
    await f.download();
    assert.equal(f.status().stage, 'prepare');
    const step = { requestId: 'prompt', command: 'python eval.py' };
    assert.throws(() => f.rpc('exec', step));
    assert.throws(() => f.rpc('finish', { success: true }));
    f.restart();
    await f.verify();
    assert.equal(f.prep('stopping').job.action, 'stop');
    assert.equal(f.calls.length, 2);
    assert.equal(f.prep('stopped').job, null);
    f.advance(1);
    const { job } = f.sync();
    assert.equal(job.action, 'acquire');
    assert.equal(job.allowCreate, true);
    assert.equal(job.target.uuid, existing.uuid);
    assert.equal(job.id, f.id);
    assert.equal(job.previousBoot, f.firstBoot);
    assert.equal(job.runMs, input.runMinutes * MINUTE);
    assert.equal(f.status().stage, 'gpu');
    assert.equal(f.status().preparation.downloadExitCode, 0);
    assert.equal(f.status().preparation.verifyExitCode, 0);
    f.prep('ready');
    f.prep('stopped');
    await flush();
    assert.equal(f.calls.length, 2);
    const session = { boot: f.firstBoot + MINUTE, port: 23456 };
    f.report('ready', session);
    if (mode === 'interactive') f.rpc('exec', step);
    await flush();
    assert.equal(f.calls.length, 3);
    assert.equal(f.calls[2].command, mode === 'batch' ? input.command : step.command);
    assert.equal(f.calls[2].port, session.port);
    if (mode === 'interactive') f.rpc('finish', { success: true });
    assert.equal(f.sync().job.action, 'stop');
    f.report('stopped', { boot: session.boot });
    assert.equal(f.status().status, 'succeeded');
    assert.equal(f.status().id, f.id);
  });
}

for (const failedCommand of [prepare.command, prepare.verify]) {
  test('准备命令失败后关机，不切换 GPU：' + failedCommand, async t => {
    const f = prepared(t, async ({ command }) => ({ exitCode: command.includes(failedCommand) ? 1 : 0 }));
    await f.download();
    if (failedCommand === prepare.verify) await f.verify();
    assert.equal(f.prep('ready').job.action, 'stop');
    assert.equal(f.prep('stopped').job, null);
    assert.equal(f.status().status, 'failed');
    assert.equal(f.sync().job, null);
    assert.equal(f.calls.length, failedCommand === prepare.command ? 1 : 2);
  });
}

test('准备成功后在等待关机时取消，重启后仍不申请 GPU', async t => {
  const f = prepared(t);
  await f.download();
  await f.verify();
  f.rpc('cancel');
  f.restart();
  assert.equal(f.prep('ready').job.action, 'stop');
  f.prep('stopped');
  assert.equal(f.status().status, 'cancelled');
  assert.equal(f.sync().job, null);
  assert.equal(f.calls.length, 2);
});

test('下载之后无卡实例被重启，不得在新会话中继续校验', async t => {
  const f = prepared(t);
  await f.download();
  f.advance(1);
  f.prep('ready', { boot: f.firstBoot + MINUTE });
  await flush();
  assert.equal(f.status().status, 'review');
  assert.equal(f.calls.length, 1);
  assert.equal(f.sync().job, null);
  const activeId = f.status().preparation.id;
  assert.equal(f.sync(undefined, { activeId }).review, activeId);
  f.rpc('acknowledge', { checked: true });
  assert.equal(f.sync(undefined, { activeId }).cleared, activeId);
});

test('校验成功但关机回执中的实例不匹配，不得抢 GPU', async t => {
  const f = prepared(t);
  await f.download();
  await f.verify();
  f.prep('stopped', { uuid: 'not-mine' });
  assert.equal(f.status().status, 'review');
  assert.equal(f.sync().job, null);
});

test('超过无卡运行时限的校验成功回执不能触发 GPU 阶段', async t => {
  const f = prepared(t, async ({ command }) => {
    if (command.includes(prepare.verify)) f.advance(prepare.runMinutes + 1);
    return { exitCode: 0 };
  });
  await f.download();
  await f.verify();
  f.prep('stopped');
  assert.equal(f.status().status, 'failed');
  assert.equal(f.sync().job, null);
});

test('准备中断线不能重跑或校验，按准备时限而非 GPU 时限收尾', async t => {
  const f = prepared(t, async () => { throw Error('模拟断线'); });
  await f.download();
  assert.equal(f.status().status, 'uncertain');
  assert.equal(f.prep('ready').job.action, 'hold');
  f.advance(prepare.runMinutes + 1);
  assert.equal(f.prep('ready').job.action, 'stop');
  f.prep('stopped');
  assert.equal(f.sync().job, null);
  assert.equal(f.status().status, 'failed');
  assert.equal(f.calls.length, 1);
});

test('GPU 启动时间不得沿用无卡阶段的启动记录', async t => {
  const f = prepared(t);
  await f.download();
  await f.verify();
  f.prep('stopped');
  f.sync();
  f.report('ready');
  await flush();
  assert.equal(f.status().status, 'review');
  assert.equal(f.calls.length, 2);
});

const station = (f, slot, report, fields) => f.sync(report, { slot, cloneV1: true, prepareV1: true, ...fields });
const projectTask = (project, uuid = project) => ({ project, target: { kind: 'existing', uuid } });
const ready = (f, j, port) => ({ id: j.id, phase: 'ready', boot: f.firstBoot, uuid: j.uuid,
  host: 'connect.test.seetacloud.com', port });

test('单任务旧版正常运行，新握手允许三项目并行，同项目顺序执行，重试按项目去重', t => {
  const f = fixture(t);
  const legacy = f.acquire();
  assert.equal(f.status().project, 'default');
  assert.throws(() => f.submit(projectTask('A')), /1.6.0/);
  assert.equal(station(f, 1).maxParallel, 3);
  assert.equal(f.rpc('status', { id: undefined }).supportsParallel, true);
  const a = f.submit(projectTask('A'));
  assert.equal(f.submit(projectTask('A')).id, a.id);
  assert.throws(() => f.submit(projectTask('A', 'other')));
  const next = f.submit({ ...projectTask('A', 'other'), requestId: 'next' });
  const b = f.submit(projectTask('B')), c = f.submit(projectTask('C'));
  assert.equal(station(f, 1).job.id, a.id);
  assert.equal(station(f, 2).job.id, b.id);
  assert.throws(() => station(f, 3));
  assert.equal(f.rpc('status', { id: c.id }).status, 'queued');
  assert.equal(f.sync().job.id, legacy);
  f.rpc('cancel', { id: a.id });
  assert.equal(station(f, 1).job.action, 'stop');
  station(f, 1, { id: a.id, phase: 'cancelled' });
  assert.equal(station(f, 1).job.id, next.id);
  f.restart();
  assert.equal(station(f, 1).job.allowCreate, false);
  assert.equal(station(f, 2).job.id, b.id);
  assert.equal(f.sync().job.id, legacy);
});

test('克隆源和副本互斥，冲突不阻塞无关项目，无卡准备同时只派一项', t => {
  const f = fixture(t);
  station(f, 0);
  const first = f.submit({ project: 'A', target: clone });
  assert.equal(station(f, 0).job.id, first.id);
  station(f, 0, { id: first.id, phase: 'waiting', uuid: 'copy' });
  f.submit(projectTask('B', clone.sourceUuid.toUpperCase()));
  f.submit({ project: 'C', target: clone });
  f.submit(projectTask('D', 'COPY'));
  const prep = f.submit({ ...projectTask('E'), prepare });
  f.submit({ ...projectTask('F'), prepare });
  const independent = f.submit(projectTask('G'));
  assert.equal(station(f, 1).job.id, prep.preparation.id);
  assert.equal(station(f, 2).job.id, independent.id);
});

test('三个并发 SSH 的日志、取消与超时互相隔离，跨位置回报无效', async t => {
  const f = fixture(t, ({ onOutput, command }) => { onOutput(command); return new Promise(() => {}); });
  station(f, 0);
  const jobs = ['A', 'B', 'C'].map((key, i) => f.submit({ ...projectTask(key), command: key, runMinutes: i + 1 }));
  jobs.forEach((j, slot) => assert.equal(station(f, slot).job.id, j.id));
  station(f, 1, ready(f, jobs[2], 12002));
  assert.equal(f.rpc('status', { id: jobs[1].id }).status, 'waiting');
  jobs.forEach((j, slot) => station(f, slot, ready(f, j, 12000 + slot)));
  await flush();
  assert.deepEqual(jobs.map(j => f.rpc('logs', { id: j.id }).text), ['A', 'B', 'C']);
  const aborted = () => f.calls.map(call => call.signal.aborted);
  f.rpc('cancel', { id: jobs[1].id });
  assert.deepEqual(aborted(), [false, true, false]);
  f.advance(1);
  assert.equal(station(f, 0).job.action, 'stop');
  assert.deepEqual(aborted(), [true, true, false]);
  assert.equal(station(f, 2).job.action, 'hold');
});

test('SSH 地址冲突转人工核对，暂停新下单，已启动实例仍能关机', async t => {
  const f = fixture(t, () => new Promise(() => {}));
  station(f, 0);
  const jobs = ['A', 'B', 'C'].map(key => f.submit(projectTask(key)));
  jobs.forEach((_, i) => station(f, i));
  station(f, 0, ready(f, jobs[0], 12001));
  station(f, 1, ready(f, jobs[1], 12001));
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.rpc('status', { id: jobs[1].id }).status, 'review');
  assert.equal(station(f, 2).job.action, 'hold');
  f.rpc('cancel', { id: jobs[0].id });
  assert.equal(station(f, 0).job.action, 'stop');
  f.rpc('acknowledge', { id: jobs[1].id, checked: true });
  assert.equal(station(f, 2).job.action, 'acquire');
});

test('油猴与真实队列在模拟实例上并行抢卡，刷新后不重发，取消与离线关机各自独立', async t => {
  const { syncMcpSlots, mcpBusy, fresh, setKeeper } = require('../../autodl-helper.user.js');
  const f = fixture(t);
  let stored = { account: '1:' }, online = true, now = f.firstBoot;
  globalThis.GM_getValue = () => structuredClone(stored);
  t.after(() => { delete globalThis.GM_getValue; });
  const effects = [], rows = ['a', 'b', 'c'].map(uuid => ({ uuid, status: 'shutdown',
    stopped_at: new Date(now - 360000).toISOString() }));
  const api = {
    instances: async () => structuredClone(rows),
    powerOn: async uuid => effects.push('on-' + uuid),
    powerOff: async uuid => effects.push('off-' + uuid)
  };
  async function tick() {
    const link = structuredClone(stored);
    return syncMcpSlots(link, { api, read: fresh, valid: () => true, now: () => now,
      save: () => { stored = structuredClone(link); },
      catalog: async () => ({ instances: [], regions: [], gpus: [], images: [] }),
      request: async payload => {
        if (!online) throw Error('offline');
        return f.sync(null, { ...payload, cloneV1: true, prepareV1: true });
      }
    });
  }
  await tick();
  const jobs = rows.map(({ uuid }, i) => f.submit({ ...projectTask(uuid), mode: 'interactive',
    command: undefined, runMinutes: i + 1 }));
  await tick();
  await tick();
  assert.deepEqual(effects.sort(), ['on-a', 'on-b', 'on-c']);
  assert.throws(() => setKeeper(fresh(), '1:', ['c'], 10));
  rows.forEach((r, i) => Object.assign(r, { status: 'running', start_mode: 'gpu',
    started_at: new Date(now).toISOString(), proxy_host: 'connect.test.seetacloud.com', ssh_port: 12000 + i }));
  await tick();
  const statuses = () => jobs.map(({ id }) => f.rpc('status', { id }).status);
  assert.deepEqual(statuses(), ['ready', 'ready', 'ready']);
  f.rpc('cancel', { id: jobs[1].id });
  await tick();
  assert.deepEqual(effects.slice(3), ['off-b']);
  Object.assign(rows[1], { status: 'shutdown', stopped_at: new Date(now).toISOString() });
  await tick();
  await tick();
  assert.deepEqual(statuses(), ['ready', 'cancelled', 'ready']);
  online = false;
  now += MINUTE;
  await tick();
  assert.deepEqual(effects.slice(3), ['off-b', 'off-a']);
  assert.equal(mcpBusy({ slots: stored.slots }), true);
  now += 2 * MINUTE;
  await tick();
  assert.deepEqual(effects.slice(3), ['off-b', 'off-a', 'off-c']);
});

test('目录刷新不消耗首次下单许可，新实例首次返回 UUID 后立即保留归属', t => {
  const f = fixture(t);
  station(f, 0);
  const target = { kind: 'new', config: { ...clone.config,
    regions: [{ id: 'bj', name: '北京', signs: ['bj1'] }], image: { type: 'base', uuid: 'base-1' } } };
  const first = f.submit({ project: 'A', target });
  const catalog = { instances: [], regions: [], gpus: ['RTX 5090'], images: [] };
  assert.equal(station(f, 0, null, { catalog, catalogOnly: true }).job, null);
  assert.equal(station(f, 0).job.allowCreate, true);
  station(f, 0, { id: first.id, phase: 'waiting', uuid: 'created' });
  f.submit(projectTask('B', 'created'));
  assert.equal(station(f, 1).job, null);
  const other = f.submit({ project: 'C', target });
  assert.equal(station(f, 1).job.id, other.id);
  station(f, 1, { id: other.id, phase: 'waiting', uuid: 'CREATED' });
  assert.equal(f.rpc('status', { id: other.id }).status, 'review');
});
