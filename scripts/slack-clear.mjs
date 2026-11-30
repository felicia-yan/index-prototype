// Deletes every message the Index bot sent in its direct messages.
// Replies people typed stay, since a bot can only delete its own messages.
// Run: npm run slack:clear
import { WebClient } from '@slack/web-api';

try { process.loadEnvFile('.env'); } catch {}
const token = process.env.SLACK_BOT_TOKEN;
if (!token) { console.log('No SLACK_BOT_TOKEN in .env.'); process.exit(1); }

const slack = new WebClient(token);
const { user_id: me } = await slack.auth.test();
let deleted = 0, cursor;
const people = [];
do {
  const page = await slack.users.list({ limit: 200, cursor });
  for (const u of page.members) if (!u.deleted && !u.is_bot && u.id !== 'USLACKBOT') people.push(u.id);
  cursor = page.response_metadata?.next_cursor;
} while (cursor);
for (const id of people) {
  let channel;
  try { ({ channel: { id: channel } } = await slack.conversations.open({ users: id })); } catch { continue; }
  let hc;
  do {
    const h = await slack.conversations.history({ channel, limit: 200, cursor: hc });
    for (const m of h.messages) {
      // Threads, including ones whose first message was deleted.
      if (m.reply_count || m.thread_ts) {
        let rc;
        do {
          const r = await slack.conversations.replies({ channel, ts: m.thread_ts || m.ts, limit: 200, cursor: rc });
          for (const x of r.messages) {
            if (x.ts === m.ts || (x.user !== me && !x.bot_id)) continue;
            try { await slack.chat.delete({ channel, ts: x.ts }); deleted++; } catch {}
          }
          rc = r.response_metadata?.next_cursor;
        } while (rc);
      }
      if (m.user !== me && !m.bot_id) continue;
      try { await slack.chat.delete({ channel, ts: m.ts }); deleted++; } catch {}
    }
    hc = h.response_metadata?.next_cursor;
  } while (hc);
}
console.log(`Deleted ${deleted} Index message(s) from Slack.`);
