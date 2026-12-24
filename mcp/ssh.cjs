'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

function identityArgs() {
  const dir = path.join(os.homedir(), '.ssh');
  const preferred = path.join(dir, 'id_rsa_autodl');
  if (!fs.existsSync(preferred)) return [];
  // 指定 -i 后 OpenSSH 不再自动枚举默认文件，保留本机已有的默认身份和 ssh-agent。
  const defaults = ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_xmss', 'id_dsa'];
  return [preferred, ...defaults.map(name => path.join(dir, name)).filter(file => fs.existsSync(file))]
    .flatMap(file => ['-i', file]);
}

function isEndpoint(host, port) {
  return typeof host === 'string' && host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:seetacloud|autodl)\.(?:com|pro)$/i.test(host) &&
    Number.isInteger(port) && port > 0 && port <= 65535;
}

// 仅将校验后的 UUID 和数字插入控制脚本。作业内容走标准输入，传输不完整时不执行。
function remoteScript(id, bytes, seconds, offset, launch) {
  const start = `mkdir -p /root/.autodl-codex
mkdir "$dir"
if ! cat > "$dir/job.sh" || ! test "$(wc -c < "$dir/job.sh")" -eq ${bytes}; then
  rm -f "$dir/job.sh"
  exit 1
fi
nohup bash -c '
  dir=$1
  timeout -k 10s "$2" bash "$dir/job.sh"
  code=$?
  rm -f "$dir/job.sh"
  printf "%s\\n" "$code" > "$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"
' _ "$dir" ${seconds} </dev/null > "$dir/output.log" 2>&1 &
echo "$!" > "$dir/pid"`;

  // 重连只跟随原作业日志，绝不重发命令。退出文件落盘后才回送完成标志。
  return `set -e
umask 077
cd /root
dir=/root/.autodl-codex/${id}
${launch ? start : ''}
if test -f "$dir/exit"; then
  tail -c +${offset + 1} "$dir/output.log"
else
  tail -c +${offset + 1} --pid="$(cat "$dir/pid")" -f "$dir/output.log"
fi
test -s "$dir/exit"
printf '\\nAUTODL_EXIT=${id}:%s\\n' "$(cat "$dir/exit")" >&2`;
}

const TRANSIENT_STDERR = /Connection refused|Connection closed|Connection timed out|Connection reset|kex_exchange_identification|banner exchange|Broken pipe|Operation timed out/i;
const PERMANENT_STDERR = /Permission denied \(|Host key verification failed|Could not resolve hostname/i;

async function run({ id, host, port, command, timeoutMs, signal, onOutput = () => {}, retryDelayMs = 4000 }) {
  if (!isEndpoint(host, port)) throw new Error('无效的 AutoDL SSH 地址或端口');
  if (typeof id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) throw new Error('无效的作业 UUID');
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) throw new Error('无效的作业命令');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new Error('无效的执行超时');
  const input = Buffer.from(command.replaceAll('\r\n', '\n'));
  const args = ['-F', 'none', ...identityArgs(), '-T', '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey',
    '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=6', '-o', 'ConnectionAttempts=3',
    '-o', 'ServerAliveInterval=8', '-o', 'ServerAliveCountMax=3', '-p', String(port), 'root@' + host];
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const decoder = new StringDecoder('utf8');
  let offset = 0;
  function attempt(launch) {
    return new Promise((resolve, reject) => {
      if (stop.aborted) return reject(interruption());
      const script = remoteScript(id, input.length, Math.ceil(timeoutMs / 1000), offset, launch);
      const child = childProcess.spawn('ssh', [...args, script], { windowsHide: true });
      let receipt = '', failed = false;
      function fail(error) {
        if (failed) return;
        failed = true;
        stop.removeEventListener('abort', abort);
        reject(error);
        child.kill();
      }
      const abort = () => fail(interruption());
      stop.addEventListener('abort', abort, { once: true });
      const notStarted = message => Object.assign(new Error(message), { notStarted: launch });
      child.on('error', () => fail(notStarted('SSH 启动失败，请确认 OpenSSH 已安装')));
      // SSH 可能在读完 stdin 前退出。以退出状态和远端完成标志共同判断结果。
      child.stdin.on('error', () => {});
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('error', () => fail(new Error('SSH 输出中断，远端状态待核对')));
      }
      child.stderr.setEncoding('utf8').on('data', s => { receipt = (receipt + s).slice(-256); });
      child.stdout.on('data', chunk => {
        if (failed) return;
        offset += chunk.length;
        try { onOutput(decoder.write(chunk)); }
        catch { fail(new Error('保存作业输出失败')); }
      });
      child.once('close', code => {
        stop.removeEventListener('abort', abort);
        if (code === 255 && launch) {
          if (!offset && PERMANENT_STDERR.test(receipt))
            return reject(notStarted('SSH 建连失败，请核对公钥、主机和端口'));
          if (!offset && TRANSIENT_STDERR.test(receipt))
            return reject(Object.assign(notStarted('SSH 暂不可连接，稍后重试'), { retryable: true }));
          return resolve(null);
        }
        if (code === 255 && !launch && TRANSIENT_STDERR.test(receipt)) {
          return reject(Object.assign(new Error('SSH 连接中断，稍后只读重连原作业'), { reattach: true }));
        }
        const match = receipt.trimEnd().match(/(?:^|\n)AUTODL_EXIT=([\da-f-]+):(\d{1,3})$/i);
        if (code !== 0 || !match || match[1] !== id || Number(match[2]) > 255) {
          return reject(new Error('SSH 未确认远端作业结束，请核对公钥、连接及远端日志'));
        }
        // 包括 124/137，已收到远端退出回执的失败同样应触发批处理收尾。
        resolve({ exitCode: Number(match[2]) });
      });
      child.stdin.end(launch ? input : undefined);
    });
  }
  function interruption() {
    return new Error(timeout.aborted ? 'SSH 作业超时，远端状态待核对' : 'SSH 监控已取消，远端状态待核对');
  }
  const delay = ms => new Promise((resolve, reject) => {
    if (stop.aborted) return reject(interruption());
    const timer = setTimeout(done, ms);
    function done() { stop.removeEventListener('abort', onAbort); resolve(); }
    function onAbort() { clearTimeout(timer); reject(interruption()); }
    stop.addEventListener('abort', onAbort, { once: true });
  });
  // 实例刚进入 running 时容器 sshd 常未监听：对明确的传输前失败做有界重试。
  // 一旦收到过任何远端输出或启动过会话，后续只走 attempt(false) 只读跟随原作业目录，绝不重发启动块。
  const launchBudgetMs = Math.min(120_000, Math.max(0, timeoutMs - 1000));
  const startedAt = Date.now();
  let launched = false, result = null, attachDeadline = 0;
  while (true) {
    if (!launched) {
      try {
        result = await attempt(true);
        launched = true;
      } catch (err) {
        if (!err.retryable || err.notStarted !== true) throw err;
        if (offset > 0 || stop.aborted || Date.now() - startedAt >= launchBudgetMs) throw err;
        await delay(retryDelayMs);
        continue;
      }
    }
    if (!result) {
      if (!attachDeadline) attachDeadline = Math.min(Date.now() + 30_000, startedAt + timeoutMs - 1000);
      try { result = await attempt(false); }
      catch (err) {
        if (err.reattach && !stop.aborted && Date.now() < attachDeadline) {
          await delay(retryDelayMs);
          continue;
        }
        throw err;
      }
    }
    if (result) break;
  }
  const last = decoder.end();
  if (last) onOutput(last);
  return result;
}

module.exports = { isEndpoint, run };
