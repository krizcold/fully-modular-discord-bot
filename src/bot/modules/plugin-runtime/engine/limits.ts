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
  /** Characters an emoji field may hold, <:name:id> included. */
  emojiMax: 64,
  /** Discord takes 15 right-click commands of each kind per scope. */
  contextMenusMax: 15,
  buttonsMax: 5,
  menuChoicesMax: 25,
  menuTextMax: 100,
  menuPlaceholderMax: 150,
  formFieldsMax: 5,
  formTitleMax: 45,
  formLabelMax: 45,
  formPlaceholderMax: 100,
  formAnswerMax: 4000,
  /** Round buttons or tick boxes in one form field. */
  formOptionsMax: 10,
  formDescriptionMax: 100,
  /** Drafts one plugin keeps in one server; the oldest go first. */
  draftsMax: 1000,
  draftHours: 24,
  choicesMax: 25,
  collectionsMax: 10,
  collectionFieldsMax: 10,
  /** Records one collection holds in one server. */
  recordsMax: 1000,
  /** Characters in one stored field. */
  recordValueMax: 1000,
  /** Records one Find records block hands to its blocks. */
  findLimitMax: 25,
  /** Discord takes up to 100 members and 100 roles to notify in one message. */
  notifyMax: 100,
  recordMatchMax: 3,
  panelsMax: 3,
  panelPagesMax: 6,
  panelButtonsMax: 5,
  panelNameMax: 45,
  panelCategoryMax: 32,
  /** Plugin id plus panel id, so a page button's custom id with a 32 character button name fits in 100. */
  panelKeyMax: 50,
  panelDescriptionMax: 100,
  panelTitleMax: 200,
  panelItemMax: 300,
  panelButtonLabelMax: 80,
  flowsMax: 25,
  /** Times one Repeat block runs its blocks. */
  repeatMax: 50,
  mathDecimalsMax: 6,
  /** Characters in a text built with Add to a text. */
  builtTextMax: 4000,
  rolesPerBlockMax: 10,
  /** Planned runs one plugin may have waiting in one server. */
  plannedRunsMax: 200,
  planDelayMinSeconds: 5,
  planDelayMaxSeconds: 90 * 86400,
  /** Characters a planned run carries as {timer.value}. */
  timerValueMax: 100,
  scheduleMinutesMin: 5,
  scheduleMinutesMax: 7 * 1440,
  /** Servers one Every N minutes trigger runs in on one round. */
  scheduleServersMax: 100,
  cooldownMaxSeconds: 30 * 86400,
  /** Waits one plugin keeps in one server; the oldest go first. */
  cooldownsMax: 5000,
  settingsMax: 25,
  settingLabelMax: 40,
  settingDescriptionMax: 100,
  settingTextMax: 1000,
  settingGroupMax: 32,
  flowInputsMax: 10,
  editorPagesMax: 10,
  inputValueMax: 200,
  textMax: 2000,
  embedTitleMax: 256,
  embedDescriptionMax: 4000,
  embedsMax: 10,
  embedFieldsMax: 25,
  embedFieldNameMax: 256,
  embedFieldValueMax: 1024,
  embedFooterMax: 2048,
  embedAuthorMax: 256,
  /** Characters across every embed of one message. */
  embedTotalMax: 6000,
  rowsMax: 5,
  /** The modern layout: components in one message, nested ones included. */
  componentsMax: 40,
  /** The modern layout: characters of text across the whole message. */
  partsTextMax: 4000,
  galleryImagesMax: 10,
  regexMax: 200,
  /** Message text tested against a regex trigger is cut to this length. */
  regexInputMax: 2000,
  pluginBytesMax: 200_000,
  /** Bytes one plugin's saved values, saved lists or drafts take in one server; the data layer stores at most 4 MiB per file. */
  storeBytesMax: 3 * 1024 * 1024,
  /** Characters a saved value (Change saved variable) keeps. */
  variableTextMax: 2000,
  pluginsMax: 50,
  runLogMax: 30,
} as const;

/** The bytes the data layer stores for a document (it writes indented JSON), to hold storeBytesMax. */
export const storedBytes = (doc: unknown): number => Buffer.byteLength(JSON.stringify(doc, null, 2) ?? '', 'utf8');

/** Discord's custom_id limit is 100; plg_<pluginId>_<buttonId> stays under it. */
export const BUTTON_PREFIX = 'plg';
/** plgm_<pluginId>_<menuId>, for dropdown menus. */
export const MENU_PREFIX = 'plgm';
/** plgf_<pluginId>_<formId>, for forms. */
export const FORM_PREFIX = 'plgf';
/** plgd_<pluginId>_<formId>, for the button that opens a form again with the answers kept. */
export const DRAFT_PREFIX = 'plgd';
