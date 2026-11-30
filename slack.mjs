// Slack connector.
//
// Reading: every channel the Index bot has been invited to. Threads become one document
// each; other messages are grouped by channel and day. Only the last SLACK_DAYS days.
//
// Cards: a question goes to one person as a direct message with Confirm, Correct, and
// Not me. Button clicks arrive over Socket Mode, so nothing has to be reachable from the
// internet. Without SLACK_APP_TOKEN, Index still reads Slack but cannot send cards.

import { WebClient } from '@slack/web-api';
import { SocketModeClient, LogLevel } from '@slack/socket-mode';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const MAX_MESSAGES = 1000;   // per channel
const MAX_THREADS = 60;      // threads expanded per channel
const DAY = 86_400_000;

export class Slack {
  constructor({ botToken, appToken, dataDir, days = 30, askerName = '', onAnswer, interpret = null, dailyLimit = 2, bundleMinutes = 240, sendHour = 9 }) {
    this.interpret = interpret; // async ({ questions, reply }) => [{ id, status, answer, missing }]
    this.proposals = new Map();
    this.dailyLimit = dailyLimit;
    this.bundleMinutes = bundleMinutes;
    this.sendHour = sendHour;
    this.botToken = botToken;
    this.appToken = appToken;
    this.days = days;
    this.askerName = askerName;
    this.onAnswer = onAnswer;
    this.cardsFile = path.join(dataDir, 'cards.json');
    this.dataDir = dataDir;
    this.web = botToken ? new WebClient(botToken) : null;
    this.team = null;          // { name, url, botUserId }
    this.users = new Map();    // id -> { id, name, title }
    this.channels = [];        // [{ id, name, messages, threads }]
    this.docs = [];
    this.cards = [];
    this.error = '';
    this.interactive = false;
    this.syncedAt = null;
  }

  get configured() { return Boolean(this.botToken); }

  status() {
    return {
      configured: this.configured,
      connected: Boolean(this.team),
      interactive: this.interactive,
      cardsEnabled: Boolean(this.appToken),
      dailyLimit: this.dailyLimit,
      team: this.team ? this.team.name : '',
      error: this.error,
      channels: this.channels.map(({ name, messages, threads }) => ({ name, messages, threads })),
      syncedAt: this.syncedAt,
    };
  }

  async start() {
    try { this.cards = JSON.parse(await readFile(this.cardsFile, 'utf8')); } catch { this.cards = []; }
    // Cards saved before bundling existed: give each its own message and delivery record.
    for (const c of this.cards) {
      if (!c.msg && c.channel && c.ts) c.msg = `${c.channel}:${c.ts}`;
      if (!c.sentAt && c.msg) c.sentAt = c.at;
      if (!c.deliveries) c.deliveries = c.msg ? [{ to: c.to, at: c.sentAt, msg: c.msg }] : [];
      if (!c.variant) c.variant = 'a';
    }
    if (!this.web) return;
    try {
      const auth = await this.web.auth.test();
      this.team = { name: auth.team, url: auth.url, botUserId: auth.user_id };
      this.error = '';
    } catch (err) {
      this.error = explain(err);
      console.error(`Slack: ${this.error}`);
      return;
    }
    await this.loadUsers();
    if (this.appToken) await this.startSocket();
    this.queueTimer = setInterval(() => this.flushQueue().catch(() => {}), 60_000);
    this.queueTimer.unref?.();
    await this.sync();
  }

  async startSocket() {
    try {
      this.socket = new SocketModeClient({ appToken: this.appToken, logLevel: LogLevel.ERROR });
      this.socket.on('connected', () => { this.interactive = true; });
      this.socket.on('disconnected', () => { this.interactive = false; });
      this.socket.on('interactive', ({ body, ack }) => this.onInteractive(body, ack).catch(err => {
        console.error('Slack interaction failed:', err);
      }));
      this.socket.on('message', ({ event, ack }) => { ack(); this.onDirectMessage(event).catch(err => console.error('Slack DM failed:', err?.data?.error || err.message)); });
      await this.socket.start();
      this.interactive = true;
      console.log('Slack: cards are on (Socket Mode connected)');
    } catch (err) {
      this.interactive = false;
      this.error = `Cards are off: Socket Mode would not connect (${explain(err)}). Check SLACK_APP_TOKEN.`;
      console.error(`Slack: ${this.error}`);
    }
  }

  // ---------- Reading ----------

