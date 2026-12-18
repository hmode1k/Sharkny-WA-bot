# Sharkny WhatsApp Bot

A WhatsApp bot for Sharkny media/game lookups, Groq-powered AI replies, and game-deal alerts.

## Project structure

- `index.js` — application entry point.
- `whatsapp.js` — Baileys connection, authentication, reconnection, message routing, and console sender.
- `commands.js` — command registry and user-facing command flows.
- `sharkny.js` — IGDB/TMDB search, ranking, and paginated lists.
- `ai.js` — Groq AI prompt handling, automatic model discovery/fallback, group people context, and controlled memory tools.
- `people-context.js` — SQLite-backed group/member identities, Baileys participant alias resolution, profile-picture lookup, durable facts, and a schema reserved for recent conversation history.
- `deals.js` — free-game discovery, Steam deal lookups, persistent deal tracking, and scheduled alerts.
- `utils.js` — shared delay helper.

## Configuration

Keep API keys and host-specific settings in environment variables. Do not commit your `.env` file or WhatsApp authentication data.

For AI replies, add `GROQ_API_KEY` to your hosting console's environment variables. The bot discovers the models available to that key and chooses from a preferred model order, with fallback when a model is rate-limited or unavailable. Image prompts use an available vision model. Groq requires a model ID on each request, so this is automatic model discovery and fallback rather than a provider-side universal `auto` model.

## People and group memory (first phase)

The bot learns group participants from incoming messages and periodically syncs group metadata through Baileys. It stores stable participant identifiers separately from changeable display names, resolves available participant aliases, and records actual mention metadata. `!who` can retrieve a profile picture and ask Groq to describe its visible contents; that description is cached for future AI context. Avatar analysis happens only when someone explicitly runs `!who`, not on every message.

SQLite uses Node's built-in `node:sqlite` module, so no native SQLite npm package is required. The database defaults to `data/sharkny-context.sqlite` relative to the project directory. Configure `BOT_DATA_DIR` to move the data directory to another persistent location, or `PEOPLE_DB_PATH` to set the database file directly. Keep this directory persistent and do not commit it.

Available group commands:

- `!who` — show your own profile and confirmed facts.
- `!who @mention` — show the tagged participant's profile, ID, saved facts, and profile picture when available.
- `!remember me <fact>` — save a confirmed fact about yourself in this group.
- `!remember group <fact>` — save a shared group fact.
- `!memory` — list confirmed memories and tentative suggestions.
- `!memory approve member:12` or `!memory approve group:5` — approve a suggested memory.
- `!forget member:12` or `!forget group:5` — delete a memory you created.

The Groq assistant can also request memory tools. Facts inferred by the model are stored as suggestions, not confirmed knowledge; explicit memory requests can be saved as confirmed. Memory tools are limited to group chats and validate participant IDs and memory references. The database schema includes a separate recent-message table for the next conversation-context phase, but this phase does not yet persist ordinary message bodies.

The bot still starts with `node index.js`; the hosting startup command does not need to change. Web search has not been added yet.
