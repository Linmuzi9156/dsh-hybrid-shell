import { AsyncLocalStorage } from 'node:async_hooks'
import { win32 } from 'node:path'
import { bashBase } from './host-compat.js'
import { gitBashFingerprint, resolveGitBash } from './git-bash.js'

// A preset can serve several sessions concurrently. Capture the individual
// caller while the native tool builds its spec, including for queued jobs.
export const bashCaller = new AsyncLocalStorage()
const caller = Symbol('hybrid caller')

function requireFullAccess(ctx, session) {
  let mode
  try { if (session) mode = ctx.get('sandboxPolicy')?.resolve({ session })?.mode } catch {}
  if (mode !== 'danger-full-access') {
    throw new Error('SHELL_PERMISSION_DENIED: Git Bash requires confirmed full access. Use permitted file tools or pwsh.')
  }
}

export function verifiedExecutor(Base, configured, discover = resolveGitBash, fingerprint = gitBashFingerprint) {
  // Cordis wraps a service in a context proxy. Cache only installation
  // identity in the mount's closure, never session policy or command data.
  let verified
  return class HybridBash extends Base {
    get program() {
      if (verified && fingerprint(verified.root) === verified.fingerprint) {
        return { dialect: 'bash', executable: verified.path }
      }
      return undefined
    }

    resolve(request) {
      return { ...super.resolve(request), [caller]: bashCaller.getStore() }
    }

    async execute(spec) {
      const session = spec[caller]
      requireFullAccess(this.ctx, session)
      spec.signal?.throwIfAborted()
      if (typeof this.executeArgv !== 'function') {
        throw new Error('GIT_BASH_UNSUPPORTED: DSH lacks explicit argv execution. Use permitted pwsh or file tools.')
      }
      let git = verified
      if (!git || fingerprint(git.root) !== git.fingerprint) {
        verified = undefined
        git = await discover({ configured, signal: spec.signal })
        if (!git?.ok || !git.verified || !git.fingerprint || !/^[A-Za-z]:[\\/]/.test(git.root) ||
            git.path !== win32.join(git.root, 'bin', 'bash.exe')) {
          throw new Error('GIT_BASH_UNAVAILABLE: ' + (git?.reason || '无法验证 Git Bash。') + ' 可在原权限下使用 PowerShell 或文件工具。')
        }
        verified = git
      }
      spec.signal?.throwIfAborted()
      requireFullAccess(this.ctx, session)
      if (fingerprint(git.root) !== git.fingerprint) {
        verified = undefined
        throw new Error('GIT_BASH_CHANGED: Git for Windows changed during validation. No command ran.')
      }
      // Preserve DSH's subprocess lifecycle, output caps, signal and jobs.
      return this.executeArgv(spec, [git.path, '-c', spec.command])
    }
  }
}

export async function apply(ctx, config = {}) {
  const mod = await ctx.fiber.entry.parent.tree.import('@deepseek-ai/dsh-bash-local')
  const Base = bashBase(mod)
  if (!Base) throw new Error('DSH 缺少本地 Bash 执行器。请核对版本。')
  const { bashPath, ...settings } = config
  const Executor = process.platform === 'win32' ? verifiedExecutor(Base, bashPath) : Base
  await ctx.plugin(Executor, settings).await()
}
