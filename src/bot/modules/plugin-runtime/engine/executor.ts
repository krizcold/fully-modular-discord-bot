import { Block, ButtonDef, ConditionOp, EmbedDef, MenuDef, OutForm, OutMessage, PluginDef, Trigger, VariableDef } from './types';
import { renderTemplate, TemplateData } from './template';
import { BUTTON_PREFIX, FORM_PREFIX, LIMITS, MENU_PREFIX } from './limits';

/**
 * What the executor needs from the outside world. The Discord side lives in
 * runtime/discordHost.ts; tests pass a fake.
 */
export interface RunHost {
  /** Answer what fired the trigger; false when there is nothing to answer (a member join). */
  reply(message: OutMessage): Promise<boolean>;
  send(channelId: string, message: OutMessage): Promise<void>;
  dm(userId: string, message: OutMessage): Promise<void>;
  addRole(userId: string, roleId: string): Promise<void>;
  removeRole(userId: string, roleId: string): Promise<void>;
  hasRole(userId: string, roleId: string): Promise<boolean>;
  getVar(def: VariableDef, userId: string): Promise<string | number>;
  /** Read, change and store in one step; answers the stored value. */
  updateVar(def: VariableDef, userId: string, change: (current: string | number) => string | number): Promise<string | number>;
  sleep(ms: number): Promise<void>;
  /** Called before a wait, so an interaction can be deferred inside its 3 s window. */
  beforeWait?(): Promise<void>;
  /** Opens a form; false when Discord would refuse it (no interaction, or it was already answered). */
  showForm?(form: OutForm): Promise<boolean>;
}

export interface RunInput {
  plugin: PluginDef;
  trigger: Trigger;
  data: TemplateData;
  /** The member who fired the trigger. */
  userId: string;
}

export interface RunResult {
  ok: boolean;
  steps: number;
  log: string[];
  error?: string;
}

export function buttonCustomId(pluginId: string, buttonId: string): string {
  return `${BUTTON_PREFIX}_${pluginId}_${buttonId}`;
}

/** The plugin id and button id a custom id carries, or null when it is not a plugin button. */
export function parseButtonCustomId(customId: string): { pluginId: string; buttonId: string } | null {
  const m = /^plg_([a-z0-9-]{1,32})_([a-z0-9-]{1,32})$/.exec(customId);
  return m ? { pluginId: m[1], buttonId: m[2] } : null;
}

export function menuCustomId(pluginId: string, menuId: string): string {
  return `${MENU_PREFIX}_${pluginId}_${menuId}`;
}

export function formCustomId(pluginId: string, formId: string): string {
  return `${FORM_PREFIX}_${pluginId}_${formId}`;
}

/** The plugin id and the menu or form id a custom id carries, or null when it has another prefix. */
export function parseLocalCustomId(customId: string, prefix: string): { pluginId: string; localId: string } | null {
  if (!customId.startsWith(`${prefix}_`)) return null;
  const m = /^([a-z0-9-]{1,32})_([a-z0-9-]{1,32})$/.exec(customId.slice(prefix.length + 1));
  return m ? { pluginId: m[1], localId: m[2] } : null;
}

export function hexToInt(hex: string | undefined): number | undefined {
  if (!hex) return undefined;
  const clean = hex.replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(clean) ? parseInt(clean, 16) : undefined;
}

const asNumber = (v: string | number): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = v.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

/** Stores numbers as numbers, so {var.x} prints 3 and not "3.0". */
const normalizeValue = (v: string): string | number => {
  const n = asNumber(v);
  return n === null ? v : n;
};

class StopRun {}

class Run {
  steps = 0;
  waited = 0;
  log: string[] = [];
  data: TemplateData;

  constructor(private input: RunInput, private host: RunHost) {
    this.data = { ...input.data };
  }

  private varDef(name: string): VariableDef | undefined {
    return this.input.plugin.variables.find(v => v.name === name);
  }

  render = (text: string | undefined): Promise<string> =>
    renderTemplate(text ?? '', this.data, async name => {
      const def = this.varDef(name);
      if (!def) return undefined;
      return String(await this.host.getVar(def, this.input.userId));
    });

