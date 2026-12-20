'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID, createHmac } = require('node:crypto');
const { start, host, readKey, proof } = require('../daemon.cjs');
const { call } = require('../client.cjs');

// 全部用随机本机端口、临时凭据和内存队列，不接触用户目录和真实守护进程。
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-mcp-http-'));
  const calls = [];
  const server = await start({ dir, listenPort: 0, createQueue: () => ({
    sync(body) { calls.push(body); return { received: true }; },
    rpc(op, args) {
      if (op === 'fail') throw new Error('参数错误');
      calls.push({ op, args }); return { ok: true };
    }
  }) });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const file of ['pair.key', 'rpc.key']) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  const listenPort = server.address().port;
  const pair = readKey(dir, 'pair'), rpc = 'Bearer ' + readKey(dir, 'rpc');
  const sign = data => createHmac('sha256', pair).update(data).digest('hex');
  const post = (url, headers = {}, body = JSON.stringify({sentAt: Date.now()})) => new Promise((resolve, reject) => {
    const nonce = headers['X-AutoDL-Nonce'] || randomUUID();
    const auth = { 'X-AutoDL-Nonce': nonce, 'X-AutoDL-Signature': sign('request\n' + nonce + '\n' + body) };
    const req = http.request({ host, port: listenPort, path: url, method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', ...auth, ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (url === '/sync' && res.statusCode === 200 &&
            res.headers['x-autodl-signature'] !== sign('response\n' + nonce + '\n' + raw)) {
          return reject(Error('响应验签失败'));
        }
        resolve({ status: res.statusCode, data: JSON.parse(raw) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
  return { options: { dir, listenPort }, calls, rpc, post };
}

test('同一队列处理插件心跳和已认证的 MCP，两个接口凭据分离', async t => {
  const { options, calls, rpc, post } = await fixture(t);
  assert.deepEqual(await post('/sync', { Origin: 'https://www.autodl.com' }, JSON.stringify({ ready:true, sentAt: Date.now() })),
    { status: 200, data: { received: true } });
  assert.equal((await post('/sync')).status, 200);
  assert.deepEqual(await call('status', { id: 'test' }, options), { ok: true });
  await assert.rejects(call('fail', {}, options), /参数错误/);
  assert.equal((await post('/rpc')).status, 401);
  assert.equal((await post('/sync', { Authorization: rpc })).status, 401);
  assert.equal((await post('/rpc', { Origin: 'https://www.autodl.com', Authorization: rpc })).status, 403);
  assert.deepEqual(calls, [{ ready: true }, {}, { op: 'status', args: { id: 'test' } }]);
});

test('按原始正文双向验签，拒绝过期时间、未来时间、无效签名与重放', async t => {
  const { calls, post } = await fixture(t);
  const headers = { 'X-AutoDL-Nonce': randomUUID() };
  const raw = '{ "hello": "测试字符串", "sentAt": ' + Date.now() + ' }';
  assert.equal((await post('/sync', { 'X-AutoDL-Signature': '0'.repeat(64) }, raw)).status, 401);
  for (const sentAt of [Date.now() - 61000, Date.now() + 61000, undefined]) {
    assert.equal((await post('/sync', {}, JSON.stringify({sentAt}))).status, 409);
  }
  assert.equal((await post('/sync', headers, raw)).status, 200);
  assert.equal((await post('/sync', headers, raw)).status, 409);
  assert.deepEqual(calls, [{ hello: '测试字符串' }]);
});

test('非法请求、跨站请求和超限请求到不了队列', async t => {
  const { calls, post } = await fixture(t);
  for (const [headers, status] of [
    [{ Authorization: '' }, 401], [{ Host: 'another.test' }, 403], [{ Origin: 'null' }, 403],
    [{ Origin: 'https://www.autodl.com.bad.test' }, 403], [{ 'Content-Type': 'text/plain' }, 415]
  ]) assert.equal((await post('/sync', headers)).status, status);
  assert.equal((await post('/sync?redirect=1')).status, 404);
  for (const body of ['[]', 'null', '{']) assert.equal((await post('/sync', {}, body)).status, 400);
  const large = ' '.repeat(1024 * 1024) + '{}';
  assert.equal((await post('/sync', {}, large)).status, 413);
  assert.equal((await post('/sync', { 'Transfer-Encoding': 'chunked' }, large)).status, 413);
  assert.equal(calls.length, 0);
});

test('第二个守护进程在初始化队列前就因端口冲突退出', async t => {
  const { options } = await fixture(t);
  let opened = false;
  await assert.rejects(start({ ...options, createQueue: () => { opened = true; } }), { code: 'EADDRINUSE' });
  assert.equal(opened, false);
});

test('端口被占用、重定向或握手后重连时均不发送 RPC 凭据或命令', async t => {
  const { options: { dir } } = await fixture(t);
  let mode, leaked = false;
  const server = http.createServer((req, res) => {
    if (req.headers.authorization || req.method !== 'GET') leaked = true;
    req.on('data', () => { leaked = true; });
    if (mode === 'redirect') res.writeHead(307, { Location: '/other' });
    if (mode === 'reconnect') res.setHeader('Connection', 'close');
    const token = mode === 'reconnect' ? proof(readKey(dir, 'rpc'), req.headers['x-autodl-nonce']) : 'bad';
    res.end(JSON.stringify({ proof: token }));
  });
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (mode of ['redirect', 'unknown', 'reconnect']) {
    await assert.rejects(call('submit', { private: true }, { dir, listenPort: server.address().port }));
  }
  assert.equal(leaked, false);
});
