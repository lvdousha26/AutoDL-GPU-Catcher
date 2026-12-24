'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { validate, createServer } = require('../server.cjs');

const id = '2067d49c-3ffb-4035-897a-be56cd0da4b6';
const batch = {
  name: '训练', requestId: 'train-1', mode: 'batch', command: 'python train.py',
  waitMinutes: 10, runMinutes: 120, confirmPaid: true, target: { kind: 'existing', uuid: 'instance-1' }
};
const config = {
  gpus: ['RTX 4090'], gpuCount: 1, regions: [{ id: 'bj', name: '北京', signs: ['bj1'] }],
  image: { type: 'base', uuid: 'base-1', cpu_arch: 'x86', chip_corp: 'nvidia', cuda: '12.4' },
  maxGpuPriceYuan: 2.15
};
const fresh = overrides => ({ ...batch, target: { kind: 'new', config: { ...config, ...overrides } } });
const clone = { kind: 'clone', sourceUuid: 'source-1',
  config: { gpus: ['RTX 5090'], gpuCount: 1, maxGpuPriceYuan: 3.24, minCpuCores: 8 } };
const prepare = { command: 'python download.py', verify: 'sha256sum -c weights.sha256', runMinutes: 30 };

test('submit 仅接受显式计费确认、有界时间和适合当前模式的命令', () => {
  assert.deepEqual(validate('submit', batch), batch);
  for (const invalid of [
    { confirmPaid: false }, { confirmPaid: undefined }, { waitMinutes: 0 }, { runMinutes: 1441 },
    { runMinutes: 1.5 }, { requestId: '../job' }, { name: ' ' }, { command: '  ' }, { command: undefined },
    { command: 'a\0b' }, { mode: 'interactive' }, { target: { kind: 'existing', uuid: 'pro-123' } },
    { target: { ...batch.target, host: 'example.invalid' } }, { skipChecks: true }
  ]) assert.throws(() => validate('submit', { ...batch, ...invalid }));
  const { command, ...interactive } = { ...batch, mode: 'interactive' };
  assert.deepEqual(validate('submit', interactive), interactive);
});

test('无卡准备仅适用于已有实例，批处理与交互均要求独立校验和准备时限', () => {
  const { command, ...interactive } = { ...batch, mode: 'interactive' };
  for (const task of [batch, interactive]) {
    const input = { ...task, prepare };
    assert.deepEqual(validate('submit', input), input);
    assert.throws(() => validate('submit', { ...input, target: fresh().target }), /仅支持已关机/);
    for (const invalid of [
      { command: undefined }, { verify: undefined }, { runMinutes: undefined },
      { command: ' ' }, { verify: '\0' }, { verify: 'x'.repeat(32769) },
      { runMinutes: 0 }, { runMinutes: 1.2 }, { runMinutes: 1441 }, { skipVerify: true }
    ]) assert.throws(() => validate('submit', { ...task, prepare: { ...prepare, ...invalid } }));
  }
});

test('新实例必须提供有效地区、镜像和正数价格上限，沿用插件驱动和价格校验', () => {
  const parsed = validate('submit', fresh());
  assert.equal(parsed.target.config.expandGb, 0);
  assert.deepEqual(parsed.target.config.driver, { mode: 'any', value: '' });
  assert.deepEqual(validate('submit', parsed), parsed);
  for (const invalid of [
    { maxGpuPriceYuan: undefined }, { maxGpuPriceYuan: 0 }, { minGpuPriceYuan: 3 }, { maxGpuPriceYuan: 1.0001 },
    { driver: { mode: 'minimum', value: 'unknown' } }, { gpuCount: 1.1 }, { gpus: [] },
    { regions: [{ name: '北京', signs: ['bj1'] }] }, { regions: [{ ...config.regions[0], signs: [] }] },
    { image: { type: 'other', uuid: 'base-1' } }, { image: { ...config.image, extra: true } }
  ]) assert.throws(() => validate('submit', fresh(invalid)));
});

