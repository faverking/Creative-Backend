import { spawn, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { once } from 'node:events';

// The supplied executable runs a temporary loopback-only nginx with its own prefix and pid.
export async function startAskProxy(executable: string, prefix: string, origin: string) {
  // nginx on Windows rejects configuration paths containing an 8.3 alias.
  prefix = realpathSync.native(prefix);
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  await mkdir(join(prefix, 'logs'), { recursive: true });
  await mkdir(join(prefix, 'temp'), { recursive: true });
  await writeFile(
    join(prefix, 'nginx.conf'),
    [
      'daemon off;',
      'worker_processes 1;',
      'events { worker_connections 64; }',
      'http { server { listen 127.0.0.1:' + port + '; location / {',
      'proxy_pass ' + origin + '; proxy_http_version 1.1; proxy_set_header Connection "";',
      'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '} } }',
    ].join('\n'),
  );
  const args = ['-p', prefix.replace(/\\/g, '/') + '/', '-c', 'nginx.conf'];
  const proc: ChildProcess = spawn(executable, args, {
    cwd: prefix,
    stdio: 'ignore',
    windowsHide: true,
  });
  const stopped = once(proc, 'exit');
  const base = 'http://127.0.0.1:' + port;
  const stop = async () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const quitter = spawn(executable, [...args, '-s', 'quit'], {
      cwd: prefix,
      stdio: 'ignore',
      windowsHide: true,
    });
    await once(quitter, 'exit');
    await stopped;
  };
  try {
    for (let i = 0; i < 80; i++) {
      if (proc.exitCode !== null) {
        const diagnostic = await readFile(join(prefix, 'logs', 'error.log'), 'utf8').catch(
          () => 'no error log',
        );
        throw new Error('nginx exited during startup: ' + diagnostic.slice(-1600));
      }
      try {
        const response = await fetch(base);
        await response.body?.cancel();
        return { base, stop };
      } catch {
        await delay(50);
      }
    }
    throw new Error('nginx did not start');
  } catch (error) {
    await stop();
    throw error;
  }
}
