/**
 * Flows: one chain of blocks that several triggers can start.
 *
 * A trigger either carries its own actions (the original format) or names a flow.
 * A flow declares typed inputs, {input.<name>}, and each trigger that starts it says
 * where each input comes from: an option, the person who started it, the channel,
 * a form answer, a menu pick, a value carried by the button, or a written value.
 */
import { renderTemplate, TemplateData, VarResolver } from './template';
import { Block, FlowDef, FlowInputDef, InputSource, InputType, OptionType, PluginDef, Trigger } from './types';

export const INPUT_TYPES: InputType[] = ['user', 'channel', 'role', 'text', 'number', 'boolean'];
export const INPUT_SOURCES: InputSource['from'][] = ['option', 'actor', 'here', 'form', 'menu', 'carried', 'target', 'value'];

/** Characters a button can carry in its custom id. */
export const CARRIED_VALUE = /^[A-Za-z0-9-]{1,25}$/;

export function flowOf(plugin: PluginDef, trigger: Trigger): FlowDef | undefined {
  return trigger.flow ? (plugin.flows ?? []).find(f => f.id === trigger.flow) : undefined;
}

/** The blocks a trigger runs: its flow's, or its own. */
export function actionsOf(plugin: PluginDef, trigger: Trigger): Block[] {
  if (trigger.flow) return flowOf(plugin, trigger)?.actions ?? [];
  return trigger.actions ?? [];
}

export function triggersOf(plugin: PluginDef, flowId: string): Trigger[] {
  return plugin.triggers.filter(t => t.flow === flowId);
}

/** Where an input comes from when the trigger does not say: a same-named option or form field. */
export function defaultSource(trigger: Trigger, input: FlowInputDef): InputSource | undefined {
  if (trigger.type === 'slashCommand' && (trigger.options ?? []).some(o => o.name === input.name)) return { from: 'option', option: input.name };
  if (trigger.type === 'form' && trigger.fields.some(f => f.id === input.name)) return { from: 'form', field: input.name };
  return undefined;
}

export function sourceOf(trigger: Trigger, input: FlowInputDef): InputSource | undefined {
  return trigger.fill?.[input.name] ?? defaultSource(trigger, input);
}

const OPTION_KIND: Record<OptionType, InputType> = {
  string: 'text', integer: 'number', number: 'number', boolean: 'boolean', user: 'user', channel: 'channel', role: 'role',
};

/** Triggers with no member who started them and no channel they happened in. */
export const NO_MEMBER = ['schedule', 'channelDeleted', 'botStarted'];

/** What kind of value a source gives on this trigger; null when the trigger cannot give it at all. */
export function sourceKind(trigger: Trigger, source: InputSource): InputType | 'any' | null {
  switch (source.from) {
    case 'option': {
      if (trigger.type !== 'slashCommand') return null;
      const o = (trigger.options ?? []).find(x => x.name === source.option);
      return o ? OPTION_KIND[o.type] : null;
    }
    case 'actor': return NO_MEMBER.includes(trigger.type) ? null : 'user';
    case 'here': return NO_MEMBER.includes(trigger.type) ? null : 'channel';
    case 'form': return trigger.type === 'form' && trigger.fields.some(f => f.id === source.field) ? 'text' : null;
    case 'menu': return trigger.type === 'menu' ? 'text' : null;
    case 'carried': return trigger.type === 'button' || trigger.type === 'panelButton' || trigger.type === 'timer' ? 'any' : null;
    case 'target': return trigger.type === 'contextMenu' ? 'user' : null;
    case 'value': return 'any';
    default: return null;
  }
}

/** Whether a value of kind `from` can fill an input of kind `to`. Text takes anything. */
export function fits(from: InputType | 'any', to: InputType): boolean {
  return from === 'any' || from === to || to === 'text';
}

export interface InputCheck {
  input: FlowInputDef;
  status: 'ok' | 'missing' | 'mismatch' | 'unavailable';
  message?: string;
}

const KIND_WORDS: Record<InputType, string> = { user: 'a member', channel: 'a channel', role: 'a role', text: 'text', number: 'a number', boolean: 'yes or no' };

export function describeSource(source: InputSource): string {
  switch (source.from) {
    case 'option': return `option "${source.option}"`;
    case 'actor': return 'the person who started it';
    case 'here': return 'the channel it happened in';
    case 'form': return `form answer "${source.field}"`;
    case 'menu': return 'the picked menu value';
    case 'carried': return 'the value the button or the planned run carries';
    case 'target': return 'the member right-clicked, or who wrote the message';
    case 'value': return `"${source.value ?? ''}"`;
    default: return 'an unknown source';
  }
}

/** How one trigger fills each input of a flow. The editor shows this; the validator turns it into issues. */
export function checkInputs(trigger: Trigger, flow: FlowDef): InputCheck[] {
  return flow.inputs.map(input => {
    const source = sourceOf(trigger, input);
    if (!source) return { input, status: 'missing', message: `Nothing fills "${input.label || input.name}" when this trigger starts it` };
    const chain: InputSource[] = [];
    for (let s: InputSource | undefined = source; s && chain.length < 3; s = s.fallback) chain.push(s);
    for (const s of chain) {
      const kind = sourceKind(trigger, s);
      if (kind === null) return { input, status: 'unavailable', message: `This trigger has no ${describeSource(s)} for "${input.label || input.name}"` };
      if (!fits(kind, input.type)) {
        return { input, status: 'mismatch', message: `"${input.label || input.name}" needs ${KIND_WORDS[input.type]}, but ${describeSource(s)} is ${KIND_WORDS[kind as InputType]}` };
      }
    }
    return { input, status: 'ok' };
  });
}

