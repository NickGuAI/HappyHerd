import { afterEach, describe, expect, it, vi } from 'vitest';

import { startDaemonControlServer } from './controlServer';

describe('provider-limit daemon control route', () => {
  let stop: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await stop?.();
    stop = null;
  });

  it('passes a restored native conversation receipt with the registered session', async () => {
    const onHappyHerdSessionWebhook = vi.fn();
    const server = await startDaemonControlServer({
      getChildren: () => [], stopSession: () => false, spawnSession: vi.fn(), sideChat: vi.fn(),
      requestShutdown: vi.fn(), onHappyHerdSessionWebhook, onProviderLimited: vi.fn(), automations: {} as any,
    });
    stop = server.stop;
    const response = await fetch(`http://127.0.0.1:${server.port}/session-started`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({ sessionId: 'original-session', metadata: { hostPid: 123 }, nativeResumeId: 'retained-thread' }),
    });
    expect(response.status).toBe(200);
    expect(onHappyHerdSessionWebhook).toHaveBeenCalledExactlyOnceWith('original-session', { hostPid: 123 }, undefined, 'retained-thread', undefined);
  });

  it('passes a native restoration cancellation separately from success', async () => {
    const onHappyHerdSessionWebhook = vi.fn();
    const server = await startDaemonControlServer({
      getChildren: () => [], stopSession: () => false, spawnSession: vi.fn(), sideChat: vi.fn(),
      requestShutdown: vi.fn(), onHappyHerdSessionWebhook, onProviderLimited: vi.fn(), automations: {} as any,
    });
    stop = server.stop;
    const response = await fetch(`http://127.0.0.1:${server.port}/session-started`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({ sessionId: 'original-session', metadata: { hostPid: 123 }, nativeResumeId: 'retained-thread', nativeResumeFailed: true }),
    });
    expect(response.status).toBe(200);
    expect(onHappyHerdSessionWebhook).toHaveBeenCalledExactlyOnceWith('original-session', { hostPid: 123 }, undefined, 'retained-thread', true);
  });

  it('accepts dsh quota notices without a credential-pool account', async () => {
    const onProviderLimited = vi.fn(() => true);
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: vi.fn(),
      sideChat: vi.fn(),
      requestShutdown: vi.fn(),
      onHappyHerdSessionWebhook: vi.fn(),
      onProviderLimited,
      automations: {} as any,
    });
    stop = server.stop;

    const response = await fetch(`http://127.0.0.1:${server.port}/provider-limited`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({
        sessionId: 'dsh-session',
        provider: 'dsh',
        limitedUntil: 1234,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'scheduled' });
    expect(onProviderLimited).toHaveBeenCalledWith({
      sessionId: 'dsh-session',
      provider: 'dsh',
      limitedUntil: 1234,
    });
  });

  it('reports ignored when the daemon rejects a stale provider-limit notice', async () => {
    const onProviderLimited = vi.fn(() => false);
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: vi.fn(),
      sideChat: vi.fn(),
      requestShutdown: vi.fn(),
      onHappyHerdSessionWebhook: vi.fn(),
      onProviderLimited,
      automations: {} as any,
    });
    stop = server.stop;

    const response = await fetch(`http://127.0.0.1:${server.port}/provider-limited`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({
        sessionId: 'codex-session',
        provider: 'codex',
        account: 'work',
        accountId: '00000000-0000-4000-8000-000000000005',
        credentialVersion: 1,
        sourcePid: 123,
        limitedUntil: 1234,
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'ignored' });
    expect(onProviderLimited).toHaveBeenCalledWith(expect.objectContaining({ sourcePid: 123 }));
  });

  it('delegates credential mutation checks and returns a bounded rejection', async () => {
    const assertCredentialAccountMutationAllowed = vi.fn(async ({ name }: { name: string }) => {
      if (name === 'legacy') throw new Error('Finish the legacy session first.');
    });
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: vi.fn(),
      sideChat: vi.fn(),
      requestShutdown: vi.fn(),
      onHappyHerdSessionWebhook: vi.fn(),
      onProviderLimited: vi.fn(),
      assertCredentialAccountMutationAllowed,
      automations: {} as any,
    });
    stop = server.stop;
    const post = (body: unknown) => fetch(`http://127.0.0.1:${server.port}/credential-account-mutation-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify(body),
    });

    const allowed = await post({ provider: 'codex', name: 'work' });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toEqual({ status: 'allowed' });
    const rejected = await post({ provider: 'codex', name: 'legacy' });
    expect(rejected.status).toBe(500);
    await expect(rejected.json()).resolves.toMatchObject({ message: 'Finish the legacy session first.' });
    expect(assertCredentialAccountMutationAllowed).toHaveBeenCalledTimes(2);
  });
});
