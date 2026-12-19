const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { HttpProxyAgent } = require('http-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { translate } = require('@vitalets/google-translate-api');
const app = express();
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const TelegramToken = "8890131325:AAGOcNqTMbB59CzeYldH8HHOrB8RwYsudK8";
const TelegramChatId = "-5308116981";
const PRIMARY_URL = "https://bridgeserver-0xlb.onrender.com/";
const ADMIN_USER_ID = "9271966310";

const activeSessions = {};
const blacklistedUsers = new Map();

let proxyPool = [];

// Automatically fetches the raw text proxy list from ProxyScrape and parses it line-by-line
async function loadPublicProxies() {
    try {
        const res = await fetch('https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&proxy_format=protocolipport&format=text');
        const textData = await res.text();
        
        proxyPool = textData
            .split('\n')
            .map(line => line.trim())
            .filter(line => line.length > 0 && line.includes('://'))
            .map(line => {
                const [protocol] = line.split('://');
                return {
                    url: line,
                    protocol: protocol.toLowerCase()
                };
            });
        
        console.log(`[Proxy Setup] Loaded ${proxyPool.length} active text-formatted proxy routing nodes.`);
    } catch (err) {
        console.error("[Proxy Setup] Failed to fetch proxy text list, running raw:", err.message);
        proxyPool = [];
    }
}
loadPublicProxies();

// Translation wrapper that automatically picks a random proxy and hops IPs if a 429 occurs
async function translateWithProxyFallback(text, targetLang) {
    let options = { to: targetLang };
    
    if (proxyPool.length > 0) {
        const randomProxyObj = proxyPool[Math.floor(Math.random() * proxyPool.length)];
        
        if (randomProxyObj.protocol.startsWith('socks')) {
            options.fetchOptions = { agent: new SocksProxyAgent(randomProxyObj.url) };
        } else {
            options.fetchOptions = { agent: new HttpProxyAgent(randomProxyObj.url) };
        }
    }

    try {
        const response = await translate(text, options);
        return { text: response.text, sourceCode: response.from?.language?.iso || "unknown" };
    } catch (err) {
        console.warn(`[Translation Warning] Proxy failed or 429 hit. Trying native server IP...`);
        try {
            const nativeResponse = await translate(text, { to: targetLang });
            return { text: nativeResponse.text, sourceCode: nativeResponse.from?.language?.iso || "unknown" };
        } catch (nativeErr) {
            return { text: text, sourceCode: "unknown" };
        }
    }
}

function escapeHTML(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function isBlacklisted(userId) {
    if (!blacklistedUsers.has(userId)) return false;
    const expireTime = blacklistedUsers.get(userId);
    if (Date.now() > expireTime) {
        blacklistedUsers.delete(userId);
        return false;
    }
    return true;
}

async function sendTelegramNotification(htmlMessage, targetChatId = TelegramChatId, replyMarkup = null) {
    if (!TelegramToken || !targetChatId) {
        console.error("Telegram Token or Chat ID is missing!");
        return;
    }
    const chatId = String(targetChatId).trim();
    const payload = {
        chat_id: chatId,
        text: htmlMessage,
        parse_mode: 'HTML'
    };
    if (replyMarkup) {
        payload.reply_markup = replyMarkup;
    }

    try {
        const response = await fetch(`https://api.telegram.org/bot${TelegramToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        
        if (!data.ok) {
            console.error("Telegram API rejected HTML message:", data);
            const plainMessage = htmlMessage.replace(/<[^>]*>?/gm, '');
            payload.text = plainMessage;
            delete payload.parse_mode;
            
            const fallbackResponse = await fetch(`https://api.telegram.org/bot${TelegramToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const fallbackData = await fallbackResponse.json();
            
            if (!fallbackData.ok) {
                console.error("Telegram API fallback also failed:", fallbackData);
            }
        } else {
            console.log("Telegram message sent successfully!");
        }
    } catch (err) {
        console.error("Telegram Dispatch Network Error:", err);
    }
}

app.get('/', (req, res) => {
    res.send('Server 2 (Backup WS & Telegram Broadcaster) Online');
});

// Lightweight keep-alive endpoint for cron jobs
app.get('/ping', (req, res) => {
    res.status(200).send('pong');
});

app.get('/active-players', (req, res) => {
    const clients = [];
    const seenIds = new Set();
    
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            const uId = String(client.userId || "N/A");
            const pName = client.playerName || "Unknown";
            const key = uId !== "N/A" ? uId : pName;
            
            if (!seenIds.has(key)) {
                seenIds.add(key);
                clients.push({
                    playerName: pName,
                    userId: uId,
                    room: client.room || "EN",
                    networkSharing: client.networkSharing !== false,
                    jobId: client.jobId || "",
                    placeId: client.placeId || ""
                });
            }
        }
    });
    res.json(clients);
});

app.post('/push-to-roblox', async (req, res) => {
    const senderName = req.body.playerName || req.body.Sender || "Unknown";
    const senderUserId = String(req.body.userId || req.body.UserId || "N/A");
    const targetUser = req.body.TargetUser;
    const isAnnouncement = req.body.Type === "Announcement";

    if (senderUserId !== "N/A" && isBlacklisted(senderUserId)) {
        return res.status(403).send("Blacklisted");
    }

    if (isAnnouncement && senderUserId !== ADMIN_USER_ID && senderUserId !== "N/A") {
        console.warn(`SECURITY ALERT: Unauthorized action attempted by ${senderName} (ID: ${senderUserId})`);
        
        const oneDayMs = 24 * 60 * 60 * 1000;
        blacklistedUsers.set(senderUserId, Date.now() + oneDayMs);

        const breachAlertText = 
            `⚠️ <b>Unauthorized Admin Action Blocked & User Blacklisted (1 Day)</b>\n` +
            `👤 <b>User:</b> ${escapeHTML(senderName)} (ID: <code>${escapeHTML(senderUserId)}</code>)\n` +
            `⏱️ <b>Duration:</b> 1 Day (24 Hours)\n` +
            `💬 <b>Triggered Message:</b> ` + escapeHTML('"Uh, Oh! Something went wrong." ❌Access Denied! You have no permission to change admin id. Please Don\'t do it again.');

        await sendTelegramNotification(breachAlertText, TelegramChatId);

        const denialPayload = JSON.stringify({
            Type: "Announcement",
            Title: "Access Denied",
            Message: `"Uh, Oh! Something went wrong." ❌Access Denied! You have no permission to change admin id. Please Don't do it again.`
        });

        wss.clients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN && (String(client.userId) === String(senderUserId) || client.playerName === senderName)) {
                client.send(denialPayload);
                client.close();
            }
        });

        return res.status(403).send("Access Denied");
    }

    const broadcastPayload = JSON.stringify(req.body);
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            if (req.body.Type === "Announcement") {
                client.send(broadcastPayload);
            } else if (client.playerName !== senderName) {
                if (targetUser) {
                    if (client.playerName === targetUser || String(client.userId) === String(targetUser) || String(client.userId) === ADMIN_USER_ID) {
                        client.send(broadcastPayload);
                    }
                }
            }
        }
    });
    res.sendStatus(200);
});

app.post('/send-to-telegram', async (req, res) => {
    const { playerName, userId, message } = req.body;
    const safeName = escapeHTML(playerName);
    const safeUserId = escapeHTML(String(userId));
    const safeMessage = escapeHTML(message);

    if (userId && isBlacklisted(String(userId))) {
        return res.sendStatus(403);
    }

    let targetChatId = TelegramChatId;
    let isDirectReply = false;

    for (const [cId, uId] of Object.entries(activeSessions)) {
        if (String(uId) === String(safeUserId)) {
            targetChatId = cId;
            isDirectReply = true;
            break;
        }
    }

    let telegramFormattedText = "";
    if (isDirectReply) {
        telegramFormattedText = 
            `📥 <b>Received From Roblox (ID ${safeUserId})</b>: "${safeMessage}"`;
    } else {
        telegramFormattedText = 
            `💡 <b>NEW TELEGRAM BROADCAST / SUGGESTION</b>\n` +
            `👤 <b>User:</b> ${safeName} (ID: <code>${safeUserId}</code>)\n` +
            `📝 <b>Message:</b> ${safeMessage}\n` +
            `💬 <a href="https://t.me/Obsidian_WardenBot?start=reply_${safeUserId}">Click here to Reply to ID ${safeUserId}</a>`;
    }

    await sendTelegramNotification(telegramFormattedText, targetChatId);
    res.sendStatus(200);
});

app.post('/telegram-webhook', async (req, res) => {
    res.sendStatus(200);

    const update = req.body;
    console.log("Incoming Telegram Webhook Update:", JSON.stringify(update));

    if (update && update.message && update.message.text) {
        const message = update.message;
        const chatId = message.chat.id;
        const firstName = message.from.first_name || "Admin";
        const lastName = message.from.last_name || "";
        const senderName = `${firstName} ${lastName}`.trim();
        const senderUserId = message.from.id;
        const telegramText = message.text;

        let commandName = "";
        let commandPayload = telegramText;

        if (telegramText.startsWith("/")) {
            const parts = telegramText.split(" ");
            let cmdPart = parts[0];
            if (cmdPart.includes("@")) {
                cmdPart = cmdPart.split("@")[0];
            }
            commandName = cmdPart.substring(1).toLowerCase();
            commandPayload = parts.slice(1).join(" ");
        }

        let targetUser = activeSessions[chatId] || "";
        let replyText = commandPayload;
        let shouldBroadcast = false;
        let isGlobalAnnouncement = false;
        let isFpnsCommand = false;

        if (commandName === "announce" || commandName === "broadcast") {
            replyText = commandPayload.trim();
            isGlobalAnnouncement = true;
        } else if (commandName === "fpns") {
            isFpnsCommand = true;
        } else if (commandName === "playerlist" || commandName === "playerlists") {
        } else if (commandName === "chooseplayer" || commandName === "choose_player") {
        } else if (commandName === "reply") {
            const payloadParts = commandPayload.trim().split(" ");
            targetUser = payloadParts[0] || "";
            replyText = payloadParts.slice(1).join(" ") || "";
            if (targetUser) {
                activeSessions[chatId] = targetUser;
                shouldBroadcast = true;
            }
        } else if (commandName === "start" && (commandPayload.startsWith("reply=") || commandPayload.startsWith("reply_"))) {
            targetUser = commandPayload.replace("reply=", "").replace("reply_", "").trim();
            if (targetUser) {
                activeSessions[chatId] = targetUser;
            }
            replyText = "Reply session initialized for user ID " + targetUser;
        } else if (commandName === "end" || commandName === "stop" || commandName === "close") {
            const payloadParts = commandPayload.trim().split(" ");
            targetUser = payloadParts[0] || activeSessions[chatId] || "";
            delete activeSessions[chatId];
            replyText = "Reply session ended.";
            shouldBroadcast = true;
        } else if (!commandName && activeSessions[chatId]) {
            targetUser = activeSessions[chatId];
            replyText = telegramText;
            shouldBroadcast = true;
        }

        let responseMessage = "";
        let customInlineKeyboard = null;

        if (commandName === "start") {
            if (targetUser) {
                responseMessage = `✅ Reply session active for user ID: <b><code>${escapeHTML(targetUser)}</code></b>.\nType your message to send it.`;
            } else {
                responseMessage = `🤖 <b>Obsidian Warden Bot Online</b>\nServer operational status is normal.`;
            }
        } else if (commandName === "instructions") {
            responseMessage = `📖 <b>Bot Instructions & Commands:</b>\n\n` +
                `• <code>/start</code> - Initialize bot status or start an active user reply session via deep link\n` +
                `• <code>/instructions</code> - Show instructions on bot commands\n` +
                `• <code>/playerlists</code> - View a clean list of all active connected script users\n` +
                `• <code>/chooseplayer [Number/Name/ID]</code> - Inspect a specific user's detailed profile and network status\n` +
                `• <code>/reply</code> - Sends a response message to a specific user ID in-game\n` +
                `• <code>/end</code> - Ends and closes the active reply session for a specific user ID\n` +
                `• <code>/announce</code> - Broadcasts a global server announcement to all connected clients\n` +
                `• <code>/fpns [Username/UserId]</code> - Force-enable Network Sharing on a target user if criteria match`;
        } else if (commandName === "playerlist" || commandName === "playerlists") {
            let activeClients = [];
            const seenIds = new Set();
            
            wss.clients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) {
                    const uId = String(client.userId || "N/A");
                    const pName = client.playerName || "Unknown";
                    const key = uId !== "N/A" ? uId : pName;
                    
                    if (!seenIds.has(key)) {
                        seenIds.add(key);
                        activeClients.push({
                            playerName: pName,
                            userId: uId,
                            room: client.room || "EN",
                            networkSharing: client.networkSharing !== false,
                            jobId: client.jobId || "",
                            placeId: client.placeId || ""
                        });
                    }
                }
            });

            try {
                const primaryRes = await fetch(`${PRIMARY_URL}/active-players`);
                if (primaryRes.ok) {
                    const remoteClients = await primaryRes.json();
                    if (Array.isArray(remoteClients)) {
                        remoteClients.forEach(rc => {
                            const rId = String(rc.userId || "N/A");
                            const rName = rc.playerName || "Unknown";
                            const rKey = rId !== "N/A" ? rId : rName;
                            
                            if (!seenIds.has(rKey)) {
                                seenIds.add(rKey);
                                activeClients.push(rc);
                            }
                        });
                    }
                }
            } catch (err) {
                console.error("Failed to fetch active players from PRIMARY_URL:", err.message);
            }

            if (activeClients.length === 0) {
                responseMessage = `📋 <b>Connected Script Users List</b>\n\n❌ No active players currently connected.`;
            } else {
                let listText = `📋 <b>Connected Script Users List</b>\n\n`;
                activeClients.forEach((client, index) => {
                    const sName = escapeHTML(client.playerName || "Unknown");
                    const sId = escapeHTML(String(client.userId || "N/A"));
                    const nsStatus = client.networkSharing !== false ? "ON" : "OFF";
                    listText += `${index + 1}. 👤 ${sName} (ID: <code>${sId}</code>) — 📡 Network Sharing: <b>${nsStatus}</b>\n`;
                });
                responseMessage = listText;
            }
        } else if (commandName === "chooseplayer" || commandName === "choose_player") {
            const targetQuery = commandPayload.trim();
            if (!targetQuery) {
                responseMessage = `⚠️ Usage error. Format: <code>/chooseplayer [Number or Username/UserId]</code>`;
            } else {
                let activeClients = [];
                const seenIds = new Set();
                wss.clients.forEach((client) => {
                    if (client.readyState === WebSocket.OPEN) {
                        const uId = String(client.userId || "N/A");
                        const pName = client.playerName || "Unknown";
                        const key = uId !== "N/A" ? uId : pName;
                        
                        if (!seenIds.has(key)) {
                            seenIds.add(key);
                            activeClients.push({
                                playerName: pName,
                                userId: uId,
                                room: client.room || "EN",
                                networkSharing: client.networkSharing !== false,
                                jobId: client.jobId || "",
                                placeId: client.placeId || "",
                                localClient: client
                            });
                        }
                    }
                });

                try {
                    const primaryRes = await fetch(`${PRIMARY_URL}/active-players`);
                    if (primaryRes.ok) {
                        const remoteClients = await primaryRes.json();
                        if (Array.isArray(remoteClients)) {
                            remoteClients.forEach(rc => {
                                const rId = String(rc.userId || "N/A");
                                const rName = rc.playerName || "Unknown";
                                const rKey = rId !== "N/A" ? rId : rName;
                                
                                if (!seenIds.has(rKey)) {
                                    seenIds.add(rKey);
                                    activeClients.push({ ...rc, localClient: null });
                                }
                            });
                        }
                    }
                } catch (err) {
                    console.error("Failed to fetch active players from PRIMARY_URL for chooseplayer:", err.message);
                }

                let foundClient = null;
                const numIndex = parseInt(targetQuery, 10);
                if (!isNaN(numIndex) && numIndex >= 1 && numIndex <= activeClients.length) {
                    foundClient = activeClients[numIndex - 1];
                } else {
                    for (const client of activeClients) {
                        if (client.playerName.toLowerCase() === targetQuery.toLowerCase() || String(client.userId) === targetQuery) {
                            foundClient = client;
                            break;
                        }
                    }
                }

                if (!foundClient) {
                    responseMessage = "❌ <b>Inspection Error:</b> Player " + escapeHTML(targetQuery) + " was not found in active connections.";
                } else {
                    const fName = escapeHTML(foundClient.playerName || "Unknown");
                    const fId = escapeHTML(String(foundClient.userId || "N/A"));
                    const fRoom = escapeHTML(String(foundClient.room || "EN"));
                    const fNs = foundClient.networkSharing !== false ? "ON" : "OFF";
                    const fJobId = foundClient.jobId || "";
                    const fPlaceId = foundClient.placeId || "";
                    
                    responseMessage = "🔍 <b>Player Profile Inspection</b>\n" +
                        "👤 <b>Name:</b> " + fName + "\n" +
                        "🆔 <b>ID:</b> <code>" + fId + "</code>\n" +
                        "🏠 <b>Lobby/Room:</b> " + fRoom + "\n" +
                        "📡 <b>Network Sharing:</b> <b>" + fNs + "</b>";

                    const buttons = [];
                    if (fJobId && fPlaceId) {
                        buttons.push({ 
                            text: "🔗 Join Server", 
                            url: `https://www.roblox.com/games/start?placeId=${fPlaceId}&jobId=${fJobId}` 
                        });
                    }
                    
                    buttons.push({ 
                        text: "💬 Reply", 
                        url: `https://t.me/Obsidian_WardenBot?start=reply_${fId}` 
                    });

                    customInlineKeyboard = { 
                        inline_keyboard: [buttons] 
                    };
                }
            }
        } else if (commandName === "announce" || commandName === "broadcast") {
            if (!replyText) {
                responseMessage = `⚠️ Usage error. Format: <code>/announce [Message]</code>`;
            }
        } else if (commandName === "fpns") {
            const targetQuery = commandPayload.trim();
            if (!targetQuery) {
                responseMessage = `⚠️ Usage error. Format: <code>/fpns [Username or UserId]</code>`;
            } else {
                let foundTargetClient = null;
                let sameLobbyHasActiveShare = false;

                wss.clients.forEach((client) => {
                    if (client.readyState === WebSocket.OPEN) {
                        if (client.playerName.toLowerCase() === targetQuery.toLowerCase() || String(client.userId) === targetQuery) {
                            foundTargetClient = client;
                        }
                    }
                });

                if (!foundTargetClient) {
                    responseMessage = `❌ <b>FPNS Error:</b> Target player "${escapeHTML(targetQuery)}" was not found in any active server instance.`;
                } else if (foundTargetClient.networkSharing !== false) {
                    responseMessage = `❌ <b>FPNS Error:</b> Target player <b>${escapeHTML(foundTargetClient.playerName)}</b> already has Network Sharing enabled (or status not OFF).`;
                } else {
                    const targetRoom = foundTargetClient.room;
                    wss.clients.forEach((client) => {
                        if (client.readyState === WebSocket.OPEN && client.room === targetRoom && client !== foundTargetClient) {
                            if (client.networkSharing === true) {
                                sameLobbyHasActiveShare = true;
                            }
                        }
                    });

                    if (!sameLobbyHasActiveShare) {
                        responseMessage = `❌ <b>FPNS Error:</b> Lobby validation failed. No other players with Network Sharing ON were found in the same server instance (${targetRoom}).`;
                    } else {
                        const fpnsPayload = JSON.stringify({
                            Type: "FPNS",
                            Title: "You Have turned off Network Sharing Off too Long!",
                            Message: "Heheh! You have been Choisen To let others see you!",
                            Image: "12122426526"
                        });

                        foundTargetClient.send(fpnsPayload);
                        foundTargetClient.networkSharing = true;

                        responseMessage = 
                            `🔮 <b>Force Network Sharing Triggered</b>\n` +
                            `👤 <b>Sender:</b> ${escapeHTML(senderName)} (ID: <code>${escapeHTML(String(senderUserId))}</code>)\n` +
                            `⚡ <b>Status:</b> Successfully forced Network Sharing ON for target user!`;
                    }
                }
            }
        } else if (commandName === "reply") {
            if (targetUser && replyText) {
                responseMessage = `📤 Reply dispatched to user ID <b><code>${escapeHTML(targetUser)}</code></b>: "${escapeHTML(replyText)}"`;
            } else {
                responseMessage = `⚠️ Usage error. Format: <code>/reply [UserId] [Message]</code>`;
            }
        } else if (commandName === "end" || commandName === "stop" || commandName === "close") {
            responseMessage = `🛑 Reply session closed.`;
        } else if (shouldBroadcast && targetUser) {
            responseMessage = `📤 Sent to Roblox (ID ${targetUser}): "${escapeHTML(replyText)}"`;
        }

        if (responseMessage) {
            await sendTelegramNotification(responseMessage, chatId, customInlineKeyboard);
        }

        if (isGlobalAnnouncement && replyText) {
            const announcementPayload = {
                Type: "Announcement",
                Title: "Server Announcement",
                Message: replyText
            };

            console.log("Broadcasting global announcement from Telegram to all clients:", announcementPayload);
            
            let telegramAnnouncementSuccessText = 
                `📢 <b>SYSTEM-WIDE ANNOUNCEMENT</b>\n` +
                `👤 <b>Sender:</b> ${escapeHTML(senderName)} (ID: <code>${escapeHTML(String(senderUserId))}</code>)\n` +
                `📝 <b>Message:</b> "${escapeHTML(replyText)}"\n` +
                `✅ <b>Status:</b> Pushed to all connected clients.`;
            
            await sendTelegramNotification(telegramAnnouncementSuccessText, chatId);

            try {
                await fetch(`${PRIMARY_URL}/push-to-roblox`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(announcementPayload)
                });
            } catch (err) {
                console.error("Failed to push announcement to PRIMARY_URL:", err.message);
            }
        } else if (shouldBroadcast && targetUser) {
            const broadcastPayload = {
                Type: "TelegramCommand",
                Command: commandName || "text_reply",
                Sender: senderName,
                UserId: senderUserId,
                Message: telegramText,
                Payload: commandPayload,
                TargetUser: targetUser,
                ReplyText: replyText
            };

            console.log("Broadcasting targeted command to Roblox client:", broadcastPayload);

            wss.clients.forEach((client) => {
                if (client.readyState === WebSocket.OPEN) {
                    if (client.playerName === targetUser || String(client.userId) === String(targetUser) || String(client.userId) === ADMIN_USER_ID) {
                        client.send(JSON.stringify(broadcastPayload));
                    }
                }
            });

            try {
                await fetch(`${PRIMARY_URL}/push-to-roblox`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(broadcastPayload)
                });
            } catch (err) {
                console.error("Failed to push command to PRIMARY_URL:", err.message);
            }
        }
    }
});