  async loadUsers() {
    this.users.clear();
    for await (const page of this.web.paginate('users.list', { limit: 200 })) {
      for (const u of page.members || []) {
        if (u.deleted || u.is_bot || u.id === 'USLACKBOT') continue;
        this.users.set(u.id, { id: u.id, name: u.profile?.real_name || u.real_name || u.name, title: u.profile?.title || '' });
      }
    }
  }

  name(id) { return this.users.get(id)?.name || 'someone'; }

  clean(text) {
    return String(text || '')
      .replace(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g, (_, id) => '@' + this.name(id))
      .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
      .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
      .replace(/<(https?:[^>]+)>/g, '$1')
      .replace(/<!(here|channel|everyone)>/g, '@$1')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  }

  link(channel, ts) {
    return `${this.team.url}archives/${channel}/p${String(ts).replace('.', '')}`;
  }

  async sync() {
    if (!this.team) return;
    const oldest = String((Date.now() - this.days * DAY) / 1000);
    const docs = [];
    const channels = [];
    try {
      for await (const page of this.web.paginate('conversations.list', { types: 'public_channel,private_channel', exclude_archived: true, limit: 200 })) {
        for (const ch of page.channels || []) if (ch.is_member) channels.push({ id: ch.id, name: ch.name, messages: 0, threads: 0 });
      }
      for (const ch of channels) {
        const messages = [];
        for await (const page of this.web.paginate('conversations.history', { channel: ch.id, oldest, limit: 200 })) {
          messages.push(...(page.messages || []).filter(m => !m.subtype || m.subtype === 'thread_broadcast'));
          if (messages.length >= MAX_MESSAGES) break;
        }
        ch.messages = messages.length;
        const byDay = new Map();
        const threaded = messages.filter(m => m.reply_count > 0).slice(0, MAX_THREADS);
        const threadTs = new Set(threaded.map(m => m.ts));
        for (const m of messages) {
          if (threadTs.has(m.ts)) continue;
          const day = new Date(Number(m.ts) * 1000).toISOString().slice(0, 10);
          if (!byDay.has(day)) byDay.set(day, []);
          byDay.get(day).push(m);
        }
        for (const [day, list] of byDay) {
          list.sort((a, b) => Number(a.ts) - Number(b.ts));
          docs.push({
            kind: 'messages', rel: day, title: `#${ch.name}, ${day}`,
            text: list.map(m => `${this.name(m.user)}: ${this.clean(m.text)}`).join('\n\n'),
            mtime: new Date(Number(list[list.length - 1].ts) * 1000).toISOString(),
            owner: '', url: this.link(ch.id, list[0].ts),
          });
        }
        for (const m of threaded) {
          let replies = [];
          try {
            for await (const page of this.web.paginate('conversations.replies', { channel: ch.id, ts: m.ts, limit: 200 })) replies.push(...(page.messages || []));
          } catch { replies = [m]; }
          const last = replies[replies.length - 1] || m;
          docs.push({
            kind: 'thread', rel: `thread ${m.ts}`, title: `#${ch.name}: ${this.clean(m.text).split('\n')[0].slice(0, 80)}`,
            text: replies.map(r => `${this.name(r.user)} (${new Date(Number(r.ts) * 1000).toISOString().slice(0, 10)}): ${this.clean(r.text)}`).join('\n\n'),
            mtime: new Date(Number(last.ts) * 1000).toISOString(),
            owner: this.name(m.user), url: this.link(ch.id, m.ts),
          });
          ch.threads++;
        }
      }
      this.channels = channels;
      this.docs = docs;
      this.syncedAt = new Date().toISOString();
      if (!this.error.startsWith('Cards are off')) this.error = '';
      console.log(`Slack: ${channels.length} channel(s), ${docs.length} documents`);
    } catch (err) {
      this.error = explain(err);
      console.error(`Slack sync: ${this.error}`);
    }
  }

  // ---------- Cards ----------
  //
  // Rules from the PM interviews:
  // - At most DAILY_LIMIT messages to one person a day. Extra cards wait for the next morning.
  // - A new question for someone who still has an open card from Index joins that same
  //   message instead of sending a second one. Queued cards for one person go out together.
  // - Asked "on behalf of" the PM, framed as helping the team, never with a deadline.
  // - Two softer wordings (A/B) to learn which one gets answered sooner.
  // - The same question is never asked twice while a card for it is open.

