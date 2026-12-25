// The fields of a web pop-up submit as discord.js 14.28.1 builds them from a Discord submit: each value becomes the
// component ModalSubmitInteraction's transformComponent gives, inside a label, and a real ModalSubmitFields reads them.

import { Attachment, Collection, ComponentType, ModalSubmitFields, type Client, type Guild } from 'discord.js';

export const WEB_FIELD_TYPE = '_type_';
export const WEB_FILE = '_file_';
export const WEB_FILE_NAME = '_filename_';
export const WEB_FILE_TYPE = '_filetype_';
const RESERVED = [WEB_FIELD_TYPE, WEB_FILE_NAME, WEB_FILE_TYPE, WEB_FILE];

const ModalSubmitFieldsOf = ModalSubmitFields as unknown as new (components: unknown[]) => ModalSubmitFields;
const AttachmentOf = Attachment as unknown as new (data: Record<string, unknown>) => Attachment;

/** The modal id the web form submits for a pop-up's custom id: what follows its first "modal" part, or the whole id. */
export function webModalId(customId: string): string {
  const parts = customId.split('_');
  const at = parts.indexOf('modal');
  return at !== -1 ? parts.slice(at + 1).join('_') : customId;
}

/** The Discord component type of each part of a pop-up that a submit answers, by custom id. */
export function modalPartTypes(modal: { toJSON(): unknown }): Map<string, number> {
  const types = new Map<string, number>();
  const note = (part: any) => {
    if (part && typeof part.custom_id === 'string' && typeof part.type === 'number') types.set(part.custom_id, part.type);
  };
  for (const row of ((modal.toJSON() as any).components ?? []) as any[]) {
    if (row.type === ComponentType.ActionRow) for (const part of row.components ?? []) note(part);
    else if (row.type === ComponentType.Label) note(row.component);
  }
  return types;
}

/** The web form types every field and the console types none, so a submit with no type is the console's. */
export function isConsoleSubmit(record: Record<string, unknown>): boolean {
  return !Object.keys(record).some(key => key.startsWith(WEB_FIELD_TYPE));
}

/** A web submit that does not answer the pop-up the bot opened for it. */
export class WebModalMismatch extends Error {}

/** The text of a value the console sent as a JSON number or boolean. */
const asText = (value: any) => (typeof value === 'number' || typeof value === 'boolean' ? String(value) : value);

/**
 * A field whose type the server cannot know (no pop-up opened in this run, no type sent, as the console's
 * `smdb panels modal --fields` sends) answers the getters the web panel's fields had before typed submits; a list is read as the picks of a menu.
 */
function untypedFields(record: Record<string, any>, typed: ModalSubmitFields, isUntyped: (customId: string) => boolean): ModalSubmitFields {
  const fields = Object.create(typed) as ModalSubmitFields;
  const own = fields as any;
  own.getTextInputValue = (customId: string) => isUntyped(customId) ? asText(record[customId]) || '' : typed.getTextInputValue(customId);
  own.getField = (customId: string, type?: any) => {
    if (!isUntyped(customId)) return type === undefined ? typed.getField(customId) : typed.getField(customId, type);
    const value = record[customId];
    if (value === undefined || value === null || value === '') return null;
    return { customId, type: 6, values: Array.isArray(value) ? value : [value], value };
  };
  own.getStringSelectValues = (customId: string) => {
    if (!isUntyped(customId)) return typed.getStringSelectValues(customId);
    const value = asText(record[customId]);
    return Array.isArray(value) ? value.map(asText) : value ? [value] : [];
  };
  own.getUploadedFiles = (customId: string, required?: boolean) => {
    if (!isUntyped(customId)) return typed.getUploadedFiles(customId, required as any);
    const fileContent = record[`${WEB_FILE}${customId}`];
    const fileName = record[`${WEB_FILE_NAME}${customId}`];
    if (!fileContent) return null;
    const attachment = {
      name: fileName || 'upload.json',
      url: `data:application/json;base64,${Buffer.from(fileContent).toString('base64')}`,
      content: fileContent,
    };
    const files = new Map([[customId, attachment]]);
    return {
      size: 1,
      first: () => attachment,
      get: (key: string) => files.get(key),
      has: (key: string) => files.has(key),
      [Symbol.iterator]: () => files[Symbol.iterator](),
    };
  };
  return fields;
}

function idList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  return typeof value === 'string' && value !== '' ? [value] : [];
}

async function fetchEach<T>(ids: string[], get: (id: string) => Promise<T | null | undefined> | T | null | undefined) {
  const found = new Collection<string, T>();
  for (const id of ids) {
    const item = await Promise.resolve(get(id)).catch(() => null);
    if (item) found.set(id, item);
  }
  return found;
}

/** One entry or a list of them (a file upload that takes several files sends lists). */
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

