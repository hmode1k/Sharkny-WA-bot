import 'dotenv/config';
import Groq from 'groq-sdk';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';

let groqClient;
let cachedModelIds = [];
let modelsFetchedAt = 0;

const MODEL_CACHE_MS = 5 * 60 * 1000;

// Groq's chat API requires a model ID; it does not provide a universal "auto" model.
// Discover models available to this API key, then prefer stronger general models.
// Images use a vision-capable model instead of a text-only model.
const TEXT_MODEL_PREFERENCES = [
    'openai/gpt-oss-120b',
    'minimaxai/minimax-m2.7',
    'qwen/qwen3.8-27b',
    'llama-3.3-70b-versatile',
    'openai/gpt-oss-20b',
    'llama-3.1-8b-instant'
];

const VISION_MODEL_PREFERENCES = [
    'qwen/qwen3.8-27b',
    'meta-models/muse-spark-open'
];

function getGroqClient() {
    if (!process.env.GROQ_API_KEY) {
        throw new Error('GROQ_API_KEY is missing. Add it to your bot hosting environment variables.');
    }

    if (!groqClient) {
        groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
    }

    return groqClient;
}

async function getAvailableModelIds(client) {
    if (cachedModelIds.length && Date.now() - modelsFetchedAt < MODEL_CACHE_MS) {
        return cachedModelIds;
    }

    const response = await client.models.list();
    cachedModelIds = (response.data || []).map((model) => model.id).filter(Boolean);
    modelsFetchedAt = Date.now();
    return cachedModelIds;
}

function chooseModels(availableModelIds, hasImage) {
    const preferences = hasImage ? VISION_MODEL_PREFERENCES : TEXT_MODEL_PREFERENCES;
    const available = new Set(availableModelIds);
    return preferences.filter((modelId) => available.has(modelId));
}

function isRetryableModelError(error) {
    const status = Number(error?.status || error?.statusCode || 0);
    const message = String(error?.message || '').toLowerCase();

    return [400, 404, 408, 409, 429, 500, 502, 503, 504].includes(status)
        || message.includes('rate limit')
        || message.includes('model not found')
        || message.includes('temporarily unavailable')
        || message.includes('overloaded');
}

export async function handleAI(args, msg, sock) {
    const jid = msg.key.remoteJid;
    const contextInfo = msg.message?.extendedTextMessage?.contextInfo;
    const quotedMessage = contextInfo?.quotedMessage;

    let quotedText = '';
    let quotedImageBuffer = null;
    let imageMimeType = 'image/jpeg';

    if (quotedMessage) {
        quotedText = quotedMessage.conversation
            || quotedMessage.extendedTextMessage?.text
            || quotedMessage.imageMessage?.caption
            || '';

        if (quotedMessage.imageMessage) {
            imageMimeType = quotedMessage.imageMessage.mimetype || imageMimeType;

            try {
                quotedImageBuffer = await downloadMediaMessage(
                    { message: quotedMessage },
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }) }
                );
            } catch (err) {
                console.error('Failed to download quoted image:', err);
            }
        }
    }

    let textPrompt = '';
    if (quotedText && args) {
        textPrompt = `${args}\n\nContext:\n"""\n${quotedText}\n"""`;
    } else if (quotedText && !args) {
        textPrompt = `Analyze or respond to this message/content:\n"""\n${quotedText}\n"""`;
    } else if (args) {
        textPrompt = args;
    } else if (quotedImageBuffer) {
        textPrompt = 'Describe and analyze the attached image.';
    } else {
        return { text: '⚠️ Please provide a prompt or reply to a message with `!ai`.' };
    }

    await sock.sendPresenceUpdate('composing', jid);

    try {
        const client = getGroqClient();
        const hasImage = Boolean(quotedImageBuffer);
        const availableModelIds = await getAvailableModelIds(client);
        const modelCandidates = chooseModels(availableModelIds, hasImage);

        if (!modelCandidates.length) {
            return {
                text: hasImage
                    ? '❌ No supported vision model is currently available for your Groq API key.'
                    : '❌ No supported chat model is currently available for your Groq API key.'
            };
        }

        const userContent = hasImage
            ? [
                { type: 'text', text: textPrompt },
                {
                    type: 'image_url',
                    image_url: {
                        url: `data:${imageMimeType};base64,${quotedImageBuffer.toString('base64')}`
                    }
                }
            ]
            : textPrompt;

        for (const model of modelCandidates) {
            try {
                const response = await client.chat.completions.create({
                    model,
                    messages: [{ role: 'user', content: userContent }],
                    max_completion_tokens: 2048
                });

                const answer = response.choices?.[0]?.message?.content;
                return {
                    text: typeof answer === 'string' && answer.trim()
                        ? answer.trim()
                        : '🤖 Groq returned an empty response.'
                };
            } catch (error) {
                if (isRetryableModelError(error)) {
                    console.warn(`Groq model ${model} failed; trying the next available model:`, error.message);
                    continue;
                }
                throw error;
            }
        }

        return { text: '❌ All supported Groq models are busy or unavailable right now. Please try again shortly.' };
    } catch (error) {
        console.error('Groq AI request failed:', error);
        const message = !process.env.GROQ_API_KEY
            ? 'GROQ_API_KEY is missing. Add it in your hosting console, then restart the bot.'
            : 'The Groq request failed. Check the hosting console for the error, then try again.';
        return { text: `❌ ${message}` };
    } finally {
        await sock.sendPresenceUpdate('paused', jid);
    }
}