  async saveCards() {
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(this.cardsFile, JSON.stringify(this.cards, null, 2));
  }

  listUsers() {
    return [...this.users.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  sameDay(a, b) {
    return new Date(a).toDateString() === new Date(b).toDateString();
  }

  // Messages (not questions) sent to this person today. A bundle counts once.
  sentToday(to, now = Date.now()) {
    const msgs = new Set();
    for (const c of this.cards) for (const d of c.deliveries || []) if (d.to === to && this.sameDay(d.at, now)) msgs.add(d.msg);
    return msgs.size;
  }

  // An unanswered message to this person, sent recently enough to add a question to.
  openMessage(to, now = Date.now()) {
    const open = this.cards.filter(c => c.to === to && c.status === 'waiting' && c.msg && now - Date.parse(c.sentAt) < this.bundleMinutes * 60_000);
    open.sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt));
    return open[0]?.msg || '';
  }

  nextMorning(now = Date.now()) {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(this.sendHour, 0, 0, 0);
    return d.toISOString();
  }

  findDuplicate(question) {
    return this.cards.find(c => (c.status === 'waiting' || c.status === 'queued') && similar(c.question, question) >= 0.7);
  }

  // What would happen if a card went to this person now. Shown before sending.
  budget(to, now = Date.now()) {
    const sent = this.sentToday(to, now);
    const open = this.openMessage(to, now);
    const queued = this.cards.filter(c => c.to === to && c.status === 'queued').length;
    const name = this.name(to);
    let plan, detail;
    if (open) {
      const n = this.cards.filter(c => c.msg === open && c.status === 'waiting').length;
      plan = 'bundle';
      detail = `${name} still has ${n === 1 ? 'an open card' : `${n} open questions`} from you, so this joins the same message. No second ping.`;
    } else if (this.dailyLimit && sent >= this.dailyLimit) {
      plan = 'queue';
      detail = `${name} already got ${sent} card${sent === 1 ? '' : 's'} today, the most Index sends one person. This waits until ${fmtTime(this.nextMorning(now))}${queued ? `, together with ${queued} other question${queued === 1 ? '' : 's'}` : ''}.`;
    } else {
      plan = 'send';
      detail = this.dailyLimit ? `${name} has had ${sent} of ${this.dailyLimit} cards today. This one goes now.` : `This goes to ${name} now.`;
    }
    return { to, name, sentToday: sent, limit: this.dailyLimit, plan, detail };
  }

  async sendCard({ question, draft, cites, to, force = false }, now = Date.now()) {
    if (!this.team) throw new Error('Slack is not connected.');
    if (!this.appToken) throw new Error('Cards need SLACK_APP_TOKEN in .env so Index can hear the buttons.');
    if (!this.users.has(to)) throw new Error('Pick someone from your Slack workspace.');
    const dup = this.findDuplicate(question);
    if (dup && !force) return { mode: 'duplicate', card: publicCard(dup) };
    const card = {
      id: `card${now}${Math.random().toString(36).slice(2, 6)}`, question, draft: draft || '', cites: (cites || []).slice(0, 5),
      to, toName: this.name(to), status: 'waiting', answer: '', by: '', history: [], deliveries: [],
      variant: this.cards.length % 2 ? 'b' : 'a', at: new Date(now).toISOString(),
    };
    const plan = this.budget(to, now).plan;
    this.cards.push(card);
    if (plan === 'bundle') {
      card.msg = this.openMessage(to, now);
      const first = this.cards.find(c => c.msg === card.msg && c !== card && c.status === 'waiting');
      card.channel = first.channel; card.ts = first.ts; card.sentAt = first.sentAt; card.variant = first.variant;
      await this.render(card.msg);
    } else if (plan === 'queue') {
      card.status = 'queued';
      card.sendAfter = this.nextMorning(now);
    } else {
      await this.deliver([card], now);
    }
    await this.saveCards();
    return { mode: plan === 'send' ? 'sent' : plan === 'bundle' ? 'bundled' : 'queued', card: publicCard(card) };
  }

  // Posts one message to one person holding these cards.
  async deliver(cards, now = Date.now()) {
    const to = cards[0].to;
    const variant = cards[0].variant;
    for (const c of cards) c.variant = variant;
    const res = await this.web.chat.postMessage({ channel: to, text: this.summary(cards), blocks: this.blocks(cards) });
    const msg = `${res.channel}:${res.ts}`;
    const at = new Date(now).toISOString();
    for (const c of cards) {
      Object.assign(c, { msg, channel: res.channel, ts: res.ts, sentAt: at, status: 'waiting' });
      delete c.sendAfter;
      c.deliveries.push({ to, at, msg });
    }
  }

