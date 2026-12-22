/**
 * Sessions started by a CLI without daemon control tokens (1.2.5 and earlier)
 * keep running across a daemon upgrade. They find a daemon only through
 * daemon.state.json and register with POST /session-started without a token.
 *
 * A replacement daemon accepts that registration only while its window is
 * open, for a session it had stored before it started, when the request
 * carries that session's stored encryption key and names a live process of
 * this user that started before the daemon process (so neither the daemon nor
 * a child it started). Every other request still needs the control token.
 */

import { timingSafeEqual } from 'node:crypto';
import { decodeBase64 } from '@/api/encryption';
import type { PersistedSession } from '@/persistence';
import { readProcessIdentity } from './processStatus';

export type LegacySessionRegistration = {
  sessionId: string;
  metadata?: { hostPid?: unknown } | null;
  encryption?: { encryptionKey: string };
};

export type LegacySessionRegistrationAdmission = (registration: LegacySessionRegistration) => Promise<boolean>;

/**
 * Returns undefined when no session stored during this machine boot could
 * still be running, so the daemon keeps every route token-only.
 */
export function createLegacySessionRegistrationAdmission(options: {
  /** Sessions this daemon read from its private store before it started. */
  storedSessions: Record<string, PersistedSession>;
  bootTimeMs: number;
  /** When the daemon process started. */
  daemonStartedAtMs: number;
  /** Old sessions re-register within seconds; the daemon closes this soon after. */
  isOpen: () => boolean;
}): LegacySessionRegistrationAdmission | undefined {
  const keys = new Map<string, Uint8Array>();
  for (const [sessionId, session] of Object.entries(options.storedSessions)) {
    // A process from an earlier machine boot cannot still be running.
    if (!(session.savedAt >= options.bootTimeMs) || typeof session.encryptionKey !== 'string') continue;
    try {
      keys.set(sessionId, decodeBase64(session.encryptionKey));
    } catch {
      // An unreadable stored key admits nothing.
    }
  }
  if (keys.size === 0) return undefined;

  return async ({ sessionId, metadata, encryption }) => {
    try {
      const stored = keys.get(sessionId);
      const pid = metadata?.hostPid;
      if (!options.isOpen() || !stored || typeof encryption?.encryptionKey !== 'string'
        || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
      const presented = decodeBase64(encryption.encryptionKey);
      if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return false;
      // Throws unless the process is alive and this user may signal it.
      process.kill(pid, 0);
      // `ps` reports the start to within one second: require it before the daemon process.
      const identity = await readProcessIdentity(pid);
      return identity.status === 'process' && identity.earliestStartMs + 1000 <= options.daemonStartedAtMs;
    } catch {
      return false;
    }
  };
}
