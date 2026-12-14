import type { RealtimeEvent } from "../shared/types";
import type { SessionRow, Store } from "./store";
import { fail } from "./security";

interface Client {
  userId: string;
  tokenHash: string;
  expires: number;
  controller: ReadableStreamDefaultController<Uint8Array>;
  stop: () => void;
}
export class RealtimeHub {
  private clients = new Set<Client>();
  private encoder = new TextEncoder();
  // Server-side side effects of conversation events, such as stopping rings.
  private observers = new Set<(event: RealtimeEvent) => void>();
  constructor(private store: Store) {}
  observe(observer: (event: RealtimeEvent) => void) {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }
  online() {
    return new Set(Array.from(this.clients, (c) => c.userId));
  }
  private valid(client: Client): boolean {
    const user = this.store.getUser(client.userId);
    return (
      client.expires > Date.now() &&
      Boolean(
        user &&
        !user.disabled &&
        this.store.db
          .query("SELECT 1 FROM sessions WHERE token_hash=?")
          .get(client.tokenHash),
      )
    );
  }
  connect(session: SessionRow, signal: AbortSignal): Response {
    if (
      [...this.clients].filter((c) => c.userId === session.user_id).length >= 5
    )
      return fail(429, "Too many event connections");
    let client: Client;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let stopped = false;
        let timer: ReturnType<typeof setInterval> | undefined;
        const stop = () => {
          if (stopped) return;
          stopped = true;
          if (timer) clearInterval(timer);
          this.clients.delete(client);
          if (!this.online().has(client.userId))
            this.emit({
              type: "presence.changed",
              userId: client.userId,
              online: false,
            });
          signal.removeEventListener("abort", stop);
          try {
            controller.close();
          } catch {
            /* already closed/cancelled */
          }
        };
        client = {
          userId: session.user_id,
          tokenHash: session.token_hash,
          expires: session.expires_at,
          controller,
          stop,
        };
        if (!this.online().has(client.userId))
          this.emit({
            type: "presence.changed",
            userId: client.userId,
            online: true,
          });
        this.clients.add(client);
        controller.enqueue(this.encoder.encode('data: {"type":"ready"}\n\n'));
        signal.addEventListener("abort", stop, { once: true });
        timer = setInterval(() => {
          if (!this.valid(client) || (controller.desiredSize ?? 1) < -50)
            return stop();
          try {
            controller.enqueue(this.encoder.encode(": heartbeat\n\n"));
          } catch {
            stop();
          }
        }, 15_000);
        timer.unref();
        if (signal.aborted) stop();
      },
      cancel: () => client?.stop(),
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }
  emitTo(userId: string, event: RealtimeEvent) {
    this.broadcast(event, (client) => client.userId === userId);
  }
  emit(
    event: RealtimeEvent,
    conversationId?: string,
    publicConversation = false,
  ) {
    this.broadcast(
      event,
      (client) =>
        !conversationId ||
        publicConversation ||
        this.store.isMember(conversationId, client.userId),
    );
    for (const observer of this.observers) {
      try {
        observer(event);
      } catch {
        console.warn("Unable to process an event");
      }
    }
  }
  private broadcast(event: RealtimeEvent, allow: (client: Client) => boolean) {
    const data = this.encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    for (const client of this.clients) {
      if (!this.valid(client)) {
        client.stop();
        continue;
      }
      if (!allow(client)) continue;
      if ((client.controller.desiredSize ?? 1) < -50) {
        client.stop();
        continue;
      }
      try {
        client.controller.enqueue(data);
      } catch {
        client.stop();
      }
    }
  }
  revoke(userId: string) {
    for (const c of this.clients) if (c.userId === userId) c.stop();
  }
  revokeSession(tokenHash: string) {
    for (const c of this.clients) if (c.tokenHash === tokenHash) c.stop();
  }
  close() {
    for (const c of this.clients) c.stop();
  }
}
