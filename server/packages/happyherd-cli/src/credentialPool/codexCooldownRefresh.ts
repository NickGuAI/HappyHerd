import { CodexAppServerClient, isCodexUnauthorizedError } from '@/codex/codexAppServerClient';
import { buildSessionChildEnvironment } from '@/daemon/sessionEnvironment';
import { logger } from '@/ui/logger';
import { loadManagedCodexAuth, managedCodexAccessTokenExpired, refreshManagedCodexAuth } from './codexAuth';
import { classifyCodexRateLimits, type CodexCooldownReading } from './providerLimits';
import {
  credentialAccountEnvironment,
  listCredentialAccounts,
  reconcileCredentialAccountCooldown,
  type CredentialPoolPaths,
} from './store';
import type { CredentialAccount } from './types';

/** How often the saved pool is checked for cooled-down accounts. Starts no process. */
export const COOLDOWN_CHECK_INTERVAL_MS = 60_000;
/** Time between two live reads of one cooled-down account. */
export const COOLDOWN_READ_INTERVAL_MS = 5 * 60_000;
/** Longest wait after repeated reads that settle nothing. */
export const COOLDOWN_READ_MAX_INTERVAL_MS = 60 * 60_000;
const COOLDOWN_READ_TIMEOUT_MS = 45_000;

type CooldownRead = CodexCooldownReading | { type: 'unsupported' };

async function readOnce(environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<CodexCooldownReading> {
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
  signal.throwIfAborted();
  // An idle account's token expires. Codex does not repeat a read that failed
  // for this reason, and may not ask for a new token either.
  if (managedCodexAccessTokenExpired(auth)) await refreshManagedCodexAuth(auth);
  try {
    return await readOnce(environment, signal);
  } catch (error) {
    if (signal.aborted || !isCodexUnauthorizedError(error)) throw error;
    // Reuses a token that was already renewed since `auth` was loaded.
    await refreshManagedCodexAuth(auth);
    return readOnce(environment, signal);
  }
}

type AccountReads = {
  at: number;
  waitMs: number;
  /** Cleared here, and Codex has not confirmed a limit since. */
  cleared: boolean;
};

/**
 * Keeps saved Codex cooldowns in step with the provider. A cooldown is written
 * once, when a session hits its limit; without this it lasts until that time
 * passes, even when Codex has already made the account usable again.
 */
export class CodexCooldownRefresher {
  private readonly read: typeof readManagedCodexCooldown;
  private readonly reads = new Map<string, AccountReads>();
  private readonly stopped = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly options: {
    environment: NodeJS.ProcessEnv;
    onChanged: () => void;
    paths?: CredentialPoolPaths;
    read?: typeof readManagedCodexCooldown;
  }) {
    this.read = options.read ?? readManagedCodexCooldown;
  }

  start(): void {
    this.arm(0);
  }

  async dispose(): Promise<void> {
    this.stopped.abort();
    clearTimeout(this.timer);
    await this.running;
    // Refresh tokens are single-use, so a renewal must be saved before the
    // daemon exits. Codex may have asked for one too; both hold the pool queue.
    try {
      await listCredentialAccounts('codex', this.options.paths);
    } catch (error) {
      this.logFailure('Failed to wait for saved Codex credentials', error);
    }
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
    const { accounts } = await listCredentialAccounts('codex', this.options.paths);
    const keyOf = (account: CredentialAccount) => `${account.id}:${account.credentialVersion}`;
    const registered = new Set(accounts.map(keyOf));
    for (const key of this.reads.keys()) if (!registered.has(key)) this.reads.delete(key);

    for (const account of accounts) {
      if (this.stopped.signal.aborted) return;
      if (account.limitedUntil === null || account.limitedUntil <= Date.now()) continue;
      const last = this.reads.get(keyOf(account)) ?? { at: 0, waitMs: COOLDOWN_READ_INTERVAL_MS, cleared: false };
      // updatedAt is when this cooldown was saved: a limit just reported by a
      // session is not questioned right away.
      if (Date.now() < Math.max(account.updatedAt, last.at) + last.waitMs) continue;
      const next = await this.refresh(account, last);
      this.reads.set(keyOf(account), { at: Date.now(), ...next });
    }
  }

  /** Returns when and how this account may be read again. */
  private async refresh(account: CredentialAccount, last: AccountReads): Promise<Omit<AccountReads, 'at'>> {
    const slower = { waitMs: Math.min(last.waitMs * 2, COOLDOWN_READ_MAX_INTERVAL_MS), cleared: last.cleared };
    try {
      const reading = await this.read(
        buildSessionChildEnvironment(this.options.environment, credentialAccountEnvironment(account)),
        AbortSignal.any([this.stopped.signal, AbortSignal.timeout(COOLDOWN_READ_TIMEOUT_MS)]),
      );
      if (reading.type === 'unsupported') return { ...slower, waitMs: Number.POSITIVE_INFINITY };
      // Ordinary usage does not cover every limit, such as one model's own. If
      // sessions hit a limit again that Codex never confirmed, clearing it again
      // would only repeat that, so the saved time stands.
      if (reading.type === 'unknown' || (reading.type === 'usable' && last.cleared)) return slower;

      const limitedUntil = reading.type === 'usable' ? null : reading.limitedUntil;
      const changed = (reading.type === 'usable' || limitedUntil !== null)
        && await reconcileCredentialAccountCooldown(account, limitedUntil, { paths: this.options.paths });
      if (changed) {
        logger.debug(`[CREDENTIAL POOL] Codex account ${account.id} cooldown refreshed: ${
          limitedUntil === null ? 'usable' : `limited until ${new Date(limitedUntil).toISOString()}`}`);
        if (!this.stopped.signal.aborted) this.options.onChanged();
      }
      return { waitMs: COOLDOWN_READ_INTERVAL_MS, cleared: changed && limitedUntil === null };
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
