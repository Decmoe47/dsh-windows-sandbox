import { existsSync } from 'node:fs'

if (!['x64', 'arm64'].some(arch => existsSync(new URL(`../bin/dsh-windows-sandbox-${arch}.exe`, import.meta.url)))) {
  throw new Error('Build the Windows runner with npm run build before packing')
}
