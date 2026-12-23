/**
 * Host-plane shell routing guard for the `hybrid` agent preset.
 *
 * The hybrid preset exposes two command tools over two isolated `ctx.shell`
 * executors: `bash` (Git Bash, unconfined) and `pwsh` (PowerShell, sandboxed).
 * Only explicit full access permits unconfined Bash. In that mode, route
 * commands by dialect. In every other mode, let DSH handle PowerShell and
 * file operations under its own permission and approval rules.
 *
 * Only the agent preset named by `presetId` is guarded, so every other preset
 * keeps its ordinary behavior. A missing policy is distinct from an
 * unidentified preset: an identified Hybrid caller cannot use Bash if
 * we cannot confirm the session's permissions.
 */
import { dialectHint } from './dialect.js'

export const inject = ['tools']

/** Extract the command string from a tool execution's parsed arguments. */
function commandOf(execution) {
  const args = execution?.arguments
  if (args === null || typeof args !== 'object') return undefined
  return typeof args.command === 'string' ? args.command : undefined
}

/** Read the preset a calling agent is bound to, when the service and agent exist. */
function presetOf(ctx, agent) {
  if (agent?.ctx == null) return undefined
  try {
    return ctx.get('agentPresets')?.composedPreset(agent.ctx)
  } catch {
    return undefined
  }
}

/** Resolve the standing session policy, never a tool argument or an agentless default. */
function sessionMode(ctx, agent) {
  try {
    const session = agent?.session
    if (session == null) return undefined
    return ctx.get('sandboxPolicy')?.resolve({ session })?.mode
  } catch {
    return undefined
  }
}

function bashDenial(mode) {
  const policy = mode === 'read-only' || mode === 'workspace-write'
    ? `the session is in ${mode} mode`
    : 'full access could not be confirmed for this session'
  return {
    reason: `SHELL_PERMISSION_DENIED: Git Bash is unconfined and ${policy}. Use pwsh or file tools within DSH permissions. Respect any sandbox denial.`,
    info: { name: 'ShellPermissionError', code: 'SHELL_PERMISSION_DENIED' },
  }
}

/** Only advise a switch for clear syntax or Windows-native commands. */
export function classifyShellCall(execution) {
  const command = commandOf(execution)
  const shell = execution?.name
  if (!command || (shell !== 'bash' && shell !== 'pwsh')) return
  const hint = dialectHint(shell, command)
  if (!hint) return

  const target = shell === 'bash' ? 'pwsh' : 'bash'
  return {
    kind: 'deny',
    reason: `This command uses ${hint}. Call ${target} if permitted and adapt the entire command to that shell. Nothing ran.`,
    info: { name: 'ShellRoutingError', code: 'SHELL_ROUTING_MISMATCH' },
  }
}

/**
 * Mount the guard.
 * @param ctx - host context whose tool dispatches are observed.
 * @param config - optional `presetId` naming the guarded preset.
 */
export function apply(ctx, config) {
  const presetId = typeof config?.presetId === 'string' ? config.presetId : 'hybrid'
  const guarded = execution => presetOf(ctx, execution.agent) === presetId

  ctx.on('tools/pre-execute', async (execution, next) => {
    const name = execution?.name
    if ((name !== 'bash' && name !== 'pwsh') || !guarded(execution)) return next()

    const mode = sessionMode(ctx, execution.agent)
    if (mode !== 'danger-full-access') {
      if (name === 'bash') return { kind: 'deny', ...bashDenial(mode) }
      return next()
    }
    return classifyShellCall(execution) ?? next()
  })

  // A pre-execute listener can short-circuit the chain. Recheck the live
  // policy after approvals, even when our routing listener was skipped.
  ctx.tools.guard(execution => {
    if (execution?.name !== 'bash' || !guarded(execution)) return
    const mode = sessionMode(ctx, execution.agent)
    if (mode !== 'danger-full-access') return bashDenial(mode)
  })
}