test('克隆仅允许普通源和受限筛选条件，默认不扩盘，禁止指定地区、镜像或无卡准备', () => {
  const task = { ...batch, target: clone };
  const parsed = validate('submit', task);
  assert.equal(parsed.target.config.expandGb, 0);
  assert.equal(parsed.target.config.minCpuCores, 8);
  assert.deepEqual(validate('submit', parsed), parsed);
  assert.throws(() => validate('submit', { ...task, prepare }), /仅支持已关机/);
  for (const extra of [{ sourceUuid: 'pro-1' }, { sourceUuid: '' }, { sourceUuid: undefined }, { uuid: 'other' }])
    assert.throws(() => validate('submit', { ...task, target: { ...clone, ...extra } }));
  for (const fields of [
    { image: config.image }, { regions: config.regions }, { maxGpuPriceYuan: undefined }, { maxGpuPriceYuan: 0 },
    { maxGpuPriceYuan: 3.2471 }, { minGpuPriceYuan: 4 }, { expandGb: -1 }, { minCpuCores: -1 }, { gpus: [] },
    { driver: { mode: 'minimum', value: 'unknown' } }
  ]) assert.throws(() => validate('submit', { ...task, target: { ...clone, config: { ...clone.config, ...fields } } }));
});

test('所有任务操作要求任务 UUID，exec 拒绝越界命令和额外端点', () => {
  const args = { id, requestId: 'step-2', command: 'pwd' };
  assert.deepEqual(validate('exec', args), args);
  for (const invalid of [{ requestId: undefined }, { command: 'x'.repeat(32769) }, { port: 22 }])
    assert.throws(() => validate('exec', { ...args, ...invalid }));
  assert.throws(() => validate('finish', { id, success: 'false' }));
  for (const checked of [undefined, false, 'true', 1]) assert.throws(() => validate('acknowledge', { id, checked }));
  assert.throws(() => validate('acknowledge', { id: 'instance-1', checked: true }));
  for (const op of ['status', 'exec', 'logs', 'cancel', 'finish']) assert.throws(() => validate(op, { id: 'instance-1' }));
  assert.throws(() => validate('constructor', {}));
});

test('通过 SDK 客户端列出并调用八个工具，不合法的输入不会送到后台', async t => {
  const calls = [];
  const server = createServer(async (op, args) => {
    calls.push([op, args]);
    if (op === 'logs') throw new Error('暂无日志');
    return { ok: true };
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  const { tools } = await client.listTools();
  const schema = tools.find(t => t.name === 'autodl_submit').inputSchema;
  assert.deepEqual(schema.properties.prepare.required.sort(), ['command', 'runMinutes', 'verify']);
  assert.ok(!schema.required.includes('prepare'));
  const ops = { status: {}, catalog: {}, submit: fresh(), exec: { id, requestId: 'step-1', command: 'pwd' },
    finish: { id, success: true }, cancel: { id }, acknowledge: { id, checked: true }, logs: { id } };
  assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(ops).map(op => 'autodl_' + op).sort());
  for (const [op, args] of Object.entries(ops)) {
    const result = await client.callTool({ name: 'autodl_' + op, arguments: args });
    assert.deepEqual(calls.at(-1), [op, validate(op, args)]);
    if (op === 'logs') assert.equal(result.isError, true);
    else assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
  }
  const rejected = await client.callTool({ name: 'autodl_submit', arguments: { ...batch, confirmPaid: false } });
  assert.equal(rejected.isError, true);
  assert.ok(!JSON.stringify(rejected).includes(batch.command));
  const unchecked = await client.callTool({ name: 'autodl_acknowledge', arguments: { id, checked: false } });
  assert.equal(unchecked.isError, true);
  const invalidPrepare = await client.callTool({ name: 'autodl_submit', arguments: { ...fresh(), prepare } });
  assert.equal(invalidPrepare.isError, true);
  assert.equal(calls.length, Object.keys(ops).length);
  const prepared = await client.callTool({ name: 'autodl_submit', arguments: { ...batch, prepare } });
  assert.ok(!prepared.isError);
  assert.deepEqual(calls.at(-1), ['submit', { ...batch, prepare }]);
  assert.equal(schema.properties.project.type, 'string');
  assert.ok(!schema.required.includes('project'));
  for (const project of ['', '   ', '../bad', 'a'.repeat(65), 3])
    assert.throws(() => validate('submit', { ...batch, project }));
  const task = { ...batch, project: '实验-A', target: clone };
  assert.match(JSON.stringify(schema.properties.target), /sourceUuid/);
  const cloned = await client.callTool({ name: 'autodl_submit', arguments: task });
  assert.ok(!cloned.isError);
  assert.deepEqual(calls.at(-1), ['submit', validate('submit', task)]);
});
