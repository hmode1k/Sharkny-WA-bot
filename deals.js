import fs from 'node:fs';
import { sleepJitter } from './utils.js';

const USER_AGENT = 'Sharkny/1.0';

// ==========================================
// 2. FREE GAMES & BEST DEALS (STEAM STOREFRONT + CHEAPSHARK)
// ==========================================

const SENT_DEALS_FILE = './sent_deals.json';
const DISCOUNT_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MIN_DISCOUNT = 50;

// Filter out obvious NSFW / adult shovelware titles
const NSFW_REGEX = /\b(hentai|sex|porn|nsfw|erotic|waifu|nude|nudity|strip|milf|furry\s+love|lust|succubus|harem|fetish|ecchi|uncensored|18\+)\b/i;

function isSafeTitle(title) {
    return title && !NSFW_REGEX.test(title);
}

function getDealAlertTargets() {
    const targets = [];
    if (process.env.ALERT_TARGET_JID) {
        targets.push(process.env.ALERT_TARGET_JID.trim());
    }
    const extraPrivateLid = '269844725379109@lid';
    if (!targets.includes(extraPrivateLid)) {
        targets.push(extraPrivateLid);
    }
    return targets;
}

function getSentDealsMap() {
    try {
        if (fs.existsSync(SENT_DEALS_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(SENT_DEALS_FILE, 'utf8'));
            if (Array.isArray(parsed)) {
                const migrated = {};
                for (const key of parsed) {
                    migrated[key] = { timestamp: Date.now(), discount: 100 };
                }
                fs.writeFileSync(SENT_DEALS_FILE, JSON.stringify(migrated, null, 2));
                return migrated;
            }
            return parsed;
        }
    } catch (e) {
        console.error('Error reading sent_deals.json:', e);
    }
    return {};
}

function saveSentDeal(dealKey, discountPercent) {
    const dealsMap = getSentDealsMap();
    dealsMap[dealKey] = {
        timestamp: Date.now(),
        discount: discountPercent
    };
    fs.writeFileSync(SENT_DEALS_FILE, JSON.stringify(dealsMap, null, 2));
}

function shouldAlertDeal(dealsMap, dealKey, currentDiscount) {
    const record = dealsMap[dealKey];
    if (!record) return true;

    const elapsed = Date.now() - (record.timestamp || 0);
    if (elapsed >= DISCOUNT_COOLDOWN_MS) return true;
    if (currentDiscount > (record.discount || 0)) return true;

    return false;
}

// Batch-fetch Ukrainian Store prices (UAH / ₴) in chunks of 20 so Steam's API never truncates
async function getSteamUkrainePrices(appIds) {
    const uaMap = {};
    if (!appIds || appIds.length === 0) return uaMap;

    const chunkSize = 20;
    for (let i = 0; i < appIds.length; i += chunkSize) {
        const chunk = appIds.slice(i, i + chunkSize);
        try {
            const res = await fetch(
                `https://store.steampowered.com/api/appdetails?appids=${chunk.join(',')}&cc=ua&filters=price_overview`,
                { headers: { 'User-Agent': USER_AGENT } }
            );
            const data = await res.json();

            for (const id of chunk) {
                const po = data?.[id]?.data?.price_overview;
                if (po) {
                    uaMap[id] = {
                        original: po.initial_formatted || po.final_formatted || null,
                        final: po.final_formatted || null
                    };
                }
            }
        } catch (e) {
            console.error('[Deals] Steam Ukraine price lookup error:', e);
        }
    }

    return uaMap;
}

