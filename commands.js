import { searchIGDB, listIGDBGames, searchTMDB, listTMDBMedia } from './sharkny.js';
import { handleAI, ensureMemberAvatarDescription } from './ai.js';
import { fetchActiveFreebies, fetchBestSteamDeals, handleDiscountDetail, formatDiscountListMessages } from './deals.js';
import { sleepJitter } from './utils.js';
import {
    approvePeopleMemory,
    forgetPeopleMemory,
    getMemberFacts,
    getMemberProfile,
    getMemberProfilePicture,
    getMessageContextInfo,
    getParticipantJid,
    saveGroupFact,
    saveMemberFact,
    searchPeopleMemories,
    syncGroupMetadata
} from './people-context.js';

export const commands = {
    '!help': async (args) => {
        const query = (args || '').trim().toLowerCase();

        if (query === 'sharkny') {
            return {
                text: `🦈 *Sharkny Comprehensive Guide* 🦈\n\n` +
                      `*1. Single Lookups (with optional year parsing):*\n` +
                      `• \`!sharkny game <title> [year]\`\n` +
                      `• \`!sharkny movie <title> [year]\`\n` +
                      `• \`!sharkny tv <title> [year]\`\n\n` +
                      `*2. 5-Item Lists & Pagination (with cover images):*\n` +
                      `• \`!sharkny list game popular [page]\`\n` +
                      `• \`!sharkny list movie new [page]\`\n` +
                      `• \`!sharkny list tv <query> [page]\`\n\n` +
                      `🔗 *Main Platform:* https://sharkny-three.vercel.app`
            };
        }

        return {
            text: `🤖 *Sharkny Bot Command Center* 🤖\n\n` +
                  `• \`!sharkny ...\` — Search single titles or browse 5-item paged lists.\n` +
                  `• \`!ai <prompt>\` — Chat with Groq AI; use \`!ai\` or \`!اي\` (supports quoted image/text context).\n` +
                  `• \`!who [@mention]\` — Show a group member's identity and saved facts.\n` +
                  `• \`!remember me <fact>\` — Save a fact about yourself; \`!remember group <fact>\` saves a group fact.\n` +
                  `• \`!memory [approve member:id|group:id]\` — View group memories and approve suggestions.\n` +
                  `• \`!forget member:id|group:id\` — Delete a memory you created.\n` +
                  `• \`!deals free\` — View active 100% free games on Steam & Epic Games.\n` +
                  `• \`!deals discount [min%]\` — Top-ranked Steam deals (optional min %, e.g. \`!deals discount 90\`).\n` +
                  `• \`!discount <gamename>\` — Get detailed price, discount & game info for any Steam game.\n` +
                  `• \`!ping\` — Test bot response time.\n` +
                  `• \`!help sharkny\` — Detailed documentation for Sharkny search & lists.`
        };
    },
    '!sharkny': async (args, msg, sock) => {
        const jid = msg.key.remoteJid;
        if (!args) {
            await sock.sendMessage(jid, {
                text: '⚠️ Usage:\n• `!sharkny <game|tv|movie> <query> [year]`\n• `!sharkny list <game|tv|movie> <popular|new|query> [page]`\n• Type `!help sharkny` for full documentation.'
            });
            return;
        }

        const firstSpace = args.indexOf(' ');
        if (firstSpace === -1) {
            await sock.sendMessage(jid, { text: '⚠️ Please include a search query or subcommand. Type `!help sharkny` for details.' });
            return;
        }

        const subCmd = args.slice(0, firstSpace).toLowerCase();
        const rest = args.slice(firstSpace + 1).trim();

        if (subCmd === 'list') {
            const secondSpace = rest.indexOf(' ');
            const listType = (secondSpace === -1 ? rest : rest.slice(0, secondSpace)).toLowerCase();
            const listArgs = secondSpace === -1 ? '' : rest.slice(secondSpace + 1).trim();

            if (listType === 'game') {
                await listIGDBGames(listArgs, sock, jid);
                return;
            }
            if (listType === 'movie' || listType === 'tv') {
                await listTMDBMedia(listType, listArgs, sock, jid);
                return;
            }
            await sock.sendMessage(jid, { text: `❌ Unknown list type "${listType}". Use \`game\`, \`movie\`, or \`tv\`.` });
            return;
        }

        if (subCmd === 'game') return await searchIGDB(rest);
        if (subCmd === 'tv' || subCmd === 'movie') return await searchTMDB(subCmd, rest);
        return { text: `❌ Unknown type "${subCmd}". Use \`game\`, \`tv\`, \`movie\`, or \`list <type>\`. Type \`!help\` for commands.` };
    },
    '!ai': handleAI,
    '!اي': handleAI,
    '!who': async (args, msg, sock) => {
        const groupJid = msg.key.remoteJid;
        if (!groupJid?.endsWith('@g.us')) return { text: 'ℹ️ The people profile command is available in group chats.' };

        try { await syncGroupMetadata(sock, groupJid, { forceRefresh: true }); } catch {}
        const senderJid = getParticipantJid(msg);
        const mentionedJids = getMessageContextInfo(msg.message).mentionedJid || [];
        const targetJid = mentionedJids[0] || senderJid;
        let profile = getMemberProfile(groupJid, targetJid);
        if (!profile) return { text: 'I have not seen that participant in this group yet. Ask them to send a message first, or tag them in a group message.' };

        try {
            await ensureMemberAvatarDescription(sock, groupJid, targetJid);
            profile = getMemberProfile(groupJid, targetJid) || profile;
        } catch (error) {
            console.warn('[PeopleContext] Avatar description failed:', error?.message || error);
        }

        const facts = getMemberFacts({ groupJid, participantJid: targetJid });
        const caption = [
            `👤 *${profile.display_name || 'Unnamed member'}*`,
            profile.profile_picture_description ? `🖼️ Avatar: ${profile.profile_picture_description}` : null,
            facts.length ? '\n*Known facts:*\n' + facts.map((fact) => `• ${fact.fact}`).join('\n') : '\nNo confirmed facts saved yet.'
        ].filter(Boolean).join('\n');

        const picture = await getMemberProfilePicture(sock, groupJid, targetJid);
        if (picture.url) return { image: { url: picture.url }, caption };
        return { text: caption + '\n\n🖼️ Profile picture unavailable or hidden by privacy settings.' };
    },
    '!remember': async (args, msg) => {
        const groupJid = msg.key.remoteJid;
        if (!groupJid?.endsWith('@g.us')) return { text: 'ℹ️ People and group memories are currently available in group chats only.' };
        const senderJid = getParticipantJid(msg);
        const split = (args || '').trim().match(/^(me|group)\s+([\s\S]+)$/i);
        if (!split) return { text: 'Usage: `!remember me <fact>` or `!remember group <shared fact>`. To save a fact about another member, ask the AI to suggest it with `!ai remember that @mention ...`.' };

        const target = split[1].toLowerCase();
        const fact = split[2].trim();
        if (target === 'me') {
            saveMemberFact({ groupJid, participantJid: senderJid, fact, sourceJid: senderJid, status: 'confirmed' });
            return { text: '✅ Saved that fact to your profile for this group.' };
        }
        saveGroupFact({ groupJid, fact, sourceJid: senderJid, status: 'confirmed' });
        return { text: '✅ Saved that fact to this group’s memory.' };
    },
    '!memory': async (args, msg) => {
        const groupJid = msg.key.remoteJid;
        if (!groupJid?.endsWith('@g.us')) return { text: 'ℹ️ People and group memories are currently available in group chats only.' };
        const parts = (args || '').trim().split(/\s+/).filter(Boolean);

        if (parts[0]?.toLowerCase() === 'approve') {
            if (!parts[1]) return { text: 'Usage: `!memory approve member:12` or `!memory approve group:5`.' };
            const result = approvePeopleMemory({ groupJid, memoryId: parts[1] });
            return { text: result.approved ? `✅ Approved ${parts[1]}.` : 'No suggested memory matched that reference.' };
        }

        const memories = searchPeopleMemories({ groupJid, includeSuggested: true, limit: 40 });
        const lines = [];
        for (const item of memories.groupFacts) {
            lines.push(`• ${item.memory_ref} [${item.status}] Group: ${item.fact}`);
        }
        for (const item of memories.members) {
            lines.push(`• ${item.memory_ref} [${item.status}] ${item.display_name}: ${item.fact}`);
        }
        if (!lines.length) return { text: 'No memories saved for this group yet. Use `!remember me <fact>`, `!remember group <fact>`, or ask the AI to remember something.' };
        return { text: '🧠 *Group memories*\n' + lines.join('\n') + '\n\nApprove a suggestion with `!memory approve member:12`. Delete a memory you created with `!forget member:12`.' };
    },
    '!forget': async (args, msg) => {
        const groupJid = msg.key.remoteJid;
        if (!groupJid?.endsWith('@g.us')) return { text: 'ℹ️ People and group memories are currently available in group chats only.' };
        const senderJid = getParticipantJid(msg);
        if (!(args || '').trim()) return { text: 'Usage: `!forget member:12` or `!forget group:5`.' };
        const result = forgetPeopleMemory({ groupJid, memoryId: args.trim(), sourceJid: senderJid });
        return { text: result.deleted ? '🗑️ Memory deleted.' : 'No memory matched that reference.' };
    },
    '!ping': async () => ({ text: 'Pong! 🏓' }),
    '!discount': async (args, msg, sock) => {
        const jid = msg.key.remoteJid;
        if (!args) {
            await sock.sendMessage(jid, { text: '⚠️ Usage: `!discount <gamename>` (e.g. `!discount persona 5 royal`)' });
            return;
        }
        await handleDiscountDetail(args.trim(), sock, jid);
    },
    '!deals': async (args, msg, sock) => {
        const jid = msg.key.remoteJid;
        const parts = (args || 'free').trim().split(/\s+/);
        const subCmd = parts[0].toLowerCase();

        if (subCmd === 'free') {
            await sock.sendMessage(jid, { text: '🔍 Scanning Steam and Epic Games for active 100% free games...' });
            const freebies = await fetchActiveFreebies();
            if (freebies.length === 0) {
                return { text: 'ℹ️ There are currently no active 100% free game promotions running.' };
            }

            await sock.sendMessage(jid, { text: `🎯 Found *${freebies.length}* active free game(s) right now:` });
            for (const deal of freebies) {
                const cardText = `🎮 *${deal.title}* (${deal.store})\n💸 *Price:* ~${deal.originalPrice}~ → *100% FREE*\n\n🔗 *Store Link:* ${deal.link}`;
                if (deal.image) {
                    await sock.sendMessage(jid, { image: { url: deal.image }, caption: cardText });
                } else {
                    await sock.sendMessage(jid, { text: cardText });
                }
                await sleepJitter(2000, 3000);
            }
            return;
        }

        if (subCmd === 'discount' || subCmd === 'discounts') {
            let customPct = null;
            if (parts[1]) {
                const parsedPct = parseInt(parts[1].replace('%', ''), 10);
                if (isNaN(parsedPct) || parsedPct < 10 || parsedPct > 99) {
                    return { text: '⚠️ Please enter a valid discount percentage between 10 and 99 (e.g., `!deals discount 90`).' };
                }
                customPct = parsedPct;
            }

            const statusMsg = customPct !== null
                ? `🔍 Fetching top-ranked Steam deals with *${customPct}%+ off* (US & Ukraine stores)...`
                : '🔍 Fetching all top-ranked Steam deals & seasonal sale highlights (US & Ukraine stores)...';

            await sock.sendMessage(jid, { text: statusMsg });

            const { deals, eventName } = await fetchBestSteamDeals(customPct);
            if (deals.length === 0) {
                return {
                    text: customPct !== null
                        ? `ℹ️ No well-reviewed Steam games found at *${customPct}%+ off* right now.`
                        : 'ℹ️ No major Steam discounts found right now.'
                };
            }

            let headerTitle = '';
            if (customPct !== null) {
                headerTitle = `🔥 *TOP STEAM DEALS (${customPct}%+ OFF)* 🔥`;
            } else if (eventName) {
                headerTitle = `🎉 *STEAM ${eventName.toUpperCase()} — TOP DEALS* 🎉`;
            } else {
                headerTitle = `🔥 *TOP STEAM DEALS RIGHT NOW* 🔥`;
            }

            const messageChunks = formatDiscountListMessages(deals, headerTitle);
            for (const chunkText of messageChunks) {
                await sock.sendMessage(jid, { text: chunkText });
                if (messageChunks.length > 1) await sleepJitter(1500, 2500);
            }
            return;
        }

        return { text: '⚠️ Usage:\n• `!deals free` — Active 100% free games\n• `!deals discount [min%]` — Top-ranked Steam deals (e.g., `!deals discount 90`)\n• `!discount <gamename>` — Detailed info for any Steam game' };
    }
};

