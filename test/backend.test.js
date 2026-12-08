import { strict as assert } from 'node:assert'
import test from 'node:test'
import { confinedArgv, localPath, probeRunner, runnerPath } from '../backend.js'

test('workspace-write forwards exact arguments and DSH roots', () => {
  const workspace = 'D:\\workspace'
  const extra = 'D:\\external checkout'
  const command = ['C:\\Program Files\\PowerShell\\pwsh.exe', '-Command', 'echo "a & b"', '']
  const program = runnerPath('x64')
  const wrapped = confinedArgv(command, 'workspace-write', workspace, [workspace, extra], program, true)
  assert.deepEqual(wrapped.argv.slice(0, 4), [program, '--trace', 'workspace-write', workspace])
  assert.deepEqual(wrapped.argv.slice(5), [extra, '--', ...command])
  assert.equal(wrapped.enforcement, 'full')
  assert.equal(wrapped.runnerFailureRules[0].allowedExitCodes[0], 125)
})

test('read-only cannot acquire additional write roots, and the wrapper rejects invalid modes', () => {
  const command = ['git', 'status']
  const workspace = 'D:\\workspace'
  const wrapped = confinedArgv(command, 'read-only', workspace, ['D:\\outside'], runnerPath('x64'))
  assert.deepEqual(wrapped.argv.slice(4), ['--', ...command])
  assert.throws(() => confinedArgv(command, 'danger-full-access', workspace, [], 'runner'), /invalid confined policy/)
  assert.throws(() => confinedArgv([], 'read-only', workspace, [], 'runner'), /empty command/)
})

test('missing launcher and unsupported architectures report failure', async () => {
  await assert.rejects(probeRunner('dsh-missing-test-runner.exe'), /cannot run MXC probe/)
  assert.throws(() => runnerPath('ia32'), /unsupported/)
})

test('DOS and extended DOS names use the same spelling for DSH root checks', () => {
  assert.equal(localPath('\\\\?\\C:\\work'), 'C:\\work')
  assert.equal(localPath('\\\\?\\UNC\\server\\share'), '\\\\?\\UNC\\server\\share')
})
