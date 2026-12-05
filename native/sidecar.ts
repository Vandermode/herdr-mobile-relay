import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { Controller } from './controller';

const VERSION = '1';
const limit = 40 * 1024;
const proof = (key:string, role:string, client:string, server:string) =>
  createHmac('sha256', key).update('herdr-remote/1/' + role + '/' + client + '/' + server).digest('hex');
const token = () => randomBytes(32).toString('hex');
const hex = (x:unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);

async function launch() {
  // Only this short-lived parent writes to the native mod's private process output.
  const worker = spawn(process.execPath, ['--worker'], {detached:true, windowsHide:true,
    cwd:process.execPath.slice(0, Math.max(process.execPath.lastIndexOf('/'), process.execPath.lastIndexOf('\\'))),
    stdio:['ignore','pipe','ignore']});
  const timer = setTimeout(() => { worker.kill(); process.exit(1); }, 8000);
  let line = '';
  worker.stdout!.on('data', chunk => {
    line += chunk.toString();
    if (line.length > 250) process.exit(1);
    if (!line.includes('\n')) return;
    const ready = JSON.parse(line);
    if (!hex(ready.key) || !Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535) process.exit(1);
    clearTimeout(timer);
    worker.stdout!.destroy(); worker.unref();
    process.stdout.write(JSON.stringify(ready), () => process.exit(0));
  });
  worker.once('exit', () => process.exit(1));
  worker.once('error', () => process.exit(1));
}

function serve() {
  const key = token();
  const serverNonce = token();
  const controller = new Controller();
  let peer: Socket | null = null;
  let expiry = setTimeout(end, 12000);
  let poll: ReturnType<typeof setInterval> | undefined;
  function end() {
    clearTimeout(expiry); clearInterval(poll);
    controller.close(); peer?.destroy(); process.exit(0);
  }
  function lease(ms:number) { clearTimeout(expiry); expiry = setTimeout(end,ms); }
  const server = createServer(sock => {
    if (peer) { sock.destroy(); return; }
    peer = sock;
    server.close(); sock.setNoDelay(true);
    let client = '', authenticated = false, busy = false;
    let bytes = Buffer.alloc(0);
    const reply = (value:unknown) => sock.write(JSON.stringify(value)+'\n');
    lease(6000);
    sock.on('data', async chunk => {
      if (busy || bytes.length+chunk.length > (authenticated ? limit : 500)) return end();
      bytes = Buffer.concat([bytes,chunk]);
      const newline = bytes.indexOf(10);
      if (newline < 0) return;
      if (newline !== bytes.length-1) return end();
      busy = true;
      try {
        const req = JSON.parse(bytes.toString('utf8')); bytes = Buffer.alloc(0);
        if (!client) {
          if (!hex(req.client)) return end();
          client = req.client;
          reply({server:serverNonce, proof:proof(key,'server',client,serverNonce)});
        } else if (!authenticated) {
          const expected = proof(key,'client',client,serverNonce);
          if (!hex(req.proof) || !timingSafeEqual(Buffer.from(expected),Buffer.from(req.proof))) return end();
          authenticated = true; lease(30000);
          await controller.start();
          poll = setInterval(()=>controller.tick(), 1500);
          reply({ready:true});
        } else {
          lease(30000);
          if (req.op === 'close') return end();
          const accepted = await controller.command(req);
          reply({state:controller.snapshot(), accepted:accepted===true});
        }
      } catch { end(); }
      finally { busy = false; }
    });
    sock.once('error',end); sock.once('close',end);
  });
  server.once('error',end);
  server.listen({host:'127.0.0.1',port:0,exclusive:true}, () => {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return end();
    process.stdout.write(JSON.stringify({port:addr.port,key})+'\n');
  });
}
if (process.argv[2] === '--launch') await launch();
else if (process.argv[2] === '--worker') serve();
else if (process.argv[2] === '--version') console.log('Herdr Remote Control '+VERSION);
else process.exitCode = 2;
