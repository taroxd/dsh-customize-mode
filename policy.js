import { isRestricted } from './state.js';

/** Section that the persona plugin of every shipped mode registers; a scoped section of this name replaces it. */
const PERSONA_SECTION = 'deployment:persona-prefix';

export function filterTimeContext(decision, config) {
  if (decision.kind !== 'enter' || config.includeTimeContext) return decision;
  const messages = decision.messages.filter(message => message.source?.kind !== 'time-context');
  return messages.length === decision.messages.length ? decision : { ...decision, messages };
}

/**
 * Names visible to the agent that come from its own scope. `tools.restrict()`
 * never hides them, so they stay available whatever the allowlist says.
 */
function scopeLocalTools(agent, tools) {
  const probe = tools.restrict({ allow: [] });
  try { return new Set(tools.getAll(agent).map(tool => tool.name)); }
  finally { probe(); }
}

/**
 * Register one agent's prompt, context, and tool policy in its own scope.
 * @returns Disposer that removes every registration; a failure removes the partial set before throwing.
 */
export function installPolicy(agent, config, tools, prompt) {
  const disposers = [];
  const dispose = () => { for (const release of disposers.splice(0).reverse()) release(); };
  try {
    if (!config.includeRuntimeContext) {
      // Shadow required runtime-context entries as optional so suppressRuntimeContext() can remove them.
      for (const [name, order] of [['working-directory:current', 'WORKING_DIRECTORY'], ['subagent:identity', 'SUBAGENT_DELEGATION']]) {
        disposers.push(prompt.context({ name, order: prompt.getContextOrder(order), text: '', interpolate: false, required: false }));
      }
      disposers.push(prompt.suppressRuntimeContext());
    }
    if (config.overridePrompt) {
      // Shadowing the base persona by name keeps exactly one complete section, even when the base mode's own persona is complete.
      disposers.push(prompt.section({
        name: PERSONA_SECTION, order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'), complete: true, interpolate: true, text: config.prompt,
      }));
    }
    if (isRestricted(config)) {
      const entries = tools.getAll(agent);
      const ptc = entries.some(tool => tool.name === 'run_code');
      // PTC bindings are not root entries. Let DSH validate their names against
      // the inherited registrations instead of intersecting them with run_code.
      let allow = config.allowedTools.filter(name => name !== 'run_code');
      if (!ptc) {
        const local = scopeLocalTools(agent, tools);
        const visible = new Set(entries.map(tool => tool.name));
        allow = allow.filter(name => visible.has(name) && !local.has(name));
      }
      disposers.push(tools.restrict({ allow }));
    }
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