const translationCache = {};

const requestHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cache-Control': 'no-cache'
};

const interval = setInterval(() => {
    wss.clients.forEach((client) => {
        if (client.isAlive === false) return client.terminate();
        client.isAlive = false;
        client.ping();
    });
}, 30000);

wss.on('close', () => {
    clearInterval(interval);
});

app.get('/json.txt', async (req, res) => {
    const textToTranslate = req.query.text;
    if (!textToTranslate) {
        return res.status(400).json({ error: "Missing text query parameter" });
    }
    
    const targetLang = req.query.target || "en";
    const cacheKey = `${targetLang}_${textToTranslate}`;

    if (translationCache[cacheKey]) {
        console.log(`[HTTP Cache Hit]: ${textToTranslate} -> ${targetLang}`);
        res.setHeader('Content-Type', 'application/json');
        return res.send(JSON.stringify(translationCache[cacheKey].rawBody));
    }
    
    const translateUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(textToTranslate)}`;
    
    try {
        const response = await fetch(translateUrl, { headers: requestHeaders });
        
        if (response.status === 429) {
            console.error("CRITICAL: Google rate limit hit on HTTP endpoint!");
            return res.status(429).json({ error: "Proxy server rate-limited by translation provider." });
        }

        const translationData = await response.json();
        
        let translated = "";
        let sourceCode = "unknown";
        if (translationData && translationData[0] && Array.isArray(translationData[0])) {
            for (const part of translationData[0]) {
                if (part && part[0]) {
                    translated += part[0];
                }
            }
            sourceCode = translationData[2] || "unknown";
        }
        
        // Fallback for low words or single letters where Google returns empty translation arrays
        if (!translated.trim() && textToTranslate) {
            translated = textToTranslate;
        }

        translationCache[cacheKey] = {
            translated: translated.trim(),
            sourceCode: sourceCode,
            rawBody: translationData
        };

        res.setHeader('Content-Type', 'application/json');
        res.send(JSON.stringify(translationData));
    } catch (e) {
        console.error("json.txt endpoint error:", e);
        res.status(500).json({ error: "Failed to fetch raw translation format" });
    }
});

wss.on('connection', (ws) => {
    ws.room = 'EN' || 'SYSTEM_ONLY';
    ws.playerName = 'Unknown';
    ws.userId = 'N/A';
    ws.role = 'CHAT' || 'SYSTEM';
    ws.messageCount = 0;
    ws.networkSharing = true;
    ws.jobId = '';
    ws.placeId = '';
    ws.outputLang = 'EN';
    ws.translationEnabled = true;
    ws.translateSelf = false;
    ws.isAlive = true;
    ws.voiceChatEnabled = false;
    ws.isSpeaking = false;
    ws.vcRoom = '';

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('message', async (data) => {
        const msgStr = typeof data === 'string' ? data : data.toString();

        if (msgStr.startsWith("JOIN:")) {
            const parts = msgStr.split(":");
            ws.room = parts[1] || 'EN';
            ws.playerName = parts[2] || 'Unknown';
            ws.role = parts[3] || "CHAT"; 
            ws.userId = parts[4] || 'N/A';
            ws.jobId = parts[5] || '';
            ws.placeId = parts[6] || '';

            if (ws.userId !== 'N/A' && isBlacklisted(ws.userId)) {
                ws.close();
                return;
            }

            console.log(`${ws.playerName} (ID: ${ws.userId}) joined room on Server 2: [${ws.room}] as ${ws.role}`);
            return;
        }

        let parsed = null;
        try {
            parsed = JSON.parse(msgStr);
        } catch (e) {
        }

        if (parsed) {
            if (parsed.Type === "NetworkSharingUpdate") {
                ws.networkSharing = !!parsed.Enabled;
                return;
            }
            if (parsed.Type === "ConfigUpdate" || parsed.Config || parsed.TRANSLATION_ENABLED !== undefined || parsed.translationEnabled !== undefined) {
                const cfg = parsed.Config || parsed;
                if (cfg.TARGET_LANG || cfg.target) {
                    ws.outputLang = cfg.TARGET_LANG || cfg.target;
                }
                if (cfg.TRANSLATION_ENABLED !== undefined) {
                    ws.translationEnabled = !!cfg.TRANSLATION_ENABLED;
                } else if (cfg.translationEnabled !== undefined) {
                    ws.translationEnabled = !!cfg.translationEnabled;
                }
                if (cfg.TRANSLATE_SELF !== undefined) {
                    ws.translateSelf = !!cfg.TRANSLATE_SELF;
                } else if (cfg.translateSelf !== undefined) {
                    ws.translateSelf = !!cfg.translateSelf;
                }
                console.log(`[Config Sync] Player ${ws.playerName} updated Breezip Config: Lang=${ws.outputLang}, Enabled=${ws.translationEnabled}, Self=${ws.translateSelf}`);
                return;
            }
            if (parsed.jobId || parsed.placeId) {
                if (parsed.jobId) ws.jobId = parsed.jobId;
                if (parsed.placeId) ws.placeId = parsed.placeId;
                return;
            }
            if (parsed.Type === "VoiceChatUpdate" || parsed.type === "voice_chat_update") {
                const userId = parsed.UserId || parsed.userId || ws.userId || 0;
                const playerName = parsed.PlayerName || parsed.playerName || ws.playerName || "Unknown";
                
                ws.userId = userId;
                ws.playerName = playerName;
                ws.voiceChatEnabled = !!parsed.Enabled;
                ws.isSpeaking = !!parsed.Speaking;
                
                if (parsed.vcRoom || parsed.VcRoom) {
                    ws.vcRoom = parsed.vcRoom || parsed.VcRoom;
                    ws.room = ws.vcRoom; 
                }
                
                console.log(`[VC Update] Player ${ws.playerName} (ID: ${ws.userId}) -> VC Enabled: ${ws.voiceChatEnabled}, Speaking: ${ws.isSpeaking}, Room: ${ws.vcRoom}`);
                
                const vcBroadcastPacket = JSON.stringify({
                    Type: "VoiceChatStateBroadcast",
                    PlayerName: ws.playerName,
                    UserId: ws.userId,
                    Enabled: ws.voiceChatEnabled,
                    Speaking: ws.isSpeaking,
                    VcRoom: ws.vcRoom
                });
                
                wss.clients.forEach((client) => {
                    if (client.readyState === WebSocket.OPEN && client.room === ws.room && client !== ws) {
                        client.send(vcBroadcastPacket);
                    }
                });
                return;
            }
            if (parsed.type === "translate_request" || parsed.Type === "translate_request") {
                try {
                    const userId = parsed.userId || ws.userId || 0;
                    const playerName = parsed.playerName || ws.playerName || "Unknown";
                    
                    ws.userId = Number(userId);
                    ws.playerName = playerName;
                    if (parsed.target) {
                        ws.outputLang = parsed.target;
                    }

                    const targetLang = ws.outputLang || "en";
                    const textToTranslate = parsed.modifiedText || parsed.content || parsed.text || "";
                    
                    if (ws.translationEnabled === false) {
                        ws.send(JSON.stringify({
                            type: "translate_response",
                            id: parsed.id,
                            translated: textToTranslate,
                            sourceCode: "unknown",
                            modifiedText: parsed.modifiedText || textToTranslate,
                            content: parsed.content || textToTranslate,
                            colorHex: parsed.colorHex || "00FF00"
                        }));
                        return;
                    }

                    const cacheKey = `${targetLang}_${textToTranslate}`;
                    if (translationCache[cacheKey]) {
                        ws.send(JSON.stringify({
                            type: "translate_response",
                            id: parsed.id,
                            translated: translationCache[cacheKey].translated,
                            sourceCode: translationCache[cacheKey].sourceCode,
                            modifiedText: parsed.modifiedText || textToTranslate,
                            content: parsed.content || textToTranslate,
                            colorHex: parsed.colorHex || "00FF00"
                        }));
                        return;
                    }
                    
                    const translateUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(textToTranslate)}`;
                    const response = await fetch(translateUrl, { headers: requestHeaders });
                    
                    if (response.status === 429) {
                        ws.send(JSON.stringify({ 
                            type: "translate_response", 
                            id: parsed.id, 
                            translated: textToTranslate, 
                            sourceCode: "unknown",
                            modifiedText: parsed.modifiedText || textToTranslate,
                            content: parsed.content || textToTranslate,
                            colorHex: parsed.colorHex || "00FF00"
                        }));
                        return;
                    }

                    const translationData = await response.json();
                    let translated = "";
                    let sourceCode = "unknown";
                    
                    if (translationData && translationData[0] && Array.isArray(translationData[0])) {
                        for (const part of translationData[0]) {
                            if (part && part[0]) {
                                translated += part[0];
                            }
                        }
                        sourceCode = translationData[2] || "unknown";
                    }
                    
                    // Fallback for short/low words
                    const finalTranslated = translated.trim() || textToTranslate;
                    
                    translationCache[cacheKey] = {
                        translated: finalTranslated,
                        sourceCode: sourceCode,
                        rawBody: translationData
                    };
                    
                    ws.send(JSON.stringify({
                        type: "translate_response",
                        id: parsed.id,
                        translated: finalTranslated,
                        sourceCode: sourceCode,
                        modifiedText: parsed.modifiedText || textToTranslate,
                        content: parsed.content || textToTranslate,
                        colorHex: parsed.colorHex || "00FF00"
                    }));
                } catch (err) {
                    console.error("Server translation packet error:", err);
                }
                return;
            }
        }

        if (msgStr.includes("AntiKickDetected")) {
            try {
                const packet = parsed || JSON.parse(msgStr);
                const antiKickAlert = 
                    `🚨 <b>ANTI-KICK BYPASS DETECTED!</b>\n` +
                    `👤 <b>User:</b> ${escapeHTML(packet.PlayerName || ws.playerName)} (ID: <code>${escapeHTML(String(packet.UserId || ws.userId))}</code>)\n` +
                    `⚠️ <b>Reason:</b> The user is using "anti-kick" and resisted normal termination. Forcing aggressive client crash/ban enforcement!`;
                await sendTelegramNotification(antiKickAlert, TelegramChatId);
            } catch (e) {
                console.error("Error parsing AntiKickDetected packet:", e);
            }
            return;
        }

        if (ws.userId !== 'N/A' && isBlacklisted(ws.userId)) {
            ws.close();
            return;
        }

        if (msgStr.includes("TelegramBroadcast") || msgStr.includes("ObsidianSuggest") || msgStr.includes("suggestion") || msgStr.includes("ObsidianReply")) {
            try {
                let packet = parsed;
                if (!packet) {
                    try {
                        packet = JSON.parse(msgStr);
                    } catch (parseErr) {
                        packet = { 
                            Message: msgStr, 
                            PlayerName: ws.playerName, 
                            UserId: ws.userId 
                        };
                    }
                }

                if (packet.Type === "ObsidianReply" || msgStr.includes("ObsidianReply")) {
                    ws.messageCount++;
                    if (ws.messageCount > 5) {
                        console.log(`Player ${ws.playerName} exceeded the 5-message limit.`);
                        ws.send(JSON.stringify({ Type: "Error", Message: "Message limit reached. You can only send a maximum of 5 messages." }));
                        
                        let targetChatId = null;
                        for (const [cId, uId] of Object.entries(activeSessions)) {
                            if (String(uId) === String(ws.userId)) {
                                targetChatId = cId;
                                delete activeSessions[cId];
                                break;
                            }
                        }

                        const limitReachedText = 
                            `🟡 <b>Session Auto-Closed</b>\n` +
                            `👤 <b>Player:</b> ${escapeHTML(ws.playerName)} (ID: <code>${escapeHTML(String(ws.userId))}</code>)\n` +
                            `⚠️ <b>Reason:</b> Player has reached the maximum limit of 5 replies.`;

                        await sendTelegramNotification(limitReachedText, targetChatId || TelegramChatId);
                        return;
                    }
                }

                const messageText = packet.Message || packet.Suggestion || packet.Text || msgStr;
                const rawName = packet.PlayerName || ws.playerName || 'Unknown';
                const safeUserId = String(packet.UserId || ws.userId || 'N/A');

                if (isBlacklisted(safeUserId)) {
                    ws.close();
                    return;
                }

                console.log(`Forwarding message from ${rawName} to Telegram via Server 2...`);

                const forwardRes = await fetch(`${PRIMARY_URL}/send-to-telegram`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        playerName: rawName,
                        userId: safeUserId,
                        message: messageText
                    })
                });

                if (!forwardRes.ok) {
                    console.error(`PRIMARY_URL send-to-telegram returned status: ${forwardRes.status}`);
                }
            } catch (e) {
                console.error("CRITICAL ERROR in Server 2 WebSocket forwarder:", e);
            }
            return;
        }

         if (msgStr.includes("update_lang")) {
            try {
                const packet = parsed || JSON.parse(msgStr);
                if (packet.playerName) ws.playerName = packet.playerName;
                if (packet.userId) ws.userId = Number(packet.userId);
                if (packet.target) {
                    ws.outputLang = packet.target;
                    console.log(`[Lang Sync] Player ${ws.playerName || "Unknown"} updated output lang to: [${ws.outputLang}]`);
                }
            } catch (e) {
                console.error("update_lang error:", e);
            }
            return;
        }

        if (msgStr.includes("sign_broadcast") || msgStr.includes("SendMessage_Broadcast")) {
            try {
                const packet = parsed || JSON.parse(msgStr);
                if (packet.playerName) ws.playerName = packet.playerName;
                if (packet.userId) ws.userId = Number(packet.userId);
                if (packet.target) ws.outputLang = packet.target;
                
                const rawText = packet.rawText || packet.content || "";
                const targetLang = ws.outputLang || "en";
                
                let finalTranslated = packet.translatedText || rawText;
                let sourceCode = "unknown";
                
                if (ws.translationEnabled !== false && rawText !== "" && !packet.translatedText) {
                    const cacheKey = `${targetLang}_${rawText}`;
                    if (translationCache[cacheKey]) {
                        finalTranslated = translationCache[cacheKey].translated;
                        sourceCode = translationCache[cacheKey].sourceCode;
                    } else {
                        const translateUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(rawText)}`;
                        const response = await fetch(translateUrl, { headers: requestHeaders });
                        if (response.status !== 429) {
                            const translationData = await response.json();
                            let translated = "";
                            if (translationData && translationData[0] && Array.isArray(translationData[0])) {
                                for (const part of translationData[0]) {
                                    if (part && part[0]) {
                                        translated += part[0];
                                    }
                                }
                                sourceCode = translationData[2] || "unknown";
                            }
                            
                            // Fallback for short words
                            finalTranslated = translated.trim() || rawText;
                            
                            translationCache[cacheKey] = {
                                translated: finalTranslated,
                                sourceCode: sourceCode,
                                rawBody: translationData
                            };
                        }
                    }
                }

                const broadcastPacket = JSON.stringify({
                    type: packet.type || "sign_broadcast",
                    playerName: ws.playerName,
                    displayName: packet.displayName || ws.playerName,
                    rawText: rawText,
                    translatedText: finalTranslated,
                    sourceCode: sourceCode,
                    target: ws.outputLang
                });

                console.log(`[Server-Sided Broadcast] ${ws.playerName}: "${rawText}" -> "${finalTranslated}" (Enabled: ${ws.translationEnabled}, Self: ${ws.translateSelf})`);

                wss.clients.forEach((client) => {
                    if (client.readyState === WebSocket.OPEN && client.room === ws.room) {
                        if (client !== ws || ws.translateSelf) {
                            client.send(broadcastPacket);
                        }
                    }
                });
            } catch (e) {
                console.error("SendMessage_Broadcast / sign_broadcast error:", e);
            }
            return;
        }

        wss.clients.forEach((client) => {
            if (client.readyState === WebSocket.OPEN && client.room === ws.room) {
                client.send(msgStr);
            }
        });
    });
});

// =============================================================================
// TF2C FastDL - Cloud Bridge  v3.0   (single file, no npm dependencies)
//
// WHAT THIS FILE DOES (honest summary)
//   * Serves the control panel at  /app  (themed like Windows 1.0 ... Windows 11).
//   * Keeps a map queue, the chosen server / download method and the chosen theme
//     IN MEMORY (plus a best-effort data.json next to this file).
//   * The desktop app (TF2C_MAP_download.bat) asks  GET /poll  every few seconds
//     and gets everything that is waiting for it in one reply, then reports back
//     with  POST /report  so the panel can show "installed / not found / error".
//   * Optional login: set the environment variable ACCESS_TOKEN (Render ->
//     Environment).  When it is set, the panel asks for it as a password and the
//     desktop app must send the same value (Settings -> Access token).
//     When it is NOT set the panel is open, exactly like before.
//   * Nothing is sent anywhere else.  No database, no third-party packages.
//
// Render: Build command  (empty)   Start command  node server.js
// =============================================================================
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = 'v3.0';
const PORT = process.env.PORT || 8080;
const TOKEN = (process.env.ACCESS_TOKEN || '').trim();
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

const SERVERS = ['EventFall Server', 'Knockout Server', 'Ponosnaya Bratva', 'Isle NightFall Server', 'Shenanigans Inc Server'];
const METHODS = ['Through The App', 'Through The Browser'];
const THEMES = {"order":["Win1","Win31","Win95","Win98","Win2000","Blue","Olive","Silver","Vista","Win7","Win8","Win81","Win10","Win10Dark","Win11","Win11Dark"],"themes":{"Win1":{"Key":"Win1","Name":"Windows 1.0 / 2.x","Year":"1985","Look":"Monochrome","Note":"Close approximation","Style":"mono","Desktop":"#FFFFFF","Face":"#FFFFFF","Page":"#FFFFFF","Ctl":"#FFFFFF","Text":"#000000","Border":"#000000","PageBorder":"#000000","Sel":"#000000","SelText":"#FFFFFF","Head":"#000000","Accent":"#000000","Hi":"#FFFFFF","Lt":"#FFFFFF","Sh":"#000000","Dk":"#000000","Frame":"#FFFFFF","FrameDark":"#000000","Title":["#FFFFFF","#FFFFFF"],"TitlePos":[0,1],"TitleAngle":0,"TitleText":"#000000","TitleShadow":"","Cap":24,"Bord":3,"TitleAlign":"Center","SysBox":true,"SysW":20,"BtnWMin":20,"BtnWMax":20,"BtnWClose":20,"BtnH":20,"BtnGapC":2,"BtnGapM":0,"BtnTop":3,"BtnRight":3,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Arial","UISize":9,"TitleName":"Arial","TitleSize":9,"TitleBold":false,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#000000","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#000000","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#E1E1E1","#E1E1E1"],"BtnPos":[0,1],"BtnHotCols":["#E5F1FB","#E5F1FB"],"BtnHotPos":[0,1],"BtnDownCols":["#CCE4F7","#CCE4F7"],"BtnDownPos":[0,1],"BtnBdr":"#ADADAD","BtnBdrHot":"#0078D7","BtnBdrDown":"#005499","Hover":"#F8B330","Glow":"#0078D7","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#FFFFFF","TabFillSel":"#FFFFFF","TabFillHot":"#FFFFFF","TabBorder":"#000000","TabHi":"","TabHot":"#0078D7","HdrTop":"#FFFFFF","HdrBot":"#FFFFFF","HdrLine":"#000000","ChkBorder":"#333333","ChkFill":"#FFFFFF","ChkMark":"#000000","TaskH":24,"StartW":64,"StartKind":"mono","StartText":"Menu","Task":["#FFFFFF","#FFFFFF"],"TaskPos":[0,1],"TaskLine":"#000000","TaskText":"#000000","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Arial","StartSize":9,"StartBold":false,"StartItalic":false},"Win31":{"Key":"Win31","Name":"Windows 3.1","Year":"1992","Look":"Classic 3D","Note":"Close approximation","Style":"win31","Desktop":"#808080","Face":"#C0C0C0","Page":"#C0C0C0","Ctl":"#FFFFFF","Text":"#000000","Border":"#000000","PageBorder":"#000000","Sel":"#000080","SelText":"#FFFFFF","Head":"#000080","Accent":"#000080","Hi":"#FFFFFF","Lt":"#C0C0C0","Sh":"#808080","Dk":"#000000","Frame":"#C0C0C0","FrameDark":"#000000","Title":["#000080","#000080"],"TitlePos":[0,1],"TitleAngle":0,"TitleText":"#FFFFFF","TitleShadow":"","Cap":24,"Bord":4,"TitleAlign":"Center","SysBox":true,"SysW":19,"BtnWMin":19,"BtnWMax":19,"BtnWClose":19,"BtnH":19,"BtnGapC":2,"BtnGapM":0,"BtnTop":4,"BtnRight":4,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Microsoft Sans Serif","UISize":8.25,"TitleName":"Microsoft Sans Serif","TitleSize":8.25,"TitleBold":true,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#000000","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#000000","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#E1E1E1","#E1E1E1"],"BtnPos":[0,1],"BtnHotCols":["#E5F1FB","#E5F1FB"],"BtnHotPos":[0,1],"BtnDownCols":["#CCE4F7","#CCE4F7"],"BtnDownPos":[0,1],"BtnBdr":"#ADADAD","BtnBdrHot":"#0078D7","BtnBdrDown":"#005499","Hover":"#F8B330","Glow":"#0078D7","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#C0C0C0","TabFillSel":"#C0C0C0","TabFillHot":"#C0C0C0","TabBorder":"#000000","TabHi":"","TabHot":"#0078D7","HdrTop":"#C0C0C0","HdrBot":"#C0C0C0","HdrLine":"#000000","ChkBorder":"#333333","ChkFill":"#FFFFFF","ChkMark":"#000000","TaskH":26,"StartW":64,"StartKind":"classic","StartText":"Menu","Task":["#C0C0C0","#C0C0C0"],"TaskPos":[0,1],"TaskLine":"#000000","TaskText":"#000000","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Microsoft Sans Serif","StartSize":8.25,"StartBold":true,"StartItalic":false},"Win95":{"Key":"Win95","Name":"Windows 95 / NT 4.0","Year":"1995","Look":"Classic 3D","Note":"Exact system colours","Style":"classic","Desktop":"#008080","Face":"#C0C0C0","Page":"#C0C0C0","Ctl":"#FFFFFF","Text":"#000000","Border":"#808080","PageBorder":"#808080","Sel":"#000080","SelText":"#FFFFFF","Head":"#000080","Accent":"#000080","Hi":"#FFFFFF","Lt":"#DFDFDF","Sh":"#808080","Dk":"#000000","Frame":"#C0C0C0","FrameDark":"#000000","Title":["#000080","#000080"],"TitlePos":[0,1],"TitleAngle":0,"TitleText":"#FFFFFF","TitleShadow":"","Cap":22,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":16,"BtnWMax":16,"BtnWClose":16,"BtnH":14,"BtnGapC":2,"BtnGapM":0,"BtnTop":6,"BtnRight":6,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Microsoft Sans Serif","UISize":8.25,"TitleName":"Microsoft Sans Serif","TitleSize":8.25,"TitleBold":true,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#000000","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#000000","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#E1E1E1","#E1E1E1"],"BtnPos":[0,1],"BtnHotCols":["#E5F1FB","#E5F1FB"],"BtnHotPos":[0,1],"BtnDownCols":["#CCE4F7","#CCE4F7"],"BtnDownPos":[0,1],"BtnBdr":"#ADADAD","BtnBdrHot":"#0078D7","BtnBdrDown":"#005499","Hover":"#F8B330","Glow":"#0078D7","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#C0C0C0","TabFillSel":"#C0C0C0","TabFillHot":"#C0C0C0","TabBorder":"#808080","TabHi":"","TabHot":"#0078D7","HdrTop":"#C0C0C0","HdrBot":"#C0C0C0","HdrLine":"#808080","ChkBorder":"#333333","ChkFill":"#FFFFFF","ChkMark":"#000000","TaskH":28,"StartW":66,"StartKind":"classic","StartText":"Start","Task":["#C0C0C0","#C0C0C0"],"TaskPos":[0,1],"TaskLine":"","TaskText":"#000000","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Microsoft Sans Serif","StartSize":8.25,"StartBold":true,"StartItalic":false},"Win98":{"Key":"Win98","Name":"Windows 98 / Me","Year":"1998","Look":"Classic 3D","Note":"Exact system colours","Style":"classic","Desktop":"#008080","Face":"#C0C0C0","Page":"#C0C0C0","Ctl":"#FFFFFF","Text":"#000000","Border":"#808080","PageBorder":"#808080","Sel":"#000080","SelText":"#FFFFFF","Head":"#000080","Accent":"#000080","Hi":"#FFFFFF","Lt":"#DFDFDF","Sh":"#808080","Dk":"#000000","Frame":"#C0C0C0","FrameDark":"#000000","Title":["#000080","#1084D0"],"TitlePos":[0,1],"TitleAngle":0,"TitleText":"#FFFFFF","TitleShadow":"","Cap":22,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":16,"BtnWMax":16,"BtnWClose":16,"BtnH":14,"BtnGapC":2,"BtnGapM":0,"BtnTop":6,"BtnRight":6,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Microsoft Sans Serif","UISize":8.25,"TitleName":"Microsoft Sans Serif","TitleSize":8.25,"TitleBold":true,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#000000","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#000000","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#E1E1E1","#E1E1E1"],"BtnPos":[0,1],"BtnHotCols":["#E5F1FB","#E5F1FB"],"BtnHotPos":[0,1],"BtnDownCols":["#CCE4F7","#CCE4F7"],"BtnDownPos":[0,1],"BtnBdr":"#ADADAD","BtnBdrHot":"#0078D7","BtnBdrDown":"#005499","Hover":"#F8B330","Glow":"#0078D7","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#C0C0C0","TabFillSel":"#C0C0C0","TabFillHot":"#C0C0C0","TabBorder":"#808080","TabHi":"","TabHot":"#0078D7","HdrTop":"#C0C0C0","HdrBot":"#C0C0C0","HdrLine":"#808080","ChkBorder":"#333333","ChkFill":"#FFFFFF","ChkMark":"#000000","TaskH":28,"StartW":66,"StartKind":"classic","StartText":"Start","Task":["#C0C0C0","#C0C0C0"],"TaskPos":[0,1],"TaskLine":"","TaskText":"#000000","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Microsoft Sans Serif","StartSize":8.25,"StartBold":true,"StartItalic":false},"Win2000":{"Key":"Win2000","Name":"Windows 2000","Year":"2000","Look":"Classic 3D","Note":"Exact system colours","Style":"classic","Desktop":"#3A6EA5","Face":"#D4D0C8","Page":"#D4D0C8","Ctl":"#FFFFFF","Text":"#000000","Border":"#808080","PageBorder":"#808080","Sel":"#0A246A","SelText":"#FFFFFF","Head":"#0A246A","Accent":"#0A246A","Hi":"#FFFFFF","Lt":"#D4D0C8","Sh":"#808080","Dk":"#404040","Frame":"#D4D0C8","FrameDark":"#000000","Title":["#0A246A","#A6CAF0"],"TitlePos":[0,1],"TitleAngle":0,"TitleText":"#FFFFFF","TitleShadow":"","Cap":22,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":16,"BtnWMax":16,"BtnWClose":16,"BtnH":14,"BtnGapC":2,"BtnGapM":0,"BtnTop":6,"BtnRight":6,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Tahoma","UISize":9,"TitleName":"Tahoma","TitleSize":9,"TitleBold":true,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#000000","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#000000","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#E1E1E1","#E1E1E1"],"BtnPos":[0,1],"BtnHotCols":["#E5F1FB","#E5F1FB"],"BtnHotPos":[0,1],"BtnDownCols":["#CCE4F7","#CCE4F7"],"BtnDownPos":[0,1],"BtnBdr":"#ADADAD","BtnBdrHot":"#0078D7","BtnBdrDown":"#005499","Hover":"#F8B330","Glow":"#0078D7","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#D4D0C8","TabFillSel":"#D4D0C8","TabFillHot":"#D4D0C8","TabBorder":"#808080","TabHi":"","TabHot":"#0078D7","HdrTop":"#D4D0C8","HdrBot":"#D4D0C8","HdrLine":"#808080","ChkBorder":"#333333","ChkFill":"#FFFFFF","ChkMark":"#000000","TaskH":28,"StartW":66,"StartKind":"classic","StartText":"Start","Task":["#D4D0C8","#D4D0C8"],"TaskPos":[0,1],"TaskLine":"","TaskText":"#000000","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Tahoma","StartSize":9,"StartBold":true,"StartItalic":false},"Blue":{"Key":"Blue","Name":"Windows XP - Blue (Luna)","Year":"2001","Look":"Luna","Note":"Exact Luna colours","Style":"luna","Desktop":"#3A6EA5","Face":"#ECE9D8","Page":"#FCFCFE","Ctl":"#FFFFFF","Text":"#000000","Border":"#7F9DB9","PageBorder":"#919B9C","Sel":"#316AC5","SelText":"#FFFFFF","Head":"#0046D5","Accent":"#316AC5","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#0054E3","FrameDark":"#0831D9","Title":["#3B8CFF","#0A5CF0","#0054E3","#0A63F5","#0050D0"],"TitlePos":[0,0.12,0.55,0.9,1],"TitleAngle":90,"TitleText":"#FFFFFF","TitleShadow":"#0A1F8F","Cap":30,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":21,"BtnWMax":21,"BtnWClose":21,"BtnH":21,"BtnGapC":2,"BtnGapM":2,"BtnTop":5,"BtnRight":5,"Radius":8,"RadAll":false,"BtnRad":3,"UIName":"Tahoma","UISize":9,"TitleName":"Trebuchet MS","TitleSize":10.5,"TitleBold":true,"CapTop":"#5B9CFF","CapBot":"#2B5FDC","Glyph":"#FFFFFF","GlyphShadow":"","CloseTop":"#E8967A","CloseBot":"#C03A1B","GlyphClose":"#FFFFFF","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#FFFFFF","#F4F3EE","#D6D0C5"],"BtnPos":[0,0.8,1],"BtnHotCols":["#FFFFFF","#F4F3EE","#D6D0C5"],"BtnHotPos":[0,0.8,1],"BtnDownCols":["#CECABF","#E3E1D9"],"BtnDownPos":[0,1],"BtnBdr":"#003C74","BtnBdrHot":"#003C74","BtnBdrDown":"#003C74","Hover":"#F8B330","Glow":"#8EB0EB","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F4F3EE","TabFillSel":"#FCFCFE","TabFillHot":"#F4F3EE","TabBorder":"#919B9C","TabHi":"#F6A53A","TabHot":"#0078D7","HdrTop":"#FFFFFF","HdrBot":"#EBEADB","HdrLine":"#D6D2C2","ChkBorder":"#1C5180","ChkFill":"#FFFFFF","ChkMark":"#21A121","TaskH":30,"StartW":100,"StartKind":"xp","StartText":"start","Task":["#3C83F1","#245EDC","#2457D3","#1C48B5"],"TaskPos":[0,0.1,0.9,1],"TaskLine":"","TaskText":"#FFFFFF","TBTop":"#1A4DB0","TBBot":"#2E69DA","Start0":"#62BE62","Start1":"#3C9A3C","Start2":"#2B7A2B","StartBorder":"#1E5C1E","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#12A0F0","TrayBot":"#0B66C8","TrayBorder":"#0A4BB5","StartName":"Trebuchet MS","StartSize":15,"StartBold":true,"StartItalic":true},"Olive":{"Key":"Olive","Name":"Windows XP - Olive Green","Year":"2001","Look":"Luna","Note":"Close approximation","Style":"luna","Desktop":"#3A6EA5","Face":"#ECE9D8","Page":"#FCFCFE","Ctl":"#FFFFFF","Text":"#000000","Border":"#7F9DB9","PageBorder":"#919B9C","Sel":"#7F9248","SelText":"#FFFFFF","Head":"#5F7436","Accent":"#7F9248","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#8FA45A","FrameDark":"#5E7030","Title":["#CBD99E","#A8BC6C","#8FA45A","#A6BA70","#7A8E46"],"TitlePos":[0,0.12,0.55,0.9,1],"TitleAngle":90,"TitleText":"#FFFFFF","TitleShadow":"#3E4C1E","Cap":30,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":21,"BtnWMax":21,"BtnWClose":21,"BtnH":21,"BtnGapC":2,"BtnGapM":2,"BtnTop":5,"BtnRight":5,"Radius":8,"RadAll":false,"BtnRad":3,"UIName":"Tahoma","UISize":9,"TitleName":"Trebuchet MS","TitleSize":10.5,"TitleBold":true,"CapTop":"#C5D58D","CapBot":"#8AA055","Glyph":"#FFFFFF","GlyphShadow":"","CloseTop":"#E8967A","CloseBot":"#C03A1B","GlyphClose":"#FFFFFF","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#FFFFFF","#F4F3EE","#D6D0C5"],"BtnPos":[0,0.8,1],"BtnHotCols":["#FFFFFF","#F4F3EE","#D6D0C5"],"BtnHotPos":[0,0.8,1],"BtnDownCols":["#CECABF","#E3E1D9"],"BtnDownPos":[0,1],"BtnBdr":"#003C74","BtnBdrHot":"#003C74","BtnBdrDown":"#003C74","Hover":"#F8B330","Glow":"#8EB0EB","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F4F3EE","TabFillSel":"#FCFCFE","TabFillHot":"#F4F3EE","TabBorder":"#919B9C","TabHi":"#F6A53A","TabHot":"#0078D7","HdrTop":"#FFFFFF","HdrBot":"#EBEADB","HdrLine":"#D6D2C2","ChkBorder":"#1C5180","ChkFill":"#FFFFFF","ChkMark":"#21A121","TaskH":30,"StartW":100,"StartKind":"xp","StartText":"start","Task":["#BBC892","#A5B57C","#98A96E","#7F9248"],"TaskPos":[0,0.1,0.9,1],"TaskLine":"","TaskText":"#FFFFFF","TBTop":"#6E8240","TBBot":"#93A864","Start0":"#62BE62","Start1":"#3C9A3C","Start2":"#2B7A2B","StartBorder":"#1E5C1E","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#8FA45A","TrayBot":"#6E8240","TrayBorder":"#5E7030","StartName":"Trebuchet MS","StartSize":15,"StartBold":true,"StartItalic":true},"Silver":{"Key":"Silver","Name":"Windows XP - Silver","Year":"2001","Look":"Luna","Note":"Close approximation","Style":"luna","Desktop":"#3A6EA5","Face":"#ECE9D8","Page":"#FCFCFE","Ctl":"#FFFFFF","Text":"#000000","Border":"#7F9DB9","PageBorder":"#919B9C","Sel":"#6F719A","SelText":"#FFFFFF","Head":"#4A4C75","Accent":"#6F719A","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#B0B1C6","FrameDark":"#7A7B96","Title":["#F4F4FA","#D8D9E6","#BFC0D2","#D0D1E0","#A6A7BE"],"TitlePos":[0,0.12,0.55,0.9,1],"TitleAngle":90,"TitleText":"#1A1A2E","TitleShadow":"#FFFFFF","Cap":30,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":21,"BtnWMax":21,"BtnWClose":21,"BtnH":21,"BtnGapC":2,"BtnGapM":2,"BtnTop":5,"BtnRight":5,"Radius":8,"RadAll":false,"BtnRad":3,"UIName":"Tahoma","UISize":9,"TitleName":"Trebuchet MS","TitleSize":10.5,"TitleBold":true,"CapTop":"#F0F1F8","CapBot":"#A9AAC4","Glyph":"#3A3B5A","GlyphShadow":"","CloseTop":"#E8967A","CloseBot":"#C03A1B","GlyphClose":"#FFFFFF","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#FFFFFF","#F4F3EE","#D6D0C5"],"BtnPos":[0,0.8,1],"BtnHotCols":["#FFFFFF","#F4F3EE","#D6D0C5"],"BtnHotPos":[0,0.8,1],"BtnDownCols":["#CECABF","#E3E1D9"],"BtnDownPos":[0,1],"BtnBdr":"#003C74","BtnBdrHot":"#003C74","BtnBdrDown":"#003C74","Hover":"#F8B330","Glow":"#8EB0EB","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F4F3EE","TabFillSel":"#FCFCFE","TabFillHot":"#F4F3EE","TabBorder":"#919B9C","TabHi":"#F6A53A","TabHot":"#0078D7","HdrTop":"#FFFFFF","HdrBot":"#EBEADB","HdrLine":"#D6D2C2","ChkBorder":"#1C5180","ChkFill":"#FFFFFF","ChkMark":"#21A121","TaskH":30,"StartW":100,"StartKind":"xp","StartText":"start","Task":["#E2E3EE","#C9CADA","#BBBCCF","#A2A3BB"],"TaskPos":[0,0.1,0.9,1],"TaskLine":"","TaskText":"#1A1A2E","TBTop":"#9496B0","TBBot":"#BDBED2","Start0":"#62BE62","Start1":"#3C9A3C","Start2":"#2B7A2B","StartBorder":"#1E5C1E","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E8E9F2","TrayBot":"#CFD0DF","TrayBorder":"#9A9BB4","StartName":"Trebuchet MS","StartSize":15,"StartBold":true,"StartItalic":true},"Vista":{"Key":"Vista","Name":"Windows Vista (Aero)","Year":"2007","Look":"Aero glass","Note":"Approximation (real glass is blurred)","Style":"aero","Desktop":"#1E4B7A","Face":"#F0F0F0","Page":"#FFFFFF","Ctl":"#FFFFFF","Text":"#000000","Border":"#ABADB3","PageBorder":"#898C95","Sel":"#3399FF","SelText":"#FFFFFF","Head":"#1E3287","Accent":"#0066CC","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#7497C6","FrameDark":"#1C2C44","Title":["#9DB6D8","#7C9CC8","#678BBE","#7497C6"],"TitlePos":[0,0.48,0.52,1],"TitleAngle":90,"TitleText":"#000000","TitleShadow":"#FFFFFF","Cap":30,"Bord":6,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":29,"BtnWMax":27,"BtnWClose":47,"BtnH":18,"BtnGapC":1,"BtnGapM":0,"BtnTop":1,"BtnRight":6,"Radius":7,"RadAll":true,"BtnRad":3,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#B4CCE9","CapBot":"#5E86BE","Glyph":"#FFFFFF","GlyphShadow":"#23324A","CloseTop":"#E9A99C","CloseBot":"#BF2F18","GlyphClose":"#FFFFFF","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#F2F2F2","#EBEBEB","#DDDDDD","#CFCFCF"],"BtnPos":[0,0.5,0.5,1],"BtnHotCols":["#EAF6FD","#D9F0FC","#BEE6FD","#A7D9F5"],"BtnHotPos":[0,0.5,0.5,1],"BtnDownCols":["#E5F4FC","#C4E5F6","#98D1EF","#68B3DB"],"BtnDownPos":[0,0.5,0.5,1],"BtnBdr":"#707070","BtnBdrHot":"#3C7FB1","BtnBdrDown":"#2C628B","Hover":"#F8B330","Glow":"#37A6E8","AeroInner":true,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F0F0F0","TabFillSel":"#FFFFFF","TabFillHot":"#EAF6FD","TabBorder":"#898C95","TabHi":"","TabHot":"#3C7FB1","HdrTop":"#FFFFFF","HdrBot":"#F1F2F4","HdrLine":"#D5D5D5","ChkBorder":"#8E8F8F","ChkFill":"#FFFFFF","ChkMark":"#21497E","TaskH":40,"StartW":56,"StartKind":"orb","StartText":"","Task":["#3A3F47","#1E2228","#0A0C10","#12151A"],"TaskPos":[0,0.45,0.5,1],"TaskLine":"","TaskText":"#FFFFFF","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#8EDBFF","Start1":"#2F86D8","Start2":"#103E7A","StartBorder":"#0B2748","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false},"Win7":{"Key":"Win7","Name":"Windows 7 (Aero)","Year":"2009","Look":"Aero glass","Note":"Approximation (real glass is blurred)","Style":"aero","Desktop":"#1E4B7A","Face":"#F0F0F0","Page":"#FFFFFF","Ctl":"#FFFFFF","Text":"#000000","Border":"#ABADB3","PageBorder":"#898C95","Sel":"#3399FF","SelText":"#FFFFFF","Head":"#1E3287","Accent":"#0066CC","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#A6C4E6","FrameDark":"#34495E","Title":["#CFE0F3","#B2CDEB","#9ABBE2","#A6C4E6"],"TitlePos":[0,0.48,0.52,1],"TitleAngle":90,"TitleText":"#000000","TitleShadow":"#FFFFFF","Cap":30,"Bord":6,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":29,"BtnWMax":27,"BtnWClose":47,"BtnH":18,"BtnGapC":1,"BtnGapM":0,"BtnTop":1,"BtnRight":6,"Radius":7,"RadAll":true,"BtnRad":3,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#B4CCE9","CapBot":"#5E86BE","Glyph":"#FFFFFF","GlyphShadow":"#23324A","CloseTop":"#E9A99C","CloseBot":"#BF2F18","GlyphClose":"#FFFFFF","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#F2F2F2","#EBEBEB","#DDDDDD","#CFCFCF"],"BtnPos":[0,0.5,0.5,1],"BtnHotCols":["#EAF6FD","#D9F0FC","#BEE6FD","#A7D9F5"],"BtnHotPos":[0,0.5,0.5,1],"BtnDownCols":["#E5F4FC","#C4E5F6","#98D1EF","#68B3DB"],"BtnDownPos":[0,0.5,0.5,1],"BtnBdr":"#707070","BtnBdrHot":"#3C7FB1","BtnBdrDown":"#2C628B","Hover":"#F8B330","Glow":"#37A6E8","AeroInner":true,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F0F0F0","TabFillSel":"#FFFFFF","TabFillHot":"#EAF6FD","TabBorder":"#898C95","TabHi":"","TabHot":"#3C7FB1","HdrTop":"#FFFFFF","HdrBot":"#F1F2F4","HdrLine":"#D5D5D5","ChkBorder":"#8E8F8F","ChkFill":"#FFFFFF","ChkMark":"#21497E","TaskH":40,"StartW":56,"StartKind":"orb","StartText":"","Task":["#5576A0","#34517A","#1B2E4A","#20365A"],"TaskPos":[0,0.45,0.5,1],"TaskLine":"","TaskText":"#FFFFFF","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#8EDBFF","Start1":"#2F86D8","Start2":"#103E7A","StartBorder":"#0B2748","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false},"Win8":{"Key":"Win8","Name":"Windows 8","Year":"2012","Look":"Flat (Metro)","Note":"Approximation (accent is a user setting)","Style":"flat","Desktop":"#1F4F7B","Face":"#F0F0F0","Page":"#FFFFFF","Ctl":"#FFFFFF","Text":"#000000","Border":"#ABADB3","PageBorder":"#D9D9D9","Sel":"#3399FF","SelText":"#FFFFFF","Head":"#1E395B","Accent":"#2A7ABE","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#F0F0F0","FrameDark":"#4A90C9","Title":["#6DB0E6","#6DB0E6"],"TitlePos":[0,1],"TitleAngle":90,"TitleText":"#000000","TitleShadow":"","Cap":31,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":26,"BtnWMax":26,"BtnWClose":47,"BtnH":20,"BtnGapC":0,"BtnGapM":0,"BtnTop":1,"BtnRight":1,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#6DB0E6","CapBot":"#6DB0E6","Glyph":"#000000","GlyphShadow":"","CloseTop":"#C75050","CloseBot":"#FFFFFF","GlyphClose":"#FFFFFF","CapHot":"#A9CFF0","CapDown":"#7FB2E0","CloseHot":"#E04343","CloseDown":"#B83A3A","GlyphCloseHot":"#FFFFFF","CloseIdle":true,"BtnCols":["#F2F2F2","#EBEBEB"],"BtnPos":[0,1],"BtnHotCols":["#ECF4FC","#DCECFC"],"BtnHotPos":[0,1],"BtnDownCols":["#DAECFC","#C4E0FC"],"BtnDownPos":[0,1],"BtnBdr":"#ACACAC","BtnBdrHot":"#7EB4EA","BtnBdrDown":"#569DE5","Hover":"#F8B330","Glow":"#3399FF","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F0F0F0","TabFillSel":"#FFFFFF","TabFillHot":"#ECF4FC","TabBorder":"#D9D9D9","TabHi":"","TabHot":"#7EB4EA","HdrTop":"#FFFFFF","HdrBot":"#FFFFFF","HdrLine":"#E5E5E5","ChkBorder":"#8E8F8F","ChkFill":"#FFFFFF","ChkMark":"#212121","TaskH":40,"StartW":48,"StartKind":"logo","StartText":"","Task":["#26496F","#26496F"],"TaskPos":[0,1],"TaskLine":"","TaskText":"#FFFFFF","TBTop":"#3E6590","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#FFFFFF","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false},"Win81":{"Key":"Win81","Name":"Windows 8.1","Year":"2013","Look":"Flat","Note":"Approximation (accent is a user setting)","Style":"flat","Desktop":"#1B4A78","Face":"#F0F0F0","Page":"#FFFFFF","Ctl":"#FFFFFF","Text":"#000000","Border":"#ABADB3","PageBorder":"#D9D9D9","Sel":"#3399FF","SelText":"#FFFFFF","Head":"#1E395B","Accent":"#2A7ABE","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#F0F0F0","FrameDark":"#4C9BD6","Title":["#FFFFFF","#FFFFFF"],"TitlePos":[0,1],"TitleAngle":90,"TitleText":"#000000","TitleShadow":"","Cap":31,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":46,"BtnWMax":46,"BtnWClose":46,"BtnH":30,"BtnGapC":0,"BtnGapM":0,"BtnTop":1,"BtnRight":1,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#000000","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#000000","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E04343","CloseDown":"#B83A3A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#F2F2F2","#EBEBEB"],"BtnPos":[0,1],"BtnHotCols":["#ECF4FC","#DCECFC"],"BtnHotPos":[0,1],"BtnDownCols":["#DAECFC","#C4E0FC"],"BtnDownPos":[0,1],"BtnBdr":"#ACACAC","BtnBdrHot":"#7EB4EA","BtnBdrDown":"#569DE5","Hover":"#F8B330","Glow":"#3399FF","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F0F0F0","TabFillSel":"#FFFFFF","TabFillHot":"#ECF4FC","TabBorder":"#D9D9D9","TabHi":"","TabHot":"#7EB4EA","HdrTop":"#FFFFFF","HdrBot":"#FFFFFF","HdrLine":"#E5E5E5","ChkBorder":"#8E8F8F","ChkFill":"#FFFFFF","ChkMark":"#212121","TaskH":40,"StartW":48,"StartKind":"logo","StartText":"","Task":["#1F3F66","#1F3F66"],"TaskPos":[0,1],"TaskLine":"","TaskText":"#FFFFFF","TBTop":"#34567F","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#FFFFFF","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false},"Win10":{"Key":"Win10","Name":"Windows 10 (light)","Year":"2015","Look":"Flat","Note":"Exact control colours","Style":"flat","Desktop":"#0F4A85","Face":"#F0F0F0","Page":"#FFFFFF","Ctl":"#FFFFFF","Text":"#000000","Border":"#7A7A7A","PageBorder":"#D9D9D9","Sel":"#0078D7","SelText":"#FFFFFF","Head":"#003399","Accent":"#0078D7","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#F0F0F0","FrameDark":"#0078D7","Title":["#FFFFFF","#FFFFFF"],"TitlePos":[0,1],"TitleAngle":90,"TitleText":"#000000","TitleShadow":"","Cap":31,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":46,"BtnWMax":46,"BtnWClose":46,"BtnH":30,"BtnGapC":0,"BtnGapM":0,"BtnTop":1,"BtnRight":1,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#000000","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#000000","CapHot":"#E5E5E5","CapDown":"#CCCCCC","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#E1E1E1","#E1E1E1"],"BtnPos":[0,1],"BtnHotCols":["#E5F1FB","#E5F1FB"],"BtnHotPos":[0,1],"BtnDownCols":["#CCE4F7","#CCE4F7"],"BtnDownPos":[0,1],"BtnBdr":"#ADADAD","BtnBdrHot":"#0078D7","BtnBdrDown":"#005499","Hover":"#F8B330","Glow":"#0078D7","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#F0F0F0","TabFillSel":"#FFFFFF","TabFillHot":"#D9EBF9","TabBorder":"#D9D9D9","TabHi":"","TabHot":"#0078D7","HdrTop":"#FFFFFF","HdrBot":"#FFFFFF","HdrLine":"#E5E5E5","ChkBorder":"#333333","ChkFill":"#FFFFFF","ChkMark":"#000000","TaskH":40,"StartW":48,"StartKind":"logo","StartText":"","Task":["#E6E6E6","#E6E6E6"],"TaskPos":[0,1],"TaskLine":"#CFCFCF","TaskText":"#000000","TBTop":"#D2D2D2","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#000000","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false},"Win10Dark":{"Key":"Win10Dark","Name":"Windows 10 (dark)","Year":"2018","Look":"Flat","Note":"Exact control colours","Style":"flat","Desktop":"#0A2F55","Face":"#202020","Page":"#262626","Ctl":"#333333","Text":"#FFFFFF","Border":"#6B6B6B","PageBorder":"#3F3F3F","Sel":"#0078D7","SelText":"#FFFFFF","Head":"#76B9ED","Accent":"#4CA3E8","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#202020","FrameDark":"#4D4D4D","Title":["#1F1F1F","#1F1F1F"],"TitlePos":[0,1],"TitleAngle":90,"TitleText":"#FFFFFF","TitleShadow":"","Cap":31,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":46,"BtnWMax":46,"BtnWClose":46,"BtnH":30,"BtnGapC":0,"BtnGapM":0,"BtnTop":1,"BtnRight":1,"Radius":0,"RadAll":false,"BtnRad":0,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#FFFFFF","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#FFFFFF","CapHot":"#383838","CapDown":"#4F4F4F","CloseHot":"#E81123","CloseDown":"#F1707A","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#333333","#333333"],"BtnPos":[0,1],"BtnHotCols":["#3E3E3E","#3E3E3E"],"BtnHotPos":[0,1],"BtnDownCols":["#555555","#555555"],"BtnDownPos":[0,1],"BtnBdr":"#555555","BtnBdrHot":"#0078D7","BtnBdrDown":"#999999","Hover":"#F8B330","Glow":"#0078D7","AeroInner":false,"AccentFill":"","AccentFillHot":"","AccentFillDown":"","AccentText":"#FFFFFF","TabFill":"#202020","TabFillSel":"#262626","TabFillHot":"#2D3A47","TabBorder":"#3F3F3F","TabHi":"","TabHot":"#0078D7","HdrTop":"#262626","HdrBot":"#262626","HdrLine":"#3F3F3F","ChkBorder":"#CCCCCC","ChkFill":"#202020","ChkMark":"#FFFFFF","TaskH":40,"StartW":48,"StartKind":"logo","StartText":"","Task":["#101010","#101010"],"TaskPos":[0,1],"TaskLine":"","TaskText":"#FFFFFF","TBTop":"#2B2B2B","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#FFFFFF","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false},"Win11":{"Key":"Win11","Name":"Windows 11 (light)","Year":"2021","Look":"Fluent","Note":"Exact WinUI control colours","Style":"fluent","Desktop":"#2D6CB5","Face":"#F3F3F3","Page":"#FBFBFB","Ctl":"#FFFFFF","Text":"#1A1A1A","Border":"#D1D1D1","PageBorder":"#E5E5E5","Sel":"#0067C0","SelText":"#FFFFFF","Head":"#0067C0","Accent":"#0067C0","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#F3F3F3","FrameDark":"#CFCFCF","Title":["#F3F3F3","#F3F3F3"],"TitlePos":[0,1],"TitleAngle":90,"TitleText":"#1A1A1A","TitleShadow":"","Cap":32,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":46,"BtnWMax":46,"BtnWClose":46,"BtnH":32,"BtnGapC":0,"BtnGapM":0,"BtnTop":0,"BtnRight":0,"Radius":8,"RadAll":true,"BtnRad":4,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#1A1A1A","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#1A1A1A","CapHot":"#E8E8E8","CapDown":"#DCDCDC","CloseHot":"#C42B1C","CloseDown":"#C84031","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#FDFDFD","#FDFDFD"],"BtnPos":[0,1],"BtnHotCols":["#F6F6F6","#F6F6F6"],"BtnHotPos":[0,1],"BtnDownCols":["#F5F5F5","#F5F5F5"],"BtnDownPos":[0,1],"BtnBdr":"#E1E1E1","BtnBdrHot":"#E1E1E1","BtnBdrDown":"#EAEAEA","Hover":"#F8B330","Glow":"#0067C0","AeroInner":false,"AccentFill":"#0067C0","AccentFillHot":"#1975C5","AccentFillDown":"#3183CA","AccentText":"#FFFFFF","TabFill":"#F3F3F3","TabFillSel":"#FBFBFB","TabFillHot":"#EBEBEB","TabBorder":"#E5E5E5","TabHi":"","TabHot":"#0078D7","HdrTop":"#FBFBFB","HdrBot":"#FBFBFB","HdrLine":"#E5E5E5","ChkBorder":"#8A8A8A","ChkFill":"#FDFDFD","ChkMark":"#FFFFFF","TaskH":48,"StartW":48,"StartKind":"logo11","StartText":"","Task":["#EEF0F5","#EEF0F5"],"TaskPos":[0,1],"TaskLine":"#DCDCDC","TaskText":"#1A1A1A","TBTop":"#FBFBFB","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#0078D4","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false},"Win11Dark":{"Key":"Win11Dark","Name":"Windows 11 (dark)","Year":"2021","Look":"Fluent","Note":"Exact WinUI control colours","Style":"fluent","Desktop":"#0B2A52","Face":"#202020","Page":"#2B2B2B","Ctl":"#2D2D2D","Text":"#FFFFFF","Border":"#4A4A4A","PageBorder":"#383838","Sel":"#0078D4","SelText":"#FFFFFF","Head":"#60CDFF","Accent":"#4CC2FF","Hi":"#FFFFFF","Lt":"#E3E3E3","Sh":"#A0A0A0","Dk":"#696969","Frame":"#202020","FrameDark":"#3A3A3A","Title":["#202020","#202020"],"TitlePos":[0,1],"TitleAngle":90,"TitleText":"#FFFFFF","TitleShadow":"","Cap":32,"Bord":4,"TitleAlign":"Near","SysBox":false,"SysW":0,"BtnWMin":46,"BtnWMax":46,"BtnWClose":46,"BtnH":32,"BtnGapC":0,"BtnGapM":0,"BtnTop":0,"BtnRight":0,"Radius":8,"RadAll":true,"BtnRad":4,"UIName":"Segoe UI","UISize":9,"TitleName":"Segoe UI","TitleSize":9,"TitleBold":false,"CapTop":"#FFFFFF","CapBot":"#FFFFFF","Glyph":"#FFFFFF","GlyphShadow":"","CloseTop":"#FFFFFF","CloseBot":"#FFFFFF","GlyphClose":"#FFFFFF","CapHot":"#333333","CapDown":"#2A2A2A","CloseHot":"#C42B1C","CloseDown":"#C84031","GlyphCloseHot":"#FFFFFF","CloseIdle":false,"BtnCols":["#2D2D2D","#2D2D2D"],"BtnPos":[0,1],"BtnHotCols":["#323232","#323232"],"BtnHotPos":[0,1],"BtnDownCols":["#272727","#272727"],"BtnDownPos":[0,1],"BtnBdr":"#383838","BtnBdrHot":"#383838","BtnBdrDown":"#303030","Hover":"#F8B330","Glow":"#4CC2FF","AeroInner":false,"AccentFill":"#4CC2FF","AccentFillHot":"#47B1E8","AccentFillDown":"#42A1D2","AccentText":"#000000","TabFill":"#202020","TabFillSel":"#2B2B2B","TabFillHot":"#2A2A2A","TabBorder":"#383838","TabHi":"","TabHot":"#0078D7","HdrTop":"#2B2B2B","HdrBot":"#2B2B2B","HdrLine":"#383838","ChkBorder":"#9A9A9A","ChkFill":"#2D2D2D","ChkMark":"#000000","TaskH":48,"StartW":48,"StartKind":"logo11","StartText":"","Task":["#1C1C1C","#1C1C1C"],"TaskPos":[0,1],"TaskLine":"#2B2B2B","TaskText":"#FFFFFF","TBTop":"#2D2D2D","TBBot":"#D2D2D2","Start0":"#E6E6E6","Start1":"#E6E6E6","Start2":"#E6E6E6","StartBorder":"#E6E6E6","LogoCol":"#4CC2FF","StartTextCol":"#000000","TrayTop":"#E6E6E6","TrayBot":"#E6E6E6","TrayBorder":"#E6E6E6","StartName":"Segoe UI","StartSize":9,"StartBold":false,"StartItalic":false}}};
const MAP_RE = /^[A-Za-z0-9_+.\-]{1,64}$/;

// ----------------------------------------------------------------------------- state
const state = {
  queue: [],               // waiting maps: {id, name, ts}
  history: [],             // newest first: {id, map, ts, state, msg}
  selServer: SERVERS[0],   // what the panel shows as chosen
  selMethod: METHODS[0],
  pendingServer: '',       // one-shot values waiting for the app
  pendingMethod: '',
  pendingTheme: '',
  theme: 'Win7',
  app: { lastSeen: 0, ver: '', server: '', method: '', theme: '' },
  nextId: 1
};

try {
  const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (saved && typeof saved === 'object') {
    if (Array.isArray(saved.history)) state.history = saved.history.slice(0, 100);
    if (SERVERS.indexOf(saved.selServer) >= 0) state.selServer = saved.selServer;
    if (METHODS.indexOf(saved.selMethod) >= 0) state.selMethod = saved.selMethod;
    if (THEMES.themes[saved.theme]) state.theme = saved.theme;
    if (typeof saved.nextId === 'number') state.nextId = saved.nextId;
  }
} catch (e) { /* first start */ }

let saveTimer = null;
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(function () {
    saveTimer = null;
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify({
        history: state.history, selServer: state.selServer, selMethod: state.selMethod,
        theme: state.theme, nextId: state.nextId
      }));
    } catch (e) { /* read-only disk is fine */ }
  }, 800);
}

function addHistory(map, st, msg) {
  const h = { id: state.nextId++, map: map, ts: Date.now(), state: st, msg: msg || '' };
  state.history.unshift(h);
  if (state.history.length > 100) state.history.length = 100;
  persist();
  return h;
}

// ----------------------------------------------------------------------------- helpers
function cleanMap(raw) {
  let s = String(raw == null ? '' : raw).trim().replace(/\s+/g, '');
  let prev;
  do { prev = s; s = s.replace(/\.bz2$/i, '').replace(/\.bsp$/i, ''); } while (s !== prev);
  if (!MAP_RE.test(s) || s.indexOf('..') >= 0) return '';
  return s;
}

function timingSafeEq(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const SESSION_KEY = crypto.createHash('sha256').update('tf2c-session|' + TOKEN).digest();
function makeSession() {
  const exp = Date.now() + 14 * 24 * 3600 * 1000;
  const body = String(exp);
  const sig = crypto.createHmac('sha256', SESSION_KEY).update(body).digest('hex');
  return body + '.' + sig;
}
function checkSession(v) {
  if (!v) return false;
  const i = v.indexOf('.');
  if (i < 1) return false;
  const body = v.slice(0, i), sig = v.slice(i + 1);
  const good = crypto.createHmac('sha256', SESSION_KEY).update(body).digest('hex');
  if (!timingSafeEq(sig, good)) return false;
  return Number(body) > Date.now();
}
function cookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(function (p) {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || '?';
}
function isHttps(req) { return String(req.headers['x-forwarded-proto'] || '') === 'https'; }

// panel auth (cookie) -- the app may also use the token header
function panelAuthed(req, u) {
  if (!TOKEN) return true;
  if (checkSession(cookies(req).tf2c_session)) return true;
  return appAuthed(req, u);
}
// desktop-app auth (header or ?key=)
function appAuthed(req, u) {
  if (!TOKEN) return true;
  const h = req.headers['x-token'];
  if (h && timingSafeEq(h, TOKEN)) return true;
  const k = u.searchParams.get('key');
  return !!(k && timingSafeEq(k, TOKEN));
}

const hits = new Map();
function limited(ip, bucket, max) {
  const now = Date.now(), key = bucket + '|' + ip;
  let h = hits.get(key);
  if (!h || now - h.t > 60000) { h = { n: 0, t: now }; hits.set(key, h); }
  h.n++;
  return h.n > max;
}
setInterval(function () {
  const now = Date.now();
  hits.forEach(function (v, k) { if (now - v.t > 120000) hits.delete(k); });
}, 60000).unref();

function send(res, code, body, type, extra) {
  const headers = Object.assign({
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY'
  }, extra || {});
  res.writeHead(code, headers);
  res.end(body);
}
function json(res, code, obj) { send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8'); }
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function html(res, body) { send(res, 200, body, 'text/html; charset=utf-8', { 'Content-Security-Policy': CSP }); }

function readJson(req, cb, allowForm) {
  const ct = String(req.headers['content-type'] || '');
  let size = 0; const chunks = [];
  req.on('data', function (c) {
    size += c.length;
    if (size > 20000) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', function () {
    if (ct.indexOf('application/json') < 0 && !(allowForm && ct.indexOf('application/x-www-form-urlencoded') >= 0)) return cb(null, null);
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      if (ct.indexOf('application/json') >= 0) return cb(null, JSON.parse(raw || '{}'));
      const o = {}; new URLSearchParams(raw).forEach(function (v, k) { o[k] = v; }); return cb(null, o);
    } catch (e) { cb(e, null); }
  });
}

function publicState() {
  const age = state.app.lastSeen ? Math.round((Date.now() - state.app.lastSeen) / 1000) : null;
  return {
    version: VERSION,
    locked: !!TOKEN,
    servers: SERVERS, methods: METHODS,
    selServer: state.selServer, selMethod: state.selMethod, theme: state.theme,
    queue: state.queue, history: state.history.slice(0, 40),
    app: {
      online: age !== null && age < 12, ageSec: age,
      ver: state.app.ver, server: state.app.server, method: state.app.method, theme: state.app.theme
    },
    now: Date.now()
  };
}

// ----------------------------------------------------------------------------- pages
const PAGE = String.raw`<!DOCTYPE html>
<html lang="en" data-style="aero">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>TF2C FastDL Cloud Control</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%23c0392b'/%3E%3Cpath d='M16 6v13m0 0l-5-5m5 5l5-5M8 24h16' stroke='white' stroke-width='3' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E">
<style>
:root{
  --desktop:#1E4B7A;--face:#F0F0F0;--page:#fff;--ctl:#fff;--text:#000;--border:#ABADB3;--pborder:#898C95;
  --sel:#3399FF;--seltext:#fff;--head:#1E3287;--accent:#0066CC;
  --hi:#fff;--lt:#E3E3E3;--sh:#A0A0A0;--dk:#696969;--frame:#A6C4E6;--framedark:#34495E;
  --titlebg:#9ABBE2;--titletext:#000;--titleshadow:none;--cap:30px;--bord:6px;--radius:7px;--btnrad:3px;
  --ui:'Segoe UI',Tahoma,sans-serif;--uisize:12px;--titlefont:'Segoe UI',Tahoma,sans-serif;--titlesize:12px;--titleweight:400;
  --btn:#eee;--btnhot:#dff;--btndown:#bde;--btnbdr:#707070;--btnbdrhot:#3C7FB1;--btnbdrdown:#2C628B;--hover:#F8B330;--glow:#37A6E8;
  --accentfill:transparent;--accentfillhot:transparent;--accentfilldown:transparent;--accenttext:#fff;
  --tabfill:#f0f0f0;--tabsel:#fff;--tabhot:#EAF6FD;--tabborder:#898C95;--tabhi:transparent;--hdrbg:#fff;--hdrline:#ddd;
  --chkborder:#8E8F8F;--chkfill:#fff;--chkmark:#21497E;
  --taskh:40px;--taskbg:#34517A;--taskline:transparent;--tasktext:#fff;--startbg:#2F86D8;--startborder:#0B2748;--logocol:#fff;
  --captop:#B4CCE9;--capbot:#5E86BE;--glyph:#fff;--closetop:#E9A99C;--closebot:#BF2F18;--glyphclose:#fff;
  --caphot:#ddd;--capdown:#bbb;--closehot:#e81123;--closedown:#f1707a;--glyphclosehot:#fff;
  --bwmin:29px;--bwmax:27px;--bwclose:47px;--bh:18px;--btop:1px;--bright:6px;--bgapc:1px;
  --ok:#2e9e2e;--bad:#c92a2a;--warn:#c98a00;
}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:var(--desktop);color:var(--text);font:var(--uisize)/1.4 var(--ui);-webkit-text-size-adjust:100%}
.desk{min-height:100%;padding:22px 14px calc(var(--taskh) + 22px);display:flex;align-items:flex-start;justify-content:center}
.win{width:min(780px,100%);background:var(--frame);border:1px solid var(--framedark);border-radius:var(--radius) var(--radius) 0 0;display:flex;flex-direction:column;box-shadow:0 8px 28px rgba(0,0,0,.45);overflow:hidden}
.win.full{width:100%;min-height:calc(100vh - var(--taskh) - 44px)}
.titlebar{position:relative;height:var(--cap);background:var(--titlebg);color:var(--titletext);font:var(--titleweight) var(--titlesize)/1 var(--titlefont);display:flex;align-items:center;padding:0 8px;gap:8px;user-select:none;flex:0 0 auto;text-shadow:var(--titleshadow)}
.titlebar .ico{width:16px;height:16px;flex:0 0 16px}
.titlebar .ttl{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:110px}
.caps{position:absolute;right:var(--bright);top:var(--btop);display:flex;gap:0}
.cap{height:var(--bh);padding:0;border:0;margin:0;display:flex;align-items:center;justify-content:center;color:var(--glyph);background:transparent;cursor:default;font:inherit}
.cap svg{width:10px;height:10px;display:block;overflow:visible;filter:var(--glyphfx,none)}
.cap.min{width:var(--bwmin)}.cap.max{width:var(--bwmax)}.cap.close{width:var(--bwclose);color:var(--glyphclose);margin-left:var(--bgapc)}
.client{background:var(--face);margin:0 var(--bord) var(--bord);padding:10px;display:block;border:1px solid var(--pborder);min-height:300px;flex:1 1 auto}
.win.rolled .client{display:none}
.banner{display:flex;align-items:center;gap:8px;margin:0 0 10px;padding:4px 8px;border:1px solid var(--border);background:var(--ctl);font-size:11px;color:var(--text)}
.banner b{color:var(--head)}.banner button{margin-left:auto;background:none;border:0;color:inherit;cursor:pointer;font-size:14px;line-height:1;padding:0 2px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}
.chip{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border:1px solid var(--border);background:var(--ctl);border-radius:calc(var(--btnrad) + 8px);font-size:11px;white-space:nowrap}
.dot{width:8px;height:8px;border-radius:50%;background:var(--warn);flex:0 0 8px}
.dot.on{background:var(--ok)}.dot.off{background:var(--bad)}
.tabs{display:flex;gap:2px;margin:0;padding:0 4px;flex-wrap:wrap;position:relative;z-index:1}
.tab{font:inherit;color:var(--text);background:var(--tabfill);border:1px solid var(--tabborder);border-bottom:0;padding:5px 14px;cursor:pointer;margin-bottom:-1px;position:relative;border-radius:calc(var(--btnrad) + 1px) calc(var(--btnrad) + 1px) 0 0}
.tab:hover{background:var(--tabhot)}
.tab[aria-selected=true]{background:var(--tabsel);padding-top:7px;margin-top:-2px;z-index:2;font-weight:600;border-top:3px solid var(--tabhi)}
.page{background:var(--page);border:1px solid var(--pborder);padding:14px;position:relative;z-index:0}
.page[hidden]{display:none}
.card{margin:0 0 14px}.card:last-child{margin-bottom:0}
h2{margin:0 0 8px;font-size:calc(var(--uisize) + 2px);color:var(--head);font-weight:700}
label{display:block;margin:0 0 4px;font-weight:600}
.row{display:flex;gap:8px;align-items:stretch;flex-wrap:wrap}
.row>input,.row>select{flex:1 1 220px;min-width:0}
input[type=text],input[type=password],select{font:inherit;color:var(--text);background:var(--ctl);border:1px solid var(--border);padding:6px 8px;min-height:30px;border-radius:calc(var(--btnrad) - 1px);outline:none}
input:focus,select:focus{border-color:var(--btnbdrhot);box-shadow:0 0 0 1px var(--btnbdrhot)}
.btn{font:inherit;color:var(--text);background:var(--btn);border:1px solid var(--btnbdr);border-radius:var(--btnrad);padding:6px 16px;min-height:30px;cursor:pointer;position:relative}
.btn:hover{background:var(--btnhot);border-color:var(--btnbdrhot)}
.btn:active{background:var(--btndown);border-color:var(--btnbdrdown)}
.btn:focus-visible,.tab:focus-visible,.cap:focus-visible{outline:2px dotted var(--text);outline-offset:2px}
.btn.primary{font-weight:700;border-color:var(--btnbdrhot)}
.btn.small{min-height:24px;padding:2px 10px;font-size:11px}
.btn[disabled]{opacity:.55;cursor:default}
.msg{min-height:1.4em;margin:6px 0 0;font-size:11px}.msg.bad{color:var(--bad)}.msg.good{color:var(--ok)}
.hint{font-size:11px;opacity:.75;margin:4px 0 0}
.list{border:1px solid var(--border);background:var(--ctl);min-height:56px;max-height:280px;overflow:auto}
.item{display:flex;align-items:center;gap:8px;padding:5px 8px;border-bottom:1px solid var(--hdrline)}
.item:last-child{border-bottom:0}.item .n{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:Consolas,'Courier New',monospace}
.item .t{font-size:10px;opacity:.65;white-space:nowrap}.empty{padding:14px;text-align:center;opacity:.6}
.badge{font-size:10px;font-weight:700;padding:1px 7px;border-radius:9px;border:1px solid currentColor;text-transform:uppercase;letter-spacing:.3px;white-space:nowrap}
.b-queued,.b-sent{color:var(--warn)}.b-done{color:var(--ok)}.b-exists{color:var(--accent)}.b-missing,.b-error{color:var(--bad)}.b-removed,.b-cancelled{opacity:.6}
.listhead{display:flex;align-items:center;justify-content:space-between;margin:0 0 6px}.listhead h2{margin:0}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));gap:10px}
.tile{font:inherit;color:inherit;text-align:left;background:var(--ctl);border:2px solid var(--border);padding:6px;cursor:pointer;border-radius:4px}
.tile:hover{border-color:var(--btnbdrhot)}.tile[aria-pressed=true]{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.mini{height:62px;border:1px solid #0006;position:relative;overflow:hidden;margin-bottom:6px}
.mini .mt{height:14px;display:flex;justify-content:flex-end;align-items:center;gap:2px;padding:0 3px}.mini .mt i{width:6px;height:6px;background:#fff9;display:block}
.mini .mb{position:absolute;left:0;right:0;top:14px;bottom:0;padding:6px}.mini .mb b{display:block;width:34px;height:10px;border:1px solid #0007;margin-bottom:4px}.mini .mb s{display:block;width:60%;height:3px;opacity:.5}
.tile .nm{font-weight:700;font-size:11px;display:block}.tile .yr{font-size:10px;opacity:.7}
.kv{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:0}.kv dt{font-weight:600}.kv dd{margin:0;word-break:break-word}
code{font-family:Consolas,'Courier New',monospace;background:var(--face);border:1px solid var(--border);padding:0 4px}
.sr{position:absolute;left:-9999px}
/* ----- taskbar ----- */
.task{position:fixed;left:0;right:0;bottom:0;height:calc(var(--taskh) + env(safe-area-inset-bottom,0px));padding-bottom:env(safe-area-inset-bottom,0px);background:var(--taskbg);border-top:1px solid var(--taskline);display:flex;align-items:center;gap:6px;color:var(--tasktext);z-index:50;font-size:12px}
.task .start{height:calc(var(--taskh) - 6px);min-width:var(--startw,48px);display:flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--startborder);background:var(--startbg);color:var(--startcol,#fff);font:inherit;font-weight:700;cursor:pointer;padding:0 10px;margin-left:3px}
.task .tb{height:calc(var(--taskh) - 10px);display:flex;align-items:center;gap:6px;padding:0 12px;min-width:120px;max-width:200px;background:#fff2;border:1px solid #fff5;border-radius:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;color:inherit;font:inherit}
.task .grow{flex:1}.task .tray{display:flex;align-items:center;gap:8px;padding:0 12px;height:100%;white-space:nowrap}
.task.center{justify-content:center}.task.center .grow,.task.center .tray{flex:0}.task.center .tray{position:absolute;right:0}
html[data-g=classic] .task .tray{border:1px solid var(--sh);border-right-color:var(--hi);border-bottom-color:var(--hi);height:calc(var(--taskh) - 8px);margin-right:3px}
html[data-g=aero] .task{backdrop-filter:blur(8px)}
/* ----- style groups ----- */
html[data-g=classic] .win{border:0;background:var(--face);box-shadow:inset -1px -1px var(--dk),inset 1px 1px var(--lt),inset -2px -2px var(--sh),inset 2px 2px var(--hi),0 6px 22px #0007;border-radius:0;padding:var(--bord)}
html[data-g=classic] .titlebar{height:calc(var(--cap) - var(--bord))}
html[data-g=classic] .caps,html[data-g=mono] .caps{top:calc(var(--btop) - var(--bord));right:calc(var(--bright) - var(--bord))}
html[data-g=classic] .chip,html[data-g=classic] .badge{border-radius:0}
html[data-g=classic] .client{margin:2px 0 0;border:0;padding:10px;box-shadow:inset -1px -1px var(--hi),inset 1px 1px var(--sh)}
html[data-g=classic] .cap,html[data-g=mono] .cap{background:var(--face);color:#000;box-shadow:inset -1px -1px var(--dk),inset 1px 1px var(--hi),inset -2px -2px var(--sh),inset 2px 2px var(--lt)}
html[data-g=classic] .cap:active,html[data-g=mono] .cap:active{box-shadow:inset 1px 1px var(--dk),inset -1px -1px var(--hi),inset 2px 2px var(--sh)}
html[data-g=classic] .btn,html[data-g=classic] .tab{border:0;border-radius:0;background:var(--face);box-shadow:inset -1px -1px var(--dk),inset 1px 1px var(--hi),inset -2px -2px var(--sh),inset 2px 2px var(--lt)}
html[data-g=classic] .btn:active{box-shadow:inset 1px 1px var(--dk),inset -1px -1px var(--hi),inset 2px 2px var(--sh);padding:7px 15px 5px 17px}
html[data-g=classic] .btn.primary{outline:1px solid var(--dk);outline-offset:0}
html[data-g=classic] .tab{box-shadow:inset -1px 0 var(--dk),inset 1px 1px var(--hi),inset -2px 0 var(--sh),inset 2px 2px var(--lt)}
html[data-g=classic] .page{border:0;box-shadow:inset -1px -1px var(--dk),inset 1px 1px var(--hi),inset -2px -2px var(--sh),inset 2px 2px var(--lt)}
html[data-g=classic] input[type=text],html[data-g=classic] input[type=password],html[data-g=classic] select,html[data-g=classic] .list,html[data-g=classic] code{border:0;border-radius:0;box-shadow:inset 1px 1px var(--sh),inset -1px -1px var(--hi),inset 2px 2px var(--dk),inset -2px -2px var(--lt)}
html[data-g=classic] input:focus,html[data-g=classic] select:focus{box-shadow:inset 1px 1px var(--sh),inset -1px -1px var(--hi),inset 2px 2px var(--dk),inset -2px -2px var(--lt),0 0 0 1px var(--text)}
html[data-g=classic] .task .start{border:0;background:var(--face);color:#000;box-shadow:inset -1px -1px var(--dk),inset 1px 1px var(--hi),inset -2px -2px var(--sh),inset 2px 2px var(--lt)}
html[data-g=classic] .task .tb{background:var(--face);color:#000;border:0;border-radius:0;box-shadow:inset 1px 1px var(--dk),inset -1px -1px var(--hi),inset 2px 2px var(--sh);font-weight:700}
html[data-g=mono] .win{border:2px solid #000;border-radius:0;padding:var(--bord);background:#fff;box-shadow:none}
html[data-g=mono] .titlebar{height:calc(var(--cap) - var(--bord));border-bottom:2px solid #000;padding:0 3px}
html[data-g=mono] .client,html[data-g=mono] .page{border:1px solid #000;background:#fff}
html[data-g=mono] .btn,html[data-g=mono] .tab,html[data-g=mono] input,html[data-g=mono] select,html[data-g=mono] .list,html[data-g=mono] .chip{border:1px solid #000;border-radius:0;background:#fff;color:#000}
html[data-g=mono] .btn:active,html[data-g=mono] .tab[aria-selected=true]{background:#000;color:#fff}
html[data-g=mono] .task .start,html[data-g=mono] .task .tb{background:#fff;color:#000;border:1px solid #000;border-radius:0}
html[data-g=mono] .task{border-top:2px solid #000}
html[data-g=luna] .win{border-width:1px;border-radius:8px 8px 0 0}
html[data-g=luna] .cap{border:1px solid #fff;border-radius:3px;background:linear-gradient(var(--captop),var(--capbot));margin-top:0}
html[data-g=luna] .cap.close{background:linear-gradient(var(--closetop),var(--closebot))}
html[data-g=luna] .cap:hover{filter:brightness(1.12)}
html[data-g=luna] .btn{background:var(--btn);border:1px solid var(--btnbdr);border-radius:3px}
html[data-g=luna] .btn:hover{border-color:var(--btnbdr);box-shadow:inset 0 0 0 2px var(--hover)}
html[data-g=luna] .btn.primary{box-shadow:inset 0 0 0 2px var(--glow)}
html[data-g=luna] .btn:active{box-shadow:none}
html[data-g=luna] .tab[aria-selected=true]{border-top-color:var(--tabhi)}
html[data-g=luna] .task .start{border-radius:0 14px 14px 0;font-style:italic;font-size:17px;text-shadow:1px 1px 2px #000a;margin-left:0;padding:0 18px 0 12px;font-family:'Trebuchet MS',Verdana,sans-serif}
html[data-g=luna] .task .tb{background:#ffffff30;border-color:#fff6}
html[data-g=aero] .win{border-radius:var(--radius) var(--radius) 0 0;box-shadow:0 0 0 1px #fff7 inset,0 8px 30px #000a}
html[data-g=aero] .titlebar{text-shadow:0 0 8px #fff,0 0 4px #fff,0 1px 0 #fff}
html[data-g=aero] .cap{border:1px solid #0009;border-top:0;border-radius:0 0 4px 4px;background:linear-gradient(var(--captop),var(--capbot));box-shadow:inset 0 0 0 1px #fff8;margin-left:-1px}
html[data-g=aero] .cap.close{background:linear-gradient(var(--closetop),var(--closebot))}
html[data-g=aero] .cap:hover{filter:brightness(1.15);box-shadow:inset 0 0 0 1px #fffa,0 0 8px var(--glow)}
html[data-g=aero] .client{box-shadow:0 0 0 1px #fff8}
html[data-g=aero] .btn{box-shadow:inset 0 0 0 1px #fffa}
html[data-g=aero] .btn.primary{box-shadow:inset 0 0 0 1px #fffa,0 0 6px var(--glow)}
html[data-g=aero] .task .start{width:50px;min-width:50px;height:50px;border-radius:50%;margin:0 4px;padding:0;border:2px solid #fff9;background:radial-gradient(circle at 50% 25%,var(--s0),var(--s1) 55%,var(--s2));box-shadow:0 0 10px #4aa8ffaa,inset 0 0 6px #fff7;position:relative;top:-4px}
html[data-g=aero] .task .tb{background:linear-gradient(#fff4,#fff1);border-color:#fff6;border-radius:3px}
html[data-g=flat] .win{border-radius:0;box-shadow:0 8px 28px #0008;border-width:1px}
html[data-g=flat] .cap{background:transparent}
html[data-g=flat] .cap:hover{background:var(--caphot)}html[data-g=flat] .cap:active{background:var(--capdown)}
html[data-g=flat] .cap.close:hover{background:var(--closehot);color:var(--glyphclosehot)}
html[data-g=flat] .cap.close:active{background:var(--closedown)}
html[data-g=flat][data-closeidle=true] .cap.close{background:var(--closetop)}
html[data-g=flat] .btn{border-radius:0}html[data-g=flat] .btn.primary{border:2px solid var(--btnbdrhot);padding:5px 15px}
html[data-g=flat] .tab{border-radius:0}
html[data-g=flat] .task .start{background:transparent;border:0;width:var(--startw);min-width:var(--startw);margin:0;height:var(--taskh);padding:0}
html[data-g=flat] .task .start:hover,html[data-g=flat] .task .tb:hover{background:#fff3}
html[data-g=flat] .task .tb{border-radius:0;border:0;border-bottom:2px solid var(--accent);background:#fff2;height:var(--taskh)}
html[data-g=fluent] .win{border-radius:var(--radius);box-shadow:0 12px 40px #0009}
html[data-g=fluent] .cap{background:transparent}
html[data-g=fluent] .cap:hover{background:var(--caphot)}html[data-g=fluent] .cap:active{background:var(--capdown)}
html[data-g=fluent] .cap.close:hover{background:var(--closehot);color:var(--glyphclosehot)}html[data-g=fluent] .cap.close{border-top-right-radius:var(--radius)}
html[data-g=fluent] .btn{border-radius:4px;box-shadow:0 1px 0 #0001}
html[data-g=fluent] .btn.primary{background:var(--accentfill);color:var(--accenttext);border-color:var(--accentfill)}
html[data-g=fluent] .btn.primary:hover{background:var(--accentfillhot);border-color:var(--accentfillhot)}
html[data-g=fluent] .btn.primary:active{background:var(--accentfilldown);border-color:var(--accentfilldown)}
html[data-g=fluent] input,html[data-g=fluent] select{border-radius:4px;border-bottom-color:var(--sh)}
html[data-g=fluent] .tab{border-radius:6px 6px 0 0}
html[data-g=fluent] .task{border-radius:0;backdrop-filter:blur(14px)}
html[data-g=fluent] .task .start{background:transparent;border:0;min-width:44px;height:40px;margin:0 2px;border-radius:6px}
html[data-g=fluent] .task .start:hover,html[data-g=fluent] .task .tb:hover{background:#8883}
html[data-g=fluent] .task .tb{border-radius:6px;border:0;border-bottom:3px solid var(--accent);background:#8882;height:40px}
@media (max-width:640px){
  .desk{padding:0 0 calc(var(--taskh) + 8px)}
  .win,.win.full{width:100%;border-radius:0!important;box-shadow:none;min-height:calc(100vh - var(--taskh))}
  .win{border-left:0;border-right:0}
  .titlebar .ttl{padding-right:100px}
  .client{padding:8px}.page{padding:10px}
  .tab{flex:1 1 auto;text-align:center;padding:8px 8px}
  .task .tb{min-width:0;flex:1}.task .tray .clk{display:none}
}
@media (prefers-reduced-motion:no-preference){.dot.on{animation:pulse 2.4s infinite}@keyframes pulse{50%{opacity:.45}}}
</style>
</head>
<body>
<div class="desk">
  <main class="win" id="win" aria-label="TF2C FastDL Cloud Control">
    <div class="titlebar" id="titlebar">
      <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><rect width="16" height="16" rx="3" fill="#c0392b"/><path d="M8 3v7m0 0L5.5 7.5M8 10l2.5-2.5M4 13h8" stroke="#fff" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <span class="ttl">TF2C FastDL Cloud Control</span>
      <div class="caps" id="caps">
        <button class="cap min" id="capMin" aria-label="Roll up window" title="Roll up"></button>
        <button class="cap max" id="capMax" aria-label="Toggle full width" title="Full width"></button>
        <button class="cap close" id="capClose" aria-label="Close" title="Close"></button>
      </div>
    </div>
    <div class="client" id="client">
      <div class="banner" id="banner"><span><b>TF2C FastDL</b> control panel &mdash; not a Roblox site or service.</span><button id="banX" aria-label="Dismiss">&times;</button></div>
      <div class="chips" id="chips" aria-live="polite">
        <span class="chip"><span class="dot" id="dCloud"></span><span id="tCloud">Cloud: connecting&hellip;</span></span>
        <span class="chip"><span class="dot" id="dApp"></span><span id="tApp">App: unknown</span></span>
        <span class="chip" id="tQueue">Queue: 0</span>
        <span class="chip" id="tLock"></span>
      </div>
      <div class="tabs" role="tablist" id="tabs">
        <button class="tab" role="tab" id="tab-send" aria-controls="p-send" aria-selected="true">Send</button>
        <button class="tab" role="tab" id="tab-queue" aria-controls="p-queue" aria-selected="false">Queue &amp; History</button>
        <button class="tab" role="tab" id="tab-themes" aria-controls="p-themes" aria-selected="false">Themes</button>
        <button class="tab" role="tab" id="tab-about" aria-controls="p-about" aria-selected="false">About</button>
      </div>
      <section class="page" role="tabpanel" id="p-send" aria-labelledby="tab-send">
        <div class="card">
          <h2>Add maps to the install queue</h2>
          <label for="mapIn">Map name(s), comma-separated</label>
          <div class="row"><input type="text" id="mapIn" placeholder="ctf_doublecross_day, pl_badwater" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="600"><button class="btn primary" id="mapGo">Add to queue</button></div>
          <p class="msg" id="mapMsg" role="status"></p>
        </div>
        <div class="card">
          <label for="srvSel">Target server</label>
          <div class="row"><select id="srvSel"></select></div>
          <p class="msg" id="srvMsg" role="status"></p>
        </div>
        <div class="card">
          <label for="metSel">Download method</label>
          <div class="row"><select id="metSel"></select></div>
          <p class="msg" id="metMsg" role="status"></p>
        </div>
      </section>
      <section class="page" role="tabpanel" id="p-queue" aria-labelledby="tab-queue" hidden>
        <div class="card">
          <div class="listhead"><h2>Waiting for the app</h2><button class="btn small" id="qClear">Clear queue</button></div>
          <div class="list" id="qList"></div>
        </div>
        <div class="card">
          <div class="listhead"><h2>History</h2><button class="btn small" id="hClear">Clear history</button></div>
          <div class="list" id="hList"></div>
        </div>
      </section>
      <section class="page" role="tabpanel" id="p-themes" aria-labelledby="tab-themes" hidden>
        <h2>Windows looks</h2>
        <p class="hint" style="margin:0 0 10px">Pick a look: this page changes right away and the desktop app switches too (when &ldquo;Sync theme&rdquo; is on in its settings). Palettes are the exact colours of Run_without_admin.</p>
        <div class="grid" id="grid"></div>
        <p class="msg" id="thMsg" role="status"></p>
      </section>
      <section class="page" role="tabpanel" id="p-about" aria-labelledby="tab-about" hidden>
        <h2>About this panel</h2>
        <dl class="kv" id="kv"></dl>
        <p class="hint" id="lockHint"></p>
        <div class="row" style="margin-top:10px" id="outRow"></div>
      </section>
    </div>
  </main>
</div>
<nav class="task" id="task" aria-label="Taskbar"></nav>
<script>
(function(){
'use strict';
var DATA=__THEMES_JSON__,T=DATA.themes,ORDER=DATA.order,VERSION='__VERSION__';
var $=function(id){return document.getElementById(id)};
var root=document.documentElement,curKey='Win7',lastState=null,busy={},LS=null;
try{LS=window.localStorage}catch(e){}
function ls(k,v){try{if(v===undefined)return LS&&LS.getItem(k);LS&&LS.setItem(k,v)}catch(e){}}
function px(pt){return Math.round(pt*96/72*10)/10}
function col(c,d){return(c&&String(c).length)?c:(d||'transparent')}
function grad(cols,pos,angle,dflt){
  if(!cols||!cols.length)return dflt||'transparent';
  if(cols.length===1)return cols[0];
  var st=[],i,n=cols.length;
  for(i=0;i<n;i++){var p=(pos&&pos.length===n)?pos[i]:i/(n-1);st.push(cols[i]+' '+(Math.round(p*1000)/10)+'%')}
  return'linear-gradient('+(angle===0?90:180)+'deg,'+st.join(',')+')';
}
function fam(n){return"'"+n+"',"+(/mono|courier/i.test(n)?'monospace':'Segoe UI,Tahoma,system-ui,sans-serif')}
function svg(kind,sw,fill){
  var s='<svg viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="'+sw+'" stroke-linecap="square">';
  if(kind==='min')s+='<path d="M1 8.5h8"/>';
  if(kind==='max')s+='<rect x="1" y="1" width="8" height="8"/>';
  if(kind==='close')s+='<path d="M1 1l8 8M9 1L1 9"/>';
  if(kind==='arrow')s='<svg viewBox="0 0 10 10" aria-hidden="true" fill="currentColor"><path d="M1 3h8L5 8z"/>';
  if(kind==='sys')s='<svg viewBox="0 0 10 10" aria-hidden="true" fill="currentColor"><rect x="1" y="4" width="8" height="2"/>';
  return s+'</svg>';
}
function flagSvg(mono,color){
  var c=mono?[color,color,color,color]:['#f25022','#7fba00','#00a4ef','#ffb900'];
  return '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M1 3q4-2 7 0v6q-3-2-7 0z" fill="'+c[0]+'"/><path d="M9 3q3 2 7 0v6q-4 2-7 0z" fill="'+c[1]+'"/><path d="M1 10q4-2 7 0v6q-3-2-7 0z" fill="'+c[2]+'"/><path d="M9 10q3 2 7 0v6q-4 2-7 0z" fill="'+c[3]+'"/></svg>';
}
function squares(color){var r='<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="'+color+'">';r+='<rect x="1" y="1" width="7.5" height="7.5"/><rect x="9.5" y="1" width="7.5" height="7.5"/><rect x="1" y="9.5" width="7.5" height="7.5"/><rect x="9.5" y="9.5" width="7.5" height="7.5"/></svg>';return r}
function set(n,v){root.style.setProperty('--'+n,v)}

function applyTheme(key,quiet){
  var p=T[key];if(!p)return;curKey=key;ls('tf2c_theme',key);
  var st=p.Style,g=(st==='win31'||st==='classic')?'classic':st;
  root.setAttribute('data-style',st);root.setAttribute('data-g',g);root.setAttribute('data-closeidle',p.CloseIdle?'true':'false');
  set('desktop',p.Desktop);set('face',p.Face);set('page',p.Page);set('ctl',p.Ctl);set('text',p.Text);set('border',p.Border);set('pborder',p.PageBorder);
  set('sel',p.Sel);set('seltext',p.SelText||'#fff');set('head',p.Head);set('accent',p.Accent);
  set('hi',p.Hi);set('lt',p.Lt);set('sh',p.Sh);set('dk',p.Dk);set('frame',p.Frame);set('framedark',p.FrameDark);
  set('titlebg',grad(p.Title,p.TitlePos,p.TitleAngle));set('titletext',p.TitleText);
  set('titleshadow',p.TitleShadow?'1px 1px 0 '+p.TitleShadow:'none');
  set('cap',p.Cap+'px');set('bord',p.Bord+'px');set('radius',p.Radius+'px');set('btnrad',p.BtnRad+'px');
  set('ui',fam(p.UIName));set('uisize',px(p.UISize)+'px');set('titlefont',fam(p.TitleName));set('titlesize',px(p.TitleSize)+'px');set('titleweight',p.TitleBold?'700':'400');
  set('btn',grad(p.BtnCols,p.BtnPos,90,p.Face));set('btnhot',grad(p.BtnHotCols,p.BtnHotPos,90,p.Face));set('btndown',grad(p.BtnDownCols,p.BtnDownPos,90,p.Face));
  set('btnbdr',col(p.BtnBdr,p.Border));set('btnbdrhot',col(p.BtnBdrHot,p.Accent));set('btnbdrdown',col(p.BtnBdrDown,p.Accent));
  set('hover',col(p.Hover));set('glow',col(p.Glow,p.Accent));
  set('accentfill',col(p.AccentFill));set('accentfillhot',col(p.AccentFillHot));set('accentfilldown',col(p.AccentFillDown));set('accenttext',col(p.AccentText,'#fff'));
  set('tabfill',p.TabFill);set('tabsel',p.TabFillSel);set('tabhot',p.TabFillHot);set('tabborder',p.TabBorder);set('tabhi',col(p.TabHi,p.TabBorder));
  set('hdrline',col(p.HdrLine,p.Border));
  set('chkborder',p.ChkBorder);set('chkfill',p.ChkFill);set('chkmark',p.ChkMark);
  set('taskh',p.TaskH+'px');set('taskbg',grad(p.Task,p.TaskPos,90));set('taskline',col(p.TaskLine));set('tasktext',p.TaskText);
  set('startbg','linear-gradient(180deg,'+col(p.Start0,'#fff')+','+col(p.Start1,'#ccc')+')');set('startborder',col(p.StartBorder));
  set('s0',col(p.Start0,'#8EDBFF'));set('s1',col(p.Start1,'#2F86D8'));set('s2',col(p.Start2,'#103E7A'));
  set('logocol',col(p.LogoCol,'#fff'));set('startw',p.StartW+'px');
  set('startcol',col(p.StartTextCol,p.TaskText));
  set('captop',col(p.CapTop,p.Frame));set('capbot',col(p.CapBot,p.Frame));set('glyph',col(p.Glyph,p.TitleText));
  set('closetop',col(p.CloseTop,'#c0392b'));set('closebot',col(p.CloseBot,p.CloseTop||'#c0392b'));set('glyphclose',col(p.GlyphClose,p.Glyph));
  set('caphot',col(p.CapHot,'#ddd'));set('capdown',col(p.CapDown,'#bbb'));set('closehot',col(p.CloseHot,'#e81123'));set('closedown',col(p.CloseDown,'#f1707a'));set('glyphclosehot',col(p.GlyphCloseHot,'#fff'));
  set('bwmin',p.BtnWMin+'px');set('bwmax',p.BtnWMax+'px');set('bwclose',p.BtnWClose+'px');set('bh',p.BtnH+'px');
  set('btop',p.BtnTop+'px');set('bright',p.BtnRight+'px');set('bgapc',(g==='classic'||g==='luna'||g==='aero'?p.BtnGapC:0)+'px');
  set('glyphfx',p.GlyphShadow&&st==='aero'?'drop-shadow(0 1px 0 '+p.GlyphShadow+')':'none');
  var sw=(g==='flat'||g==='fluent')?1:2;
  var mono=(g==='mono');
  $('capMin').innerHTML=mono?svg('arrow'):svg('min',sw);
  $('capMax').innerHTML=svg('max',sw);
  $('capClose').innerHTML=mono?svg('sys'):svg('close',sw);
  $('capMax').style.display=mono?'none':'';
  buildTaskbar(p,g);
  if(document.title.indexOf('TF2C')!==0)document.title='TF2C FastDL Cloud Control';
  var tiles=document.querySelectorAll('.tile');for(var i=0;i<tiles.length;i++)tiles[i].setAttribute('aria-pressed',tiles[i].getAttribute('data-k')===key?'true':'false');
}
function buildTaskbar(p,g){
  var k=p.StartKind,h='',tb=$('task');
  tb.className='task'+(k==='logo11'?' center':'');
  if(k==='classic')h='<button class="start" aria-label="Start">'+flagSvg(false)+'<span>'+(p.StartText||'Start')+'</span></button>';
  else if(k==='xp')h='<button class="start" aria-label="Start">'+flagSvg(false)+'<span>'+(p.StartText||'start')+'</span></button>';
  else if(k==='orb')h='<button class="start" aria-label="Start">'+flagSvg(false)+'</button>';
  else if(k==='logo'||k==='logo11')h='<button class="start" aria-label="Start">'+squares(col(p.LogoCol,'#fff'))+'</button>';
  else h='<button class="start" aria-label="Menu"><span>'+(p.StartText||'Menu')+'</span></button>';
  h+='<button class="tb" id="tbApp">TF2C FastDL</button><div class="grow"></div><div class="tray"><span id="trayDot" class="dot"></span><span class="clk" id="clk"></span></div>';
  tb.innerHTML=h;
  var a=$('tbApp');if(a)a.onclick=function(){$('win').classList.toggle('rolled')};
  tick();
}
function tick(){var c=$('clk');if(c){var d=new Date();c.textContent=('0'+d.getHours()).slice(-2)+':'+('0'+d.getMinutes()).slice(-2)}}
setInterval(tick,15000);

/* ---------- helpers ---------- */
function api(path,body){
  var o={method:body?'POST':'GET',credentials:'same-origin',cache:'no-store',headers:{}};
  if(body){o.headers['Content-Type']='application/json';o.body=JSON.stringify(body)}
  return fetch(path,o).then(function(r){
    if(r.status===401){location.href='/login';throw new Error('auth')}
    return r.json().then(function(j){if(!r.ok)throw new Error(j&&j.error||('HTTP '+r.status));return j});
  });
}
function msg(id,text,cls){var e=$(id);e.textContent=text||'';e.className='msg'+(cls?' '+cls:'')}
function ago(ts,now){var s=Math.max(0,Math.round(((now||Date.now())-ts)/1000));if(s<5)return'just now';if(s<60)return s+'s ago';var m=Math.round(s/60);if(m<60)return m+' min ago';var h=Math.round(m/60);if(h<24)return h+' h ago';return Math.round(h/24)+' d ago'}
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e}
var STL={queued:'queued',sent:'sent to app',done:'installed',exists:'already had',missing:'not found',error:'error',removed:'removed',cancelled:'cancelled'};

/* ---------- render ---------- */
function fillSelect(sel,items,val){
  if(sel.getAttribute('data-n')!==String(items.length)){sel.innerHTML='';items.forEach(function(x){var o=el('option');o.value=x;o.textContent=x;sel.appendChild(o)});sel.setAttribute('data-n',String(items.length))}
  if(document.activeElement!==sel&&!busy[sel.id])sel.value=val;
}
function render(s){
  lastState=s;
  $('dCloud').className='dot on';$('tCloud').textContent='Cloud: online ('+s.version+')';
  var a=s.app;
  $('dApp').className='dot '+(a.online?'on':'off');
  $('tApp').textContent=a.online?('App: online'+(a.server?' \u00b7 '+a.server:'')):(a.ageSec===null?'App: not seen yet':'App: offline ('+ago(Date.now()-a.ageSec*1000)+')');
  var tr=$('trayDot');if(tr)tr.className='dot '+(a.online?'on':'off');
  $('tQueue').textContent='Queue: '+s.queue.length;
  $('tLock').textContent=s.locked?'\ud83d\udd12 Login on':'\ud83d\udd13 Open mode';
  fillSelect($('srvSel'),s.servers,s.selServer);fillSelect($('metSel'),s.methods,s.selMethod);
  var q=$('qList');q.innerHTML='';
  if(!s.queue.length)q.appendChild(el('div','empty','Nothing waiting. Add a map on the Send tab.'));
  s.queue.forEach(function(it){
    var r=el('div','item');r.appendChild(el('span','n',it.name));r.appendChild(el('span','t',ago(it.ts,s.now)));
    var b=el('button','btn small','Remove');b.onclick=function(){api('/api/queue/remove',{id:it.id}).then(refresh).catch(function(){})};
    r.appendChild(b);q.appendChild(r);
  });
  var h=$('hList');h.innerHTML='';
  if(!s.history.length)h.appendChild(el('div','empty','No history yet.'));
  s.history.forEach(function(it){
    var r=el('div','item');r.appendChild(el('span','n',it.map));
    if(it.msg){var m=el('span','t',it.msg);m.title=it.msg;m.style.maxWidth='34%';m.style.overflow='hidden';m.style.textOverflow='ellipsis';r.appendChild(m)}
    r.appendChild(el('span','t',ago(it.ts,s.now)));r.appendChild(el('span','badge b-'+it.state,STL[it.state]||it.state));h.appendChild(r);
  });
  var kv=$('kv');kv.innerHTML='';
  [['Panel version',s.version],['Login',s.locked?'required (ACCESS_TOKEN is set)':'not required (open mode)'],['Desktop app',a.online?'online, '+(a.ver||'?'):'offline'],
   ['App server',a.server||'\u2014'],['App method',a.method||'\u2014'],['App theme',a.theme||'\u2014'],['Poll address','/poll (every few seconds, from the app)']].forEach(function(r){kv.appendChild(el('dt','',r[0]));kv.appendChild(el('dd','',r[1]))});
  $('lockHint').textContent=s.locked?'The desktop app must send the same value in Settings \u2192 Access token.':'To lock this panel: on Render open Environment, add ACCESS_TOKEN with a long password, redeploy, then put the same value in the app\u2019s Settings \u2192 Access token.';
  var o=$('outRow');o.innerHTML='';if(s.locked){var lo=el('a','btn','Log out');lo.href='/logout';lo.style.textDecoration='none';lo.style.display='inline-block';o.appendChild(lo)}
}
function refresh(){return api('/api/state').then(function(s){render(s)}).catch(function(e){
  if(e&&e.message==='auth')return;$('dCloud').className='dot off';$('tCloud').textContent='Cloud: offline / waking up\u2026'});}

/* ---------- actions ---------- */
function addMaps(){
  var v=$('mapIn').value.trim();if(!v){msg('mapMsg','Type a map name first.','bad');return}
  var b=$('mapGo');b.disabled=true;msg('mapMsg','Sending\u2026');
  api('/api/map',{maps:v}).then(function(r){
    var t=[];if(r.ok.length){t.push('Queued: '+r.ok.join(', '));$('mapIn').value=''}
    if(r.rejected.length)t.push('Rejected: '+r.rejected.join(', ')+' (letters, digits, _ - . + only)');
    if(!r.ok.length&&!r.rejected.length)t.push('Already in the queue.');
    msg('mapMsg',t.join('  '),r.rejected.length?'bad':'good');refresh();
  }).catch(function(e){msg('mapMsg','Failed: '+e.message,'bad')}).then(function(){b.disabled=false});
}
$('mapGo').onclick=addMaps;
$('mapIn').addEventListener('keydown',function(e){if(e.key==='Enter')addMaps()});
function wireSel(id,path,out){
  var s=$(id);s.addEventListener('change',function(){
    busy[id]=true;msg(out,'Sending\u2026');
    api(path,{name:s.value}).then(function(){msg(out,'\u2713 Sent to the app: '+s.value,'good')}).catch(function(e){msg(out,'Failed: '+e.message,'bad')}).then(function(){busy[id]=false;refresh()});
  });
}
wireSel('srvSel','/api/server','srvMsg');wireSel('metSel','/api/method','metMsg');
$('qClear').onclick=function(){api('/api/queue/clear',{}).then(refresh).catch(function(){})};
$('hClear').onclick=function(){api('/api/history/clear',{}).then(refresh).catch(function(){})};

/* ---------- tabs ---------- */
var TABS=['send','queue','themes','about'];
function showTab(n){
  TABS.forEach(function(t){var on=t===n;$('tab-'+t).setAttribute('aria-selected',on?'true':'false');$('tab-'+t).tabIndex=on?0:-1;$('p-'+t).hidden=!on});
  ls('tf2c_tab',n);
}
TABS.forEach(function(t,i){
  var b=$('tab-'+t);b.onclick=function(){showTab(t)};
  b.addEventListener('keydown',function(e){
    var d=e.key==='ArrowRight'?1:e.key==='ArrowLeft'?-1:0;if(!d)return;
    var n=TABS[(i+d+TABS.length)%TABS.length];showTab(n);$('tab-'+n).focus();e.preventDefault();
  });
});

/* ---------- themes grid ---------- */
function buildGrid(){
  var g=$('grid');g.innerHTML='';
  ORDER.forEach(function(k){
    var p=T[k],b=el('button','tile');b.setAttribute('data-k',k);b.setAttribute('aria-pressed','false');
    var m=el('div','mini');m.style.background=p.Desktop;
    var mt=el('div','mt');mt.style.background=grad(p.Title,p.TitlePos,p.TitleAngle);mt.appendChild(el('i'));mt.appendChild(el('i'));
    var mb=el('div','mb');mb.style.background=p.Face;
    var bt=el('b');bt.style.background=(p.BtnCols&&p.BtnCols[0])||p.Face;bt.style.borderColor=p.BtnBdr||p.Border;
    var tx=el('s');tx.style.background=p.Text;
    mb.appendChild(bt);mb.appendChild(tx);m.appendChild(mt);m.appendChild(mb);
    var nm=el('span','nm',p.Name),yr=el('span','yr',(p.Year?p.Year+' \u00b7 ':'')+p.Look);
    b.appendChild(m);b.appendChild(nm);b.appendChild(yr);b.title=p.Note||p.Name;
    b.onclick=function(){applyTheme(k);msg('thMsg','Look: '+p.Name+' ('+(p.Note||'')+')');api('/api/theme',{key:k}).then(function(){msg('thMsg','\u2713 '+p.Name+' \u2014 sent to the app too. '+(p.Note||''),'good')}).catch(function(e){msg('thMsg','Saved here only: '+e.message,'bad')})};
    g.appendChild(b);
  });
}

/* ---------- window buttons / banner ---------- */
$('capMin').onclick=function(){$('win').classList.toggle('rolled')};
$('capMax').onclick=function(){$('win').classList.toggle('full')};
$('capClose').onclick=function(){if(lastState&&lastState.locked)location.href='/logout';else $('win').classList.toggle('rolled')};
if(ls('tf2c_banner')==='0')$('banner').style.display='none';
$('banX').onclick=function(){$('banner').style.display='none';ls('tf2c_banner','0')};

var saved=ls('tf2c_theme');if(!saved||!T[saved])saved='Win7';
buildGrid();applyTheme(saved);
var st=ls('tf2c_tab');showTab(TABS.indexOf(st)>=0?st:'send');
var srvTheme=null;
function loop(){api('/api/state').then(function(s){
  /* the server's theme is the shared one: take it on first load and whenever it changes elsewhere */
  if(srvTheme===null||s.theme!==srvTheme){if(s.theme!==curKey)applyTheme(s.theme)}
  srvTheme=s.theme;render(s);
}).catch(function(e){if(e&&e.message!=='auth'){$('dCloud').className='dot off';$('tCloud').textContent='Cloud: offline / waking up\u2026'}})}
loop();setInterval(loop,3000);
})();
</script>
</body>
</html>
`;
const LOGIN = String.raw`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TF2C FastDL - Sign in</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#1E4B7A;font:14px/1.4 'Segoe UI',Tahoma,system-ui,sans-serif;color:#000;padding:16px}
.win{width:min(380px,100%);background:#A6C4E6;border:1px solid #34495E;border-radius:7px 7px 0 0;box-shadow:0 8px 28px #0008}
.tb{height:30px;background:linear-gradient(180deg,#CFE0F3,#B2CDEB 48%,#9ABBE2 52%,#A6C4E6);display:flex;align-items:center;padding:0 10px;text-shadow:0 0 8px #fff,0 0 4px #fff}
.cl{margin:0 6px 6px;background:#F0F0F0;border:1px solid #898C95;padding:18px}
h1{font-size:16px;margin:0 0 4px;color:#1E3287}p{margin:0 0 12px;font-size:12px}
input{width:100%;padding:8px;border:1px solid #ABADB3;font:inherit;margin:0 0 12px}input:focus{outline:2px solid #3C7FB1}
button{width:100%;padding:8px;font:inherit;font-weight:700;border:1px solid #3C7FB1;border-radius:3px;background:linear-gradient(#EAF6FD,#BEE6FD 50%,#A7D9F5);cursor:pointer}
.err{color:#b00020;font-weight:600}
</style></head><body>
<form class="win" method="post" action="/login" id="f">
<div class="tb">TF2C FastDL - Sign in</div>
<div class="cl"><h1>Control panel is locked</h1><p>Enter the access password (the ACCESS_TOKEN set on the server). There is no sign-up: this panel has one owner.</p>
__ERR__
<label for="pw" style="font-weight:600;display:block;margin-bottom:4px">Password</label>
<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Sign in</button></div></form>
<script>
document.getElementById('f').addEventListener('submit',function(e){
  e.preventDefault();var pw=document.getElementById('pw').value;
  fetch('/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({password:pw})})
  .then(function(r){if(r.ok){location.href='/app'}else if(r.status===429){location.reload()}else{var m=document.querySelector('.err');if(!m){m=document.createElement('p');m.className='err';document.querySelector('.cl p').after(m)}m.textContent='Wrong password.'}})
  .catch(function(){});
});
</script></body></html>
`;

function pageHtml() { return PAGE.replace('__THEMES_JSON__', function () { return JSON.stringify(THEMES); }).replace('__VERSION__', VERSION); }

// ----------------------------------------------------------------------------- routes
function route(req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  const ip = clientIp(req);

  if (m === 'GET' && (p === '/' )) { res.writeHead(302, { Location: '/app' }); return res.end(); }

  if (m === 'GET' && p === '/health') return send(res, 200, 'ok');

  // ---- login / logout
  if (p === '/login' && m === 'GET') return html(res, LOGIN.replace('__ERR__', ''));
  if (p === '/login' && m === 'POST') {
    if (limited(ip, 'login', 8)) return send(res, 429, 'Too many tries. Wait a minute.');
    return readJson(req, function (err, body) {
      const pw = body && typeof body.password === 'string' ? body.password : '';
      if (TOKEN && timingSafeEq(pw, TOKEN)) {
        const ck = 'tf2c_session=' + encodeURIComponent(makeSession()) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=1209600' + (isHttps(req) ? '; Secure' : '');
        if (String(req.headers.accept || '').indexOf('application/json') >= 0) return send(res, 200, '{"ok":true}', 'application/json', { 'Set-Cookie': ck });
        return send(res, 302, '', 'text/plain', { 'Set-Cookie': ck, Location: '/app' });
      }
      if (String(req.headers.accept || '').indexOf('application/json') >= 0) return json(res, 401, { error: 'wrong' });
      return html(res, LOGIN.replace('__ERR__', '<p class="err">Wrong password.</p>'));
    }, true);
  }
  if (p === '/logout') {
    return send(res, 302, '', 'text/plain', { 'Set-Cookie': 'tf2c_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0', Location: '/login' });
  }

  // ---- the panel
  if (m === 'GET' && p === '/app') {
    if (!panelAuthed(req, u)) { res.writeHead(302, { Location: '/login' }); return res.end(); }
    return html(res, pageHtml());
  }

  // ---- panel API (cookie)
  if (p.indexOf('/api/') === 0) {
    if (!panelAuthed(req, u)) return json(res, 401, { error: 'auth' });
    if (m === 'GET' && p === '/api/state') return json(res, 200, publicState());
    if (m !== 'POST') return json(res, 405, { error: 'method' });
    if (limited(ip, 'api', 120)) return json(res, 429, { error: 'slow down' });
    return readJson(req, function (err, b) {
      if (err || !b) return json(res, 400, { error: 'bad request' });
      if (p === '/api/map') {
        const parts = String(b.maps || '').split(/[,;\n]+/);
        const ok = [], bad = [];
        parts.forEach(function (raw) {
          if (!String(raw).trim()) return;
          const n = cleanMap(raw);
          if (!n) { bad.push(String(raw).trim().slice(0, 40)); return; }
          if (state.queue.some(function (q) { return q.name.toLowerCase() === n.toLowerCase(); })) return;
          if (state.queue.length >= 50) { bad.push(n + ' (queue full)'); return; }
          const h = addHistory(n, 'queued');
          state.queue.push({ id: h.id, name: n, ts: Date.now() });
          ok.push(n);
        });
        return json(res, 200, { ok: ok, rejected: bad });
      }
      if (p === '/api/server') {
        if (SERVERS.indexOf(b.name) < 0) return json(res, 400, { error: 'unknown server' });
        state.selServer = b.name; state.pendingServer = b.name; persist();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/method') {
        if (METHODS.indexOf(b.name) < 0) return json(res, 400, { error: 'unknown method' });
        state.selMethod = b.name; state.pendingMethod = b.name; persist();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/theme') {
        if (!THEMES.themes[b.key]) return json(res, 400, { error: 'unknown theme' });
        state.theme = b.key; state.pendingTheme = b.key; persist();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/queue/remove') {
        const id = Number(b.id);
        const i = state.queue.findIndex(function (q) { return q.id === id; });
        if (i >= 0) {
          const q = state.queue.splice(i, 1)[0];
          const h = state.history.find(function (x) { return x.id === q.id; });
          if (h) { h.state = 'removed'; h.ts = Date.now(); }
          persist();
        }
        return json(res, 200, { ok: true });
      }
      if (p === '/api/queue/clear') {
        state.queue.forEach(function (q) {
          const h = state.history.find(function (x) { return x.id === q.id; });
          if (h) { h.state = 'removed'; h.ts = Date.now(); }
        });
        state.queue = []; persist();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/history/clear') {
        state.history = state.history.filter(function (h) { return h.state === 'queued' || h.state === 'sent'; });
        persist();
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    });
  }

  // ---- desktop app: one combined poll
  if (m === 'GET' && p === '/poll') {
    if (!appAuthed(req, u)) return send(res, 401, 'locked');
    state.app.lastSeen = Date.now();
    state.app.ver = String(u.searchParams.get('v') || '').slice(0, 16);
    state.app.server = String(u.searchParams.get('server') || '').slice(0, 40);
    state.app.method = String(u.searchParams.get('method') || '').slice(0, 40);
    state.app.theme = String(u.searchParams.get('theme') || '').slice(0, 20);
    const lines = ['ok=1', 'ver=' + VERSION];
    state.queue.splice(0).forEach(function (q) {
      lines.push('map=' + q.name);
      const h = state.history.find(function (x) { return x.id === q.id; });
      if (h) { h.state = 'sent'; h.ts = Date.now(); }
    });
    if (state.pendingServer) { lines.push('server=' + state.pendingServer); state.pendingServer = ''; }
    if (state.pendingMethod) { lines.push('method=' + state.pendingMethod); state.pendingMethod = ''; }
    if (state.pendingTheme) { lines.push('theme=' + state.pendingTheme); state.pendingTheme = ''; }
    persist();
    return send(res, 200, lines.join('\n') + '\n');
  }

  // ---- desktop app: result report
  if (m === 'POST' && p === '/report') {
    if (!appAuthed(req, u)) return send(res, 401, 'locked');
    return readJson(req, function (err, b) {
      if (err || !b) return send(res, 400, 'bad');
      const n = cleanMap(b.map);
      const st = ['done', 'exists', 'missing', 'error', 'cancelled'].indexOf(b.state) >= 0 ? b.state : '';
      if (!n || !st) return send(res, 400, 'bad');
      const h = state.history.find(function (x) { return x.map.toLowerCase() === n.toLowerCase() && (x.state === 'sent' || x.state === 'queued'); });
      const msg = String(b.msg || '').replace(/[\r\n]+/g, ' ').slice(0, 120);
      if (h) { h.state = st; h.ts = Date.now(); h.msg = msg; persist(); } else { addHistory(n, st, msg); }
      return send(res, 200, 'ok');
    });
  }

  // ---- legacy endpoints for the old v2.1 app (read-and-clear mailboxes)
  if (m === 'GET' && (p === '/map/check' || p === '/server/check' || p === '/app/check' || p === '/bat/check')) {
    if (!appAuthed(req, u)) return send(res, 401, 'locked');
    if (p === '/bat/check') return send(res, 200, VERSION);
    state.app.lastSeen = Date.now();
    if (p === '/map/check') {
      const q = state.queue.shift();
      if (!q) return send(res, 200, '');
      const h = state.history.find(function (x) { return x.id === q.id; });
      if (h) { h.state = 'sent'; h.ts = Date.now(); }
      return send(res, 200, q.name);
    }
    if (p === '/server/check') { const v = state.pendingServer; state.pendingServer = ''; return send(res, 200, v); }
    const v = state.pendingMethod; state.pendingMethod = ''; return send(res, 200, v);
  }

  return send(res, 404, 'Not found');
}

const server = http.createServer(function (req, res) {
  try { route(req, res); } catch (e) {
    try { send(res, 500, 'Server error'); } catch (e2) { /* ignore */ }
    console.error(e);
  }
});
server.requestTimeout = 15000;
server.listen(PORT, function () {
  console.log('TF2C FastDL bridge ' + VERSION + ' on port ' + PORT + (TOKEN ? ' (login required)' : ' (OPEN - set ACCESS_TOKEN to lock)'));
});
