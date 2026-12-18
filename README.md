# Sharkny WhatsApp Bot

A WhatsApp bot for Sharkny media/game lookups, Groq-powered AI replies, and game-deal alerts.

## Project structure

- `index.js` — application entry point.
- `whatsapp.js` — Baileys connection, authentication, reconnection, message routing, and console sender.
- `commands.js` — command registry and user-facing command flows.
- `sharkny.js` — IGDB/TMDB search, ranking, and paginated lists.
- `ai.js` — Groq AI prompt handling, automatic model discovery/fallback, and quoted text/image context.
- `deals.js` — free-game discovery, Steam deal lookups, persistent deal tracking, and scheduled alerts.
- `utils.js` — shared delay helper.

## Configuration

Keep API keys and host-specific settings in environment variables. Do not commit your `.env` file or WhatsApp authentication data.

For AI replies, add `GROQ_API_KEY` to your hosting console's environment variables. The bot discovers the models available to that key and chooses from a preferred model order, with fallback when a model is rate-limited or unavailable. Image prompts use an available vision model. Groq requires a model ID on each request, so this is automatic model discovery and fallback rather than a provider-side universal `auto` model.

The bot still starts with `node index.js`; the hosting startup command does not need to change. Web search has not been added yet.
