import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { object } from '../config.js';
import { UserError } from '../errors.js';
import type { HostToolSpec } from './tools.js';

export const terminalName = 'local_terminal';
const bundledLauncher = fileURLToPath(new URL('../../launcher.exe', import.meta.url));

export async function runLocalTerminal(launcher: string, cwd: string, command: string | null, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(launcher, [command === null ? 'local-terminal-probe' : 'local-terminal'], {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const chunks: Buffer[] = [];
  const maxBytes = 48 * 1024;
  let bytes = 0, truncated = false;
  const collect = (chunk: Buffer) => {
    const keep = Math.min(chunk.length, maxBytes - bytes);
    if (keep) chunks.push(chunk.subarray(0, keep));
    bytes += keep;
    if (keep < chunk.length) truncated = true;
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const stop = () => { child.kill(); }; // Closing the helper's Windows Job kills its entire process tree.
  signal.addEventListener('abort', stop, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; stop(); }, command === null ? 10_000 : 120_000);
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
      child.stdin.on('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') { stop(); reject(error); }
      });
      child.stdin.end(command ?? '', 'utf8');
    });
    signal.throwIfAborted();
    if (timedOut) throw new UserError('本机 PowerShell 执行超时，已停止进程。');
    const output = Buffer.concat(chunks).toString('utf8').trimEnd();
    const text = [output, truncated ? '[输出已截断]' : '', `PowerShell 退出码：${exitCode}`].filter(Boolean).join('\n');
    if (exitCode !== 0) throw new UserError(text);
    return { content: [{ type: 'text' as const, text }], details: { exitCode, truncated } };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export function terminalTool(root: string, signal: AbortSignal): HostToolSpec {
  return { name: terminalName, label: '本机 PowerShell', description: 'Run a PowerShell 7 command on the local Windows computer, in the current ShadowBot app directory. Each call uses a fresh non-interactive shell and requires user approval.',
    parameters: { type: 'object', properties: { command: { type: 'string', minLength: 1 } }, required: ['command'], additionalProperties: false },
    execute: (_id, args) => {
      if (!object(args) || typeof args.command !== 'string' || !args.command.trim()) throw new UserError('请输入 PowerShell 命令。');
      return runLocalTerminal(bundledLauncher, root, args.command, signal);
    } };
}