  // Sends queued cards whose time has come, one bundled message per person.
  async flushQueue(now = Date.now()) {
    const due = this.cards.filter(c => c.status === 'queued' && Date.parse(c.sendAfter) <= now);
    const byPerson = new Map();
    for (const c of due) { if (!byPerson.has(c.to)) byPerson.set(c.to, []); byPerson.get(c.to).push(c); }
    let sent = 0;
    for (const [to, cards] of byPerson) {
      if (this.dailyLimit && this.sentToday(to, now) >= this.dailyLimit) { for (const c of cards) c.sendAfter = this.nextMorning(now); continue; }
      try { await this.deliver(cards, now); sent++; } catch (err) { console.error('Slack: could not send queued card', err?.data?.error || err.message); }
    }
    if (due.length) await this.saveCards();
    return sent;
  }

  // Re-draws a message after one of its questions changes.
  async render(msg) {
    if (!msg) return;
    const cards = this.cards.filter(c => c.msg === msg && (c.status === 'waiting' || c.status === 'known' || c.passedFrom === msg));
    if (!cards.length) return;
    const { channel, ts } = cards[0];
    await this.web.chat.update({ channel, ts, text: this.summary(cards), blocks: this.blocks(cards) });
  }

  summary(cards) {
    const who = this.askerName || 'A teammate';
    return cards.length === 1 ? `${who} asked through Index: ${cards[0].question}` : `${who} has ${cards.length} questions for you, through Index`;
  }

  framing(variant) {
    // A: no time at all. B: a soft "this week", still no deadline.
    return variant === 'b'
      ? 'If you get a chance this week, a quick answer would help the team.'
      : 'Whenever you have a moment, your answer helps the whole team.';
  }

