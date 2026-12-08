import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runnerPath } from '../backend.js'

if (process.platform !== 'win32') throw new Error('Build the Windows launcher on Windows with Rust and MSVC')
const native = new URL('../native/', import.meta.url)
const target = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : fileURLToPath(new URL('target/', native))
execFileSync('cargo', ['build', '--locked', '--release', '--target-dir', target], {
  cwd: fileURLToPath(native), stdio: 'inherit',
})
mkdirSync(new URL('../bin/', import.meta.url), { recursive: true })
copyFileSync(join(target, 'release', 'dsh-windows-sandbox-runner.exe'), runnerPath())
