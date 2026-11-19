import { createHash } from 'node:crypto';
import { z } from 'zod';
import { baseModeSchema, presetSchema, DEFAULT_BASE_MODE, MAX_SETTINGS_BYTES } from './state.js';
import { SettingsError } from './errors.js';

export const MAX_PRESETS = 100;
/** The whole collection is rewritten on every change, so its size is bounded as well. */
export const MAX_STORE_BYTES = 4 * MAX_SETTINGS_BYTES;

const rawStoreSchema = z.union([
  z.strictObject({
    defaultTitles: z.record(baseModeSchema, z.string()),
    presets: z.array(presetSchema).max(MAX_PRESETS),
  }),
  z.strictObject({
    defaultTitle: z.string().nullable(),
    presets: z.array(presetSchema).max(MAX_PRESETS),
  }).transform(({ defaultTitle, presets }) => {
    if (defaultTitle === null) return { defaultTitles: {}, presets };
    const match = presets.find(preset => preset.title === defaultTitle);
    return { defaultTitles: { [match?.config.baseMode ?? DEFAULT_BASE_MODE]: defaultTitle }, presets };
  }),
]);

const storeSchema = rawStoreSchema
  .refine(
    store => new Set(store.presets.map(preset => `${preset.config.baseMode}\0${preset.title}`)).size === store.presets.length,
    'duplicate preset title',
  )
  .refine(
    store => Object.entries(store.defaultTitles).every(([baseMode, title]) =>
      store.presets.some(preset => preset.config.baseMode === baseMode && preset.title === title)),
    'unknown default preset',
  );

const EMPTY_STORE = Object.freeze({ defaultTitles: Object.freeze({}), presets: Object.freeze([]) });

function freeze(store) {
  for (const preset of store.presets) {
    if (preset.config.allowedTools) Object.freeze(preset.config.allowedTools);
    Object.freeze(preset.config);
    Object.freeze(preset);
  }
  Object.freeze(store.defaultTitles);
  Object.freeze(store.presets);
  return Object.freeze(store);
}

/**
 * Profile-wide collection of named settings presets, scoped per base mode,
 * with an independent default preset per base mode. Writes are queued so each
 * change is computed from the last durable collection, and memory changes only
 * after the backend acknowledges the write.
 */
export function createPresetStore(domain, report, now = Date.now) {
  let current = freeze(storeSchema.parse(domain.global.get()));
  let tail = Promise.resolve(), closing = false, disposal;

  function enqueue(authorize, change) {
    if (closing) throw new SettingsError('UNAVAILABLE');
    const operation = tail.then(async () => {
      authorize();
      const next = change(current);
      if (Buffer.byteLength(JSON.stringify(next), 'utf8') > MAX_STORE_BYTES) throw new SettingsError('PRESETS_FULL');
      const stored = freeze(storeSchema.parse(next));
      try { await domain.global.set(stored); }
      catch (error) { report(error); throw new SettingsError('PRESETS_SAVE_FAILED'); }
      current = stored;
      return current;
    });
    tail = operation.catch(() => {});
    return operation;
  }

  const find = (store, baseMode, title) =>
    store.presets.find(preset => preset.config.baseMode === baseMode && preset.title === title);
  function assertExists(store, baseMode, title) {
    const preset = find(store, baseMode, title);
    if (!preset) throw new SettingsError('PRESET_NOT_FOUND', { title });
    return preset;
  }

  return {
    current: () => current,
    /** Settings of the default preset for `baseMode`, or undefined when none is chosen. */
    defaultConfig(baseMode = DEFAULT_BASE_MODE) {
      const title = current.defaultTitles[baseMode];
      return title === undefined ? undefined : find(current, baseMode, title).config;
    },
    save({ title, note, config, overwrite }, authorize) {
      return enqueue(authorize, store => {
        const preset = { title, note, config, updatedAt: now() };
        const existing = find(store, config.baseMode, title);
        if (!existing) {
          if (store.presets.length >= MAX_PRESETS) throw new SettingsError('PRESETS_FULL');
          return { ...store, presets: [...store.presets, preset] };
        }
        if (!overwrite) throw new SettingsError('PRESET_EXISTS', { title });
        return { ...store, presets: store.presets.map(item => item === existing ? preset : item) };
      });
    },
    remove(baseMode, title, authorize) {
      return enqueue(authorize, store => {
        const target = assertExists(store, baseMode, title);
        const defaultTitles = { ...store.defaultTitles };
        if (defaultTitles[baseMode] === title) delete defaultTitles[baseMode];
        return {
          defaultTitles,
          presets: store.presets.filter(preset => preset !== target),
        };
      });
    },
    setDefault(baseMode, title, authorize) {
      return enqueue(authorize, store => {
        const defaultTitles = { ...store.defaultTitles };
        if (title === null) {
          delete defaultTitles[baseMode];
        } else {
          assertExists(store, baseMode, title);
          defaultTitles[baseMode] = title;
        }
        return { ...store, defaultTitles };
      });
    },
    close() {
      closing = true;
      return disposal ??= tail.then(() => domain.close());
    },
  };
}

/** Open the preset collection of the current profile. */
export async function openPresets(ctx) {
  const name = 'dsh_customize_mode_presets_' + createHash('sha256').update(ctx.profileContext.dir).digest('hex');
  const domain = await ctx.storageDomain.open({
    name, version: 1, tables: {},
    global: { schema: storeSchema, initial: EMPTY_STORE },
  });
  try { return createPresetStore(domain, error => ctx.logger.warn('customize-mode: preset write failed', error)); }
  catch (error) { await domain.close(); throw error; }
}
