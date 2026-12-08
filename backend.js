import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const packageRoot = realpathSync.native(fileURLToPath(new URL('.', import.meta.url)))

export function localPath(path) {
  return /^\\\\\?\\[a-z]:\\/i.test(path) ? path.slice(4) : path
}

export function runnerPath(arch = process.arch) {
  if (!['x64', 'arm64'].includes(arch)) throw new Error(`Windows architecture ${arch} is unsupported`)
  return fileURLToPath(new URL(`./bin/dsh-windows-sandbox-${arch}.exe`, import.meta.url))
}

export async function probeRunner(program = runnerPath()) {
  try {
    const { stdout } = await exec(program, ['--probe'], { timeout: 5000, windowsHide: true })
    if (stdout.trim() !== 'dsh-windows-sandbox: MXC ProcessContainer available') {
      throw new Error('unexpected launcher response')
    }
  } catch (error) {
    const firstLine = error.stderr?.trim().split(/\r?\n/, 1)[0]
    throw new Error(firstLine || (error.killed ? 'MXC probe timed out' : `cannot run MXC probe (${error.code ?? error.message})`), { cause: error })
  }
}

export async function checkRunner(program = runnerPath()) {
  await probeRunner(program)
  const windows = process.env.SystemRoot
  if (!windows || !win32.isAbsolute(windows)) throw new Error('Windows SystemRoot is unavailable')
  const args = ['read-only', windows, tmpdir(), '--', win32.join(windows, 'System32', 'cmd.exe'), '/c', 'echo DSH_MXC_OK']
  try {
    const { stdout } = await exec(program, args, { cwd: windows, timeout: 10000, windowsHide: true })
    if (stdout.trim() !== 'DSH_MXC_OK') throw new Error('unexpected smoke-test output')
  } catch (error) {
    throw new Error(error.stderr?.trim().split(/\r?\n/, 1)[0] || error.message, { cause: error })
  }
}

export function confinedArgv(argv, mode, workspace, writableRoots, program, debug) {
  if (!['read-only', 'workspace-write'].includes(mode)) throw new Error('invalid confined policy')
  if (argv.length === 0 || argv[0].length === 0) throw new Error('empty command')
  const roots = mode === 'workspace-write' ? writableRoots : []
  for (const root of roots) {
    const relative = win32.relative(localPath(root), localPath(packageRoot))
    if (relative === '' || (!win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'))) {
      throw new Error('a writable directory contains the installed sandbox plugin')
    }
  }

  return {
    argv: [
      program, ...(debug ? ['--trace'] : []), mode, workspace, tmpdir(),
      ...roots.filter(root => root !== workspace), '--', ...argv,
    ],
    enforcement: 'full',
    denialSignatures: [
      'access is denied', 'access denied', 'permission denied', ' is denied.',
      'unauthorizedaccessexception', '拒绝访问', '访问被拒绝',
    ],
    runnerFailureRules: [{ allowedExitCodes: [125], fatalSignatures: ['dsh-windows-sandbox: runner failed:'] }],
  }
}
