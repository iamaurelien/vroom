/** Messages between one customer's Vroom process and the host that started it (Node IPC). */
export type ToHost =
  /** Sent at startup: the car this process believes it has. */
  | { type: 'hello'; vin: string | null }
  /** The owner connected a car, or disconnected it. */
  | { type: 'vin'; vin: string | null }
  /** The owner asked to erase everything. */
  | { type: 'delete' }
  | { type: 'closed' };

export type FromHost =
  /** Another customer proved they have access to this car since. */
  | { type: 'release' }
  /** The purchase was refunded: stop the car's stream, then answer 'closed'. */
  | { type: 'close' };

export interface HostLink {
  send(message: ToHost): void;
  listen(handlers: { release: () => void; close: () => Promise<void> }): void;
}

export function connectHost(): HostLink {
  return {
    send: (message) => {
      if (process.connected) process.send?.(message);
    },
    listen: ({ release, close }) => {
      process.on('message', (message: FromHost) => {
        if (message.type === 'release') release();
        if (message.type === 'close') {
          const done = () => process.send?.({ type: 'closed' } satisfies ToHost);
          close().then(done, done);
        }
      });
      // Never outlive the host: nothing could reach or stop this process any more.
      process.on('disconnect', () => process.kill(process.pid, 'SIGTERM'));
    },
  };
}
