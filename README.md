# Sharkny WhatsApp Bot

A WhatsApp bot for Sharkny media/game lookups, Gemini AI, and game-deal alerts.

## Project structure

- `index.js` — application entry point.
- `whatsapp.js` — Baileys connection, authentication, reconnection, message routing, and console sender.
- `commands.js` — command registry and user-facing command flows.
- `sharkny.js` — IGDB/TMDB search, ranking, and paginated lists.
- `ai.js` — Gemini prompt handling, including quoted text and image context.
- `deals.js` — free-game discovery, Steam deal lookups, persistent deal tracking, and scheduled alerts.
- `utils.js` — shared delay helper.

## Configuration

Keep API keys and host-specific settings in environment variables. Do not commit your `.env` file or WhatsApp authentication data.

The bot still starts with `node index.js`; the hosting startup command does not need to change.
