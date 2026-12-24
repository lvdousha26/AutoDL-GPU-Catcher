'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, isEndpoint } = require('../ssh.cjs');

const job = { id: 'b439a93c-2cd0-40c8-870f-d783c351150a', host: 'connect.nmb1.seetacloud.com',
  port: 10309, command: 'echo "结果"\r\nexit 11', timeoutMs: 5000 };
const receipt = code => '\nAUTODL_EXIT=' + job.id + ':' + code + '\n';

function mockSsh(t, responses) {
  const calls = [];
  t.mock.method(cp, 'spawn', (bin, args, options) => {
    const child = new EventEmitter();
    const call = { bin, args, options, input: '' };
    calls.push(call);
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { call.killed = true; };
    child.stdin.on('data', data => { call.input += data; });
    const response = responses.shift();
    if (response) child.stdin.on('finish', () => {
      if (response.error) return child.emit('error', response.error);
      child.stdout.end(response.out);
      child.stderr.end(response.err);
      child.emit('close', response.code);
    });
    return child;
  });
  return calls;
}

test('SSH 只接受平台域名、合法端口和 UUID，拒绝异常输入时不启动进程', async t => {
  const calls = mockSsh(t, []);
  assert.equal(isEndpoint(job.host, job.port), true);
  assert.equal(isEndpoint('connect.example.autodl.com', 22), true);
  for (const host of ['localhost', 'root@connect.autodl.com', 'evilautodl.com', 'a.autodl.com.evil',
    'a.autodl.com -o', 'a..autodl.com', '-f.autodl.com', 'a.autodl.com\n', '127.0.0.1']) {
    await assert.rejects(run({ ...job, host }), /地址/);
  }
  for (const port of ['22', 0, -1, 65536, 1.5]) assert.equal(isEndpoint(job.host, port), false);
  await assert.rejects(run({ ...job, id: '../test' }), /UUID/);
  await assert.rejects(run({ ...job, command: '\0' }), /命令/);
  await assert.rejects(run({ ...job, timeoutMs: -1 }), /超时/);
  assert.equal(calls.length, 0);
});

test('有 AutoDL 专用文件时优先选用，仍保留默认文件和代理，否则沿用系统默认', async t => {
  const calls = mockSsh(t, [{ code: 0, err: receipt(0) }, { code: 0, err: receipt(0) }]);
  const home = path.resolve('模拟用户 空格');
  const key = name => path.join(home, '.ssh', name);
  const files = new Set([key('id_rsa'), key('id_ed25519')]);
  t.mock.method(os, 'homedir', () => home);
  t.mock.method(fs, 'existsSync', file => files.has(file));
  await run(job);
  assert.ok(!calls[0].args.includes('-i'));
  files.add(key('id_rsa_autodl'));
  await run(job);
  const { args } = calls[1];
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '-i'),
    [key('id_rsa_autodl'), key('id_rsa'), key('id_ed25519')]);
  assert.ok(!args.includes('IdentitiesOnly=yes'));
});

test('SSH 脚本通过 stdin 传输，远端退出码独立于 SSH 状态', async t => {
  const calls = mockSsh(t, [{ code: 0, err: receipt(11), out: '结果\n' }]);
  const output = [];
  assert.deepEqual(await run({ ...job, onOutput: text => output.push(text) }), { exitCode: 11 });
  assert.equal(output.join(''), '结果\n');
  const [{ bin, args, options, input }] = calls;
  assert.equal(bin, 'ssh');
  assert.equal(options.windowsHide, true);
  assert.ok(args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=accept-new'));
  assert.equal(args.at(-2), 'root@' + job.host);
  assert.ok(!args.join('').includes('结果'));
  assert.match(args.at(-1), /mkdir "\$dir"/);
  assert.equal(input, job.command.replace('\r\n', '\n'));
});

test('断线重查仅跟随原日志，按字节偏移恢复中文输出，不重复执行', async t => {
  const data = Buffer.from('结果');
  const calls = mockSsh(t, [{ code: 255, out: data.subarray(0, 4) },
    { code: 0, out: data.subarray(4), err: receipt(0) }]);
  let output = '';
  assert.deepEqual(await run({ ...job, onOutput: text => { output += text; } }), { exitCode: 0 });
  assert.equal(output, '结果');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input, '');
  assert.doesNotMatch(calls[1].args.at(-1), /mkdir|nohup|job\.sh/);
  assert.match(calls[1].args.at(-1), /tail -c \+5/);
});

test('缺少完成标志、作业不匹配、二次断线、超时或 SSH 异常均不报成功', async t => {
  mockSsh(t, [{ code: 0 }, { code: 0, err: receipt(0).replace(job.id, '123') },
    { code: 255 }, { code: 255 }, { code: 0, err: receipt(124) }, { code: 0, err: receipt(137) }, { error: new Error('private details') }]);
  for (let i = 0; i < 3; i++) await assert.rejects(run(job), /待核对|未确认/);
  for (const exitCode of [124, 137]) assert.deepEqual(await run(job), { exitCode });
  await assert.rejects(run(job), /^Error: SSH 启动失败，请确认 OpenSSH 已安装$/);
});

test('首次 SSH 登录明确遭拒无需重发，断线重查失败仍属结果不明', async t => {
  const denied = { code: 255, err: 'Permission denied (publickey).' };
  const calls = mockSsh(t, [denied, { code: 255 }, denied]);
  await assert.rejects(run(job), error => error.notStarted === true);
  assert.equal(calls.length, 1);
  await assert.rejects(run(job), error => !error.notStarted);
  assert.equal(calls.length, 3);
});

test('实例刚开机 sshd 未监听等瞬时错误自动重试，且只重试启动连接、不重放已启动会话', async t => {
  const calls = mockSsh(t, [
    { code: 255, err: 'ssh: connect to host: Connection refused' },
    { code: 255, err: 'Connection closed by 198.18.0.1 port 12345' },
    { code: 0, out: '完成\n', err: receipt(0) }
  ]);
  assert.deepEqual(await run({ ...job, retryDelayMs: 1 }), { exitCode: 0 });
  assert.equal(calls.length, 3);
  assert.ok(calls[1].input.length > 0 && calls[2].input.length > 0);

  // 启动后传输中断且收到过输出：只能走只读 attach，绝不重发含启动块的 stdin
  const dropCalls = mockSsh(t, [
    { code: 255, out: 'abc' },
    { code: 255, err: 'Connection closed by remote' },
    { code: 0, err: receipt(0) }
  ]);
  assert.deepEqual(await run({ ...job, retryDelayMs: 1 }), { exitCode: 0 });
  assert.equal(dropCalls.length, 3);
  assert.equal(dropCalls[1].input, '');
  assert.equal(dropCalls[2].input, '');
});

test('取消只停止 SSH 监控，不把断开连接当作作业退出', async t => {
  const calls = mockSsh(t, []);
  const controller = new AbortController();
  const promise = run({ ...job, signal: controller.signal });
  controller.abort();
  await assert.rejects(promise, /取消/);
  assert.equal(calls[0].killed, true);
  await assert.rejects(run({ ...job, signal: controller.signal }), /取消/);
  assert.equal(calls.length, 1);
});