  blocks(cards) {
    const who = this.askerName || 'a teammate';
    const open = cards.filter(c => c.status === 'waiting');
    const head = cards.length === 1
      ? `*Asked on behalf of ${esc(who)}.* The files don't settle this, so you're the person who'd know.`
      : `*Asked on behalf of ${esc(who)}.* ${cards.length} questions from the same work. Answer any of them.`;
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: `${head}\n${this.framing(cards[0].variant)}` } },
    ];
    const tail = open.length > 1
      ? 'Use the buttons, or reply in this thread starting with the question’s number.'
      : open.length ? 'Use the buttons, or just reply here with the answer.' : '';
    let k = 0;
    for (const card of cards) {
      const num = card.status === 'waiting' && open.length > 1 ? `${++k}. ` : '';
      blocks.push({ type: 'divider' });
      const evidence = card.cites.map(c => c.url ? `<${c.url}|${esc(c.title)}>` : esc(c.title)).join(' · ');
      const shown = card.status === 'known' ? card.answer : card.draft;
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${num}${esc(card.question)}*${shown ? `\n>${esc(shown).replace(/\n/g, '\n>')}` : '\n_No draft yet._'}` } });
      if (evidence) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `Evidence: ${evidence}` }] });
      if (card.status === 'waiting' && card.partial) {
        blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `:hourglass_flowing_sand: Partly answered: “${esc(card.partial.answer)}” Still missing: ${esc(card.partial.missing)}` }] });
      }
      if (card.status === 'known') {
        blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: ':white_check_mark: Answered. Index will reuse this the next time someone asks.' }] });
      } else if (card.passedFrom === card.msg) {
        blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `:arrow_right: Passed to <@${card.to}>.` }] });
      } else {
        blocks.push({
          type: 'actions', block_id: `index_${card.id}`,
          elements: [
            ...(card.draft ? [{ type: 'button', style: 'primary', action_id: 'index_confirm', value: card.id, text: { type: 'plain_text', text: 'Confirm' } }] : []),
            { type: 'button', action_id: 'index_correct', value: card.id, text: { type: 'plain_text', text: card.draft ? 'Correct' : 'Answer' } },
            { type: 'button', action_id: 'index_notme', value: card.id, text: { type: 'plain_text', text: 'Not me' } },
          ],
        });
      }
    }
    if (tail) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: tail }] });
    if (!open.length && cards.length > 1) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Thanks. That covers everything.' }] });
    return blocks;
  }

  async onInteractive(body, ack) {
    if (body.type === 'block_actions') {
      await ack();
      const action = body.actions?.[0];
      if (/^index_(accept|accept_all|fix)$/.test(action?.action_id || '')) return this.onProposalAction(action, body);
      const card = this.cards.find(c => c.id === action?.value);
      if (!card || card.status !== 'waiting') return;
      if (body.user.id !== card.to) return; // only the person the card is for can answer it
      if (action.action_id === 'index_confirm') return this.settle(card, card.draft, body.user.id);
      if (action.action_id === 'index_correct') return this.openCorrect(card, body.trigger_id);
      if (action.action_id === 'index_notme') return this.openPass(card, body.trigger_id);
      return;
    }
    if (body.type === 'view_submission') {
      const card = this.cards.find(c => c.id === body.view.private_metadata);
      if (!card || card.status !== 'waiting' || body.user.id !== card.to) return ack();
      const values = body.view.state.values;
      if (body.view.callback_id === 'index_correct') {
        const text = values.answer?.text?.value?.trim();
        if (!text) return ack({ response_action: 'errors', errors: { answer: 'Write the answer first.' } });
        await ack();
        await this.settle(card, text, body.user.id);
        return this.markProposals(card.id, 'filed', text);
      }
      if (body.view.callback_id === 'index_pass') {
        const next = values.who?.user?.selected_user;
        if (!next || next === card.to) return ack({ response_action: 'errors', errors: { who: 'Pick someone else.' } });
        if (!this.users.has(next)) return ack({ response_action: 'errors', errors: { who: 'Pick a person, not a bot.' } });
        await ack();
        return this.pass(card, next);
      }
      return ack();
    }
    await ack();
  }

  async settle(card, answer, userId) {
    delete card.partial;
    card.status = 'known';
    card.answer = answer;
    card.by = this.name(userId);
    card.answeredAt = new Date().toISOString();
    await this.render(card.msg);
    await this.saveCards();
    await this.onAnswer?.(card);
  }

  // Not me: the original message shows it was passed on, and the same question goes to
  // the new person under the same daily limit and bundling rules.
  async pass(card, next) {
    const oldMsg = card.msg;
    const at = new Date().toISOString();
    // A record stays on the old message, showing who it went to.
    const record = { ...card, id: card.id + '-passed', status: 'passed', passedFrom: oldMsg, to: next, toName: this.name(next) };
    const moved = { ...card, to: next, toName: this.name(next), history: [...card.history, { from: card.to, to: next, at }] };
    delete moved.msg; delete moved.channel; delete moved.ts; delete moved.sentAt;
    this.cards = this.cards.filter(c => c !== card).concat(record);
    await this.render(oldMsg);
    const plan = this.budget(next).plan;
    this.cards.push(moved);
    if (plan === 'bundle') {
      moved.msg = this.openMessage(next);
      const first = this.cards.find(c => c.msg === moved.msg && c !== moved && c.status === 'waiting');
      Object.assign(moved, { channel: first.channel, ts: first.ts, sentAt: first.sentAt, variant: first.variant });
      await this.render(moved.msg);
    } else if (plan === 'queue') {
      moved.status = 'queued'; moved.sendAfter = this.nextMorning();
    } else {
      await this.deliver([moved]);
    }
    await this.saveCards();
  }

  // ---------- Answering by direct message ----------
  //
  // People answer the way they talk: one reply can cover several questions. Claude reads
  // the reply against every open question it could be for, and says for each one whether
  // it's answered, partly answered (with what's still missing), or not addressed. Index
  // shows that back as full cards with Looks right / Fix, so a misread never gets filed.
  // A clear answer to a single open question is filed right away. Without Claude, a reply
  // answers the only open question, or "2 <answer>" picks one.

  async onDirectMessage(event) {
    if (!event || event.channel_type !== 'im' || event.bot_id || event.subtype || !event.user || !event.text) return;
    this.seen ||= new Set();
    if (this.seen.has(event.ts)) return;
    this.seen.add(event.ts);
    const thread = event.thread_ts || event.ts;
    const say = (text, blocks) => this.web.chat.postMessage({ channel: event.channel, thread_ts: thread, text, ...(blocks ? { blocks } : {}) });
    const text = this.clean(event.text).trim();
    const mine = this.cards.filter(c => c.to === event.user && c.status === 'waiting');
    const scope = event.thread_ts ? mine.filter(c => c.ts === event.thread_ts) : mine;
    if (!scope.length) {
      return say(mine.length
        ? 'That thread has no open questions. Reply in the thread of the card you want to answer.'
        : "Nothing is waiting on you right now. When someone's question needs you, Index will send it here, and you can reply with the answer.");
    }
    if (text.length < 2) return say('Write the answer in your reply, and Index will file it.');

    if (this.interpret) {
      let read;
      try { read = await this.interpret({ questions: scope.map(c => ({ id: c.id, question: c.question, draft: c.draft, partial: c.partial || null })), reply: text }); }
      catch (err) { console.error('Slack: could not read the reply', err.message); read = null; }
      if (read) return this.propose(event, thread, scope, read);
    }

    // Without Claude: the only open question, or a numbered reply.
    let card = scope.length === 1 ? scope[0] : null;
    let answer = text;
    const numbered = text.match(/^\s*#?(\d+)[.):]?\s+([\s\S]+)/);
    if (!card && numbered && scope[Number(numbered[1]) - 1]) { card = scope[Number(numbered[1]) - 1]; answer = numbered[2].trim(); }
    if (!card) {
      return say(`You have ${scope.length} open questions. Start your reply with the number of the one you're answering, like "2 Free for the beta".`,
        [{ type: 'section', text: { type: 'mrkdwn', text: `You have ${scope.length} open questions. Start your reply with the number of the one you're answering, like “2 Free for the beta”, or use the buttons.` } },
         ...scope.flatMap((c, i) => this.cardBlocks(c, { num: i + 1 }))]);
    }
    await this.settle(card, answer.slice(0, 3000), event.user);
    await say(`Thanks. Filed as the answer to “${card.question}”. Index will reuse it the next time someone asks.`);
  }

  // One question as a full card: question, an answer or draft, evidence, a note, and buttons.
  cardBlocks(card, { num = 0, answer = null, note = '', actions = null } = {}) {
    const shown = answer ?? (card.status === 'known' ? card.answer : card.draft);
    const evidence = (card.cites || []).map(c => c.url ? `<${c.url}|${esc(c.title)}>` : esc(c.title)).join(' · ');
    const blocks = [
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: `*${num ? `${num}. ` : ''}${esc(card.question)}*${shown ? `\n>${esc(shown).replace(/\n/g, '\n>')}` : '\n_No draft yet._'}` } },
    ];
    if (evidence) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `Evidence: ${evidence}` }] });
    if (note) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: note }] });
    const els = actions || [
      ...(card.draft ? [{ type: 'button', style: 'primary', action_id: 'index_confirm', value: card.id, text: { type: 'plain_text', text: 'Confirm' } }] : []),
      { type: 'button', action_id: 'index_correct', value: card.id, text: { type: 'plain_text', text: card.draft ? 'Correct' : 'Answer' } },
      { type: 'button', action_id: 'index_notme', value: card.id, text: { type: 'plain_text', text: 'Not me' } },
    ];
    if (els.length) blocks.push({ type: 'actions', block_id: `index_${card.id}_${Math.random().toString(36).slice(2, 7)}`, elements: els });
    return blocks;
  }

  async propose(event, thread, scope, read) {
    const byId = new Map(read.map(r => [r.id, r]));
    const items = scope.map(c => ({ cardId: c.id, ...(byId.get(c.id) || { status: 'not_addressed', answer: '', missing: '' }), filed: false }));
    const covered = items.filter(i => i.status !== 'not_addressed');
    if (!covered.length) {
      return this.web.chat.postMessage({ channel: event.channel, thread_ts: thread, text: "Index couldn't tell which question your reply answers.",
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: "Index couldn't tell which question your reply answers. Reply again with a bit more, or use the buttons on the one you mean." } },
          ...scope.flatMap((c, i) => this.cardBlocks(c, { num: scope.length > 1 ? i + 1 : 0 }))] });
    }
    // A clear answer to the only open question is filed right away.
    if (scope.length === 1 && items[0].status === 'answered') {
      const card = scope[0];
      await this.settle(card, items[0].answer.slice(0, 3000), event.user);
      return this.web.chat.postMessage({ channel: event.channel, thread_ts: thread, text: `Filed as the answer to “${card.question}”.`,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Thanks. Filed this. Index will reuse it the next time someone asks.' } },
          ...this.cardBlocks(card, { answer: card.answer, note: ':white_check_mark: Filed.', actions: [] })] });
    }
    // Partly answered questions stay open, and the card shows what's missing.
    for (const i of items) {
      const card = this.cards.find(c => c.id === i.cardId);
      if (i.status === 'partial') card.partial = { answer: i.answer, missing: i.missing };
    }
    if (items.some(i => i.status === 'partial')) { await this.render(scope[0].msg); await this.saveCards(); }
    const p = { id: `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, user: event.user, channel: event.channel, thread, items };
    this.proposals.set(p.id, p);
    const res = await this.web.chat.postMessage({ channel: event.channel, thread_ts: thread, text: 'Here’s how Index read your reply.', blocks: this.proposalBlocks(p) });
    p.ts = res.ts;
  }

  proposalBlocks(p) {
    const cards = p.items.map(i => [i, this.cards.find(c => c.id === i.cardId)]).filter(([, c]) => c);
    const ready = cards.filter(([i]) => i.status === 'answered' && !i.filed);
    const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: '*Here’s how Index read your reply.* Check each one before it’s filed.' } }];
    cards.forEach(([i, card], n) => {
      const num = cards.length > 1 ? n + 1 : 0;
      if (i.filed) return blocks.push(...this.cardBlocks(card, { num, answer: i.answer, note: ':white_check_mark: Filed.', actions: [] }));
      if (i.status === 'not_addressed') return blocks.push(...this.cardBlocks(card, { num, answer: '', note: 'Your reply didn’t cover this one. It’s still open.', actions: [] }));
      const v = `${p.id}|${card.id}`;
      blocks.push(...this.cardBlocks(card, {
        num, answer: i.answer,
        note: i.status === 'partial' ? `:hourglass_flowing_sand: Still missing: ${esc(i.missing)} Reply in this thread to add it, or fix the answer.` : 'Your answer, as Index read it.',
        actions: i.status === 'partial'
          ? [{ type: 'button', action_id: 'index_fix', value: v, style: 'primary', text: { type: 'plain_text', text: 'Add what’s missing' } },
             { type: 'button', action_id: 'index_accept', value: v, text: { type: 'plain_text', text: 'File as is' } }]
          : [{ type: 'button', action_id: 'index_accept', value: v, style: 'primary', text: { type: 'plain_text', text: 'Looks right' } },
             { type: 'button', action_id: 'index_fix', value: v, text: { type: 'plain_text', text: 'Fix' } }],
      }));
    });
    if (ready.length > 1) blocks.push({ type: 'actions', block_id: `index_all_${p.id}`, elements: [{ type: 'button', style: 'primary', action_id: 'index_accept_all', value: p.id, text: { type: 'plain_text', text: `File all ${ready.length}` } }] });
    return blocks;
  }

  async onProposalAction(action, body) {
    const [pid, cardId] = String(action.value).split('|');
    const p = this.proposals.get(pid);
    if (!p) return this.web.chat.postMessage({ channel: body.channel?.id || body.user.id, thread_ts: body.message?.thread_ts, text: 'That expired when Index restarted. Reply again, or use the buttons on the card.' });
    if (body.user.id !== p.user) return;
    const file = async item => {
      const card = this.cards.find(c => c.id === item.cardId);
      if (!card || card.status !== 'waiting' || item.filed) return;
      delete card.partial;
      await this.settle(card, item.answer.slice(0, 3000), body.user.id);
      item.filed = true;
    };
    if (action.action_id === 'index_accept_all') { for (const i of p.items) if (i.status === 'answered') await file(i); }
    else {
      const item = p.items.find(i => i.cardId === cardId);
      if (!item) return;
      if (action.action_id === 'index_accept') await file(item);
      if (action.action_id === 'index_fix') {
        const card = this.cards.find(c => c.id === cardId);
        if (card && card.status === 'waiting') return this.openCorrect(card, body.trigger_id, item.answer);
        return;
      }
    }
    await this.web.chat.update({ channel: p.channel, ts: p.ts, text: 'Here’s how Index read your reply.', blocks: this.proposalBlocks(p) });
  }

  // A card answered another way (Correct, Fix) shows as filed in any reply that had it.
  async markProposals(cardId, _state, answer) {
    for (const p of this.proposals.values()) {
      const item = p.items.find(i => i.cardId === cardId);
      if (!item || item.filed) continue;
      item.filed = true; item.answer = answer;
      if (p.ts) await this.web.chat.update({ channel: p.channel, ts: p.ts, text: 'Here’s how Index read your reply.', blocks: this.proposalBlocks(p) }).catch(() => {});
    }
  }

  // Team-level numbers only. Nothing here is per person.
  stats() {
    const sent = this.cards.filter(c => c.sentAt && c.status !== 'passed');
    const hours = c => Math.max(0, (Date.parse(c.answeredAt) - Date.parse(c.sentAt)) / 3_600_000);
    const answered = sent.filter(c => c.status === 'known' && c.answeredAt);
    const within = answered.filter(c => hours(c) <= 24);
    const byVariant = v => {
      const s = sent.filter(c => c.variant === v), a = s.filter(c => c.status === 'known' && c.answeredAt);
      const h = a.map(hours).sort((x, y) => x - y);
      return { sent: s.length, answered: a.length, medianHours: h.length ? Math.round(h[Math.floor(h.length / 2)] * 10) / 10 : null };
    };
    return {
      sent: sent.length, answered: answered.length,
      within24h: sent.length ? Math.round((within.length / sent.length) * 100) : null,
      queued: this.cards.filter(c => c.status === 'queued').length,
      variants: { a: byVariant('a'), b: byVariant('b') },
      limit: this.dailyLimit,
    };
  }

  openCorrect(card, trigger_id, initial = card.draft) {
    return this.web.views.open({
      trigger_id,
      view: {
        type: 'modal', callback_id: 'index_correct', private_metadata: card.id,
        title: { type: 'plain_text', text: card.draft ? 'Correct the answer' : 'Answer' },
        submit: { type: 'plain_text', text: 'Save' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `*${esc(card.question)}*` } },
          { type: 'input', block_id: 'answer', label: { type: 'plain_text', text: 'The answer Index should keep' },
            element: { type: 'plain_text_input', action_id: 'text', multiline: true, ...(initial ? { initial_value: initial.slice(0, 3000) } : {}) } },
        ],
      },
    });
  }

  openPass(card, trigger_id) {
    return this.web.views.open({
      trigger_id,
      view: {
        type: 'modal', callback_id: 'index_pass', private_metadata: card.id,
        title: { type: 'plain_text', text: 'Pass it on' },
        submit: { type: 'plain_text', text: 'Send' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `*${esc(card.question)}*` } },
          { type: 'input', block_id: 'who', label: { type: 'plain_text', text: 'Who would know?' },
            element: { type: 'users_select', action_id: 'user', placeholder: { type: 'plain_text', text: 'Pick a person' } } },
        ],
      },
    });
  }

  // Best match in the workspace for a name Claude suggested, for preselecting.
  match(name) {
    if (!name) return '';
    const n = name.toLowerCase();
    const users = [...this.users.values()];
    return (users.find(u => u.name.toLowerCase() === n) || users.find(u => u.name.toLowerCase().startsWith(n.split(' ')[0])) || {}).id || '';
  }
}

function publicCard(c) {
  return { id: c.id, question: c.question, toName: c.toName, status: c.status, answer: c.answer, by: c.by, at: c.at, sentAt: c.sentAt || '', sendAfter: c.sendAfter || '' };
}

function fmtTime(iso) {
  const d = new Date(iso);
  const day = d.toDateString() === new Date().toDateString() ? 'today' : d.toLocaleDateString('en-US', { weekday: 'long' });
  return `${day} at ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
}

function words(s) { return new Set((String(s).toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 2 && !['the', 'and', 'for', 'what', 'when', 'who', 'how', 'does', 'did', 'are', 'was', 'with', 'about'].includes(w))); }
function similar(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / Math.max(A.size, B.size);
}

export { publicCard };

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function explain(err) {
  const code = err?.data?.error || err?.code || err?.message || 'unknown error';
  const known = {
    invalid_auth: 'Slack rejected SLACK_BOT_TOKEN.',
    not_authed: 'SLACK_BOT_TOKEN is missing.',
    account_inactive: 'The Slack app was uninstalled or its token revoked.',
    missing_scope: `The Slack app is missing a permission${err?.data?.needed ? ` (${err.data.needed})` : ''}. Reinstall it from slack-manifest.yml.`,
    ratelimited: 'Slack is rate limiting Index. Try again in a minute.',
    slack_webapi_rate_limited_error: 'Slack is rate limiting Index. Try again in a minute.',
  };
  return known[code] || `Slack error: ${code}`;
}
