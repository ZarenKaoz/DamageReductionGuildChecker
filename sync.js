// Pulls every message from every channel in your Discord server into Firestore.
// First run backfills history; later runs only fetch new messages.
const admin = require('firebase-admin');

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT;
// Optional: only needed if the bot is in more than one server.
const GUILD_ID_OVERRIDE = process.env.DISCORD_GUILD_ID;
// Firestore's free tier allows ~20,000 writes/day, so cap each run.
const MAX_PER_RUN = Number(process.env.MAX_PER_RUN || 10000);
// Discord user IDs allowed to run !link / !unlink (comma-separated secret).
const ADMIN_IDS = (process.env.DISCORD_ADMIN_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
// Role IDs whose members may also run them (comma-separated secret).
const ADMIN_ROLE_IDS = (process.env.DISCORD_ADMIN_ROLE_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
const LINK_RE = /^!link\s+<@!?(\d+)>\s+(\S.*)$/i;
const UNLINK_RE = /^!unlink\s+<@!?(\d+)>\s*$/i;
// 0 = text, 5 = announcement, 2 = voice channel text chat
const SYNC_TYPES = [0, 5, 2];

if (!TOKEN || !SERVICE_ACCOUNT) {
  console.error('Missing DISCORD_BOT_TOKEN or FIREBASE_SERVICE_ACCOUNT');
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(SERVICE_ACCOUNT)) });
const db = admin.firestore();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function discord(path, method = 'GET') {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      method,
      headers: { Authorization: `Bot ${TOKEN}` },
    });
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      await sleep((body.retry_after || 1) * 1000 + 250);
      continue;
    }
    if (!res.ok) throw new Error(`Discord ${res.status}: ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  }
  throw new Error('Discord rate limit retries exhausted');
}

// Admin commands, written as messages anywhere the bot can read:
//   !link @person AccountName#1234     links that person's Poe 2 account
//   !unlink @person                    removes the link
// Returns null for ordinary messages and messages from people who aren't allowed.
const roleCache = new Map();
async function isAllowed(m, guildId) {
  if (ADMIN_IDS.includes(m.author.id)) return true;
  if (!ADMIN_ROLE_IDS.length) return false;
  let roles = roleCache.get(m.author.id);
  if (roles === undefined) {
    try {
      roles = (await discord(`/guilds/${guildId}/members/${m.author.id}`)).roles || [];
    } catch (err) {
      if (!String(err.message).startsWith('Discord 404')) throw err; // 404 = no longer in the server
      roles = [];
    }
    roleCache.set(m.author.id, roles);
  }
  return roles.some((r) => ADMIN_ROLE_IDS.includes(r));
}

async function parseCommand(m, guildId) {
  const text = (m.content || '').trim();
  if (!/^!(link|unlink)\b/i.test(text)) return null;
  if (!(await isAllowed(m, guildId))) return null;
  let hit = text.match(LINK_RE);
  if (hit) return { type: 'link', targetId: hit[1], account: hit[2].trim().slice(0, 99) };
  hit = text.match(UNLINK_RE);
  if (hit) return { type: 'unlink', targetId: hit[1] };
  return { type: 'invalid' };
}

async function react(channelId, messageId, emoji) {
  try {
    await discord(
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
      'PUT'
    );
  } catch (err) {
    console.log('Could not add a reaction (does the bot have Add Reactions?):', err.message);
  }
}

async function getGuildId() {
  if (GUILD_ID_OVERRIDE) return GUILD_ID_OVERRIDE;
  const guilds = await discord('/users/@me/guilds');
  if (guilds.length !== 1) {
    throw new Error(`Bot is in ${guilds.length} servers; set a DISCORD_GUILD_ID secret to pick one.`);
  }
  return guilds[0].id;
}

async function main() {
  const stateRef = db.collection('guildSync').doc('state');
  const authorsRef = db.collection('guildSync').doc('authors');

  const guildId = await getGuildId();
  const channels = (await discord(`/guilds/${guildId}/channels`)).filter((c) =>
    SYNC_TYPES.includes(c.type)
  );
  console.log(`Found ${channels.length} channels to sync`);

  // Channel names, so the website can show #names instead of IDs.
  await db.collection('guildSync').doc('channels').set({
    channels: Object.fromEntries(channels.map((c) => [c.id, c.name])),
    updatedAt: Date.now(),
  });

  const state = (await stateRef.get()).data() || {};
  const cursors = state.cursors || {};
  let total = 0;

  for (const ch of channels) {
    if (total >= MAX_PER_RUN) {
      console.log('Hit the per-run cap; remaining channels continue next run.');
      break;
    }

    let cursor = cursors[ch.id] || '0';
    let channelTotal = 0;

    try {
      while (total < MAX_PER_RUN) {
        const batch = await discord(`/channels/${ch.id}/messages?limit=100&after=${cursor}`);
        if (!batch.length) break;

        // Oldest first, so the cursor always moves forward.
        batch.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));

        const wb = db.batch();
        const authors = {};
        const reactions = [];

        for (const m of batch) {
          const displayName =
            (m.member && m.member.nick) || m.author.global_name || m.author.username;
          wb.set(db.collection('discordMessages').doc(m.id), {
            id: m.id,
            channelId: ch.id,
            channelName: ch.name,
            authorId: m.author.id,
            authorUsername: m.author.username,
            authorDisplayName: displayName,
            isBot: !!m.author.bot,
            content: m.content || '',
            createdAt: Date.parse(m.timestamp),
            editedAt: m.edited_timestamp ? Date.parse(m.edited_timestamp) : null,
            attachmentCount: (m.attachments || []).length,
            replyToId: (m.message_reference && m.message_reference.message_id) || null,
          });
          authors[m.author.id] = {
            username: m.author.username,
            displayName,
            isBot: !!m.author.bot,
            lastSeen: Date.parse(m.timestamp),
          };
        }

        for (const m of batch) {
          const cmd = await parseCommand(m, guildId);
          if (!cmd) continue;
          if (cmd.type === 'invalid') {
            reactions.push([m.id, '\u274C']);
            continue;
          }
          const linkRef = db.collection('guildLinks').doc(cmd.targetId);
          if (cmd.type === 'link') {
            const u = (m.mentions || []).find((x) => x.id === cmd.targetId) || {};
            const name = (u.global_name || u.username || cmd.targetId).slice(0, 99);
            wb.set(linkRef, {
              discordId: cmd.targetId,
              discordName: name,
              poeAccount: cmd.account,
              updatedAt: Date.now(),
            });
            // Linking someone also brings them back if they were removed from the list,
            // and makes sure they show on the Members tab even if they never posted.
            wb.delete(db.collection('guildRemoved').doc(cmd.targetId));
            authors[cmd.targetId] = {
              ...(authors[cmd.targetId] || {}),
              username: u.username || cmd.targetId,
              displayName: name,
              isBot: !!u.bot,
            };
          } else {
            wb.delete(linkRef);
          }
          reactions.push([m.id, '\u2705']);
        }

        cursor = batch[batch.length - 1].id;
        wb.set(authorsRef, { authors }, { merge: true });
        wb.set(
          stateRef,
          { cursors: { [ch.id]: cursor }, updatedAt: Date.now() },
          { merge: true }
        );
        await wb.commit(); // messages + cursor saved together, so a failed run resumes cleanly

        for (const [messageId, emoji] of reactions) await react(ch.id, messageId, emoji);
        if (reactions.length) console.log(`Handled ${reactions.length} admin command(s) in #${ch.name}`);

        total += batch.length;
        channelTotal += batch.length;
      }
    } catch (err) {
      if (/Discord (403|404)/.test(err.message)) {
        console.log(`Skipping #${ch.name}: bot has no access`);
        continue;
      }
      throw err;
    }

    if (channelTotal) console.log(`#${ch.name}: saved ${channelTotal} messages`);
  }

  console.log(`Done. ${total} new messages this run.`);
}

main().catch((err) => {
  // Firestore daily write quota hit: progress is saved, so just stop cleanly.
  if (err && err.code === 8) {
    console.log('Firestore daily write quota reached. Progress is saved; it resumes next run.');
    process.exit(0);
  }
  console.error(err);
  process.exit(1);
});
