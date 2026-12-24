'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const z = require('zod/v4');
const { validate, instanceUuid } = require('./server.cjs');
const { run: runSSH, isEndpoint } = require('./ssh.cjs');

const terminal = new Set(['cancelled', 'succeeded', 'failed', 'review']);
const preparing = j => j.stage === 'prepare';
const sessionId = j => preparing(j) ? j.preparation.id : j.id;
const { MCP_MAX_PARALLEL: maxParallel } = require('../autodl-helper.user.js');
const projectOf = j => j.project ?? 'default';
const owns = (j, uuid) => uuid && [j.uuid, j.target.sourceUuid].some(v => v?.toLowerCase() === uuid.toLowerCase());
const active = j => !terminal.has(j.status);
const syncInput = z.strictObject({
  catalogOnly: z.boolean().optional(), slot: z.int().min(0).max(maxParallel - 1).optional(),
  prepareV1: z.boolean().optional(), cloneV1: z.boolean().optional(),
  account: z.string().min(1).max(256), client: z.uuid(), activeId: z.uuid().optional(),
  catalog: z.object({ instances: z.array(z.object({}).passthrough()), regions: z.array(z.object({}).passthrough()),
    gpus: z.array(z.string()), images: z.array(z.object({}).passthrough()) }).optional(),
  report: z.strictObject({
    stage: z.enum(['prepare', 'gpu']).optional(),
    id: z.uuid(), phase: z.enum(['waiting','ready','stopping','stopped','cancelled','review']),
    uuid: z.string().max(128).optional(), boot: z.int().nonnegative().optional(),
    host: z.string().max(255).optional(), port: z.int().optional(), message: z.string().max(500).optional()
  }).optional()
});

