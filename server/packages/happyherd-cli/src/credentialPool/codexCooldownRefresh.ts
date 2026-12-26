import { CodexAppServerClient } from '@/codex/codexAppServerClient';
import { buildSessionChildEnvironment } from '@/daemon/sessionEnvironment';
import { logger } from '@/ui/logger';
import { loadManagedCodexAuth, managedCodexAccessTokenExpired, refreshManagedCodexAuth } from './codexAuth';
import { classifyCodexRateLimits, type CodexCooldownReading } from './providerLimits';
import {
  credentialAccountEnvironment,
  defaultCredentialPoolPaths,
  listCredentialAccounts,
  reconcileCredentialAccountCooldown,
  type CredentialPoolPaths,
} from './store';
import type { CredentialAccount } from './types';

/** How often the saved pool is checked for cooled-down accounts. Starts no process. */
export const COOLDOWN_CHECK_INTERVAL_MS = 60_000;
/** Time between two live reads of one cooled-down account. */
export const COOLDOWN_READ_INTERVAL_MS = 5 * 60_000;
/** Longest wait after repeated failed or contradicted reads. */
export const COOLDOWN_READ_MAX_INTERVAL_MS = 60 * 60_000;
const COOLDOWN_READ_TIMEOUT_MS = 45_000;

type CooldownRead = CodexCooldownReading | { type: 'unsupported' };

/**
 * Ask Codex whether a managed account may be used again. This is an account
 * read on a short-lived app-server: it starts no thread and uses no quota.
 */
export async function readManagedCodexCooldown(
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<CooldownRead> {
  const auth = await loadManagedCodexAuth(environment);
  // API keys have no ChatGPT rate limits to read; their saved time stands.
  if (auth?.kind !== 'chatgpt') return { type: 'unsupported' };
  // An idle account's token expires. Codex asks for a new one but does not
  // repeat the failed read, so renew it before connecting.
  if (managedCodexAccessTokenExpired(auth)) await refreshManagedCodexAuth(auth);
  signal.throwIfAborted();

  const client = new CodexAppServerClient(undefined, { processEnvironment: environment });
  const disconnect = () => void client.disconnect();
  signal.addEventListener('abort', disconnect, { once: true });
  try {
    await client.connect();
    signal.throwIfAborted();
    return classifyCodexRateLimits(await client.readAccountRateLimits());
  } finally {
    signal.removeEventListener('abort', disconnect);
    await client.disconnect();
  }
}

/** Stop waiting on abort. The abandoned work still settles and cleans up itself. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Keeps saved Codex cooldowns in step with the provider. A cooldown is written
 * once, when a session hits its limit; without this it lasts until that time
 * passes, even when Codex has already made the account usable again.
 */
export class CodexCooldownRefresher {
  private readonly paths: CredentialPoolPaths;
  private readonly read: typeof readManagedCodexCooldown;
  private readonly reads = new Map<string, { at: number; waitMs: number }>();
  private readonly stopped = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    environment: NodeJS.ProcessEnv;
    onChanged: () => void;
    paths?: CredentialPoolPaths;
    read?: typeof readManagedCodexCooldown;
  }) {
    this.paths = options.paths ?? defaultCredentialPoolPaths();
    this.read = options.read ?? readManagedCodexCooldown;
  }

  start(): void {
    this.arm(0);
  }

  async dispose(): Promise<void> {
    this.stopped.abort();
    clearTimeout(this.timer);
    await this.running;
  }

  private arm(delayMs: number): void {
    if (this.stopped.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.running = this.check()
        .catch((error) => this.logFailure('Failed to check saved Codex cooldowns', error))
        .finally(() => this.arm(COOLDOWN_CHECK_INTERVAL_MS));
    }, delayMs);
    this.timer.unref?.();
  }

  /** One pass over the pool. Accounts are read one at a time. */
  async check(): Promise<void> {
    const { accounts } = await listCredentialAccounts('codex', this.paths);
    const keyOf = (account: CredentialAccount) => `${account.id}:${account.credentialVersion}`;
    const registered = new Set(accounts.map(keyOf));
    for (const key of this.reads.keys()) if (!registered.has(key)) this.reads.delete(key);

    for (const account of accounts) {
      if (this.stopped.signal.aborted) return;
      if (account.limitedUntil === null || account.limitedUntil <= Date.now()) continue;
      const last = this.reads.get(keyOf(account)) ?? { at: 0, waitMs: COOLDOWN_READ_INTERVAL_MS };
      // updatedAt is when this cooldown was saved: a limit just reported by a
      // session is not questioned right away.
      if (Date.now() < Math.max(account.updatedAt, last.at) + last.waitMs) continue;
      const waitMs = await this.refresh(account, last.waitMs);
      this.reads.set(keyOf(account), { at: Date.now(), waitMs });
    }
  }

  /** Returns how long to wait before this account may be read again. */
  private async refresh(account: CredentialAccount, waitMs: number): Promise<number> {
    const slower = Math.min(waitMs * 2, COOLDOWN_READ_MAX_INTERVAL_MS);
    const signal = AbortSignal.any([this.stopped.signal, AbortSignal.timeout(COOLDOWN_READ_TIMEOUT_MS)]);
    try {
      const environment = buildSessionChildEnvironment(
        this.options.environment,
        credentialAccountEnvironment(account),
      );
      const reading = await untilAborted(this.read(environment, signal), signal);
      if (reading.type === 'unsupported') return Number.POSITIVE_INFINITY;
      if (reading.type === 'unknown') return slower;

      const limitedUntil = reading.type === 'usable' ? null : reading.limitedUntil;
      const changed = (reading.type === 'usable' || limitedUntil !== null)
        && await reconcileCredentialAccountCooldown(account, limitedUntil, { paths: this.paths });
      if (changed) {
        logger.debug(`[CREDENTIAL POOL] Codex account ${account.id} cooldown refreshed: ${
          limitedUntil === null ? 'usable' : `limited until ${new Date(limitedUntil).toISOString()}`}`);
        if (!this.stopped.signal.aborted) this.options.onChanged();
      }
      // Keep the longer wait after clearing: if sessions still hit the limit,
      // the two disagree and must not loop. A confirmed limit resets it.
      return reading.type === 'usable' ? slower : COOLDOWN_READ_INTERVAL_MS;
    } catch (error) {
      if (!this.stopped.signal.aborted) this.logFailure(`Failed to read Codex account ${account.id} limits`, error);
      return slower;
    }
  }

  /** Provider errors quote response bodies with account details; log only the kind. */
  private logFailure(message: string, error: unknown): void {
    logger.debug(`[CREDENTIAL POOL] ${message}: ${error instanceof Error ? error.name : 'unknown error'}`);
  }
}