  private async renderEmbed(embed: EmbedDef | undefined): Promise<OutMessage['embed']> {
    if (!embed) return undefined;
    const out = {
      title: embed.title ? (await this.render(embed.title)).slice(0, LIMITS.embedTitleMax) : undefined,
      description: embed.description ? (await this.render(embed.description)).slice(0, LIMITS.embedDescriptionMax) : undefined,
      color: hexToInt(embed.color),
      footer: embed.footer ? (await this.render(embed.footer)).slice(0, LIMITS.embedTitleMax) : undefined,
      imageUrl: embed.imageUrl ? await this.render(embed.imageUrl) : undefined,
    };
    if (out.imageUrl && !/^https:\/\//.test(out.imageUrl)) out.imageUrl = undefined;
    return out;
  }

  private async renderButtons(buttons: ButtonDef[] | undefined): Promise<OutMessage['buttons']> {
    if (!buttons || buttons.length === 0) return undefined;
    const out: NonNullable<OutMessage['buttons']> = [];
    for (const b of buttons) {
      const label = (await this.render(b.label)).slice(0, 80) || 'Button';
      if (b.style === 'link') {
        if (b.url && /^https:\/\//.test(b.url)) out.push({ label, style: 'link', url: b.url });
      } else if (b.buttonId) {
        out.push({ label, style: b.style, customId: buttonCustomId(this.input.plugin.id, b.buttonId) });
      }
    }
    return out.length ? out : undefined;
  }

  private async renderMenu(menu: MenuDef | undefined): Promise<OutMessage['menu']> {
    if (!menu || !menu.menuId || !menu.choices?.length) return undefined;
    const choices: Array<{ label: string; value: string; description?: string }> = [];
    for (const c of menu.choices.slice(0, LIMITS.menuChoicesMax)) {
      const label = (await this.render(c.label)).slice(0, LIMITS.menuTextMax);
      const value = (await this.render(c.value)).slice(0, LIMITS.menuTextMax);
      if (!label || !value || choices.some(x => x.value === value)) continue;
      const description = c.description ? (await this.render(c.description)).slice(0, LIMITS.menuTextMax) : undefined;
      choices.push({ label, value, description: description || undefined });
    }
    if (choices.length === 0) return undefined;
    const placeholder = menu.placeholder ? (await this.render(menu.placeholder)).slice(0, LIMITS.menuPlaceholderMax) : undefined;
    const maxPick = Math.max(1, Math.min(menu.maxPick ?? 1, choices.length));
    return { customId: menuCustomId(this.input.plugin.id, menu.menuId), placeholder: placeholder || undefined, choices, maxPick };
  }

  private async message(b: { content?: string; embed?: EmbedDef; buttons?: ButtonDef[]; menu?: MenuDef }): Promise<OutMessage> {
    const content = b.content ? (await this.render(b.content)).slice(0, LIMITS.textMax) : undefined;
    return {
      content: content || undefined,
      embed: await this.renderEmbed(b.embed),
      buttons: await this.renderButtons(b.buttons),
      menu: await this.renderMenu(b.menu),
    };
  }

  private async form(formId: string): Promise<OutForm> {
    const def = this.input.plugin.triggers.find(t => t.type === 'form' && t.formId === formId);
    if (!def || def.type !== 'form') throw new Error(`form "${formId}" is not defined in this plugin`);
    return {
      customId: formCustomId(this.input.plugin.id, def.formId),
      title: ((await this.render(def.title)).slice(0, LIMITS.formTitleMax)) || 'Form',
      fields: await Promise.all(def.fields.slice(0, LIMITS.formFieldsMax).map(async f => ({
        id: f.id,
        label: ((await this.render(f.label)).slice(0, LIMITS.formLabelMax)) || f.id,
        style: f.style,
        required: f.required === true,
        placeholder: f.placeholder ? (await this.render(f.placeholder)).slice(0, LIMITS.formPlaceholderMax) || undefined : undefined,
        minLength: f.minLength,
        maxLength: f.maxLength,
      }))),
    };
  }

  private async condition(left: string, op: ConditionOp, right: string): Promise<boolean> {
    const l = (await this.render(left)).trim();
    const r = (await this.render(right)).trim();
    const ll = l.toLowerCase();
    const rl = r.toLowerCase();
    switch (op) {
      case 'equals': return ll === rl;
      case 'notEquals': return ll !== rl;
      case 'contains': return ll.includes(rl);
      case 'startsWith': return ll.startsWith(rl);
      case 'isEmpty': return l === '';
      case 'isNotEmpty': return l !== '';
      case 'greaterThan':
      case 'lessThan': {
        const a = asNumber(l);
        const b = asNumber(r);
        if (a === null || b === null) return false;
        return op === 'greaterThan' ? a > b : a < b;
      }
      case 'hasRole': {
        const userId = l.replace(/[<@!>]/g, '');
        const roleId = r.replace(/[<@&>]/g, '');
        return userId !== '' && roleId !== '' && (await this.host.hasRole(userId, roleId));
      }
      default:
        return false;
    }
  }

  async blocks(list: Block[]): Promise<void> {
    for (const block of list) {
      this.steps++;
      if (this.steps > LIMITS.stepsPerRunMax) throw new Error(`stopped after ${LIMITS.stepsPerRunMax} steps`);
      await this.block(block);
    }
  }

  private async block(b: Block): Promise<void> {
    switch (b.type) {
      case 'reply': {
        const msg = { ...(await this.message(b)), ephemeral: b.ephemeral === true };
        if (!(await this.host.reply(msg))) this.log.push('Reply skipped: this trigger has nothing to reply to');
        return;
      }
      case 'sendMessage': {
        const channelId = (await this.render(b.channelId)).replace(/[<#>]/g, '');
        await this.host.send(channelId, await this.message(b));
        return;
      }
      case 'sendDM':
        await this.host.dm(this.input.userId, await this.message(b));
        return;
      case 'addRole':
      case 'removeRole': {
        const userId = b.userId ? (await this.render(b.userId)).replace(/[<@!>]/g, '') : this.input.userId;
        const roleId = (await this.render(b.roleId)).replace(/[<@&>]/g, '');
        if (b.type === 'addRole') await this.host.addRole(userId, roleId);
        else await this.host.removeRole(userId, roleId);
        return;
      }
      case 'setVariable': {
        const def = this.varDef(b.name);
        if (!def) throw new Error(`variable "${b.name}" is not declared`);
        const userId = b.userId ? (await this.render(b.userId)).replace(/[<@!>]/g, '') : this.input.userId;
        const value = await this.render(b.value);
        await this.host.updateVar(def, userId, current => {
          if (b.op === 'set') return normalizeValue(value);
          const base = asNumber(current) ?? 0;
          const delta = asNumber(value) ?? 0;
          return b.op === 'add' ? base + delta : base - delta;
        });
        return;
      }
      case 'setTemp':
        this.data[`temp.${b.name}`] = await this.render(b.value);
        return;
      case 'randomChoice': {
        const pick = b.choices[Math.floor(Math.random() * b.choices.length)] ?? '';
        this.data[`temp.${b.name}`] = await this.render(pick);
        return;
      }
      case 'if': {
        const yes = await this.condition(b.left, b.op, b.right ?? '');
        await this.blocks(yes ? b.then : b.else ?? []);
        return;
      }
      case 'wait': {
        const seconds = Math.min(b.seconds, LIMITS.waitSecondsMax, LIMITS.waitTotalSecondsMax - this.waited);
        if (seconds <= 0) throw new Error(`waits add up to more than ${LIMITS.waitTotalSecondsMax} seconds`);
        this.waited += seconds;
        await this.host.beforeWait?.();
        await this.host.sleep(seconds * 1000);
        return;
      }
      case 'showForm': {
        const form = await this.form(b.formId);
        if (!this.host.showForm || !(await this.host.showForm(form))) {
          throw new Error('a form can only open as the first answer to a command, button or menu, before any reply or wait');
        }
        return;
      }
      case 'log':
        this.log.push(await this.render(b.text));
        return;
      case 'stop':
        throw new StopRun();
    }
  }
}

export async function runTrigger(input: RunInput, host: RunHost): Promise<RunResult> {
  const run = new Run(input, host);
  try {
    await run.blocks(input.trigger.actions);
    return { ok: true, steps: run.steps, log: run.log };
  } catch (error) {
    if (error instanceof StopRun) return { ok: true, steps: run.steps, log: [...run.log, 'Stopped'] };
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, steps: run.steps, log: run.log, error: message };
  }
}

/** Whether a message trigger matches this text. */
export function messageMatches(trigger: { mode: string; text: string; caseSensitive?: boolean }, content: string): boolean {
  const flags = trigger.caseSensitive ? '' : 'i';
  if (trigger.mode === 'regex') {
    try {
      return new RegExp(trigger.text, flags).test(content.slice(0, LIMITS.regexInputMax));
    } catch {
      return false;
    }
  }
  const a = trigger.caseSensitive ? content : content.toLowerCase();
  const b = trigger.caseSensitive ? trigger.text : trigger.text.toLowerCase();
  if (trigger.mode === 'equals') return a.trim() === b;
  if (trigger.mode === 'startsWith') return a.trimStart().startsWith(b);
  return a.includes(b);
}
