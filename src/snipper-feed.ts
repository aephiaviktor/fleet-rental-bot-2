import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { address, createSolanaRpc, type Base64EncodedBytes } from '@solana/kit';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';
import { discriminator } from './snipper-sage.js';

export type MarketUpdate = { address: string; slot: number; data: string; changed: number; revision: number };
const Socket = createRequire(import.meta.url)('ws') as new (url: string) => WebSocket & {
  ping(): void; terminate(): void; on(event: 'pong', callback: () => void): void;
};
const bytes = discriminator.toString('base64') as Base64EncodedBytes;

// A short renewable lease lets one desktop instance subscribe on behalf of all factions.
export function watchContracts(db: DatabaseSync, rpcUrl: string, receive: (row: MarketUpdate, initial: boolean) => void,
  status: (connected: boolean) => void) {
  const id = randomUUID();
  let stopped = false;
  let socket: InstanceType<typeof Socket> | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let revision = 0;
  let connected = false;
  let retryAfter = 0;
  const started = Date.now();
  const updates = db.prepare('SELECT * FROM snipper_market WHERE revision > ? ORDER BY revision');
  const write = db.prepare(`INSERT INTO snipper_market VALUES(?,?,?,?,(SELECT coalesce(max(revision),0)+1 FROM snipper_market))
    ON CONFLICT(address) DO UPDATE SET data=excluded.data,slot=excluded.slot,
      revision=excluded.revision,changed=excluded.changed
    WHERE excluded.slot>=snipper_market.slot AND excluded.data!=snipper_market.data`);
  const feed = db.prepare('SELECT * FROM snipper_feed WHERE id=1');
  const drain = () => {
    const row = feed.get()!;
    const online = Boolean(row.online) && Number(row.expires) > Date.now();
    if (connected !== online) status(connected = online);
    if (!online) return;
    for (const item of updates.all(revision) as MarketUpdate[]) {
      revision = item.revision;
      try { receive(item, item.changed < started || Date.now() - item.changed > 15000); }
      catch { /* Ignore malformed or unsupported contract data. */ }
    }
  };
  function close() {
    clearInterval(heartbeat);
    const previous = socket;
    socket = undefined;
    previous?.terminate();
    if (!stopped) {
      db.prepare('UPDATE snipper_feed SET online=0,expires=0 WHERE leader=?').run(id);
      retryAfter = Date.now() + 5000;
      drain();
    }
  }
  function connect() {
    const url = new URL(rpcUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = socket = new Socket(url.href);
    let responseAt = Date.now();
    let subscribed = false;
    const opened = Date.now();
    const active = () => !stopped && socket === ws && feed.get()?.leader === id;
    ws.on('pong', () => { responseAt = Date.now(); });
    heartbeat = setInterval(() => {
      if (!active() || (!subscribed && Date.now() - opened > 20000) || Date.now() - responseAt > 30000) return close();
      if (ws.readyState === 1) ws.ping();
    }, 12000);
    ws.onclose = ws.onerror = () => { if (socket === ws) close(); };
    ws.onopen = () => ws.send(JSON.stringify({jsonrpc:'2.0', id:1, method:'programSubscribe',
      params:[NEXT_GEN_SRSLY_PROGRAM_ID, {encoding:'base64', commitment:'confirmed',
        filters:[{memcmp:{offset:0, encoding:'base64', bytes}}]}]}));
    ws.onmessage = async event => {
      if (!active()) return;
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.error) return close();
        if (msg.id === 1 && typeof msg.result === 'number' && !subscribed) {
          subscribed = true;
          // Subscribe before seeding. A live update received during the scan takes precedence.
          const seed = await createSolanaRpc(rpcUrl).getProgramAccounts(address(NEXT_GEN_SRSLY_PROGRAM_ID), {
            commitment:'confirmed', encoding:'base64', withContext:true,
            filters:[{memcmp:{offset:0n, encoding:'base64', bytes}}],
          }).send({abortSignal:AbortSignal.timeout(20000)});
          if (!active()) return;
          const slot = Number(seed.context.slot);
          const current = new Set<string>();
          db.exec('BEGIN IMMEDIATE');
          try {
            for (const {pubkey,account} of seed.value) {
              current.add(pubkey);
              write.run(pubkey,slot,account.data[0],0);
            }
            for (const row of db.prepare('SELECT address FROM snipper_market WHERE slot<=? AND data!=?').all(slot,'')) {
              if (!current.has(String(row.address))) write.run(row.address,slot,'',0);
            }
            db.prepare('UPDATE snipper_feed SET online=1 WHERE leader=?').run(id);
            db.exec('COMMIT');
          } catch (error) { db.exec('ROLLBACK'); throw error; }
          drain();
        } else if (msg.method === 'programNotification') {
          const {context, value} = msg.params.result;
          if (value.account.owner !== NEXT_GEN_SRSLY_PROGRAM_ID) return;
          write.run(address(value.pubkey),context.slot,value.account.data[0],Date.now());
          drain();
        }
      } catch { if (active()) close(); }
    };
  }
  function elect() {
    if (Date.now() < retryAfter) return;
    const now = Date.now();
    const won = db.prepare(`UPDATE snipper_feed SET online=CASE WHEN leader=? THEN online ELSE 0 END,
      leader=?, expires=? WHERE id=1 AND (leader=? OR expires<=?)`).run(id,id,now+6000,id,now).changes;
    if (won && !socket) connect();
    if (!won && socket) close();
  }
  elect();
  const guard = (work: () => void) => () => {
    try { work(); } catch { if (connected) status(connected = false); }
  };
  const lease = setInterval(guard(elect), 2000);
  const poll = setInterval(guard(drain), 75);
  return () => {
    stopped = true;
    clearInterval(lease);
    clearInterval(poll);
    close();
    db.prepare('UPDATE snipper_feed SET online=0,expires=0 WHERE leader=?').run(id);
  };
}
