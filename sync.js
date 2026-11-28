// Pulls every message from one Discord channel into Firestore.
// First run backfills the full history; later runs only fetch new messages.
const admin = require('firebase-admin');

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const CHANNEL_ID = process.env.DISCORD_CHANNEL_ID;
const SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT;
// Firestore's free tier allows ~20,000 writes/day, so cap each run.
const MAX_PER_RUN = Number(process.env.MAX_PER_RUN || 10000);
console.log('Channel ID length:', CHANNEL_ID && CHANNEL_ID.length);

if (!TOKEN || !CHANNEL_ID || !SERVICE_ACCOUNT) {
  console.error('Missing one of: DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID, FIREBASE_SERVICE_ACCOUNT');
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(SERVICE_ACCOUNT)) });
const db = admin.firestore();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function discord(path) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { Authorization: `Bot ${TOKEN}` },
    });
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      await sleep((body.retry_after || 1) * 1000 + 250);
      continue;
    }
    if (!res.ok) throw new Error(`Discord ${res.status}: ${await res.text()}`);
    return res.json();
  }
  throw new Error('Discord rate limit retries exhausted');
}

async function main() {
  const stateRef = db.collection('guildSync').doc('state');
  const authorsRef = db.collection('guildSync').doc('authors');

  const state = (await stateRef.get()).data() || {};
  let cursor = state.lastMessageId || '0';
  let total = 0;

  while (total < MAX_PER_RUN) {
    const batch = await discord(`/channels/${CHANNEL_ID}/messages?limit=100&after=${cursor}`);
    if (!batch.length) break;

    // Oldest first, so the cursor always moves forward.
    batch.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));

    const wb = db.batch();
    const authors = {};

    for (const m of batch) {
      const displayName = (m.member && m.member.nick) || m.author.global_name || m.author.username;
      wb.set(db.collection('discordMessages').doc(m.id), {
        id: m.id,
        channelId: CHANNEL_ID,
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

    cursor = batch[batch.length - 1].id;
    wb.set(authorsRef, { authors }, { merge: true });
    wb.set(stateRef, { lastMessageId: cursor, channelId: CHANNEL_ID, updatedAt: Date.now() }, { merge: true });
    await wb.commit(); // messages + cursor saved together, so a failed run resumes cleanly

    total += batch.length;
    console.log(`Saved ${total} messages so far`);
  }

  console.log(`Done. ${total} new messages this run.`);
}

main().catch(async (err) => {
  console.error(err);
  if (String(err.message).includes('10003')) {
    try {
      const guilds = await discord('/users/@me/guilds');
      console.log('Servers the bot is in:', guilds.length);
      for (const g of guilds) {
        console.log(`Server: ${g.name} (${g.id})`);
        const chans = await discord(`/guilds/${g.id}/channels`);
        for (const c of chans.filter((c) => c.type === 0)) {
          console.log(`  #${c.name}  ${c.id}`);
        }
      }
    } catch (e) {
      console.log('Could not list servers:', e.message);
    }
  }
  process.exit(1);
});