// 唯一写入者是持有回环端口的守护进程。所有状态转换同步提交，SSH 调用前先记账。
function createQueue({ dir, now = Date.now, run = runSSH }) {
  const file = path.join(dir, 'queue.json');
  const db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { jobs: [] };
  const save = () => {
    fs.writeFileSync(file + '.tmp', JSON.stringify(db), { mode: 0o600, flush: true });
    fs.renameSync(file + '.tmp', file);
  };
  const controllers = new Map();
  let lastSeen, parallelSeen, catalog, refresh = true, supportsPrepare = false, supportsClone = false;
  // 后台标签页即使被节流或短暂卡顿，只要 Worker 心跳在 120 秒内到达即视为在线。
  const STALE_MS = 120_000;
  const connected = () => lastSeen !== undefined && now() - lastSeen < STALE_MS;
  const parallel = () => parallelSeen !== undefined && now() - parallelSeen < STALE_MS;
  const blocked = () => db.jobs.some(j => j.status === 'review' && !j.checked);
  const supported = j => (!j.prepare || supportsPrepare) && (j.target.kind !== 'clone' || supportsClone);
  function select(slot) {
    const pending = db.jobs.filter(active);
    const issued = pending.filter(j => j.issued);
    // 未升级的队列记录和浏览器共用 0 号位置。关机确认前位置和实例均不释放。
    const current = issued.find(j => (j.slot ?? 0) === slot);
    if (current || blocked() || issued.length >= maxParallel) return current;
    const projects = new Set();
    for (const j of pending) {
      const project = projectOf(j);
      if (projects.has(project)) continue;
      projects.add(project);
      if (j.issued || !supported(j) || (project !== 'default' && !parallel())) continue;
      if (issued.some(t => projectOf(t) === project || owns(t, j.uuid) || owns(t, j.target.sourceUuid) ||
          (preparing(j) && preparing(t)))) continue;
      return j;
    }
  }
  const logFile = j => path.join(dir, j.id + '.log');
  function info(j) {
    const { id, name, status, mode, uuid, boot, expiresAt, runUntil, exitCode, message, commandId, outcome } = j;
    return { id, name, project: projectOf(j), status, mode, stage: j.stage || 'gpu', preparation: j.preparation && { ...j.preparation },
      ...(j.target.kind === 'clone' && { sourceUuid: j.target.sourceUuid }),
      uuid, boot, expiresAt, runUntil, exitCode, message, commandId, outcome, connected: connected() };
  }
  function stop(j, outcome, message) {
    if (terminal.has(j.status) || j.status === 'stopping') return;
    j.outcome = outcome;
    j.message = message;
    j.status = j.issued ? 'stopping' : outcome;
    controllers.get(j.id)?.abort();
    save();
  }
  function expire() {
    for (const j of db.jobs) {
      if (terminal.has(j.status) || j.status === 'stopping') continue;
      if (now() >= (j.runUntil ?? j.expiresAt)) {
        if (j.issued) stop(j, 'failed', '已超时，等待插件确认收尾');
        else { j.status = 'cancelled'; j.message = '等待超时，未申请实例'; save(); }
      }
    }
  }
  function review(j, message) {
    controllers.get(j.id)?.abort();
    j.status = 'review';
    j.message = message || '无法确认实例归属或执行结果，请到控制台核对计费和运行状态';
    save();
  }
  function execute(j, command, requestId) {
    if (!connected() || now() - j.seenAt > STALE_MS || j.status !== 'ready') throw Error('实例尚未就绪或连接已过期');
    j.status = 'running';
    j.commandId = randomUUID();
    if (preparing(j)) {
      const p = j.preparation;
      p[p.step + 'CommandId'] = j.commandId;
      j.message = p.step === 'download' ? '无卡下载权重' : '无卡校验权重';
    } else {
      j.requests.push({ requestId, digest: createHash('sha256').update(command).digest('hex') });
      j.message = '远程命令执行中';
    }
    delete j.exitCode;
    save();
    const controller = new AbortController();
    controllers.set(j.id, controller);
    const token = j.commandId;
    const onOutput = text => fs.appendFileSync(logFile(j), text, { mode: 0o600 });
    const options = { id: token, host: j.host, port: j.port, command, signal: controller.signal,
      timeoutMs: Math.max(1, j.runUntil - now()), onOutput };
    Promise.resolve().then(() => run(options)).then(result => {
      if (j.status !== 'running' || token !== j.commandId) return;
      if (!Number.isInteger(result.exitCode)) throw Error('退出码未知');
      if (now() >= j.runUntil) return stop(j, 'failed', '任务超过运行时限，申请关机');
      j.exitCode = result.exitCode;
      if (preparing(j)) {
        const p = j.preparation;
        p[p.step + 'ExitCode'] = j.exitCode;
        if (j.exitCode !== 0) return stop(j, 'failed', j.message + '失败，退出码 ' + j.exitCode);
        if (p.step === 'verify') return stop(j, 'prepared', '权重校验成功，等待无卡关机');
        // 等下一次浏览器核对相同无卡会话，避免在重启后的实例执行校验。
        p.step = 'verify';
        j.status = 'verifying';
        j.message = '下载完成，待核对本次启动记录并校验权重';
        return save();
      }
      j.message = '命令退出码 ' + result.exitCode;
      if (j.mode === 'batch') stop(j, j.exitCode === 0 ? 'succeeded' : 'failed', j.message);
      else { j.status = 'ready'; save(); }
    }).catch(error => {
      if (j.status !== 'running' || token !== j.commandId) return;
      if (error?.notStarted) return stop(j, 'failed', 'SSH 启动或登录失败，未执行命令，申请关机');
      j.status = 'uncertain';
      j.message = 'SSH 结果不明，禁止重跑。请核对远端日志，取消任务或等待运行时限';
      save();
    }).finally(() => {
      if (controllers.get(j.id) === controller) controllers.delete(j.id);
    });
  }

  function beginGpu(j) {
    j.preparation.stoppedAt = now();
    j.preparation.step = 'done';
    // 每次开机都有独立的远端标识、地址和时限，旧 SSH 会话不可复用。
    for (const key of ['boot', 'host', 'port', 'issuedAt', 'seenAt', 'runUntil', 'exitCode', 'outcome', 'commandId']) delete j[key];
    Object.assign(j, { stage: 'gpu', status: 'queued', issued: false, runMs: j.runMinutes * 60000,
      expiresAt: now() + j.waitMinutes * 60000, message: '无卡已关机，等待同一实例的 GPU' });
    save();
  }

  function accept(j, r) {
    if ((r.stage || 'gpu') !== (j.stage || 'gpu')) return review(j, '实例阶段不符，暂停操作');
    if (r.phase === 'review') return review(j, r.message);
    if (db.jobs.some(t => t !== j && t.issued && active(t) && (owns(t, r.uuid) ||
        (r.host && t.host?.toLowerCase() === r.host.toLowerCase() && t.port === r.port))))
      return review(j, '实例或 SSH 地址已被其他任务占用');
    const clone = j.target.kind === 'clone';
    if (clone || j.target.kind === 'new') {
      if ((r.uuid !== undefined && (!instanceUuid.safeParse(r.uuid).success ||
          (clone && r.uuid.toLowerCase() === j.target.sourceUuid.toLowerCase()))) ||
          (j.uuid && !r.uuid) || (j.boot && !r.boot) || (j.uuid && r.phase === 'cancelled'))
        return review(j, '新实例或克隆副本归属或关机记录异常，暂停操作');
      // 创建回执可能先于 GPU 启动。首次拿到实例 ID 就锁定，重启后仍不可更换。
      if (!j.uuid && r.uuid) { j.uuid = r.uuid; save(); }
    }
    if ((j.uuid && r.uuid && j.uuid !== r.uuid) || (j.boot && r.boot && j.boot !== r.boot))
      return review(j, '实例或启动记录已变更，暂停操作');
    if (r.phase === 'stopped' || r.phase === 'cancelled') {
      if (j.boot && (r.uuid !== j.uuid || r.boot !== j.boot || r.phase !== 'stopped'))
        return review(j, '关机结果与本轮实例不一致');
      controllers.get(j.id)?.abort();
      if (preparing(j) && j.outcome === 'prepared' && j.status === 'stopping' && j.boot &&
          j.preparation.downloadExitCode === 0 && j.preparation.verifyExitCode === 0) return beginGpu(j);
      j.status = j.outcome || (r.phase === 'cancelled' ? 'cancelled' : 'failed');
      const result = r.message || (r.phase === 'stopped' ? '实例已关机' : '已取消');
      j.message = j.outcome && j.message ? j.message + ' · ' + result : result;
      return save();
    }
    if (r.phase === 'stopping') return stop(j, 'failed', clone && r.message || '正在核对关机结果');
    if (j.status === 'stopping') return;
    if (r.phase === 'waiting' && !(clone && r.boot !== undefined)) {
      if (j.boot) return review(j, '插件丢失了当前实例的运行记录');
      j.message = r.message;
      return;
    }
    if (!r.uuid || !r.boot || r.boot > now() + 30000 || r.boot < j.issuedAt - 30000)
      return review(j, '无法验证本次开机时间');
    if (r.phase === 'waiting') {
      // 副本已计费，复制耗时纳入 runMs。在收到同一副本的 ready 之前不接受 SSH 地址。
      if (j.status === 'copying') return;
      if (j.status !== 'waiting') return review(j, '克隆副本已失去就绪状态');
      Object.assign(j, { status: 'copying', boot: r.boot, runUntil: r.boot + j.runMs, message: r.message });
      if (now() >= j.runUntil) return stop(j, 'failed', '克隆复制已超时，申请关闭副本');
      return save();
    }
    if (!preparing(j) && j.preparation && r.boot <= j.preparation.boot)
      return review(j, '未确认新的 GPU 开机时间');
    if (j.boot && j.status !== 'copying' && (j.host !== r.host || j.port !== r.port)) return review(j, 'SSH 地址发生变化');
    j.seenAt = now();
    if (j.boot && j.status !== 'copying' && j.status !== 'verifying') return;
    Object.assign(j, { uuid: r.uuid, boot: r.boot, host: r.host, port: r.port, runUntil: r.boot + j.runMs });
    if (!isEndpoint(r.host, r.port) || now() >= j.runUntil)
      return stop(j, 'failed', 'SSH 地址无效或运行已超时，申请关机');
    j.status = 'ready';
    j.message = '已就绪';
    if (preparing(j)) {
      j.preparation.boot = r.boot;
      execute(j, j.preparation.step === 'download' ? j.prepare.command : j.prepare.verify);
    } else if (j.mode === 'batch') execute(j, j.command, j.requestId);
    else save();
  }
  function sync(input) {
    return { ...dispatch(syncInput.parse(input)), maxParallel };
  }
  function dispatch({ client, account, report, activeId, catalog: latest, prepareV1, cloneV1, slot, catalogOnly }) {
    if (db.client && (db.client !== client || db.account !== account)) throw Error('已绑定其他浏览器或账号，拒绝同步');
    if (!db.client) { Object.assign(db, { client, account }); save(); }
    lastSeen = now();
    if (slot !== undefined) parallelSeen = lastSeen;
    slot ??= 0;
    supportsPrepare = prepareV1 === true;
    supportsClone = cloneV1 === true;
    if (latest) { catalog = { ...latest, updatedAt: now() }; refresh = false; }
    expire();
    if (catalogOnly) return { job: null };
    const last = activeId && db.jobs.find(t => sessionId(t) === activeId);
    if (last?.status === 'review') {
      return last.checked ? { job: null, cleared: activeId } : { job: null, review: activeId };
    }
    const j = select(slot);
    if (!j || !supported(j) || (activeId && activeId !== sessionId(j))) return { job: null, catalog: refresh };
    const id = sessionId(j);
    if (report && j.issued && report.id === id) accept(j, report);
    if (terminal.has(j.status) || sessionId(j) !== id) return { job: null, catalog: refresh };
    const allowCreate = !j.issued;
    if (allowCreate) {
      Object.assign(j, { slot, issued: true, issuedAt: now(), status: 'waiting' });
      save();
    }
    const { name, target, expiresAt, runMs } = j;
    const action = j.status === 'waiting' && !blocked() ? 'acquire' : j.status === 'stopping' ? 'stop' : 'hold';
    const job = { id, name, project: projectOf(j), target, expiresAt, runMs, action, allowCreate };
    if (j.prepare) {
      job.stage = j.stage;
      if (!preparing(j)) job.previousBoot = j.preparation.boot;
    }
    return { job, catalog: refresh };
  }
  function rpc(op, args) {
    const a = validate(op, args);
    expire();
    if (op === 'status' && !a.id) return { paired: !!db.client, connected: connected(),
      maxParallel, supportsParallel: connected() && parallel(),
      supportsPrepare: connected() && supportsPrepare, supportsClone: connected() && supportsClone, jobs: db.jobs.map(info) };
    if (op === 'catalog') {
      refresh = true;
      return { connected: connected(), catalog: catalog || null, message: '已请求刷新，插件同步后再次查询' };
    }
    if (op === 'submit') {
      const existing = db.jobs.find(t => projectOf(t) === projectOf(a) && t.requestId === a.requestId);
      if (existing) {
        if (!!a.prepare !== !!existing.prepare || Object.keys(a).some(k => k !== 'project' && JSON.stringify(a[k]) !== JSON.stringify(existing[k]))) throw Error('同一提交 ID 的参数不同');
        return info(existing);
      }
      if (!connected()) throw Error('请先在已登录的 AutoDL 页配对并保持页面打开');
      if (projectOf(a) !== 'default' && !parallel()) throw Error('多项目并行需更新至 v1.6.0 并刷新所有 AutoDL 标签页');
      if (a.prepare && !supportsPrepare) throw Error('无卡准备需要 v1.4.0 或更高版本，请更新脚本并刷新所有 AutoDL 标签页');
      if (a.target.kind === 'clone' && !supportsClone) throw Error('克隆抢卡需要 v1.5.0 或更高版本，请更新脚本并刷新所有 AutoDL 标签页');
      if (blocked()) throw Error('先核对异常实例，再解除保护');
      const j = { ...a, id: randomUUID(), status: 'queued', requests: [], uuid: a.target.uuid,
        stage: a.prepare ? 'prepare' : 'gpu', expiresAt: now() + a.waitMinutes * 60000,
        runMs: (a.prepare?.runMinutes ?? a.runMinutes) * 60000 };
      if (a.prepare) j.preparation = { id: randomUUID(), step: 'download' };
      db.jobs.push(j);
      save();
      return info(j);
    }
    const j = db.jobs.find(t => t.id === a.id);
    if (!j) throw Error('找不到任务');
    if (op === 'logs') {
      if (!fs.existsSync(logFile(j))) return { text: '' };
      const fd = fs.openSync(logFile(j), 'r');
      try {
        const buf = Buffer.alloc(32768);
        const n = fs.readSync(fd, buf, 0, buf.length, Math.max(0, fs.fstatSync(fd).size - buf.length));
        return { text: buf.toString('utf8', 0, n) };
      } finally { fs.closeSync(fd); }
    }
    if (op === 'acknowledge') {
      if (j.status !== 'review') throw Error('该任务无需解除保护');
      j.checked = true;
      j.message = '已人工核对，已解除保护';
      save();
    }
    if (op === 'cancel' && !terminal.has(j.status)) {
      if (!j.issued) { j.status = 'cancelled'; save(); }
      else if (j.outcome === 'prepared') {
        j.outcome = 'cancelled';
        j.message = '已取消后续抢卡，等待无卡关机';
        save();
      }
      else stop(j, 'cancelled', '已请求取消，等待插件核对');
    }
    if (preparing(j) && (op === 'exec' || op === 'finish')) throw Error('无卡准备期间无法操作 GPU 任务');
    if (op === 'exec') {
      if (j.mode !== 'interactive') throw Error('仅交互模式可分步执行');
      const prior = j.requests.find(r => r.requestId === a.requestId);
      if (prior && prior.digest !== createHash('sha256').update(a.command).digest('hex'))
        throw Error('相同命令请求 ID 不可换用其他脚本');
      if (!prior) execute(j, a.command, a.requestId);
    }
    if (op === 'finish') {
      if (j.mode !== 'interactive' || j.status !== 'ready') throw Error('请等待交互命令结束后再关闭实例');
      stop(j, a.success ? 'succeeded' : 'failed', '交互任务结束，申请关机');
    }
    return info(j);
  }
  for (const j of db.jobs) {
    if (j.status === 'running') { j.status = 'uncertain'; j.message = '后台重启，不重复运行，等待核对或到期关机'; save(); }
  }
  const timer = setInterval(expire, 1000);
  timer.unref();
  return { rpc, sync, close() { clearInterval(timer); for (const c of controllers.values()) c.abort(); } };
}

module.exports = { createQueue };
