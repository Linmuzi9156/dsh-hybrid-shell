import { AsyncLocalStorage } from 'node:async_hooks'
import { collectPwsh, marker } from './pwsh-output.js'

// Only the local Hybrid tool enters this scope. A queued job keeps its own
// execution context. Never infer the policy from text or from a prior call.
const local = new AsyncLocalStorage()
export function withPwshCaller(exec, run) {
  const here = !!exec?.agent?.session && exec.host === undefined && exec.environment === undefined &&
    exec.parent?.host === undefined && exec.parent?.environment === undefined
  return local.run(here, run)
}

// Only adapt the reviewed DSH UTF-8 header. In ConstrainedLanguage the two
// constructor calls fail, while setting Console.OutputEncoding is forbidden.
// A property read is sufficient. Never change the OS code page or language mode.
const preamble = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
const adapted = 'if ($ExecutionContext.SessionState.LanguageMode -eq "FullLanguage") { ' +
  preamble + '}; "' + marker + '$([Console]::OutputEncoding.CodePage)"; '
const flags = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']

// Encoding hint only. Never evaluate, rewrite or authorize a command here.
// For possible native children, preserve valid UTF-8 instead.
const textFilter = /^(?:Where-Object|where|\?)\s+\{\s*\$_(?:\.(?:Length|Count))?(?:\s+-(?:eq|ne|lt|le|gt|ge|match|notmatch|like|notlike)\s+(?:''|"[^"$]*"|\d+|\$null))?\s*\}$/i

export function onlyConsoleText(command) {
  // A literal path can itself contain a separator or parentheses.
  const text = command.replace(/'(?:[^']|'')*'/g, "''")
  if (/[&()<>\x60]/.test(text)) return false
  return text.split(/[;|\r\n]/).every(part => {
    const word = part.trim()
    // Only recognise a simple filter of the current object. Scripts that
    // may start a native program must keep the mixed-output fallback.
    if (/[{}]/.test(word)) return textFilter.test(word)
    return !word || /^(?:''|"[^"]*"|exit(?:\s+\d+)?)$/i.test(word) ||
      /^(?:Write-(?:Output|Host|Error|Warning)|Get-(?:Content|Item|ChildItem|Location)|Select-(?:String|Object)|Out-String|Where-Object|where|\?|gc|cat|type|echo)(?:\s|$)/i.test(word)
  })
}

export function supportsOutput(Base, api) {
  const collector = api?.OutputCollector?.prototype
  return typeof Base?.prototype?.argv === 'function' && typeof Base.prototype.execute === 'function' &&
    typeof Base.prototype.executeArgv === 'function' && typeof api?.OutputCollector === 'function' &&
    typeof api?.prepareManagedProcessBinding === 'function' &&
    ['push', 'readFrom', 'seal'].every(key => typeof collector?.[key] === 'function')
}

function facade(obj, name, value) {
  return new Proxy(obj, { get(target, key) {
    return key === name ? value : Reflect.get(target, key, target)
  } })
}

export function hybridPwsh(Base, api) {
  if (!supportsOutput(Base, api)) return Base
  return class HybridPwsh extends Base {
    execute(spec) {
      if (!local.getStore() || spec.sandboxPolicy?.mode !== 'read-only') return super.execute(spec)
      const args = super.argv(spec)
      if (!Array.isArray(args) || args.length !== 6 || !flags.every((flag, i) => args[i + 1] === flag) ||
          args[5] !== preamble + spec.command) return super.execute(spec)
      const argv = [...args.slice(0, 5), adapted + spec.command]

      // A private view for this call only. The native executor still resolves
      // policy, confines the actual argv, launches once, enforces timeouts,
      // owns job lifetime and classifies sandbox failures. No shared patches.
      const subprocess = this.ctx.subprocess
      const capture = facade(subprocess, 'spawn', request => {
        if (!Array.isArray(request.argv) || !argv.every((arg, i) => request.argv.at(i - argv.length) === arg)) {
          throw new Error('DSH 只读 PowerShell 启动参数已变化，请体检并检查兼容性。')
        }
        return collectPwsh(subprocess, request, api, onlyConsoleText(spec.command))
      })
      const context = facade(this.ctx, 'subprocess', capture)
      const instance = facade(facade(this, 'ctx', context), 'argv', () => argv)
      return super.execute.call(instance, spec)
    }
  }
}

export async function apply(ctx, config = {}) {
  const tree = ctx.fiber.entry.parent.tree
  const mod = await tree.import('@deepseek-ai/dsh-pwsh-sandbox')
  const Base = mod.SandboxPwshExecutor ?? mod.default
  let output
  if (process.platform === 'win32') {
    try { output = await tree.import('@deepseek-ai/dsh-subprocess-local/output') } catch { /* use the original sandbox */ }
  }
  await ctx.plugin(hybridPwsh(Base, output), config).await()
}
