const http = require('http');
const fs = require('fs');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_USERNAME = (process.env.OWNER_TELEGRAM_USERNAME || 'michichies').replace('@', '').toLowerCase();
const DB = '/tmp/commissions.json';
const STATUSES = ['awaiting_deposit', 'in_queue', 'in_progress', 'ready', 'completed', 'cancelled'];

let state = { ownerChatId: process.env.OWNER_CHAT_ID || null, commissions: [], pendingNotices: [], offset: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(DB, 'utf8')) }; } catch (e) {}
if (!Array.isArray(state.commissions)) state.commissions = [];
if (!Array.isArray(state.pendingNotices)) state.pendingNotices = [];

const save = () => { try { fs.writeFileSync(DB, JSON.stringify(state)); } catch (e) {} };
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const cleanUsername = (s) => String(s || '').trim().replace(/^@+/, '').replace(/\s+/g, '');
const validUsername = (s) => /^[A-Za-z0-9_]{3,32}$/.test(s);
const usernameOf = (c) => cleanUsername(c.telegram || c.id);
const profileLink = (username) => `https://t.me/${cleanUsername(username)}`;
const clickable = (username) => `<a href="${profileLink(username)}">@${esc(cleanUsername(username))}</a>`;
const messageButton = (username) => ({
  inline_keyboard: [[{ text: `Message @${cleanUsername(username)}`, url: profileLink(username) }]],
});

async function tg(method, body) {
  if (!TOKEN) return null;
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return r.json().catch(() => null);
}

async function send(chatId, text, extra) {
  return tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(extra || {}) });
}

async function sendPhoto(chatId, buffer, mimeType, caption, username) {
  if (!TOKEN) return null;
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('photo', new Blob([buffer], { type: mimeType }), 'deposit-screenshot.jpg');
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  form.append('reply_markup', JSON.stringify(messageButton(username)));
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, { method: 'POST', body: form });
  return r.json().catch(() => null);
}

function findCommission(key) {
  const wanted = cleanUsername(key).toLowerCase();
  // Latest order for that Telegram username wins. Old random IDs still work.
  for (let i = state.commissions.length - 1; i >= 0; i--) {
    const c = state.commissions[i];
    if (usernameOf(c).toLowerCase() === wanted || String(c.id).toLowerCase() === wanted) return c;
  }
  return null;
}

function summary(c, heading) {
  const username = usernameOf(c);
  return `${heading || 'New commission request'}: ${clickable(username)}\n` +
    `Name: ${esc(c.name)}\nContact: ${esc(c.contact)}\nTelegram: ${clickable(username)}\n` +
    `Tier: ${esc(c.tier)} (S$${esc(c.total)})\nPokemon/theme: ${esc(c.pokemonOrTheme)}\nNotes: ${esc(c.notes || '-')}\n` +
    `Deposit: S$10 PayNow, balance S$${esc(c.balance)}\nStatus: ${esc(c.status)}\n` +
    `Deposit screenshot: ${c.screenshotReceivedAt ? 'received' : 'not yet'}\n\n` +
    `Tap @${esc(username)} above, or the button below, to message them.\n` +
    `Update status: /status @${esc(username)} in_progress\n` +
    `Statuses: ${STATUSES.join(', ')}`;
}

async function notifyOwnerSummary(c, heading) {
  if (state.ownerChatId) {
    await send(state.ownerChatId, summary(c, heading), { reply_markup: messageButton(usernameOf(c)) });
    return true;
  }
  state.pendingNotices.push({ type: 'summary', username: usernameOf(c), heading: heading || 'New commission request' });
  save();
  return false;
}