const MENTION: Record<'user' | 'channel' | 'role', RegExp> = {
  user: /^<@!?(\d{15,21})>$/,
  channel: /^<#(\d{15,21})>$/,
  role: /^<@&(\d{15,21})>$/,
};

function idOf(type: 'user' | 'channel' | 'role', raw: string): string {
  const v = raw.trim();
  const m = MENTION[type].exec(v);
  if (m) return m[1];
  return /^\d{15,21}$/.test(v) ? v : '';
}

function mentionOf(type: 'user' | 'channel' | 'role', id: string): string {
  return type === 'user' ? `<@${id}>` : type === 'channel' ? `<#${id}>` : `<@&${id}>`;
}

/** The data key whose `.name` sibling names what a source gives, when there is one. */
function nameKeyOf(source: InputSource): string | undefined {
  if (source.from === 'option') return `option.${source.option}.name`;
  if (source.from === 'actor') return 'user.name';
  if (source.from === 'here') return 'channel.name';
  if (source.from === 'target') return 'target.name';
  return undefined;
}

async function readSource(source: InputSource, data: TemplateData, resolveVar?: VarResolver): Promise<{ value: string; name?: string }> {
  const key = nameKeyOf(source);
  const name = key ? data[key] : undefined;
  switch (source.from) {
    case 'option': return { value: data[`option.${source.option}`] ?? '', name };
    case 'actor': return { value: data['user.id'] ?? '', name };
    case 'here': return { value: data['channel.id'] ?? '', name };
    case 'form': return { value: data[`form.${source.field}`] ?? '' };
    case 'menu': return { value: data['menu.value'] ?? '' };
    case 'carried': return { value: data['button.value'] ?? data['timer.value'] ?? '' };
    case 'target': return { value: data['target.id'] ?? '', name };
    case 'value': return { value: await renderTemplate(source.value ?? '', data, resolveVar) };
    default: return { value: '' };
  }
}

function normalize(type: InputType, raw: string): string {
  switch (type) {
    case 'user':
    case 'channel':
    case 'role':
      return idOf(type, raw);
    case 'number': {
      const n = Number(raw.trim());
      return raw.trim() !== '' && Number.isFinite(n) ? String(n) : '';
    }
    case 'boolean': {
      const v = raw.trim().toLowerCase();
      if (['true', 'yes', '1', 'on'].includes(v)) return 'true';
      if (['false', 'no', '0', 'off'].includes(v)) return 'false';
      return '';
    }
    default:
      return raw;
  }
}

/**
 * The {input.*} data for a run of `flow` started by `trigger`. A user, channel or role input
 * gives {input.x} as a mention, {input.x.id} and {input.x.name}; the name is empty when only
 * the host can look it up.
 */
export async function resolveInputs(trigger: Trigger, flow: FlowDef, data: TemplateData, resolveVar?: VarResolver): Promise<TemplateData> {
  const out: TemplateData = {};
  for (const input of flow.inputs) {
    const key = `input.${input.name}`;
    let value = '';
    let name: string | undefined;
    let steps = 0;
    for (let s = sourceOf(trigger, input); s && steps < 3; s = s.fallback, steps++) {
      const got = await readSource(s, { ...data, ...out }, resolveVar);
      value = normalize(input.type, got.value);
      name = got.name;
      if (value !== '') break;
    }
    if (input.type === 'user' || input.type === 'channel' || input.type === 'role') {
      out[key] = value ? mentionOf(input.type, value) : '';
      out[`${key}.id`] = value;
      out[`${key}.name`] = value ? name ?? '' : '';
    } else {
      out[key] = value;
    }
  }
  return out;
}

const TRIGGER_TOKEN = /\{(option|form|menu|message|button|timer|target|reaction|change)\.([A-Za-z0-9_-]+)|\{(target)\}/g;

/** Trigger-only placeholders ({option.x}, {form.x}, ...) a list of blocks uses. */
export function triggerTokensUsed(blocks: Block[]): Array<{ kind: string; name: string }> {
  const seen = new Map<string, { kind: string; name: string }>();
  for (const m of JSON.stringify(blocks).matchAll(TRIGGER_TOKEN)) {
    const kind = m[1] ?? m[3];
    const name = m[2] ?? '';
    seen.set(name ? `${kind}.${name}` : kind, { kind, name });
  }
  return [...seen.values()];
}

/** Whether a trigger gives this trigger-only placeholder. */
export function triggerGives(trigger: Trigger, token: { kind: string; name: string }): boolean {
  switch (token.kind) {
    case 'option': return trigger.type === 'slashCommand' && (trigger.options ?? []).some(o => o.name === token.name);
    case 'form': return trigger.type === 'form' && trigger.fields.some(f => f.id === token.name);
    case 'menu': return trigger.type === 'menu';
    case 'message': {
      if (trigger.type === 'contextMenu') return trigger.target === 'message';
      if (trigger.type === 'reaction') return true;
      if (trigger.type === 'messageDeleted') return token.name === 'id' || token.name === 'content';
      return token.name === 'id' || token.name === 'link' ? ['button', 'menu', 'message'].includes(trigger.type) : trigger.type === 'message';
    }
    case 'target': return trigger.type === 'contextMenu';
    case 'reaction': return trigger.type === 'reaction';
    case 'change': return trigger.type === 'memberUpdate' && (token.name === 'role' ? trigger.change !== 'nickname' : trigger.change === 'nickname');
    case 'button': return trigger.type === 'button' || trigger.type === 'panelButton';
    case 'timer': return trigger.type === 'timer';
    default: return true;
  }
}
