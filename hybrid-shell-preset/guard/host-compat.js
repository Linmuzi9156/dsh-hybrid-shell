// Inspect APIs rather than guessing from a release number. No tool is
// registered and no program is executed by these probes.
export function bashBase(mod) {
  const Base = mod?.LocalBashExecutor ?? mod?.default
  return typeof Base === 'function' && typeof Base.prototype?.resolve === 'function' ? Base : undefined
}

export function toolPlugin(mod) {
  const plugin = typeof mod?.apply === 'function' ? mod : mod?.default
  if (plugin && typeof plugin === 'object' && typeof plugin.apply === 'function') return plugin
}

export function hostCapabilities(bash, tools) {
  const base = bashBase(bash)
  const argv = typeof base?.prototype.executeArgv === 'function'
  const binding = tools?.HostUnavailableError ? 'host' :
    tools?.EnvironmentUnavailableError ? 'environment' : 'local'
  let finalize = false
  try {
    const probe = tools.defineTool({
      name: 'hybrid_probe', description: 'Inspect the local tool contract',
      parameters: {}, output: { schema: { type: 'string' }, render: () => [] },
      async execute() { return '' },
      finalizeContent: () => [],
    })
    finalize = typeof probe?.finalizeContent === 'function'
  } catch { /* older builds retain native result presentation */ }
  return { argv, binding, finalize }
}
