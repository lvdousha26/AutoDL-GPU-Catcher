'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const host = '127.0.0.1';
const file = 'autodl-helper.user.js';

function serveInstall(lifetime = 30 * 60_000) {
  const source = fs.readFileSync(path.join(__dirname, '..', file));
  const server = http.createServer((req, res) => {
    if (req.headers.host !== host + ':' + server.address().port || req.url !== '/' + file)
      return res.writeHead(404).end();
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8', 'Content-Length': source.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Connection': 'close'
    });
    res.end(req.method === 'HEAD' ? undefined : source);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const timeout = setTimeout(() => server.close(), lifetime);
      server.once('close', () => clearTimeout(timeout));
      resolve({ server, url: 'http://' + host + ':' + server.address().port + '/' + file });
    });
  });
}

if (require.main === module) {
  serveInstall().then(({ url }) => {
    console.log(url);
    if (process.argv.includes('--open')) {
      const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true, stdio: 'ignore' });
      browser.on('error', () => console.error('请在已安装油猴的浏览器打开上方链接。'));
    }
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { serveInstall };