// Fetches all quality Steam deals (with optional custom minDiscount threshold, e.g., 90 for 90%+)
// No artificial 15-game cap—returns every matching well-reviewed game.
async function fetchBestSteamDeals(customMinDiscount = null) {
    const candidates = new Map();
    let activeEventName = null;
    const minPct = customMinDiscount !== null ? customMinDiscount : DEFAULT_MIN_DISCOUNT;

    // Source A: Steam Official Featured Categories (catches seasonal sales, top sellers & specials)
    try {
        const steamCatRes = await fetch('https://store.steampowered.com/api/featuredcategories/?cc=us&l=english', {
            headers: { 'User-Agent': USER_AGENT }
        });
        const catData = await steamCatRes.json();

        const possibleBanner = catData?.['0']?.name || catData?.specials?.name;
        if (possibleBanner && /sale|fest|event|autumn|summer|winter|spring/i.test(possibleBanner)) {
            activeEventName = possibleBanner;
        }

        const spotlightBuckets = [
            ...(catData?.specials?.items || []),
            ...(catData?.top_sellers?.items || [])
        ];

        const spotlightCutoff = customMinDiscount !== null ? customMinDiscount : 35;

        for (const item of spotlightBuckets) {
            const discount = item.discount_percent || 0;
            if (!item.id || !item.discounted || discount < spotlightCutoff || discount >= 100) continue;
            if (!isSafeTitle(item.name)) continue;

            const appId = String(item.id);
            const endsDate = item.discount_expiration
                ? new Date(item.discount_expiration * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
                : null;

            candidates.set(appId, {
                id: `steam_disc_${appId}`,
                appId,
                title: item.name,
                store: 'Steam',
                discount,
                originalPrice: `$${(item.original_price / 100).toFixed(2)}`,
                finalPrice: `$${(item.final_price / 100).toFixed(2)}`,
                isSteamSpotlight: true,
                reviewCount: 25000,
                metacritic: 80,
                startedDate: null,
                endsDate,
                link: `https://store.steampowered.com/app/${appId}`,
                image: item.large_capsule_image || item.header_image || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`
            });
        }
    } catch (e) {
        console.error('[Deals] Steam featuredcategories fetch error:', e);
    }

    // Source B: CheapShark sorted by Review Count & Quality
    // For high thresholds (85%+), lower review floor slightly to 1,000 so legitimate deep-discount hits aren't missed
    try {
        const minReviews = minPct >= 85 ? 1000 : 2500;
        const pageFetches = [0, 1].map(pageNum =>
            fetch(
                `https://www.cheapshark.com/api/1.0/deals?storeID=1&onSale=1&sortBy=Reviews&minimumReviewCount=${minReviews}&steamRating=75&pageSize=60&pageNumber=${pageNum}`,
                { headers: { 'User-Agent': USER_AGENT } }
            ).then(r => r.json()).catch(() => [])
        );

        const pages = await Promise.all(pageFetches);
        const csDeals = pages.flat();

        for (const d of csDeals) {
            const discount = Math.round(parseFloat(d.savings || '0'));
            if (!d.steamAppID || discount < minPct || discount >= 100) continue;
            if (!isSafeTitle(d.title)) continue;

            const appId = String(d.steamAppID);
            const startedDate = d.lastChange
                ? new Date(d.lastChange * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
                : null;

            const existing = candidates.get(appId);
            if (existing) {
                existing.reviewCount = Math.max(existing.reviewCount, parseInt(d.steamRatingCount || '0', 10));
                existing.metacritic = Math.max(existing.metacritic, parseInt(d.metacriticScore || '0', 10));
                if (!existing.startedDate) existing.startedDate = startedDate;
            } else {
                candidates.set(appId, {
                    id: `steam_disc_${appId}`,
                    appId,
                    title: d.title,
                    store: 'Steam',
                    discount,
                    originalPrice: `$${d.normalPrice}`,
                    finalPrice: `$${d.salePrice}`,
                    isSteamSpotlight: false,
                    reviewCount: parseInt(d.steamRatingCount || '0', 10),
                    metacritic: parseInt(d.metacriticScore || '0', 10),
                    startedDate,
                    endsDate: null,
                    link: `https://store.steampowered.com/app/${appId}`,
                    image: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`
                });
            }
        }
    } catch (e) {
        console.error('[Deals] CheapShark reviews-sorted fetch error:', e);
    }

    // Rank by overall deal quality: Discount % + Popularity (Review Count) + Metacritic + Steam Spotlight
    const ranked = Array.from(candidates.values())
        .map(game => {
            const spotlightBonus = game.isSteamSpotlight ? 35 : 0;
            const popularityBonus = Math.min(game.reviewCount / 2000, 45);
            const criticBonus = game.metacritic >= 80 ? (game.metacritic - 75) : 0;
            const score = game.discount + spotlightBonus + popularityBonus + criticBonus;
            return { ...game, _rankScore: score };
        })
        .sort((a, b) => b._rankScore - a._rankScore);

    if (ranked.length === 0) return { deals: [], eventName: activeEventName };

    // Batch-fetch Ukrainian Store prices (UAH / ₴) for all matched games
    const uaPrices = await getSteamUkrainePrices(ranked.map(g => g.appId));
    for (const game of ranked) {
        const ua = uaPrices[game.appId];
        game.uaOriginalPrice = ua?.original || null;
        game.uaFinalPrice = ua?.final || null;
    }

    return { deals: ranked, eventName: activeEventName };
}

// Fetch 100% Free Games (Steam via CheapShark + Epic Games Store)
async function fetchActiveFreebies() {
    let freebies = [];

    try {
        const res = await fetch('https://www.cheapshark.com/api/1.0/deals?storeID=1&onSale=1&upperPrice=0&pageSize=20', {
            headers: { 'User-Agent': USER_AGENT }
        });
        const steamFree = await res.json();
        if (Array.isArray(steamFree)) {
            for (const d of steamFree) {
                if (d.steamAppID && parseFloat(d.normalPrice || '0') > 0 && isSafeTitle(d.title)) {
                    freebies.push({
                        id: `steam_free_${d.steamAppID}`,
                        title: d.title,
                        store: 'Steam',
                        discount: 100,
                        originalPrice: `$${d.normalPrice}`,
                        finalPrice: 'FREE',
                        link: `https://store.steampowered.com/app/${d.steamAppID}`,
                        image: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${d.steamAppID}/header.jpg`
                    });
                }
            }
        }
    } catch (e) {
        console.error('[Deals] Steam freebies fetch error:', e);
    }

    try {
        const epicRes = await fetch('https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=US&allowCountries=US', {
            headers: { 'User-Agent': USER_AGENT }
        });
        const epicData = await epicRes.json();
        const elements = epicData?.data?.Catalog?.searchStore?.elements || [];
        for (const game of elements) {
            const activeOffers = game.promotions?.promotionalOffers?.[0]?.promotionalOffers || [];
            const isFreeNow = activeOffers.some(o => o.discountSetting?.discountPercentage === 0);
            if (isFreeNow) {
                const slug = game.catalogNs?.mappings?.[0]?.pageSlug || game.productSlug || game.urlSlug;
                const storeLink = slug ? `https://store.epicgames.com/en-US/p/${slug}` : 'https://store.epicgames.com/en-US/free-games';
                const imageObj = game.keyImages?.find(img => img.type === 'OfferImageWide') || game.keyImages?.[0];
                freebies.push({
                    id: `epic_free_${game.id}`,
                    title: game.title,
                    store: 'Epic Games Store',
                    discount: 100,
                    originalPrice: game.price?.totalPrice?.fmtPrice?.originalPrice || 'Paid',
                    finalPrice: 'FREE',
                    link: storeLink,
                    image: imageObj?.url || null
                });
            }
        }
    } catch (e) {
        console.error('[Deals] Epic freebies fetch error:', e);
    }

    return freebies;
}

// Formats all ranked deals into clean WhatsApp message chunks (20 games per message so long lists never truncate)
function formatDiscountListMessages(deals, headerTitle) {
    const chunkSize = 20;
    const chunks = [];

    for (let start = 0; start < deals.length; start += chunkSize) {
        const slice = deals.slice(start, start + chunkSize);
        const lines = slice.map((d, i) => {
            const rank = start + i + 1;
            const uaPart = d.uaFinalPrice ? ` | 🇺🇦 *${d.uaFinalPrice}*` : '';
            let datePart = '';
            if (d.endsDate) datePart = ` _(Ends ${d.endsDate})_`;
            else if (d.startedDate) datePart = ` _(Since ${d.startedDate})_`;

            return `*${rank}. ${d.title}* — *-${d.discount}%*${datePart}\n` +
                   `   🇺🇸 ~${d.originalPrice}~ → *${d.finalPrice}*${uaPart}\n` +
                   `   🔗 ${d.link}`;
        });

        const partLabel = deals.length > chunkSize ? ` _(Part ${Math.floor(start / chunkSize) + 1}/${Math.ceil(deals.length / chunkSize)})_` : '';
        const titleLine = start === 0
            ? `${headerTitle} (${deals.length} Games)${partLabel}\n\n`
            : `${headerTitle}${partLabel}\n\n`;

        const footer = start + chunkSize >= deals.length
            ? `\n\n💡 _Tip: Type_ \`!discount <game name>\` _for full overview, reviews & specs._`
            : '';

        chunks.push(`${titleLine}${lines.join('\n\n')}${footer}`);
    }

    return chunks;
}

// Broadcasts a message or image card to all target chats with anti-spam intervals between each chat
async function broadcastToTargets(sock, targets, payload) {
    for (let i = 0; i < targets.length; i++) {
        const targetJid = targets[i];
        try {
            await sock.sendMessage(targetJid, payload);
            console.log(`[Deals Monitor] Sent alert to ${targetJid}`);
        } catch (err) {
            console.error(`[Deals Monitor] Failed sending alert to ${targetJid}:`, err);
        }

        if (i < targets.length - 1) {
            await sleepJitter(4000, 6000);
        }
    }
}

async function checkAllDeals(sock) {
    const targets = getDealAlertTargets();
    if (targets.length === 0) return;

    const dealsMap = getSentDealsMap();

    // 1. Check 100% Freebies
    const freebies = await fetchActiveFreebies();
    for (const deal of freebies) {
        if (shouldAlertDeal(dealsMap, deal.id, deal.discount)) {
            const messageText = `🚨 *FREE ${deal.store.toUpperCase()} ALERT!* 🚨\n\n🎮 *${deal.title}*\n💸 *Price:* ~${deal.originalPrice}~ → *100% FREE!*\n\n🔗 *Store Link:* ${deal.link}`;
            const payload = deal.image
                ? { image: { url: deal.image }, caption: messageText }
                : { text: messageText };

            await broadcastToTargets(sock, targets, payload);
            saveSentDeal(deal.id, deal.discount);
            await sleepJitter(8000, 12000);
        }
    }

    // 2. Check Top Ranked Deals & Seasonal Events (uncapped)
    const { deals, eventName } = await fetchBestSteamDeals();
    const newDiscounts = deals.filter(d => shouldAlertDeal(dealsMap, d.id, d.discount));

    if (newDiscounts.length > 0) {
        const bannerTitle = eventName
            ? `🎉 *STEAM ${eventName.toUpperCase()} — TOP DEALS* 🎉`
            : `🔥 *TOP STEAM DEALS RIGHT NOW* 🔥`;

        const messageChunks = formatDiscountListMessages(newDiscounts, bannerTitle);
        for (const chunkText of messageChunks) {
            await broadcastToTargets(sock, targets, { text: chunkText });
            if (messageChunks.length > 1) await sleepJitter(3000, 5000);
        }

        for (const deal of newDiscounts) {
            saveSentDeal(deal.id, deal.discount);
        }
    }
}

let dealsMonitorInterval = null;

function startDealsMonitor(sock) {
    if (dealsMonitorInterval) clearInterval(dealsMonitorInterval);
    checkAllDeals(sock);
    dealsMonitorInterval = setInterval(() => checkAllDeals(sock), 3 * 60 * 60 * 1000);
    console.log(`[Deals Monitor] Active for targets: ${getDealAlertTargets().join(', ')}`);
}

// On-demand detailed lookup for !discount <gamename>
async function handleDiscountDetail(gameQuery, sock, jid) {
    await sock.sendMessage(jid, { text: `🔍 Checking Steam store & pricing for "${gameQuery}"...` });

    try {
        const searchRes = await fetch(
            `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(gameQuery)}&l=english&cc=us`,
            { headers: { 'User-Agent': USER_AGENT } }
        );
        const searchData = await searchRes.json();
        const firstHit = searchData?.items?.[0];

        if (!firstHit) {
            await sock.sendMessage(jid, { text: `❌ No Steam game found matching "${gameQuery}".` });
            return;
        }

        const appId = firstHit.id;

        const [usRes, uaRes] = await Promise.all([
            fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=us`, { headers: { 'User-Agent': USER_AGENT } }),
            fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&cc=ua&filters=price_overview`, { headers: { 'User-Agent': USER_AGENT } })
        ]);

        const [usData, uaData] = await Promise.all([usRes.json(), uaRes.json()]);
        const appInfo = usData?.[appId]?.data;
        const uaPrice = uaData?.[appId]?.data?.price_overview;

        if (!appInfo) {
            await sock.sendMessage(jid, { text: `❌ Could not load Steam store details for "${firstHit.name}".` });
            return;
        }

        const title = appInfo.name || firstHit.name;
        const po = appInfo.price_overview;
        const desc = appInfo.short_description ? appInfo.short_description.slice(0, 280) + '...' : 'No description available.';
        const genres = appInfo.genres ? appInfo.genres.map(g => g.description).join(', ') : 'N/A';
        const releaseDate = appInfo.release_date?.date || 'Unknown';
        const metacritic = appInfo.metacritic?.score ? `${appInfo.metacritic.score}/100` : 'N/A';

        let priceBlock = '';
        if (appInfo.is_free) {
            priceBlock = '💸 *Price:* Free to Play';
        } else if (po) {
            if (po.discount_percent > 0) {
                priceBlock = `🔥 *Discount:* *-${po.discount_percent}% OFF*\n🇺🇸 *US Store:* ~${po.initial_formatted}~ → *${po.final_formatted}*`;
                if (uaPrice) {
                    priceBlock += `\n🇺🇦 *UA Store:* ~${uaPrice.initial_formatted}~ → *${uaPrice.final_formatted}*`;
                }
            } else {
                priceBlock = `💰 *US Store:* *${po.final_formatted}* _(No active discount)_`;
                if (uaPrice) {
                    priceBlock += `\n🇺🇦 *UA Store:* *${uaPrice.final_formatted}*`;
                }
            }
        } else {
            priceBlock = '💰 *Price:* Not available';
        }

        const caption =
            `🎮 *${title}* (${releaseDate})\n\n` +
            `${priceBlock}\n\n` +
            `⭐ *Metacritic:* ${metacritic}\n` +
            `🏷️ *Genres:* ${genres}\n\n` +
            `📝 *Overview:* ${desc}\n\n` +
            `🔗 *Steam Store:* https://store.steampowered.com/app/${appId}`;

        const headerImg = appInfo.header_image || `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`;
        await sock.sendMessage(jid, { image: { url: headerImg }, caption });
    } catch (e) {
        console.error('Discount Detail Error:', e);
        await sock.sendMessage(jid, { text: '❌ Failed to fetch detailed discount information from Steam.' });
    }
}


export { getDealAlertTargets, fetchBestSteamDeals, fetchActiveFreebies, formatDiscountListMessages, broadcastToTargets, checkAllDeals, startDealsMonitor, handleDiscountDetail };
