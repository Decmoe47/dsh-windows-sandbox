import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { localPath } from '../backend.js'
import manifest from '../package.json' with { type: 'json' }

async function checkProfile(archive, fixture, packageFile) {
  const app = join(archive, 'dsh', 'node_modules', '@deepseek-ai')
  const load = (name, relative = 'lib/index.js') => import(pathToFileURL(join(app, name, relative)).href)
  const bootApi = await load('dsh-app-boot')
  const anchor = join(app, 'dsh', 'package.json')
  const config = join(fixture, 'cordis.yml')
  const pkg = join(fixture, 'node_modules', manifest.name)
  mkdirSync(pkg, { recursive: true })
  execFileSync('tar.exe', ['-xf', packageFile, '-C', pkg, '--strip-components=1'])
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({
    name: 'sandbox-integration-profile', private: true,
    dependencies: { [manifest.name]: manifest.version }, dsh: { profile: { bundles: [manifest.name] } },
  }))
  const workspace = join(fixture, '工作区')
  mkdirSync(workspace)
  const outside = join(fixture, 'outside')
  mkdirSync(outside)
  const splitSessions = existsSync(join(app, 'dsh-session-store', 'package.json'))
  const { ArraySessionData } = splitSessions ? await load('dsh-session-data') : {}
  const { buildSessionHeader } = await load('dsh-session')
  function createSession(host, cwd) {
    if (!splitSessions) return host.sessions.create(undefined, { meta: { cwd } })
    const header = buildSessionHeader(crypto.randomUUID(), { cwd })
    const data = new ArraySessionData({ header, events: [], inheritedEventCount: 0 }, host.sessionData)
    const session = host.sessions.prepare(data, { mode: 'write' })
    host.sessions.enter(session)
    host.sessions.announce(session)
    return session
  }
  const nodeFixture = [
    { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: workspace, mode: 'workspace-write' } },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'pwsh', name: '@deepseek-ai/dsh-pwsh-sandbox' },
    ...(splitSessions ? [
      { id: 'session-data', name: '@deepseek-ai/dsh-session-data-persisted' },
      { id: 'sessions', name: '@deepseek-ai/dsh-session-store' },
      { id: 'tool-registry', name: '@deepseek-ai/dsh-tool-registry-native' },
    ] : [{ id: 'sessions', name: '@deepseek-ai/dsh-session' }]),
    { id: 'session-projections', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'approval', name: '@deepseek-ai/dsh-user-approval' },
    { id: 'fs', name: '@deepseek-ai/dsh-fs-sandbox' },
    { id: 'commands', name: '@deepseek-ai/dsh-commands' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'shell-env', name: '@deepseek-ai/dsh-shell-env' },
    { id: 'working-directory', name: '@deepseek-ai/dsh-working-directory', config: { defaultDirectory: workspace } },
    { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', config: { enableRunInBackground: false } },
  ]
  writeFileSync(config, JSON.stringify(nodeFixture))
  const profile = bootApi.loadProfileDirectory('test', fixture, anchor, { userLayer: false })
  assert.equal(profile.layers.length, 1)
  const resolution = await bootApi.createRuntimeResolution({ installAnchor: anchor, profile, home: fixture })
  const patches = profile.layers.flatMap(layer => layer.patches)
  const ctx = await bootApi.boot('sandbox smoke', config, patches, async host => {
    await host.plugin(bootApi.PluginPackages, { resolution })
  })
  try {
    assert.equal(ctx.sandbox.constructor.name, 'MxcSandboxProvider')
    console.log('DSH_PROFILE_MOUNT_OK')
    const marker = join(outside, 'approval.txt')
    const escaped = marker.replaceAll("'", "''")
    const writeOutside = `$ErrorActionPreference = 'Stop'; [IO.File]::WriteAllText('${escaped}', 'allowed')`
    const execute = async (command, mode = 'workspace-write', options = {}) => {
      const execution = await ctx.shell.execute(ctx.shell.resolve({
        command, workdir: workspace, sandboxPolicy: { workspaceRoot: workspace, mode }, ...options,
      }))
      return execution.result()
    }
    const denied = await execute(writeOutside)
    assert.ok(denied.sandbox.denied)
    assert.ok(!existsSync(marker))
    const emit = await execute("[IO.File]::WriteAllText('local.txt','mxc'); Get-Content 'local.txt'")
    assert.equal(emit.exitCode, 0)
    assert.ok(existsSync(join(workspace, 'local.txt')))

    const session = createSession(ctx, workspace)
    session.append('turn/start', { turn: 1 })
    const agent = { ctx, session }
    let answer = 'rejected'
    ctx.on('approval/request', () => Promise.resolve(answer))
    const pwsh = ctx.tools.get('pwsh')
    const toolContext = { agent, signal: new AbortController().signal }
    const toolArgs = { command: writeOutside, description: 'Write the disposable test marker', workdir: workspace }
    const requested = { ...toolArgs, sandbox_permissions: 'danger-full-access', justification: 'disposable test marker' }
    await assert.rejects(pwsh.execute(requested, toolContext), { code: 'SANDBOX_ESCALATION_REJECTED' })
    assert.ok(!existsSync(marker))
    answer = 'allowed-once'
    assert.equal((await pwsh.execute(requested, toolContext)).exitCode, 0)
    assert.ok(existsSync(marker))
    assert.equal((await pwsh.execute(toolArgs, toolContext)).sandbox.denied, true)
    assert.equal(ctx.sandboxPolicy.resolve({ session }).mode, 'workspace-write')
    console.log('DSH_APPROVAL_REJECT_GRANT_RECONFINE_OK')
    const status = await ctx.commands.execute(agent, '/windows-sandbox', [], toolContext.signal)
    assert.equal(status?.result.kind, 'success', status?.result.text)

    const peer = { ctx, session: createSession(ctx, outside) }
    const simultaneous = await Promise.all([
      pwsh.execute({ ...toolArgs, command: "[IO.File]::WriteAllText('parallel.txt', 'first')" }, toolContext),
      pwsh.execute({ ...toolArgs, workdir: outside, command: "[IO.File]::WriteAllText('parallel.txt', 'second')" }, { ...toolContext, agent: peer }),
    ])
    assert.ok(simultaneous.every(result => result.exitCode === 0))
    assert.ok(existsSync(join(workspace, 'parallel.txt')))
    assert.ok(existsSync(join(outside, 'parallel.txt')))
    console.log('DSH_PARALLEL_SESSIONS_OK')
    const localFs = await ctx.fs.resolve('native-file.txt', { cwd: workspace })
    await ctx.fs.writeText(localFs, 'native fs')
    const outerFs = await ctx.fs.resolve(join(outside, 'native-file.txt'), { cwd: workspace })
    await assert.rejects(ctx.fs.writeText(outerFs, 'denied'), { code: 'FS_SANDBOX_DENIED' })
    console.log('DSH_NATIVE_FILES_OK')

    const git = await ctx.subprocess.resolveExecutable('git')
    const gitIn = async (directory, grant, ...gitArgs) => {
      const command = await ctx.sandbox.confine([git, ...gitArgs], {
        mode: 'workspace-write', workspaceRoot: workspace, additionalWritableRoots: grant,
      })
      const proc = await ctx.subprocess.spawn({
        argv: command.argv, cwd: directory, graceMs: 250, env: { GIT_CONFIG_COUNT: undefined, GIT_TERMINAL_PROMPT: '0' }, stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } },
      })
      const result = await proc.done
      await proc.waitForExit()
      assert.equal(result.exitCode, 0, proc.collected.stderr.readFrom(0).text)
      return proc.collected.stdout.readFrom(0).text
    }
    await gitIn(workspace, [], 'init')
    await gitIn(workspace, [], 'add', 'local.txt')
    await gitIn(workspace, [], '-c', 'user.name=Sandbox test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'sandbox fixture')
    const checkout = join(outside, 'git checkout')
    mkdirSync(checkout)
    await gitIn(workspace, [checkout], 'worktree', 'add', '-b', 'fixture', checkout)
    await gitIn(checkout, [checkout], 'status', '--short')
    console.log('DSH_GIT_EXTERNAL_WORKTREE_OK')

    const terminalCommand = await ctx.sandbox.confine([ctx.shell.pwshPath, '-NoLogo', '-NoProfile', '-Command',
      '[Console]::WriteLine("DSH_TTY_READY"); if ([Console]::ReadLine() -ne "hello") { exit 3 }'],
      { mode: 'read-only', workspaceRoot: workspace })
    const terminal = await ctx.subprocess.spawnTerminal({
      argv: terminalCommand.argv, cwd: workspace, rows: 25, cols: 100, terminalType: 'xterm-256color', graceMs: 250,
    })
    try {
      let screen = ''
      for await (const piece of terminal.output.iterator({ destroyOnReturn: false })) {
        screen += piece.toString()
        if (screen.includes('DSH_TTY_READY')) break
      }
      assert.match(screen, /DSH_TTY_READY/)
      await terminal.write('hello\r')
      assert.equal((await terminal.done).exitCode, 0)
    } finally { await terminal.terminate() }
    console.log('DSH_CONPTY_OK')

    const timeout = await execute('Start-Sleep -Seconds 10', 'workspace-write', { timeoutMs: 250 })
    assert.equal(timeout.timedOut, true)
    console.log('DSH_TIMEOUT_OK')

    const csc = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    const cs = join(workspace, 'GuiProbe.cs')
    const exe = join(workspace, 'GuiProbe.exe')
    writeFileSync(cs, `
  using System;
  using System.Runtime.InteropServices;
  class GuiProbe {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr CreateWindowExW(uint ex, string type, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr hwnd);
    static int Main() {
      IntPtr hwnd = CreateWindowExW(0, "STATIC", "DSH MXC smoke test", 0, 0, 0, 30, 30, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
      if (hwnd == IntPtr.Zero) return 2;
      DestroyWindow(hwnd);
      Console.WriteLine("GUI_CREATED");
      return 0;
    }
  }`)
    const quote = text => "'" + text.replaceAll("'", "''") + "'"
    const built = await execute(`& ${quote(csc)} /nologo /target:exe ${quote('/out:GuiProbe.exe')} ${quote('GuiProbe.cs')}; exit $LASTEXITCODE`)
    assert.equal(built.exitCode, 0, JSON.stringify(built))
    const gui = await execute(`& ${quote(exe)}; exit $LASTEXITCODE`)
    assert.equal(gui.exitCode, 0, JSON.stringify(gui))
    assert.match(gui.stdout.text, /GUI_CREATED/)
    const fromHost = await execute(`& ${quote(exe)}; exit $LASTEXITCODE`, 'danger-full-access')
    assert.equal(fromHost.exitCode, 0, JSON.stringify(fromHost))
    assert.match(fromHost.stdout.text, /GUI_CREATED/)
    const label = await execute(`icacls.exe ${quote(exe)}`, 'read-only')
    assert.doesNotMatch(label.stdout.text, /S-1-16-4096|Low Mandatory Level|低强制级别/i)
    console.log('DSH_COMPILE_AND_GUI_OK')
  } finally {
    await ctx.fiber.dispose()
  }
  const configuredNative = await bootApi.boot('native setting smoke', config, [
    ...patches, { id: 'windows-sandbox', config: { backend: 'native' } },
  ], async host => {
    await host.plugin(bootApi.PluginPackages, { resolution })
  })
  try {
    assert.equal(configuredNative.sandbox.constructor.name, 'LocalSandboxProvider')
    console.log('DSH_NATIVE_SETTING_OK')
  } finally {
    await configuredNative.fiber.dispose()
  }
  const disabled = await bootApi.boot('native smoke', config, [], async host => {
    await host.plugin(bootApi.PluginPackages, { resolution })
  })
  try {
    assert.equal(disabled.sandbox.constructor.name, 'LocalSandboxProvider')
    const activeFiberState = 2
    const gate = Promise.withResolvers()
    await disabled.plugin(Object.assign(scope => {
      scope.effect(() => () => gate.promise)
    }, { inject: ['sandbox'] }))
    const change = bootApi.recomposeProfile(disabled, patches, 'hot enable smoke', { requiredIds: ['windows-sandbox'] })
    change.catch(() => {})
    try {
      const row = () => [...disabled.loader.entries()].find(entry => entry.options.id === 'windows-sandbox')
      for (let attempt = 0; attempt < 100 && row()?.fiber?.state !== activeFiberState; attempt++) await delay(20)
      assert.equal(row()?.fiber?.state, activeFiberState, 'replacement row should activate while the outgoing provider is still registered')
      assert.equal(disabled.reflect.get('sandbox', false).constructor.name, 'LocalSandboxProvider')
      const agent = { ctx: disabled, session: createSession(disabled, workspace) }
      const status = await disabled.commands.execute(agent, '/windows-sandbox', [], new AbortController().signal)
      assert.match(status?.result.text, /重新启动 DSH/)
    } finally {
      gate.resolve()
      await change
    }
    assert.equal(disabled.sandbox.constructor.name, 'MxcSandboxProvider')
    console.log('DSH_HOT_ENABLE_AFTER_RELEASE_OK')
    await bootApi.recomposeProfile(disabled, [], 'hot disable smoke')
    assert.equal(disabled.sandbox.constructor.name, 'LocalSandboxProvider')
    console.log('DSH_HOT_DISABLE_RESTORES_NATIVE_OK')
  } finally {
    await disabled.fiber.dispose()
  }
}

if (process.argv[2] === '--host') {
  await checkProfile(...process.argv.slice(3))
  process.exit(0)
} else {
  const app = process.argv[2] ?? join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
  const packageFile = resolve(fileURLToPath(new URL(`../${manifest.name}-${manifest.version}.tgz`, import.meta.url)))
  assert.ok(existsSync(packageFile), 'Run npm pack before the Desktop test')
  const fixture = mkdtempSync(fileURLToPath(new URL('./.desktop-smoke-', import.meta.url)))
  try {
    const archive = join(dirname(app), 'resources', 'app.asar')
    const scratch = join(fixture, 'temp')
    mkdirSync(scratch)
    const result = spawnSync(app, [fileURLToPath(import.meta.url), '--host', archive, localPath(fixture), packageFile], {
      env: {
        ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: fixture, DSH_TELEMETRY_DISABLED: '1',
        TEMP: scratch, TMP: scratch,
      },
      stdio: 'inherit', timeout: 45000, windowsHide: true,
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally {
    rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
}
