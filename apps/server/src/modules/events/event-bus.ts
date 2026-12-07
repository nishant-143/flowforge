import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { RunEvent } from './events.js';

/** Worker-directed control messages (not stored: purely a fast path; the DB state is authoritative). */
export type ControlMessage = { type: 'cancel'; taskRunIds: string[] };

export interface EventBus {
  /** Fire-and-forget notification that these (already COMMITTED) events exist. */
  publish(runId: string, events: RunEvent[]): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribe(runId: string, listener: (events: RunEvent[]) => void): Promise<() => Promise<void>>;
  publishControl(message: ControlMessage): Promise<void>;
  subscribeControl(listener: (message: ControlMessage) => void): Promise<void>;
  close(): Promise<void>;
}

/**
 * Redis Pub/Sub:
 *   PUBLISH channel message   → delivered to every connection SUBSCRIBEd to that channel right now.
 *   Nobody subscribed? Subscriber disconnected for a second? The message is simply gone.
 * No storage, no replay, no acknowledgement — that's why it's only the DOORBELL here; the events
 * themselves live in Postgres (run_events) and clients can always re-read them.
 *
 * Connection model: a connection that has issued SUBSCRIBE enters "subscriber mode" and can't run
 * normal commands, so we keep ONE dedicated subscriber connection per process and multiplex all
 * browser streams over it (reference-counted per channel), instead of one Redis connection per browser.
 */
export class RedisEventBus implements EventBus {
  private readonly subscriber: Redis;
  private readonly listeners = new Map<string, Set<(events: RunEvent[]) => void>>();
  private readonly controlListeners = new Set<(message: ControlMessage) => void>();

  constructor(
    private readonly publisher: Redis,
    private readonly prefix: string,
    private readonly logger: Logger,
  ) {
    this.subscriber = publisher.duplicate();
    this.subscriber.on('message', (channel: string, raw: string) => this.dispatch(channel, raw));
  }

  private runChannel = (runId: string) => `${this.prefix}:run:${runId}`;
  private get controlChannel() {
    return `${this.prefix}:control`;
  }

  async publish(runId: string, events: RunEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.publisher.publish(this.runChannel(runId), JSON.stringify(events));
  }

  async subscribe(runId: string, listener: (events: RunEvent[]) => void): Promise<() => Promise<void>> {
    const channel = this.runChannel(runId);
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
      await this.subscriber.subscribe(channel); // first listener for this run in this process
    }
    set.add(listener);
    return async () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(channel) === set) {
        this.listeners.delete(channel);
        await this.subscriber.unsubscribe(channel); // last one left
      }
    };
  }

  async publishControl(message: ControlMessage): Promise<void> {
    await this.publisher.publish(this.controlChannel, JSON.stringify(message));
  }

  async subscribeControl(listener: (message: ControlMessage) => void): Promise<void> {
    if (this.controlListeners.size === 0) await this.subscriber.subscribe(this.controlChannel);
    this.controlListeners.add(listener);
  }

  private dispatch(channel: string, raw: string): void {
    try {
      if (channel === this.controlChannel) {
        const message = JSON.parse(raw) as ControlMessage;
        for (const l of this.controlListeners) l(message);
        return;
      }
      const events = JSON.parse(raw) as RunEvent[];
      for (const l of this.listeners.get(channel) ?? []) l(events);
    } catch (err) {
      this.logger.warn({ err, channel }, 'Bad Pub/Sub message ignored');
    }
  }

  async close(): Promise<void> {
    this.subscriber.disconnect();
  }
}

/** For tests: a bus that never delivers anything (simulates lost Pub/Sub messages). */
export class SilentEventBus implements EventBus {
  async publish(): Promise<void> {}
  async subscribe(): Promise<() => Promise<void>> {
    return async () => {};
  }
  async publishControl(): Promise<void> {}
  async subscribeControl(): Promise<void> {}
  async close(): Promise<void> {}
}
