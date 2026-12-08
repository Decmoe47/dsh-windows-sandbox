#!/usr/bin/env node
import { platform, release, arch } from 'node:os'
import { checkRunner, runnerPath } from '../backend.js'

try {
  if (platform() !== 'win32') throw new Error('此插件需要 Windows')
  const runner = runnerPath()
  console.log(`Windows ${release()} (${arch()})\nRunner: ${runner}`)
  await checkRunner(runner)
  console.log('MXC ProcessContainer API 可用，只读容器启动检测通过。')
} catch (error) {
  console.error(`MXC 不可用：${error.message}`)
  process.exitCode = 1
}
