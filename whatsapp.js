import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import { commands } from './commands.js';
import { startDealsMonitor } from './deals.js';
import { getMessageText, observeGroupMessage, syncGroupMetadata, getParticipantJid, recordChatMessage } from './people-context.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function setupConsoleSender(sock) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('\n💬 [Console Chat Ready] Type: send <number> <message>\n');
    rl.on('line', async (line) => {
        const parts = line.trim().split(' ');
        const action = parts[0]?.toLowerCase();
        const target = parts[1];
        const messageText = parts.slice(2).join(' ');
        if (action === 'send' && target && messageText) {
            const cleanNumber = target.replace(/[^0-9]/g, '');
            const jid = `${cleanNumber}@s.whatsapp.net`;
            try {
                await sock.sendMessage(jid, { text: messageText });
                console.log(`✅ [Console] Sent message to ${jid}`);
            } catch (error) {
                console.error(`❌ [Console] Failed to send to ${jid}:`, error);
            }
        }
    });
}



// Resolve the session relative to this file, not the host's current working directory.
// BAILEYS_AUTH_DIR can point to persistent storage on supported hosting providers.
const AUTH_DIR = path.resolve(process.env.BAILEYS_AUTH_DIR || path.join(__dirname, 'auth_info_baileys'));

let reconnectTimer = null;
let reconnectAttempts = 0;
let connectionInProgress = false;
let consoleSenderInitialized = false;

function scheduleWhatsAppReconnect(reason) {
    if (reconnectTimer) return;

    reconnectAttempts += 1;
    const delayMs = Math.min(1000 * (2 ** Math.min(reconnectAttempts - 1, 5)), 30000);
    console.error(`[WhatsApp] Reconnecting in ${Math.round(delayMs / 1000)}s (attempt ${reconnectAttempts}).`, reason || '');

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectToWhatsApp().catch(error => {
            connectionInProgress = false;
            console.error('[WhatsApp] Connection attempt failed:', error);
            scheduleWhatsAppReconnect(error.message);
        });
    }, delayMs);
}

export async function connectToWhatsApp() {
    if (connectionInProgress) return;
    connectionInProgress = true;

    let sock;
    try {
        console.log(`[WhatsApp] Loading saved auth from: ${AUTH_DIR}`);
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        sock = makeWASocket({ auth: state, logger: pino({ level: 'silent' }) });
        sock.ev.on('creds.update', saveCreds);
    } catch (error) {
        connectionInProgress = false;
        console.error('[WhatsApp] Could not load saved auth or create socket:', error);
        scheduleWhatsAppReconnect(error.message);
        return;
    }

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('[WhatsApp] QR authentication is required. Scan this code to link the device:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            connectionInProgress = false;
            const disconnectError = lastDisconnect?.error;
            const statusCode = disconnectError?.output?.statusCode;

            console.error('\n========== WHATSAPP DISCONNECT ==========');
            console.error('Status code:', statusCode ?? 'unknown');
            console.error('Error name:', disconnectError?.name ?? 'unknown');
            console.error('Error message:', disconnectError?.message ?? 'unknown');
            console.error('Error stack:', disconnectError?.stack ?? 'not available');
            console.error('HTTP response data:', disconnectError?.output?.payload ?? 'none');
            console.error('Full error object:');
            console.dir(disconnectError, { depth: 8, colors: false });
            console.error('=========================================\n');

            if (statusCode === DisconnectReason.loggedOut) {
                console.error('[WhatsApp] Session is logged out. Saved auth was not deleted; a new QR scan may be required.');
                return;
            }

            scheduleWhatsAppReconnect(lastDisconnect?.error?.message || 'connection closed');
        } else if (connection === 'open') {
            connectionInProgress = false;
            reconnectAttempts = 0;
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            console.log('✅ Bot successfully connected to WhatsApp!');
            if (!consoleSenderInitialized) {
                setupConsoleSender(sock);
                consoleSenderInitialized = true;
            }
            startDealsMonitor(sock);
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
            if (msg.key.fromMe || !msg.message) continue;
            const jid = msg.key.remoteJid;
            const textBody = getMessageText(msg.message);

            // Learn group identity and real mention metadata from every incoming group message,
            // not only messages that invoke a bot command.
            let observation = null;
            try {
                if (jid?.endsWith('@g.us')) {
                    await syncGroupMetadata(sock, jid);
                    observation = observeGroupMessage(msg, textBody);
                }
                if (textBody) {
                    recordChatMessage({
                        chatJid: jid,
                        messageId: msg.key.id,
                        senderJid: observation?.senderJid || getParticipantJid(msg) || jid,
                        senderName: observation?.senderName || msg.pushName || null,
                        role: 'user',
                        body: textBody,
                        timestamp: msg.messageTimestamp
                    });
                }
            } catch (error) {
                console.error('[ChatContext] Failed to record incoming message:', error);
            }

            if (!textBody) continue;

            const spaceIndex = textBody.indexOf(' ');
            const trigger = (spaceIndex === -1 ? textBody : textBody.slice(0, spaceIndex)).toLowerCase();
            const args = spaceIndex === -1 ? '' : textBody.slice(spaceIndex + 1).trim();

            const handler = commands[trigger];
            if (!handler) continue;

            try {
                console.log(`[CMD] ${trigger} | From: ${jid}`);
                const result = await handler(args, msg, sock);
                if (result) {
                    if (typeof result === 'object' && Array.isArray(result.images) && result.images.length) {
                        const replyText = typeof result.text === 'string' ? result.text : '';
                        if (replyText) {
                            await sock.sendMessage(jid, { text: replyText }, { quoted: msg });
                        }
                        for (let index = 0; index < result.images.length; index += 1) {
                            const image = result.images[index];
                            if (!image?.image) continue;
                            await sock.sendMessage(jid, {
                                image: image.image,
                                caption: image.caption || ''
                            }, index === 0 && !replyText ? { quoted: msg } : {});
                        }
                    } else if (typeof result === 'object' && result.image) {
                        await sock.sendMessage(jid, { image: result.image, caption: result.caption || result.text || '' }, { quoted: msg });
                    } else {
                        await sock.sendMessage(jid, { text: typeof result === 'string' ? result : result.text }, { quoted: msg });
                    }
                }
            } catch (error) {
                console.error(`Error executing ${trigger}:`, error);
                await sock.sendMessage(jid, { text: '❌ Something went wrong running that command.' }, { quoted: msg });
            }
        }
    });
}

