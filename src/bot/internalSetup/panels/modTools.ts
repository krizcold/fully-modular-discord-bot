import {
  ApplicationCommandType,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
} from 'discord.js';
import { PanelOptions, PanelContext, PanelResponse } from '../../types/panelTypes';
import { createButtonRow, createSelectRow, createTitledContainer, createV2Response } from '../utils/panel/v2';
import { buildPaginationRow, paginate, parsePageFromCustomId } from '../utils/panel/paginationUtils';
import { runCommand } from '../events/interactionCreate/handleCommands';
import {
  MOD_TOOLS_MAX_BUTTONS,
  MOD_TOOLS_MAX_DROPDOWN,
  MOD_TOOLS_NAME,
  MOD_TOOLS_PAGE_SIZE,
  MOD_TOOLS_PANEL_ID,
  MOD_TOOLS_TEXTS,
  ToolTarget,
  ToolType,
  asContextMenu,
  findTarget,
  fittingTools,
  memberMayUse,
  rememberTarget,
  staffToolsOf,
  targetOfEntry,
  tellPress,
} from '../utils/modTools';
import { commandToRun } from '../utils/commandGate';

const PREFIX = `panel_${MOD_TOOLS_PANEL_ID}`;
const letterOf = (type: ToolType) => (type === ApplicationCommandType.Message ? 'm' : 'u');
const typeOf = (letter: string): ToolType | null =>
  letter === 'm' ? ApplicationCommandType.Message : letter === 'u' ? ApplicationCommandType.User : null;

function parseId(id: string): { kind: string; type: ToolType; targetId: string; rest: string } | null {
  const match = /^(run|pg)_([mu])_(\d+)(?:_(.*))?$/s.exec(id);
  if (!match) return null;
  const type = typeOf(match[2]);
  if (type === null) return null;
  return { kind: match[1], type, targetId: match[3], rest: match[4] ?? '' };
}

function render(tools: any[], target: ToolTarget, page: number): PanelResponse {
  const isMessage = target.type === ApplicationCommandType.Message;
  const container = createTitledContainer(MOD_TOOLS_NAME);
  const key = `${letterOf(target.type)}_${target.id}`;
  if (tools.length === 0) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(MOD_TOOLS_TEXTS.none(isMessage)));
    return createV2Response([container]);
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(MOD_TOOLS_TEXTS.pick(isMessage)));
  const select = (shown: any[]) => new StringSelectMenuBuilder()
    .setCustomId(`${PREFIX}_dropdown_run_${key}`)
    .setPlaceholder('Pick a tool')
    .addOptions(shown.map(tool => ({ label: tool.name, value: tool.name })));
  if (tools.length <= MOD_TOOLS_MAX_BUTTONS) {
    container.addActionRowComponents(createButtonRow(...tools.map(tool =>
      new ButtonBuilder().setCustomId(`${PREFIX}_btn_run_${key}_${tool.name}`).setLabel(tool.name).setStyle(ButtonStyle.Secondary))));
  } else if (tools.length <= MOD_TOOLS_MAX_DROPDOWN) {
    container.addActionRowComponents(createSelectRow(select(tools)));
  } else {
    const result = paginate(tools, page, { itemsPerPage: MOD_TOOLS_PAGE_SIZE, buttonPrefix: `${PREFIX}_btn_pg_${key}` });
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(result.items.map(tool => `- ${tool.name}`).join('\n')));
    container.addActionRowComponents(createSelectRow(select(result.items)));
    container.addActionRowComponents(buildPaginationRow(result, `${PREFIX}_btn_pg_${key}`));
  }
  return createV2Response([container]);
}

function refusal(text: string): PanelResponse {
  const container = createTitledContainer(MOD_TOOLS_NAME);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
  return createV2Response([container]);
}

async function runTool(context: PanelContext, type: ToolType, targetId: string, toolName: string): Promise<null> {
  const press: any = context.interaction;
  const refuse = async (text: string): Promise<null> => {
    await tellPress(press, text);
    return null;
  };
  const lookUp = (): { tool: any } | { refused: string } => {
    const tool = commandToRun(staffToolsOf(type).filter(t => t.name === toolName));
    if (!tool) return { refused: MOD_TOOLS_TEXTS.gone };
    return memberMayUse(press, tool) ? { tool } : { refused: MOD_TOOLS_TEXTS.noRights };
  };
  const before = lookUp();
  if ('refused' in before) return refuse(before.refused);
  const target = await findTarget(context.client, press, type, targetId);
  if (!target) return refuse(MOD_TOOLS_TEXTS.outOfDate);
  // The module can be unloaded or reloaded while the target is fetched.
  const now = lookUp();
  if ('refused' in now) return refuse(now.refused);
  await runCommand(context.client, asContextMenu(press, now.tool.name, target), now.tool);
  return null;
}

const modToolsPanel: PanelOptions = {
  id: MOD_TOOLS_PANEL_ID,
  name: MOD_TOOLS_NAME,
  description: 'The staff tools for a right-clicked message or member',
  category: 'Moderation',
  showInAdminPanel: false,

  callback: async (context: PanelContext): Promise<PanelResponse> => {
    const entry: any = context.interaction;
    const target = entry && context.accessMethod !== 'web_ui' ? targetOfEntry(entry) : null;
    if (!target) return refusal(MOD_TOOLS_TEXTS.rightClickOnly);
    if (!entry.guildId) return refusal(MOD_TOOLS_TEXTS.serversOnly);
    rememberTarget(target);
    return render(await fittingTools(context.client, entry, target.type), target, 0);
  },

  handleButton: async (context: PanelContext, buttonId: string): Promise<PanelResponse | null> => {
    const parsed = parseId(buttonId);
    if (!parsed) return null;
    if (parsed.kind === 'run') return runTool(context, parsed.type, parsed.targetId, parsed.rest);
    const page = parsePageFromCustomId(buttonId, `pg_${letterOf(parsed.type)}_${parsed.targetId}`);
    if (page === null) return null;
    const target = await findTarget(context.client, context.interaction, parsed.type, parsed.targetId);
    if (!target) return refusal(MOD_TOOLS_TEXTS.outOfDate);
    const asEntry = asContextMenu(context.interaction, MOD_TOOLS_NAME, target);
    return render(await fittingTools(context.client, asEntry, target.type), target, page);
  },

  handleDropdown: async (context: PanelContext, values: string[], dropdownId?: string): Promise<PanelResponse> => {
    const parsed = parseId(dropdownId ?? '');
    if (!parsed || parsed.kind !== 'run' || !values[0]) return null as unknown as PanelResponse;
    return (await runTool(context, parsed.type, parsed.targetId, values[0])) as unknown as PanelResponse;
  },
};

export default modToolsPanel;