async function notifyOwnerScreenshot(c, buffer, mimeType) {
  const username = usernameOf(c);
  const caption = `Deposit screenshot received: ${clickable(username)}\n` +
    `Name: ${esc(c.name)}\nTier: ${esc(c.tier)} (S$${esc(c.total)}), balance S$${esc(c.balance)}\n` +
    `Pokemon/theme: ${esc(c.pokemonOrTheme)}\n\n` +
    `Tap @${esc(username)} above, or the button below, to message them and confirm.\n` +
    `After checking PayNow: /status @${esc(username)} in_queue`;
  if (state.ownerChatId) {
    const result = await sendPhoto(state.ownerChatId, buffer, mimeType, caption, username);
    if (result && result.ok) return true;
    // Fall back to a text prompt so Michelle still hears about it.
    await send(state.ownerChatId, `${caption}\n\n(The screenshot image could not be attached by Telegram, please ask the customer to resend it.)`, { reply_markup: messageButton(username) });
    return true;
  }
  state.pendingNotices.push({
    type: 'screenshot', username, caption,
    screenshot: `data:${mimeType};base64,${buffer.toString('base64')}`,
  });
  save();
  return false;
}

async function flushPendingNotices() {
  if (!state.ownerChatId || !state.pendingNotices.length) return;
  const pending = state.pendingNotices.splice(0, state.pendingNotices.length);
  save();
  for (const notice of pending) {
    if (notice.type === 'screenshot' && notice.screenshot) {
      const match = notice.screenshot.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match) await sendPhoto(state.ownerChatId, Buffer.from(match[2], 'base64'), match[1], notice.caption, notice.username);
    } else {
      const c = findCommission(notice.username);
      if (c) await send(state.ownerChatId, summary(c, notice.heading), { reply_markup: messageButton(usernameOf(c)) });
    }
  }
}