function uploadedFiles(record: Record<string, unknown>, customId: string): Attachment[] {
  const names = listOf(record[`${WEB_FILE_NAME}${customId}`]);
  const types = listOf(record[`${WEB_FILE_TYPE}${customId}`]);
  const files: Attachment[] = [];
  listOf(record[`${WEB_FILE}${customId}`]).forEach((base64, i) => {
    if (typeof base64 !== 'string' || base64 === '') return;
    const contentType = typeof types[i] === 'string' && types[i] !== '' ? types[i] as string : 'application/octet-stream';
    const url = `data:${contentType};base64,${base64}`;
    files.push(new AttachmentOf({
      id: `web_${customId}_${i}`,
      filename: typeof names[i] === 'string' ? names[i] as string : 'upload',
      size: Buffer.from(base64, 'base64').length,
      url,
      proxy_url: url,
      content_type: contentType,
    }));
  });
  return files;
}

/**
 * popUp: the part types of the pop-up the bot opened for this submit, when this process opened it. In a submit that
 * types its fields, each field's type comes from it, and a field or a declared type the pop-up does not have refuses
 * the submit (WebModalMismatch).
 */
export async function buildWebModalFields(
  record: Record<string, unknown>, client: Client, guild: Guild | null | undefined, popUp?: Map<string, number> | null,
): Promise<ModalSubmitFields> {
  if (isConsoleSubmit(record)) popUp = null;
  const ids = new Set<string>();
  for (const key of Object.keys(record)) {
    const prefix = RESERVED.find(p => key.startsWith(p));
    if (!prefix) ids.add(key);
    else if (prefix === WEB_FIELD_TYPE || prefix === WEB_FILE) ids.add(key.slice(prefix.length));
  }

  if (popUp) {
    for (const customId of ids) {
      const declared = record[`${WEB_FIELD_TYPE}${customId}`];
      if (!popUp.has(customId)) throw new WebModalMismatch(`The pop-up has no part "${customId}".`);
      if (declared !== undefined && Number(declared) !== popUp.get(customId)) {
        throw new WebModalMismatch(`The part "${customId}" was sent as another kind of part than the pop-up has.`);
      }
    }
  }

  const components: unknown[] = [];
  let nextId = 1;
  for (const customId of ids) {
    const value = record[customId];
    const declared = record[`${WEB_FIELD_TYPE}${customId}`];
    if (!popUp && declared === undefined) continue;
    const type = popUp ? popUp.get(customId)! : Number(declared);
    if (!Number.isInteger(type)) continue;

    const field: Record<string, unknown> = { type, id: nextId + 1, customId };
    switch (type) {
      case ComponentType.TextInput:
        field.value = typeof value === 'string' ? value : '';
        break;
      case ComponentType.Checkbox:
        field.value = value === true;
        break;
      case ComponentType.RadioGroup:
        field.value = typeof value === 'string' && value !== '' ? value : null;
        break;
      case ComponentType.StringSelect:
      case ComponentType.CheckboxGroup:
      case ComponentType.MentionableSelect:
        field.values = idList(value);
        break;
      case ComponentType.UserSelect: {
        const values = idList(value);
        field.values = values;
        if (values.length > 0) {
          field.users = await fetchEach(values, id => client.users.cache?.get(id) ?? client.users.fetch(id));
          if (guild) field.members = await fetchEach(values, id => guild.members.cache.get(id) ?? guild.members.fetch(id));
        }
        break;
      }
      case ComponentType.RoleSelect: {
        const values = idList(value);
        field.values = values;
        if (values.length > 0 && guild) field.roles = await fetchEach(values, id => guild.roles.cache.get(id));
        break;
      }
      case ComponentType.ChannelSelect: {
        const values = idList(value);
        field.values = values;
        if (values.length > 0 && guild) field.channels = await fetchEach(values, id => guild.channels.cache.get(id));
        break;
      }
      case ComponentType.FileUpload: {
        const files = uploadedFiles(record, customId);
        field.values = files.map(file => file.id);
        if (files.length > 0) field.attachments = new Collection(files.map(file => [file.id, file]));
        break;
      }
      default:
        continue;
    }
    components.push({ type: ComponentType.Label, id: nextId, component: field });
    nextId += 2;
  }
  const fields = new ModalSubmitFieldsOf(components);
  if (popUp) return fields;
  const typed = (customId: string) => record[`${WEB_FIELD_TYPE}${customId}`] !== undefined;
  const allUntyped = ![...ids].some(typed);
  if (ids.size > 0 && [...ids].every(typed)) return fields;
  // A field the submit lacks reads as before only in a submit that types nothing, as the console's does.
  return untypedFields(record, fields, customId => !typed(customId) && (ids.has(customId) || allUntyped));
}
