'use strict';
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { host, port, home, readKey, proof } = require('./daemon.cjs');

function exchange(agent, listenPort, path, headers, socket, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port: listenPort, path, agent, headers,
      method: socket ? 'POST' : 'GET', signal: AbortSignal.timeout(socket ? 30000 : 4000) }, res => {
      const connection = res.socket, chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > (socket ? 4 * 1024 * 1024 : 512)) res.destroy(new Error('本地队列响应过大'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode !== 200) reject(new Error(socket && data.error || '本地队列握手失败'));
          else resolve({ connection, data });
        } catch { reject(new Error('本地队列返回的 JSON 无效')); }
      });
    });
    req.on('error', reject);
    // 只向刚刚通过校验的连接发送密钥和作业。原连接断开时不重发命令。
    req.on('socket', current => {
      if (socket && current !== socket) req.destroy(new Error('本地队列连接已更换'));
      else req.end(payload);
    });
  });
}

async function call(op, args, { dir = home, listenPort = port } = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const nonce = randomBytes(32).toString('hex');
    const { connection, data } = await exchange(agent, listenPort, '/health', { 'X-AutoDL-Nonce': nonce });
    const key = readKey(dir, 'rpc');
    if (data?.proof !== proof(key, nonce)) throw new Error('端口上的服务未通过本地队列身份校验');
    const result = await exchange(agent, listenPort, '/rpc',
      { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, connection, JSON.stringify({ op, args }));
    return result.data;
  } finally { agent.destroy(); }
}

async function request(op, args = {}) {
  try { return await call(op, args); }
  catch (err) { if (err.code !== 'ECONNREFUSED') throw err; }
  const child = spawn(process.execPath, [require.resolve('./daemon.cjs')], {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: __dirname,
    env: { ...process.env, AUTODL_MCP_HOME: home }
  });
  await once(child, 'spawn');
  child.unref();
  for (let i = 0; i < 50; i++) {
    await delay(100);
    try { return await call(op, args); }
    catch (err) { if (err.code !== 'ECONNREFUSED') throw err; }
  }
  throw new Error('启动本地队列失败，请检查 mcp 依赖和 AUTODL_MCP_HOME');
}

if (require.main === module && process.argv[2] === 'pair') {
  request('status').then(() => console.log(readKey(home, 'pair'))).catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
module.exports = { request, call };
