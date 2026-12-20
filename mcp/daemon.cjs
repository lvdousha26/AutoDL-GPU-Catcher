'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { once } = require('node:events');

const host = '127.0.0.1', port = 17836, limit = 1024 * 1024;
const home = path.resolve(process.env.AUTODL_MCP_HOME || path.join(os.homedir(), '.autodl-mcp'));

function readKey(dir, name, create = false) {
  const file = path.join(dir, name + '.key');
  if (create && !fs.existsSync(file)) {
    fs.writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  }
  const key = fs.readFileSync(file, 'utf8');
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('本地队列密钥无效');
  return key;
}
const proof = (key, data) => createHmac('sha256', key).update(data).digest('hex');
const matches = (actual, expected) => timingSafeEqual(Buffer.from(actual), Buffer.from(expected));

async function serve(req, res, { queue, rpcKey, pairKey, used, startedAt }) {
  const nonce = req.headers['x-autodl-nonce'], signature = req.headers['x-autodl-signature'];
  const h = req.headersDistinct, sync = req.url === '/sync';
  const send = (code, result) => {
    const json = JSON.stringify(result);
    if (sync && code === 200) {
      res.setHeader('X-AutoDL-Signature', proof(pairKey, 'response\n' + nonce + '\n' + json));
    }
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      ...(code !== 200 && { Connection: 'close' }) });
    res.end(json);
  };
  const fail = (code, error) => send(code, { error });
  if (h.host?.length !== 1 || h.host[0] !== host + ':' + req.socket.localPort ||
      (h.origin && (!sync || h.origin.length !== 1 || h.origin[0] !== 'https://www.autodl.com'))) {
    return fail(403, '仅允许本机和 AutoDL 插件访问');
  }
  if (req.method === 'GET' && req.url === '/health') {
    if (!/^[0-9a-f]{64}$/.test(nonce)) return fail(400, '无效的握手请求');
    return send(200, { proof: proof(rpcKey, nonce) });
  }
  if (!sync && req.url !== '/rpc') return fail(404, '未知接口');
  if (req.method !== 'POST') return fail(405, '仅接受 POST');
  if (sync) {
    if (h.authorization || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(nonce) ||
        !/^[0-9a-f]{64}$/.test(signature)) return fail(401, '请求签名缺失或格式错误');
  } else if (h.authorization?.length !== 1 || !/^Bearer [0-9a-f]{64}$/.test(h.authorization[0]) ||
             !matches(h.authorization[0].slice(7), rpcKey)) return fail(401, 'RPC 鉴权失败');
  if (h['content-type']?.length !== 1 || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']) ||
      h['content-encoding']) return fail(415, '仅接受 JSON');
  if (Number(req.headers['content-length']) > limit) return fail(413, '请求过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return fail(413, '请求过大');
    chunks.push(chunk);
  }
  let body;
  const raw = Buffer.concat(chunks).toString('utf8');
  if (sync && !matches(signature, proof(pairKey, 'request\n' + nonce + '\n' + raw))) {
    return fail(401, '签名错误，请检查配对码');
  }
  try { body = JSON.parse(raw); }
  catch { return fail(400, 'JSON 解析失败'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, '请求必须为对象');
  if (sync) {
    const now = Date.now();
    // 重启后不接受上个进程的请求，运行时只需记录仍在有效期内的随机数。
    if (!Number.isSafeInteger(body.sentAt) || body.sentAt < startedAt || Math.abs(now - body.sentAt) > 60000) {
      return fail(409, '请求时间无效，请重新同步');
    }
    for (const [id, expires] of used) if (expires < now) used.delete(id);
    if (used.has(nonce)) return fail(409, '请求已处理');
    used.set(nonce, body.sentAt + 60000);
    delete body.sentAt;
  }
  try {
    const result = sync ? await queue.sync(body) : await queue.rpc(body.op, body.args);
    send(200, result);
  } catch (err) {
    const message = String(err.message || '队列操作失败').replaceAll(rpcKey, '***').replaceAll(pairKey, '***');
    fail(400, message.slice(0, 300));
  }
}

async function start({ dir = home, listenPort = port, createQueue } = {}) {
  let state;
  const server = http.createServer({ requestTimeout: 15000, headersTimeout: 5000 }, (req, res) => {
    serve(req, res, state).catch(() => res.destroy());
  });
  // 先独占端口，再加载持久化队列，多个 Codex 会话同时启动也只会有一个执行者。
  server.listen({ host, port: listenPort, exclusive: true });
  await once(server, 'listening');
  try {
    const rel = path.relative(path.resolve(__dirname, '..'), dir);
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
      throw new Error('请将 AUTODL_MCP_HOME 设在仓库之外');
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const rpcKey = readKey(dir, 'rpc', true), pairKey = readKey(dir, 'pair', true);
    if (rpcKey === pairKey) throw new Error('两组凭据不得相同');
    const queue = (createQueue || require('./queue.cjs').createQueue)({ dir });
    server.once('close', () => queue.close?.());
    state = { queue, rpcKey, pairKey, used: new Map(), startedAt: Date.now() };
    return server;
  } catch (error) {
    server.close();
    throw error;
  }
}

if (require.main === module) start().catch(err => {
  console.error(err.code === 'EADDRINUSE' ? '本地队列端口已被占用' : '本地队列启动失败，请检查依赖与数据目录');
  process.exitCode = 1;
});
module.exports = { host, port, home, readKey, proof, start };
