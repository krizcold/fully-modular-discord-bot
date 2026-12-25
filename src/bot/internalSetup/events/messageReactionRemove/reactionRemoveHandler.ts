import { Client, MessageReaction, User, PartialUser, PartialMessageReaction, GatewayIntentBits } from 'discord.js';
import { RegisteredReactionRemoveInfo } from '@bot/types/commandTypes';
import { instrument } from '../../utils/metrics/instrument';
import { dropRemovedReactions, handlerOwner, mayRemoveHandlers, runAsModule, runningModule } from '../../utils/moduleHandlers';

export const requiredIntents = [
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildMessages,
];

async function handleReactionRemove(client: Client, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) {
    // Ignore bot reactions
    if (user.partial === false && user.bot) {
        return;
    }

    // Registered-handler lookup BEFORE any REST fetch (messageId is on the raw payload)
    const messageId = reaction.message.id;
    const handlers = client.reactionRemoveHandlers?.get(messageId);

    if (!handlers || handlers.length === 0) return;

    // Fetch partials now that a handler cares
    if (reaction.partial) {
        try {
            reaction = await reaction.fetch();
        } catch (error) {
            console.error('[ReactionRemoveHandler] Failed to fetch partial reaction:', error);
            return;
        }
    }
    if (user.partial) {
        try {
            user = await user.fetch();
        } catch (error) {
            console.error('[ReactionRemoveHandler] Failed to fetch partial user:', error);
            return;
        }
    }

    if (user.bot) return;

    const reactedEmojiIdentifier = reaction.emoji.id || reaction.emoji.name;

    for (const info of handlers) {
        if (info.emojiIdentifier !== reactedEmojiIdentifier) continue;
        if (info.guildId && reaction.message.guildId !== info.guildId) continue;

        try {
            await instrument('reaction', reaction.message.guildId, info._moduleName, info.emojiIdentifier, () =>
                runAsModule(info._moduleName, () => info.handler(client, reaction as MessageReaction, user as User), info._copy)
            );
        } catch (error) {
            console.error(`[ReactionRemoveHandler] Error executing handler for message ${messageId}:`, error);
        }
    }
}

export function registerReactionRemoveHandler(
    client: Client,
    messageId: string,
    emojiIdentifier: string,
    handler: (client: Client, reaction: MessageReaction, user: User) => Promise<void>,
    options: { guildId?: string } = {}
) {
    if (!client.reactionRemoveHandlers) {
        client.reactionRemoveHandlers = new Map<string, RegisteredReactionRemoveInfo[]>();
    }

    const owner = handlerOwner();
    if (!owner) return;
    const info: RegisteredReactionRemoveInfo = {
        handler,
        emojiIdentifier,
        guildId: options.guildId,
        ...owner,
    };

    const existing = client.reactionRemoveHandlers.get(messageId) || [];
    existing.push(info);
    client.reactionRemoveHandlers.set(messageId, existing);
}

/** Takes the calling module's handlers off the message; called from code of no module, those of no module. */
export function unregisterReactionRemoveHandler(client: Client, messageId: string) {
    if (!mayRemoveHandlers()) return;
    const owner = runningModule();
    dropRemovedReactions(client, messageId, info => info._moduleName === owner);
}

export default async (client: Client, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => {
    await handleReactionRemove(client, reaction, user);
};
