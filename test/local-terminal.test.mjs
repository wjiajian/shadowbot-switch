import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { runLocalTerminal } from '../dist/service/host/local-terminal.js';
import { get, listen, modelFixture, start, stream, tempFixture } from './helpers/bridge.mjs';
import { tempDirectory } from './helpers/store.mjs';

const windowsLauncher = { skip: process.platform !== 'win32' || !existsSync('dist/launcher.exe') ? 'requires the built Windows launcher' : false };

test('Pi picks up the terminal setting, asks for the exact command and runs with the login environment', windowsLauncher, async () => {
  const f = tempFixture();
  const command = "Set-Content -LiteralPath 'ran.txt' -Value '已执行'\n[Environment]::GetEnvironmentVariable('LOCALAPPDATA')";
  const changed = command + '\nWrite-Output changed';
  const model = modelFixture({ terminalCommandFor: text => text.includes('changed-terminal') ? changed : text.includes('probe-terminal') ? command : undefined });
  let bridge, events;
  try {
    const endpoint = await listen(model.server);
    const redirected = join(f.root, 'redirected');
    const config = { permission: 'allow', model: 'fixture/model', provider: { fixture: { npm: '@ai-sdk/openai-compatible',
      options: { baseURL: endpoint }, models: { model: {} } } } };
    bridge = await start(f, config, { PATH: redirected, APPDATA: redirected, USERPROFILE: redirected, LOCALAPPDATA: redirected });
    const { api } = bridge;
    const session = await get(api('/session', { method: 'POST' }));
    const send = text => get(api('/session/' + session.id + '/message', { method: 'POST', data: { parts: [{ type: 'text', text }] } }));
    await send('list available tools');
    const hasTerminal = () => model.requests.at(-1).request.tools.some(tool => tool.function.name === 'local_terminal');
    assert.equal(hasTerminal(), false);
    const settings = join(f.workspace, '.shadowbot-switch');
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, 'shadowbot.json'), '{"localTerminal":true}');
    events = await stream(api);
    async function attempt(reply, prompt = 'probe-terminal', expected = command) {
      const done = send(prompt);
      const ask = (await events.until(event => event.type === 'permission.asked')).properties;
      assert.equal(ask.permission, 'local_terminal');
      assert.deepEqual(ask.metadata, { cwd: realpathSync.native(f.workspace), command: expected });
      assert.ok(ask.patterns[0].includes(expected));
      await get(api('/permission/' + ask.id + '/reply', { method: 'POST', data: { reply } }));
      return await done;
    }
    await attempt('reject');
    assert.equal(existsSync(join(f.workspace, 'ran.txt')), false);
    await attempt('once');
    assert.ok(hasTerminal());
    const history = await get(api('/session/' + session.id + '/message'));
    const part = history.flatMap(message => message.parts).findLast(item => item.type === 'tool' && item.tool === 'local_terminal');
    assert.ok(part, 'missing terminal tool card');
    assert.equal(part.state.status, 'completed', JSON.stringify(part.state));
    assert.ok(part.state.output.toLowerCase().includes(process.env.LOCALAPPDATA.toLowerCase()));
    assert.equal(readFileSync(join(f.workspace, 'ran.txt'), 'utf8').trim(), '已执行');
    await attempt('reject'); // An "allow once" response must not grant future runs.
    await attempt('always');
    await send('probe-terminal');
    await attempt('reject', 'changed-terminal', changed);
    writeFileSync(join(settings, 'shadowbot.json'), '{"localTerminal":false}');
    await send('list tools again');
    assert.equal(hasTerminal(), false);
  } finally {
    await events?.close();
    await bridge?.stop();
    model.server.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('terminal reports native exits and abort kills PowerShell and its child', windowsLauncher, async t => {
  const root = tempDirectory(t);
  const launcher = resolve('dist/launcher.exe');
  const controller = new AbortController();
  await assert.rejects(runLocalTerminal(launcher, root, 'cmd.exe /c exit 19', controller.signal), /退出码：19/);
  const running = runLocalTerminal(launcher, root, [
    "$child = Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -WindowStyle Hidden -PassThru",
    "Set-Content 'pids.tmp' -Value \"$PID,$($child.Id)\"; Move-Item 'pids.tmp' 'pids'",
    'Start-Sleep 60',
  ].join('\n'), controller.signal);
  const stopped = assert.rejects(running, /abort/i);
  try {
    for (let i = 0; i < 300 && !existsSync(join(root, 'pids')); i++) await delay(50);
    assert.ok(existsSync(join(root, 'pids')), 'PowerShell did not start its child');
  } finally {
    controller.abort();
    await stopped;
  }
  for (const pid of readFileSync(join(root, 'pids'), 'utf8').trim().split(',').map(Number)) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
});
