import { realpathSync, statSync } from 'node:fs'
import Schema from '@deepseek-ai/schemastery'
import {
  SandboxPreparationError, SandboxProvider, SandboxUnavailableError, workspaceWritableRoots,
} from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { checkRunner, confinedArgv, localPath, probeRunner, runnerPath } from './backend.js'

// Cordis 4.1.0 in DSH rc.5 inlines its FiberState const enum in the runtime.
const FIBER_LOADING = 1
const FIBER_ACTIVE = 2

export const Config = Schema.object({
  backend: Schema.union(['mxc', 'native']).default('mxc').description('后端。mxc 使用 Windows MXC，native 使用 DSH 原生沙箱。'),
  debug: Schema.boolean().default(false).description('将 MXC 启动阶段和耗时写入命令的标准错误。'),
})

class MxcSandboxProvider extends SandboxProvider {
  constructor(ctx, debug) {
    super(ctx)
    this.debug = debug
  }

  async confine(argv, policy, signal) {
    signal?.throwIfAborted()
    let program
    try {
      program = runnerPath()
      this.probe ??= probeRunner(program).catch(error => {
        this.probe = undefined
        throw error
      })
      await this.probe
    } catch (error) {
      signal?.throwIfAborted()
      throw new SandboxUnavailableError(policy.mode, `Windows MXC: ${error.message}`)
    }
    signal?.throwIfAborted()
    try {
      const workspace = localPath(realpathSync.native(policy.workspaceRoot))
      if (!statSync(workspace).isDirectory()) throw new Error('workspace must be a directory')
      const roots = workspaceWritableRoots({
        ...policy, workspaceRoot: workspace, additionalWritableRoots: policy.additionalWritableRoots?.map(localPath),
      }).map(localPath)
      return confinedArgv(argv, policy.mode, workspace, roots, program, this.debug)
    } catch (error) {
      if (error.code === 'SANDBOX_INVALID_ROOT') throw error
      throw new SandboxPreparationError(
        `Windows MXC could not prepare the command: ${error.message}`, 'SANDBOX_PREPARATION_FAILED', { cause: error },
      )
    }
  }
}

export function apply(ctx, { backend = 'mxc', debug = false } = {}) {
  let mounted = false
  const mount = () => {
    if (backend === 'native') {
      new LocalSandboxProvider(ctx, { runnerCommand: [], runnerFailureSignatures: [], probeTimeoutMs: 5000 })
    } else {
      new MxcSandboxProvider(ctx, debug)
    }
    mounted = true
  }

  // Deferred registration follows dsh-plugin-wsl-env's same-name service takeover (MIT).
  // Cordis still owns the outgoing service while its dependents drain during HMR.
  if (ctx.reflect.get('sandbox', false) === undefined) mount()
  else {
    const stop = ctx.on('internal/service', (name, value) => {
      if (name !== 'sandbox' || value !== undefined || ctx.reflect.get(name, false) !== undefined) return
      if (ctx.fiber.state !== FIBER_LOADING && ctx.fiber.state !== FIBER_ACTIVE) return
      stop()
      mount()
    })
    ctx.logger.info('dsh-windows-sandbox: waiting for the previous sandbox provider to release its registration')
  }

  ctx.inject(['commands'], scope => {
    scope.effect(() => scope.commands.register({
      definitionId: 'dsh-windows-sandbox/status',
      name: 'windows-sandbox',
      description: '显示当前沙箱后端并检测 Windows MXC',
      async handler() {
        if (!mounted) return { kind: 'error', text: '沙箱后端正在切换。请完整退出并重新启动 DSH。' }
        if (backend === 'native') return { kind: 'success', text: '当前使用 DSH 原生沙箱。' }
        try {
          await checkRunner()
          return { kind: 'success', text: '当前使用 Windows MXC。只读容器启动检测通过。' }
        } catch (error) {
          return { kind: 'error', text: `当前使用 Windows MXC。启动检测失败：${error.message}` }
        }
      },
    }))
  })
}
