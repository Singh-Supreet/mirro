/**
 * Cross-instance fan-out. With REDIS_URL set, every Yjs update, awareness
 * update and board event produced on one server instance is published to
 * `mirro:board:<id>` and applied by every other instance that has that board
 * loaded. Without Redis it is a no-op (single instance).
 */
export type BusKind = 'update' | 'awareness' | 'event';
export type BusHandler = (kind: BusKind, data: Uint8Array | string) => void;

export interface Bus {
  publish(boardId: string, kind: BusKind, data: Uint8Array | string): void;
  subscribe(boardId: string, handler: BusHandler): Promise<void>;
  unsubscribe(boardId: string): Promise<void>;
  close(): Promise<void>;
  readonly enabled: boolean;
}

export class LocalBus implements Bus {
  enabled = false;
  publish() {}
  async subscribe() {}
  async unsubscribe() {}
  async close() {}
}

export async function createBus(redisUrl: string, instanceId: string): Promise<Bus> {
  if (!redisUrl) return new LocalBus();
  const { Redis } = await import('ioredis');
  const pub = new Redis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: false });
  const sub = new Redis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: false });
  const handlers = new Map<string, BusHandler>();
  const chan = (id: string) => `mirro:board:${id}`;

  sub.on('message', (channel: string, raw: string) => {
    let msg: { from: string; kind: BusKind; data: string; bin: boolean };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.from === instanceId) return;
    const h = handlers.get(channel.slice('mirro:board:'.length));
    if (!h) return;
    h(msg.kind, msg.bin ? new Uint8Array(Buffer.from(msg.data, 'base64')) : msg.data);
  });
  pub.on('error', (e) => console.error('[redis pub]', e.message));
  sub.on('error', (e) => console.error('[redis sub]', e.message));

  return {
    enabled: true,
    publish(boardId, kind, data) {
      const bin = typeof data !== 'string';
      const payload = bin ? Buffer.from(data as Uint8Array).toString('base64') : (data as string);
      pub.publish(chan(boardId), JSON.stringify({ from: instanceId, kind, data: payload, bin })).catch(() => {});
    },
    async subscribe(boardId, handler) {
      handlers.set(chan(boardId), handler);
      await sub.subscribe(chan(boardId));
    },
    async unsubscribe(boardId) {
      handlers.delete(chan(boardId));
      await sub.unsubscribe(chan(boardId));
    },
    async close() {
      pub.disconnect();
      sub.disconnect();
    },
  };
}
