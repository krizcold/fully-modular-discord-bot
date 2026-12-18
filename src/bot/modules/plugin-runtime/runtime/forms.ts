/**
 * Forms on Discord: the modal a plugin form opens as, and the answers read back from a sent
 * one. Typed text with no line under it uses the older row shape, which the web page's panel
 * view also draws; every other field sits in a label.
 */
import { ModalBuilder } from 'discord.js';
import { kindOf } from '../engine/forms';
import { FormAnswers, FormFieldDef, OutForm, OutFormField } from '../engine/types';

const TYPE = { row: 1, select: 3, text: 4, user: 5, role: 6, channel: 8, label: 18, radio: 21, checkboxes: 22, tick: 23 } as const;

function options(f: OutFormField) {
  return (f.choices ?? []).map(c => ({ label: c.label, value: c.value, description: c.description, default: c.picked === true || undefined }));
}

function picks(f: OutFormField) {
  return { min_values: f.minPick ?? (f.required ? 1 : 0), max_values: f.maxPick ?? 1, required: f.required };
}

function inner(f: OutFormField): Record<string, unknown> {
  const base = { custom_id: f.id };
  switch (f.kind) {
    case 'choice':
      return { type: TYPE.select, ...base, options: options(f), placeholder: f.placeholder, ...picks(f) };
    case 'radio':
      return { type: TYPE.radio, ...base, options: options(f), required: f.required };
    case 'checkboxes': {
      const p = picks(f);
      return { type: TYPE.checkboxes, ...base, options: options(f), max_values: p.max_values, required: f.required, ...(f.required ? { min_values: Math.max(1, p.min_values) } : { min_values: 0 }) };
    }
    case 'tick':
      return { type: TYPE.tick, ...base, default: f.ticked === true };
    case 'user':
    case 'role':
    case 'channel':
      return {
        type: TYPE[f.kind], ...base, placeholder: f.placeholder, ...picks(f),
        default_values: (f.picked ?? []).slice(0, f.maxPick ?? 1).map(id => ({ id, type: f.kind })),
      };
    default:
      return {
        type: TYPE.text, ...base, style: f.style === 'paragraph' ? 2 : 1, required: f.required,
        placeholder: f.placeholder, min_length: f.minLength, max_length: f.maxLength, value: f.value,
      };
  }
}

const drop = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** The modal's data, as Discord takes it. */
export function modalJson(form: OutForm): Record<string, unknown> {
  const components = form.fields.map(f => {
    const component = drop(inner(f));
    if (f.kind === 'text' && !f.description) return { type: TYPE.row, components: [{ ...component, label: f.label }] };
    return drop({ type: TYPE.label, label: f.label, description: f.description, component });
  });
  return { custom_id: form.customId, title: form.title, components };
}

/** A modal Discord.js sends as given; its builders do not know round buttons or tick boxes yet. */
export function toModal(form: OutForm): ModalBuilder {
  const json = modalJson(form);
  return { toJSON: () => json } as unknown as ModalBuilder;
}

interface SentField {
  value?: unknown;
  values?: unknown;
  users?: Map<string, { username?: string; globalName?: string | null }>;
  members?: Map<string, { displayName?: string } | unknown>;
  roles?: Map<string, { name?: string } | unknown>;
  channels?: Map<string, { name?: string } | unknown>;
}

interface SentFields {
  fields?: Map<string, SentField>;
  getTextInputValue?(id: string): string;
}

const nameIn = (o: unknown, key: 'name' | 'displayName' | 'globalName' | 'username'): string | undefined => {
  const v = o && typeof o === 'object' ? (o as Record<string, unknown>)[key] : undefined;
  return typeof v === 'string' && v ? v : undefined;
};

/** What a member sent in a form, and the names of the members, roles and channels they picked. */
export function readAnswers(fields: FormFieldDef[], sent: SentFields | null | undefined): { answers: FormAnswers; names: Record<string, string> } {
  const answers: FormAnswers = {};
  const names: Record<string, string> = {};
  for (const f of fields) {
    const got = sent?.fields?.get?.(f.id);
    const kind = kindOf(f);
    if (kind === 'text') {
      let text = typeof got?.value === 'string' ? got.value : '';
      if (!got && sent?.getTextInputValue) {
        try {
          text = sent.getTextInputValue(f.id) ?? '';
        } catch {
          text = '';
        }
      }
      answers[f.id] = text;
      continue;
    }
    if (kind === 'tick') {
      answers[f.id] = got?.value === true;
      continue;
    }
    if (kind === 'radio') {
      answers[f.id] = typeof got?.value === 'string' ? [got.value] : [];
      continue;
    }
    const values = Array.isArray(got?.values) ? got!.values.filter((v): v is string => typeof v === 'string') : [];
    answers[f.id] = values;
    for (const id of values) {
      const name = nameIn(got?.members?.get(id), 'displayName') ?? nameIn(got?.users?.get(id), 'globalName') ?? nameIn(got?.users?.get(id), 'username')
        ?? nameIn(got?.roles?.get(id), 'name') ?? nameIn(got?.channels?.get(id), 'name');
      if (name) names[id] = name;
    }
  }
  return { answers, names };
}
