import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Recording } from './media.js';

export type Role = 'tutor' | 'student';
export interface Session {
  room: string;
  expiresAt: number;
  consent: Record<Role, boolean>;
  egressId?: string;
  // Written before requesting egress, so a crash cannot silently start a second recorder.
  recordingPending?: boolean;
  closed?: boolean;
  terminationPending?: boolean;
  recordings?: Recording[];
}

/** Single-process durable store. One API instance per file; not a distributed database. */
export class SessionStore {
  private sessions = new Map<string, Session>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private path?: string) {}
  async load(): Promise<void> {
    if (!this.path) return;
    try {
      this.sessions = new Map(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  get(room: string): Session | undefined {
    return this.sessions.get(room);
  }
  values(): Session[] {
    return [...this.sessions.values()];
  }
  async save(session: Session): Promise<void> {
    this.sessions.set(session.room, session);
    if (this.path) {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, JSON.stringify([...this.sessions]), { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
    }
  }
  /** Serialize read/check/write operations, including recording start and consent revocation. */
  exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => {});
    return next;
  }
}
