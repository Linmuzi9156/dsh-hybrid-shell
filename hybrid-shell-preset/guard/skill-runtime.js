import { statSync } from 'node:fs'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'

export const inject = ['agentPresets', 'shellEnv']

// The desktop's own Node.js and rg may be invisible to a shell started
// from Explorer. Publish their directories only for local Hybrid calls.
// Never change PATH in this process, the user's profile or other sessions.
export function skillBins(node, rg) {
  for (const [path, name] of [[node, 'node.exe'], [rg, 'rg.exe']]) {
    if (!isAbsolute(path) || basename(path).toLowerCase() !== name ||
        /[;"\r\n]/.test(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return
  }
  return [dirname(node), dirname(rg)].join(delimiter)
}

// A routing hint for the local navigator only. DSH still authorizes each
// filesystem and shell operation, even if the caller overrides this value.
function preferFileTools(session, modeFor) {
  if (!modeFor) return false
  if (!session) return true
  try {
    return modeFor(session) !== 'danger-full-access'
  } catch {
    return true
  }
}

export function runtimeEnvironment(presets, bins, modeFor) {
  return exec => {
    if (!exec.agent?.ctx || exec.host !== undefined || exec.environment !== undefined ||
        exec.parent?.host !== undefined || exec.parent?.environment !== undefined) return {}
    try {
      if (presets.composedPreset(exec.agent.ctx) === 'hybrid') {
        // DSH injects DSH_SESSION_ID itself. No copied thread ID, global PATH
        // edits or command rewriting. Context reuse also works with system Node.
        return {
          ...(bins && { DSH_HYBRID_BIN: bins }),
          ...(exec.agent.session?.header?.id && { DSH_HYBRID_CONTEXT: '1' }),
          ...(preferFileTools(exec.agent.session, modeFor) && { DSH_HYBRID_SEARCH: 'native' }),
        }
      }
    } catch { /* no active preset */ }
    return {}
  }
}

export async function apply(ctx) {
  if (process.platform !== 'win32') return
  let bins
  try {
    const { resolveRgPath } = await ctx.fiber.entry.parent.tree.import('@deepseek-ai/dsh-util-ripgrep')
    const node = join(dirname(process.execPath), 'resources', 'runtime', 'primary-runtime',
      'dependencies', 'node', 'bin', 'node.exe')
    bins = skillBins(node, await resolveRgPath())
  } catch {
    // A system Node.js installation may still be able to run the skills.
  }
  ctx.shellEnv.register({
    name: 'hybrid-skill-runtime',
    variables: {
      DSH_HYBRID_BIN: { description: 'Bundled Node.js and ripgrep directories for local Hybrid skills.' },
      DSH_HYBRID_CONTEXT: { description: 'Enable isolated context reuse for the local Hybrid session.' },
      DSH_HYBRID_SEARCH: { description: 'Use native file tools for directory searches when restricted.' },
    },
    resolve: runtimeEnvironment(ctx.agentPresets, bins,
      session => ctx.get('sandboxPolicy')?.resolve({ session })?.mode),
  })
}
