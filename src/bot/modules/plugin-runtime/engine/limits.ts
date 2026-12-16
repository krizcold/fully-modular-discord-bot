/** Bounds a plugin is held to, at save time (validate.ts) and at run time (executor.ts). */
export const LIMITS = {
  pluginIdMax: 32,
  nameMax: 64,
  descriptionMax: 300,
  triggersMax: 25,
  variablesMax: 25,
  blocksPerListMax: 50,
  nestingMax: 6,
  /** Blocks one run may execute, loops of if/else included. */
  stepsPerRunMax: 200,
  waitSecondsMax: 10,
  waitTotalSecondsMax: 30,
  optionsMax: 25,
  buttonsMax: 5,
  choicesMax: 25,
  textMax: 2000,
  embedTitleMax: 256,
  embedDescriptionMax: 4000,
  regexMax: 200,
  /** Message text tested against a regex trigger is cut to this length. */
  regexInputMax: 2000,
  pluginBytesMax: 200_000,
  pluginsMax: 50,
  runLogMax: 30,
} as const;

/** Discord's custom_id limit is 100; plg_<pluginId>_<buttonId> stays under it. */
export const BUTTON_PREFIX = 'plg';