async function poll() {
  while (true) {
    try {
      if (!TOKEN) { await new Promise((r) => setTimeout(r, 5000)); continue; }
      const r = await tg('getUpdates', { offset: state.offset, timeout: 25 });
      if (!r || !r.ok) await new Promise((resolve) => setTimeout(resolve, 3000));
      if (r && r.ok) {
        for (const u of r.result) {
          state.offset = u.update_id + 1;
          const m = u.message;
          if (!m || !m.text) continue;
          const chat = m.chat.id;
          const user = ((m.from && m.from.username) || '').toLowerCase();
          const text = m.text.trim();

          if (user === OWNER_USERNAME) {
            const firstContact = !state.ownerChatId;
            state.ownerChatId = chat;
            save();
            await flushPendingNotices();
            const parts = text.split(/\s+/);
            if (parts[0] === '/status' && parts[1] && parts[2]) {
              const c = findCommission(parts[1]);
              const status = parts[2].toLowerCase();
              if (!STATUSES.includes(status)) {
                await send(chat, `That status is not one I know. Use one of: ${STATUSES.join(', ')}`);
              } else if (c) {
                c.status = status;
                c.history = c.history || [];
                c.history.push({ status, at: new Date().toISOString() });
                save();
                await send(chat, `Updated ${clickable(usernameOf(c))} to ${esc(status)}`, { reply_markup: messageButton(usernameOf(c)) });
                if (c.customerChatId) {
                  await send(c.customerChatId, `Ricey update: your commission is now ${esc(status.replaceAll('_', ' '))}. Thank you for your patience!`);
                }
              } else {
                await send(chat, 'Commission not found. Use their Telegram username, for example /status @username in_progress');
              }
            } else if (text === '/list') {
              await send(chat, state.commissions.length
                ? state.commissions.map((c) => `${clickable(usernameOf(c))} ${esc(c.name)} ${esc(c.tier)} ${esc(c.status)}${c.screenshotReceivedAt ? ' (screenshot received)' : ''}`).join('\n')
                : 'No commissions yet');
            } else {
              await send(chat, `${firstContact ? 'Connected! ' : ''}Hello Michelle! I will prompt you here when a commission form is submitted, with a tappable customer username and their deposit screenshot. Use /list to see commissions, /status @username STATUS to update a customer.`);
            }
          } else {
            const start = text.match(/^\/start\s+(\S+)/);
            if (start) {
              const c = findCommission(start[1]);
              if (c) {
                c.customerChatId = chat;
                save();
                await send(chat, `Thank you! Your commission for ${clickable(usernameOf(c))} is registered. Michelle will update you here. Lead time is 1 to 2 weeks after your S$10 deposit is confirmed.`);
                if (state.ownerChatId) {
                  const actual = (m.from && m.from.username) ? clickable(m.from.username) : esc(c.name);
                  await send(state.ownerChatId, `Customer ${actual} connected on Telegram for their commission.`, { reply_markup: messageButton(usernameOf(c)) });
                }
              } else {
                await send(chat, 'Welcome to Ricey Commissions! Submit the form at riceybowl.com/#commissions first.');
              }
            } else {
              await send(chat, 'Welcome to Ricey Commissions! Submit the form at riceybowl.com/#commissions and I will keep you updated here.');
            }
          }
        }
        save();
      }
    } catch (e) {
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  const allowedOrigin = ['https://www.riceybowl.com', 'https://riceybowl.com'].includes(origin) ? origin : 'https://www.riceybowl.com';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST,GET,OPTIONS');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (req.url === '/health') {
    return json(200, { ok: true, botConfigured: !!TOKEN, ownerKnown: !!state.ownerChatId, commissions: state.commissions.length, idType: 'telegram_username', depositScreenshot: true });
  }

  if (req.url === '/commission' && req.method === 'POST') {
    try {
      const d = JSON.parse(await readBody(req, 1024 * 1024));
      const username = cleanUsername(d.telegram);
      if (!d.name || !d.contact || !validUsername(username) || !d.tier || !d.pokemonOrTheme) throw new Error('missing');
      const c = {
        id: username,
        name: d.name, contact: d.contact, telegram: `@${username}`, tier: d.tier,
        pokemonOrTheme: d.pokemonOrTheme, notes: d.notes || '', total: d.total,
        deposit: 10, balance: d.balance, status: 'awaiting_deposit',
        customerChatId: null, screenshotReceivedAt: null,
        submittedAt: new Date().toISOString(),
        history: [{ status: 'awaiting_deposit', at: new Date().toISOString() }],
      };
      state.commissions.push(c);
      save();
      await notifyOwnerSummary(c);
      return json(200, { ok: true, id: username, telegram: `@${username}`, botLink: `https://t.me/RiceyCommissionsbot?start=${username}` });
    } catch (e) {
      return json(400, { ok: false, error: 'invalid submission' });
    }
  }

  if (req.url === '/commission/deposit' && req.method === 'POST') {
    try {
      const d = JSON.parse(await readBody(req, 14 * 1024 * 1024));
      const username = cleanUsername(d.telegram || d.id);
      const c = findCommission(username);
      if (!c) return json(404, { ok: false, error: 'commission not found' });
      const match = String(d.screenshot || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return json(400, { ok: false, error: 'screenshot must be a JPG, PNG or WebP image' });
      const buffer = Buffer.from(match[2], 'base64');
      if (!buffer.length || buffer.length > 10 * 1024 * 1024) return json(400, { ok: false, error: 'screenshot is too large' });
      c.screenshotReceivedAt = new Date().toISOString();
      c.history = c.history || [];
      c.history.push({ status: 'deposit_screenshot_received', at: c.screenshotReceivedAt });
      save();
      const notified = await notifyOwnerScreenshot(c, buffer, match[1]);
      return json(200, { ok: true, id: usernameOf(c), telegram: `@${usernameOf(c)}`, ownerNotified: notified });
    } catch (e) {
      return json(400, { ok: false, error: 'invalid deposit screenshot' });
    }
  }

  res.writeHead(404);
  res.end('not found');
});

server.listen(process.env.PORT || 3000, () => console.log('Ricey commissions bot listening'));
poll();
