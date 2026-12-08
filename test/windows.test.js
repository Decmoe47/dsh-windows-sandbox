import { strict as assert } from 'node:assert'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { probeRunner, runnerPath } from '../backend.js'

const exec = promisify(execFile)

test('MXC enforces Windows filesystem policy and owns descendant process lifetime', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
  const parent = fileURLToPath(new URL('../../', import.meta.url))
  const base = mkdtempSync(join(parent, '.dsh-mxc-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = realpathSync.native(mkdirSync(join(base, '工作区'), { recursive: true }))
  const outside = realpathSync.native(mkdirSync(join(base, 'outside'), { recursive: true }))
  const hostTemp = mkdirSync(join(base, 'temp'), { recursive: true })
  const runner = runnerPath()
  const args = (mode, extra, script, ...scriptArgs) =>
    [mode, workspace, hostTemp, ...extra, '--', process.execPath, '-e', script, '--', ...scriptArgs]
  const invoke = (mode, extra, script, ...scriptArgs) => exec(runner,
    args(mode, extra, script, ...scriptArgs), { cwd: workspace, timeout: 10000, windowsHide: true })
  const write = "require('fs').writeFileSync(process.argv[1], 'generated')"
  const read = "process.stdout.write(require('fs').readFileSync(process.argv[1], 'utf8'))"
  const denied = async promise => assert.rejects(promise, error => {
    assert.notEqual(error.code, 125, error.stderr)
    assert.match(error.stderr, /EACCES|EPERM|EROFS/)
    return true
  })
  const acl = async path => (await exec(join(process.env.SystemRoot, 'System32', 'icacls.exe'), [path])).stdout
  const label = /Mandatory Label|S-1-16-4096|Low Mandatory Level|低强制级别/i

  await probeRunner(runner)
  const before = await acl(workspace)
  const readable = join(outside, 'seed.txt')
  const local = join(workspace, 'generated.txt')
  const external = join(outside, 'generated.txt')
  writeFileSync(readable, 'existing')
  assert.equal((await invoke('read-only', [], read, readable)).stdout, 'existing')
  await denied(invoke('read-only', [], write, local))
  await denied(invoke('workspace-write', [], write, external))
  assert.equal(existsSync(local), false)
  assert.equal(existsSync(external), false)
  await invoke('workspace-write', [], write, local)
  await invoke('workspace-write', [outside], write, external)
  assert.equal((await acl(workspace)).trim(), before.trim())
  assert.doesNotMatch(await acl(local), label)
  assert.equal((await invoke('workspace-write', [], read, local)).stdout, 'generated')

  const tempScript = `
    const fs = require('fs'), path = require('path');
    fs.writeFileSync(path.join(process.env.TEMP, 'scratch'), 'generated');
    console.log(process.env.TEMP);
  `
  const concurrent = await Promise.all([
    invoke('workspace-write', [], tempScript), invoke('workspace-write', [], tempScript),
  ])
  assert.notEqual(concurrent[0].stdout.trim(), concurrent[1].stdout.trim())
  assert.deepEqual(readdirSync(hostTemp), [])

  const output = join(workspace, 'descendant-late.txt')
  const tree = `
    const { spawn } = require('child_process');
    const late = "setTimeout(() => require('fs').writeFileSync(process.argv[1], 'late'), 1800)";
    spawn(process.execPath, ['-e', late, '--', process.argv[1]], { stdio: 'ignore' });
    console.log('started');
    setInterval(() => {}, 10000);
  `
  const child = spawn(runner, args('workspace-write', [], tree, output),
    { cwd: workspace, windowsHide: true })
  const cleanup = () => { child.kill() }
  t.after(cleanup)
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const closed = once(child, 'close')
  const first = await Promise.race([
    once(child.stdout, 'data').then(([chunk]) => chunk.toString()),
    closed.then(() => { throw new Error(`runner stopped early: ${stderr}`) }),
  ])
  assert.match(first, /started/)
  child.kill()
  await closed
  await delay(2100)
  assert.equal(existsSync(output), false)
})
