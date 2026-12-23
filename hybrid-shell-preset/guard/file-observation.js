// The desktop base leaves this policy disabled. Its fs/* events have no
// Cordis scope filter, so even a preset-local mount would affect other agents.
export const inject = ['agentPresets']

export async function apply(ctx) {
  // Resolve through this plugin's owning Include. The desktop runtime owns
  // the built-in packages, which need not exist in the user's project.
  const policy = await ctx.fiber.entry.parent.tree.import('@deepseek-ai/dsh-fs-observation-policy')
  function isHybrid(actor) {
    const scope = actor?.agent?.ctx
    return scope != null && ctx.agentPresets.composedPreset(scope) === 'hybrid'
  }

  // Delegate version tracking and edit decisions to the installed DSH policy.
  // Only adapt its subscriptions, and leave other presets' listeners intact.
  await policy.apply({
    effect: (...args) => ctx.effect(...args),
    on(event, handler) {
      if (event === 'fs/observed') {
        return ctx.on(event, (target, observation, actor) => {
          if (isHybrid(actor)) return handler(target, observation, actor)
        })
      }
      if (['fs/edit-intent', 'fs/write-intent', 'fs/delete-intent'].includes(event)) {
        return ctx.on(event, (target, actor, next) =>
          isHybrid(actor) ? handler(target, actor, next) : next())
      }
      throw new Error(`Unsupported DSH file observation event: ${event}`)
    },
  })
}
