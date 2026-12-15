// Run with the installed DSH Node runtime, not the standalone test runner.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { installPolicy } from './policy.js';
import { DEFAULT_CONFIG } from './state.js';

const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const { Context } = load('@deepseek-ai/cordis');
const { createScope } = load('@deepseek-ai/dsh-scope');
const { NativeToolRegistry } = load('@deepseek-ai/dsh-tools/pipeline');
const { PtcToolRegistry } = load('@deepseek-ai/dsh-tool-registry-ptc');
const ctx = new Context();
ctx.provide('systemPrompt');
ctx.set('systemPrompt', { tools: () => () => {} });
const fiber = ctx.plugin(load('@deepseek-ai/dsh-tools').default);
await fiber.inertia;
const native = new NativeToolRegistry();
const release = ctx.tools.setRoot(native);
const tool = name => ({ name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' });
for (const ptc of [false, true]) {
  const parent = {}, agent = {};
  const base = createScope(ctx, parent), session = createScope(ctx, agent, { parent });
  const registry = ptc ? new PtcToolRegistry(ctx, { name: 'run_code' }) : native;
  if (ptc) base.ctx.get('tools').setRoot(registry);
  for (const name of ['read', 'write']) base.ctx.get('tools').register(tool(name));
  session.ctx.get('tools').register(tool('output'));
  const view = () => (ptc ? registry.bindings(agent) : ctx.tools.getAll(agent)).map(t => t.name).sort();
  assert.deepEqual(view(), ['output', 'read', 'write']);
  const dispose = installPolicy(agent, { ...DEFAULT_CONFIG, allowedTools: ['read'] }, session.ctx.get('tools'), ctx.systemPrompt);
  assert.deepEqual(view(), ['output', 'read']);
  if (ptc) assert.deepEqual(ctx.tools.getAll(agent).map(t => t.name), ['run_code']);
  dispose();
  assert.deepEqual(view(), ['output', 'read', 'write']);
  await session.dispose();
  await base.dispose();
  console.log(ptc ? 'PTC OK' : 'Native OK');
}
release();
await fiber.dispose();
