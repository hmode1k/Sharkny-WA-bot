const USER_AGENT = 'Sharkny/1.0';

// ==========================================
// 1. SEARCH & RANKING HELPERS (IGDB, TMDB, GEMINI)
// ==========================================

function parseQueryAndYear(rawQuery) {
    const match = rawQuery.match(/^(.*?)(?:\s+\(?((?:19|20)\d{2})\)?)$/);
    if (match && match[1].trim().length > 0) {
        return {
            cleanQuery: match[1].trim(),
            year: parseInt(match[2], 10)
        };
    }
    return { cleanQuery: rawQuery.trim(), year: null };
}

function normalizeTitle(str) {
    return (str || '')
        .toLowerCase()
        .replace(/[:\-–—'’.,!?]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function rankIGDBResults(rawData, cleanQuery, year = null) {
    const normQuery = normalizeTitle(cleanQuery);

    return rawData
        .map((g) => {
            const normName = normalizeTitle(g.name);
            const gameYear = g.first_release_date ? new Date(g.first_release_date * 1000).getFullYear() : null;
            const typeCode = g.game_type ?? g.category ?? 0;

            let score = 0;
            if (normName === normQuery) score += 1000;
            else if (normName.startsWith(normQuery + ' ')) score += 450;
            else if (normName.includes(normQuery)) score += 200;

            if (typeCode === 0) score += 300;
            else if (typeCode === 8 || typeCode === 9) score += 220;
            else if (typeCode === 4) score += 150;
            else score -= 150;

            const ratingCount = g.total_rating_count || 0;
            const hypes = g.hypes || 0;
            score += Math.min(ratingCount, 2000) * 0.6 + Math.min(hypes, 500) * 0.3;

            if (year && gameYear === year) score += 1500;

            return { ...g, _score: score, _year: gameYear };
        })
        .sort((a, b) => b._score - a._score);
}

function rankTMDBResults(results, cleanQuery, year = null) {
    const normQuery = normalizeTitle(cleanQuery);

    return results
        .map((entry) => {
            const entryTitle = entry.title || entry.name || '';
            const origTitle = entry.original_title || entry.original_name || '';
            const normTitle = normalizeTitle(entryTitle);
            const normOrig = normalizeTitle(origTitle);
            const rawDate = entry.release_date || entry.first_air_date;
            const entryYear = rawDate ? new Date(rawDate).getFullYear() : null;

            let score = 0;
            if (normTitle === normQuery || normOrig === normQuery) score += 1000;
            else if (normTitle.startsWith(normQuery + ' ')) score += 300;
            else if (normTitle.includes(normQuery)) score += 100;

            const voteCount = entry.vote_count || 0;
            const popularity = entry.popularity || 0;
            score += Math.min(voteCount, 10000) * 0.25 + Math.min(popularity, 500) * 0.5;

            if (year && entryYear === year) score += 1500;

            return { ...entry, _score: score, _year: entryYear };
        })
        .sort((a, b) => b._score - a._score);
}

async function searchIGDB(rawQuery) {
    const clientId = process.env.TWITCH_CLIENT_ID;
    const accessToken = process.env.IGDB_ACCESS_TOKEN;

    if (!clientId || !accessToken) {
        return { text: '⚠️ IGDB credentials are missing in your .env file.' };
    }

    try {
        const { cleanQuery, year } = parseQueryAndYear(rawQuery);
        const safeQuery = cleanQuery.replace(/"/g, '\\"');

        const igdbRes = await fetch('https://api.igdb.com/v4/games', {
            method: 'POST',
            headers: {
                'Client-ID': clientId,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'text/plain',
                'User-Agent': USER_AGENT
            },
            body: `search "${safeQuery}"; fields name, summary, total_rating, total_rating_count, hypes, first_release_date, cover.image_id, platforms.name, game_type, category, id; where version_parent = null; limit 20;`
        });

        const rawData = await igdbRes.json();
        if (!Array.isArray(rawData) || rawData.length === 0) {
            return { text: `❌ No games found matching "${rawQuery}" on IGDB.` };
        }

        const ranked = rankIGDBResults(rawData, cleanQuery, year);
        const game = ranked[0];
        const runnersUp = ranked.slice(1, 3).map((g) => `${g.name}${g._year ? ` (${g._year})` : ''}`);

        const releaseYear = game._year || 'Unknown';
        const rating = game.total_rating ? Math.round(game.total_rating) + '/100' : 'N/A';
        const summary = game.summary ? game.summary.slice(0, 300) + '...' : 'No summary available.';
        const platformsList = game.platforms ? game.platforms.map(p => p.name).join(', ') : 'Not specified';

        const sharknyLink = `\n\n🔗 *View on Sharkny:* https://sharkny-three.vercel.app/games/${game.id}`;
        const alternativesFooter = runnersUp.length > 0 ? `\n\n🔎 *Other matches:* ${runnersUp.join(' • ')}` : '';
        const captionText = `🎮 *${game.name}* (${releaseYear})\n\n⭐ *Rating:* ${rating}\n\n🖥️ *Platforms:* ${platformsList}\n\n📝 *Overview:* ${summary}${sharknyLink}${alternativesFooter}`;

        const imageUrl = game.cover?.image_id
            ? `https://images.igdb.com/igdb/image/upload/t_cover_big/${game.cover.image_id}.jpg`
            : null;

        return { image: imageUrl ? { url: imageUrl } : null, text: captionText };
    } catch (error) {
        console.error('IGDB Error:', error);
        return { text: '❌ Failed to fetch game from IGDB.' };
    }
}

async function listIGDBGames(subArg, sock, jid) {
    const clientId = process.env.TWITCH_CLIENT_ID;
    const accessToken = process.env.IGDB_ACCESS_TOKEN;

    if (!clientId || !accessToken) {
        await sock.sendMessage(jid, { text: '⚠️ IGDB credentials are missing in your .env file.' });
        return;
    }

    if (!subArg) {
        await sock.sendMessage(jid, { text: '⚠️ Usage:\n• `!sharkny list game popular [page]`\n• `!sharkny list game new [page]`\n• `!sharkny list game <query> [page]`' });
        return;
    }

    const parts = subArg.trim().split(/\s+/);
    const firstToken = parts[0].toLowerCase();

    let mode = 'search';
    let page = 1;
    let queryTerm = '';
    const pageSize = 5;

    if (firstToken === 'popular' || firstToken === 'new') {
        mode = firstToken;
        if (parts[1] && /^\d+$/.test(parts[1])) {
            page = Math.max(1, parseInt(parts[1], 10));
        }
    } else {
        const lastToken = parts[parts.length - 1];
        if (parts.length > 1 && /^\d+$/.test(lastToken)) {
            page = Math.max(1, parseInt(lastToken, 10));
            queryTerm = parts.slice(0, -1).join(' ');
        } else {
            queryTerm = subArg.trim();
        }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const thirtyDaysAgoSec = nowSec - 30 * 24 * 60 * 60;
    const offset = (page - 1) * pageSize;
    let body = '';

    if (mode === 'popular') {
        body = `fields name, total_rating, total_rating_count, hypes, first_release_date, cover.image_id, id; where version_parent = null & cover != null & first_release_date >= ${thirtyDaysAgoSec} & first_release_date <= ${nowSec}; sort hypes desc; limit ${pageSize}; offset ${offset};`;
    } else if (mode === 'new') {
        body = `fields name, total_rating, first_release_date, cover.image_id, id; where version_parent = null & cover != null & first_release_date >= ${thirtyDaysAgoSec} & first_release_date <= ${nowSec}; sort first_release_date desc; limit ${pageSize}; offset ${offset};`;
    } else {
        const safeQuery = queryTerm.replace(/"/g, '\\"');
        const fetchLimit = Math.max(20, page * pageSize);
        body = `search "${safeQuery}"; fields name, total_rating, total_rating_count, hypes, first_release_date, cover.image_id, game_type, category, id; where version_parent = null; limit ${fetchLimit};`;
    }

    try {
        const igdbRes = await fetch('https://api.igdb.com/v4/games', {
            method: 'POST',
            headers: {
                'Client-ID': clientId,
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'text/plain',
                'User-Agent': USER_AGENT
            },
            body
        });

        const rawData = await igdbRes.json();
        if (!Array.isArray(rawData) || rawData.length === 0) {
            await sock.sendMessage(jid, { text: `❌ No games found for \`!sharkny list game ${subArg}\`.` });
            return;
        }

        let results = [];
        if (mode === 'search') {
            const ranked = rankIGDBResults(rawData, queryTerm);
            results = ranked.slice(offset, offset + pageSize);
        } else {
            results = rawData;
        }

        if (results.length === 0) {
            await sock.sendMessage(jid, { text: `ℹ️ No more results found on page ${page}.` });
            return;
        }

        let header = '';
        if (mode === 'popular') header = `🔥 *Popular Games (Last 30 Days — Page ${page})*:\n`;
        else if (mode === 'new') header = `🆕 *Newest Releases (Last 30 Days — Page ${page})*:\n`;
        else header = `🎮 *Game Results for "${queryTerm}" (Page ${page})*:\n`;

        await sock.sendMessage(jid, { text: header });

        for (let idx = 0; idx < results.length; idx++) {
            const g = results[idx];
            const rankNum = offset + idx + 1;
            const year = g.first_release_date ? new Date(g.first_release_date * 1000).getFullYear() : 'N/A';
            const ratingStr = g.total_rating ? ` | ⭐ ${Math.round(g.total_rating)}/100` : '';
            const link = `https://sharkny-three.vercel.app/games/${g.id}`;
            const caption = `*${rankNum}. ${g.name}* (${year}${ratingStr})\n🔗 ${link}`;

            const imageUrl = g.cover?.image_id
                ? `https://images.igdb.com/igdb/image/upload/t_cover_big/${g.cover.image_id}.jpg`
                : null;

            if (imageUrl) {
                await sock.sendMessage(jid, { image: { url: imageUrl }, caption: caption });
            } else {
                await sock.sendMessage(jid, { text: caption });
            }
            await new Promise(r => setTimeout(r, 1200));
        }

        const baseCmd = mode === 'search' ? queryTerm : mode;
        await sock.sendMessage(jid, { text: `📄 _Next page:_ \`!sharkny list game ${baseCmd} ${page + 1}\`` });
    } catch (error) {
        console.error('IGDB List Error:', error);
        await sock.sendMessage(jid, { text: '❌ Failed to fetch game list from IGDB.' });
    }
}

async function searchTMDB(mediaType, rawQuery) {
    const tmdbToken = process.env.TMDB_ACCESS_TOKEN;
    if (!tmdbToken) {
        return { text: '⚠️ TMDB access token is missing in your .env file.' };
    }

    try {
        const endpoint = mediaType === 'tv' ? 'tv' : 'movie';
        const { cleanQuery, year } = parseQueryAndYear(rawQuery);

        let searchUrl = `https://api.themoviedb.org/3/search/${endpoint}?query=${encodeURIComponent(cleanQuery)}&include_adult=false&language=en-US&page=1`;
        if (year) {
            searchUrl += endpoint === 'tv' ? `&first_air_date_year=${year}` : `&primary_release_year=${year}`;
        }

        const searchRes = await fetch(searchUrl, {
            headers: { 'Authorization': `Bearer ${tmdbToken}`, 'Accept': 'application/json', 'User-Agent': USER_AGENT }
        });

        const searchData = await searchRes.json();
        if (!searchData.results || searchData.results.length === 0) {
            return { text: `❌ No results found matching "${rawQuery}" on TMDB.` };
        }

        const ranked = rankTMDBResults(searchData.results, cleanQuery, year);
        const bestMatch = ranked[0];
        const runnersUp = ranked.slice(1, 3).map((r) => `${r.title || r.name}${r._year ? ` (${r._year})` : ''}`);

        const detailsRes = await fetch(`https://api.themoviedb.org/3/${endpoint}/${bestMatch.id}`, {
            headers: { 'Authorization': `Bearer ${tmdbToken}`, 'Accept': 'application/json', 'User-Agent': USER_AGENT }
        });

        const item = await detailsRes.json();
        const title = item.title || item.name || 'Unknown Title';
        const rawDate = item.release_date || item.first_air_date;
        const releaseYear = rawDate ? new Date(rawDate).getFullYear() : 'Unknown';
        const rating = item.vote_average ? item.vote_average.toFixed(1) + '/10' : 'N/A';
        const overview = item.overview ? item.overview.slice(0, 300) + '...' : 'No overview available.';

        let extraStats = '';
        if (mediaType === 'tv') {
            const seasons = item.number_of_seasons || 'N/A';
            const episodes = item.number_of_episodes || 'N/A';
            extraStats = `\n\n📺 *Seasons:* ${seasons} | *Episodes:* ${episodes}`;
        } else {
            const runtimeMinutes = item.runtime ? `${item.runtime} mins` : 'N/A';
            extraStats = `\n\n⏱️ *Runtime:* ${runtimeMinutes}`;
        }

        const typeEmoji = mediaType === 'tv' ? '📺' : '🎬';
        const sharknyLink = `\n\n🔗 *View on Sharkny:* https://sharkny-three.vercel.app/${endpoint}/${item.id}`;
        const alternativesFooter = runnersUp.length > 0 ? `\n\n🔎 *Other matches:* ${runnersUp.join(' • ')}` : '';
        const captionText = `${typeEmoji} *${title}* (${releaseYear})\n\n⭐ *Rating:* ${rating}${extraStats}\n\n📝 *Overview:* ${overview}${sharknyLink}${alternativesFooter}`;

        const imageUrl = item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null;

        return { image: imageUrl ? { url: imageUrl } : null, text: captionText };
    } catch (error) {
        console.error('TMDB Error:', error);
        return { text: '❌ Failed to fetch media details from TMDB.' };
    }
}

async function listTMDBMedia(mediaType, subArg, sock, jid) {
    const tmdbToken = process.env.TMDB_ACCESS_TOKEN;
    if (!tmdbToken) {
        await sock.sendMessage(jid, { text: '⚠️ TMDB access token is missing in your .env file.' });
        return;
    }

    if (!subArg) {
        await sock.sendMessage(jid, { text: `⚠️ Usage:\n• \`!sharkny list ${mediaType} popular [page]\`\n• \`!sharkny list ${mediaType} new [page]\`\n• \`!sharkny list ${mediaType} <query> [page]\`` });
        return;
    }

    const parts = subArg.trim().split(/\s+/);
    const firstToken = parts[0].toLowerCase();

    let mode = 'search';
    let page = 1;
    let queryTerm = '';
    const pageSize = 5;

    if (firstToken === 'popular' || firstToken === 'new') {
        mode = firstToken;
        if (parts[1] && /^\d+$/.test(parts[1])) {
            page = Math.max(1, parseInt(parts[1], 10));
        }
    } else {
        const lastToken = parts[parts.length - 1];
        if (parts.length > 1 && /^\d+$/.test(lastToken)) {
            page = Math.max(1, parseInt(lastToken, 10));
            queryTerm = parts.slice(0, -1).join(' ');
        } else {
            queryTerm = subArg.trim();
        }
    }

    const endpoint = mediaType === 'tv' ? 'tv' : 'movie';
    const typeTitle = mediaType === 'tv' ? 'TV Shows' : 'Movies';

    try {
        let allResults = [];

        if (mode === 'popular') {
            const tmdbPage = Math.ceil((page * pageSize) / 20);
            const fetchUrl = `https://api.themoviedb.org/3/${endpoint}/popular?language=en-US&page=${tmdbPage}`;
            const res = await fetch(fetchUrl, { headers: { 'Authorization': `Bearer ${tmdbToken}`, 'Accept': 'application/json', 'User-Agent': USER_AGENT } });
            const data = await res.json();
            const sliceIndex = ((page - 1) * pageSize) % 20;
            allResults = (data.results || []).slice(sliceIndex, sliceIndex + pageSize);
        } else if (mode === 'new') {
            const tmdbPage = Math.ceil((page * pageSize) / 20);
            const fetchUrl = mediaType === 'tv'
                ? `https://api.themoviedb.org/3/tv/on_the_air?language=en-US&page=${tmdbPage}`
                : `https://api.themoviedb.org/3/movie/now_playing?language=en-US&page=${tmdbPage}`;
            const res = await fetch(fetchUrl, { headers: { 'Authorization': `Bearer ${tmdbToken}`, 'Accept': 'application/json', 'User-Agent': USER_AGENT } });
            const data = await res.json();
            const sliceIndex = ((page - 1) * pageSize) % 20;
            allResults = (data.results || []).slice(sliceIndex, sliceIndex + pageSize);
        } else {
            const fetchUrl = `https://api.themoviedb.org/3/search/${endpoint}?query=${encodeURIComponent(queryTerm)}&include_adult=false&language=en-US&page=1`;
            const res = await fetch(fetchUrl, { headers: { 'Authorization': `Bearer ${tmdbToken}`, 'Accept': 'application/json', 'User-Agent': USER_AGENT } });
            const data = await res.json();
            const ranked = rankTMDBResults(data.results || [], queryTerm);
            const offset = (page - 1) * pageSize;
            allResults = ranked.slice(offset, offset + pageSize);
        }

        if (allResults.length === 0) {
            await sock.sendMessage(jid, { text: `❌ No results found on page ${page}.` });
            return;
        }

        let header = '';
        if (mode === 'popular') header = `🔥 *Popular ${typeTitle} (Page ${page})*:\n`;
        else if (mode === 'new') header = `🆕 *New / Airing ${typeTitle} (Page ${page})*:\n`;
        else header = `🎬 *${typeTitle} for "${queryTerm}" (Page ${page})*:\n`;

        await sock.sendMessage(jid, { text: header });

        for (let idx = 0; idx < allResults.length; idx++) {
            const item = allResults[idx];
            const rankNum = ((page - 1) * pageSize) + idx + 1;
            const title = item.title || item.name || 'Unknown';
            const rawDate = item.release_date || item.first_air_date;
            const year = rawDate ? new Date(rawDate).getFullYear() : 'N/A';
            const rating = item.vote_average ? ` | ⭐ ${item.vote_average.toFixed(1)}/10` : '';
            const link = `https://sharkny-three.vercel.app/${endpoint}/${item.id}`;
            const caption = `*${rankNum}. ${title}* (${year}${rating})\n🔗 ${link}`;

            const imageUrl = item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null;

            if (imageUrl) {
                await sock.sendMessage(jid, { image: { url: imageUrl }, caption: caption });
            } else {
                await sock.sendMessage(jid, { text: caption });
            }
            await new Promise(r => setTimeout(r, 1200));
        }

        const baseCmd = mode === 'search' ? queryTerm : mode;
        await sock.sendMessage(jid, { text: `📄 _Next page:_ \`!sharkny list ${mediaType} ${baseCmd} ${page + 1}\`` });
    } catch (error) {
        console.error('TMDB List Error:', error);
        await sock.sendMessage(jid, { text: `❌ Failed to fetch ${mediaType} list from TMDB.` });
    }
}


export { parseQueryAndYear, normalizeTitle, rankIGDBResults, rankTMDBResults, searchIGDB, listIGDBGames, searchTMDB, listTMDBMedia };
