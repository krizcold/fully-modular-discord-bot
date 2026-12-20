/**
 * Forms beyond typed text: picks, ticks and member, role or channel menus, the checks the
 * bot makes on answers before a form's blocks run, and drafts. A form that goes back to
 * the member keeps their answers, so the form opens again filled in.
 */
import { FormAnswers, FormFieldDef, FormFieldKind, MenuChoiceDef } from './types';
import { DRAFT_PREFIX, LIMITS } from './limits';
import { TemplateData } from './template';
import { readDuration } from './time';
import { readNumber } from './math';

/** Fields where the member picks from choices. */
export const CHOICE_KINDS: FormFieldKind[] = ['choice', 'radio', 'checkboxes'];
/** Fields where the member picks members, roles or channels. */
export const MENTION_KINDS: FormFieldKind[] = ['user', 'role', 'channel'];

export const kindOf = (f: FormFieldDef): FormFieldKind => f.kind ?? 'text';

/** The most choices Discord shows for each kind of field. */
export function choiceCap(kind: FormFieldKind): number {
  return kind === 'choice' ? LIMITS.menuChoicesMax : LIMITS.formOptionsMax;
}

/** Whether a field takes several picks. */
export function picksMany(f: FormFieldDef): boolean {
  const kind = kindOf(f);
  if (kind === 'checkboxes') return true;
  return (kind === 'choice' || MENTION_KINDS.includes(kind)) && (f.maxPick ?? 1) > 1;
}

export function draftCustomId(pluginId: string, formId: string): string {
  return `${DRAFT_PREFIX}_${pluginId}_${formId}`;
}

export interface FormProblem {
  field?: string;
  label?: string;
  text: string;
}

const LINK = /^https:\/\/[^\s/$.?#][^\s]*\.[^\s]+$/i;

function numberProblem(f: FormFieldDef, n: number): string | null {
  const { min, max } = f;
  const tooLow = min !== undefined && n < min;
  const tooHigh = max !== undefined && n > max;
  if (!tooLow && !tooHigh) return null;
  if (min !== undefined && max !== undefined) return `needs a number from ${min} to ${max}`;
  return min !== undefined ? `needs a number of at least ${min}` : `needs a number of at most ${max}`;
}

/** What is wrong with one typed answer, or null. */
export function textProblem(f: FormFieldDef, raw: string): string | null {
  const t = raw.trim();
  if (t === '' || !f.check) return null;
  const quoted = `"${t.slice(0, 40)}"`;
  switch (f.check) {
    case 'number':
    case 'whole': {
      const n = readNumber(t);
      if (n === null) return `needs a number, not ${quoted}`;
      if (f.check === 'whole' && !Number.isInteger(n)) return `needs a whole number, not ${quoted}`;
      return numberProblem(f, n);
    }
    case 'duration':
      return readDuration(t) === null ? `needs a length of time such as 10m or 2h, not ${quoted}` : null;
    case 'link':
      return LINK.test(t) ? null : `needs a web link starting with https://, not ${quoted}`;
    default:
      return null;
  }
}

/** The problems the bot finds on its own, before the form's blocks run. */
export function checkAnswers(fields: FormFieldDef[], answers: FormAnswers): FormProblem[] {
  const problems: FormProblem[] = [];
  for (const f of fields) {
    const a = answers[f.id];
    const kind = kindOf(f);
    if (kind === 'tick') {
      if (f.required && a !== true) problems.push({ field: f.id, label: f.label, text: 'tick this box to go on' });
      continue;
    }
    if (kind === 'text' && typeof a === 'string') {
      const text = textProblem(f, a);
      if (text) problems.push({ field: f.id, label: f.label, text });
    }
  }
  return problems;
}

/** The message that sends a form back: the problems, one a line. */
export function problemText(problems: FormProblem[]): string {
  if (problems.length === 1 && !problems[0].label) return problems[0].text;
  const lines = problems.map(p => (p.label ? `**${p.label}**: ${p.text}` : p.text));
  return ['Some answers need a change:', ...lines].join('\n').slice(0, LIMITS.textMax);
}

const asList = (a: string | string[] | boolean | undefined): string[] => (Array.isArray(a) ? a : typeof a === 'string' && a !== '' ? [a] : []);

function mention(kind: FormFieldKind, id: string): string {
  return kind === 'user' ? `<@${id}>` : kind === 'channel' ? `<#${id}>` : `<@&${id}>`;
}

/**
 * {form.*} for every field. A pick gives its value as {form.x} and its label as {form.x.label};
 * several picks are joined with commas and counted in {form.x.count}. A tick gives yes or no.
 */
export function formData(fields: FormFieldDef[], answers: FormAnswers, choicesOf: (id: string) => MenuChoiceDef[], names: Record<string, string> = {}): TemplateData {
  const data: TemplateData = {};
  for (const f of fields) {
    const key = `form.${f.id}`;
    const a = answers[f.id];
    const kind = kindOf(f);
    if (kind === 'text') {
      data[key] = (typeof a === 'string' ? a : '').slice(0, LIMITS.formAnswerMax);
      continue;
    }
    if (kind === 'tick') {
      data[key] = a === true ? 'yes' : 'no';
      continue;
    }
    const picked = asList(a);
    data[`${key}.count`] = String(picked.length);
    if (CHOICE_KINDS.includes(kind)) {
      const choices = choicesOf(f.id);
      data[key] = picked.join(', ');
      data[`${key}.label`] = picked.map(v => choices.find(c => c.value === v)?.label ?? v).join(', ');
      continue;
    }
    data[key] = picked.map(id => mention(kind, id)).join(' ');
    data[`${key}.id`] = picked.join(', ');
    data[`${key}.name`] = picked.map(id => names[id] ?? '').filter(Boolean).join(', ');
  }
  return data;
}

/** Answers a draft can keep: only fields the form still has, in the shape each field takes. */
export function cleanAnswers(fields: FormFieldDef[], answers: FormAnswers): FormAnswers {
  const out: FormAnswers = {};
  for (const f of fields) {
    const a = answers[f.id];
    if (a === undefined) continue;
    const kind = kindOf(f);
    if (kind === 'tick') out[f.id] = a === true;
    else if (kind === 'text') out[f.id] = (typeof a === 'string' ? a : '').slice(0, LIMITS.formAnswerMax);
    else out[f.id] = asList(a).slice(0, LIMITS.menuChoicesMax).map(v => v.slice(0, LIMITS.menuTextMax));
  }
  return out;
}
