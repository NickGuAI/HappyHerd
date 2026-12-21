import { afterEach, describe, expect, it, vi } from 'vitest';

import { startDaemonControlServer } from './controlServer';

describe('side-chat daemon control server aliases', () => {
  let stop: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await stop?.();
    stop = null;
  });

  it.each(['/side-chat', '/side-chat-create-with-settings'])('validates context before creation through %s', async (path) => {
    const sideChat = vi.fn().mockResolvedValue({ success: true });
    const server = await startDaemonControlServer({
      getChildren: () => [], stopSession: () => false, spawnSession: vi.fn(), sideChat,
      requestShutdown: vi.fn(), onHappyHerdSessionWebhook: vi.fn(), onProviderLimited: vi.fn(),
      automations: {} as any,
    });
    stop = server.stop;
    const request = {
      action: 'create', parentSessionId: 'parent',
      brief: { outcome: 'Task', scope: 'Scope', dependencies: 'Base', writeOwnership: 'Files', verification: 'Checks', handoff: 'Evidence' },
      ...(path.endsWith('with-settings') ? { launch: { provider: 'codex' } } : {}),
    };
    for (const context of ['inherit', 'fresh', 'unknown']) {
      const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
        body: JSON.stringify({ ...request, context }),
      });
      expect(response.status).toBe(context === 'unknown' ? 400 : 200);
      if (context !== 'unknown') expect(sideChat).toHaveBeenLastCalledWith({ ...request, context });
    }
    expect(sideChat).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['inspect', 'status'],
    ['pause', 'stop'],
    ['resume', 'reopen'],
  ] as const)('normalizes %s to %s before lifecycle execution', async (alias, canonicalAction) => {
    const sideChat = vi.fn(async (request: { action: string; sessionId: string }) => ({
      schemaVersion: 1 as const,
      type: 'side-chat' as const,
      action: request.action as 'status' | 'stop' | 'reopen',
      success: true,
      parentSessionId: 'parent',
      sessionId: request.sessionId,
      child: null,
      phases: [],
    }));
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: vi.fn(),
      sideChat: sideChat as any,
      requestShutdown: vi.fn(),
      onHappyHerdSessionWebhook: vi.fn(),
      onProviderLimited: vi.fn(),
      automations: {} as any,
    });
    stop = server.stop;

    const response = await fetch(`http://127.0.0.1:${server.port}/side-chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({ action: alias, sessionId: 'child' }),
    });

    expect(response.status).toBe(200);
    expect(sideChat).toHaveBeenCalledWith({ action: canonicalAction, sessionId: 'child' });
    await expect(response.json()).resolves.toMatchObject({ action: canonicalAction });
  });

  it.each([
    { model: 'gpt-5.6-sol', effort: 'xhigh' },
    { provider: 'claude' },
    { provider: 'codex', model: 'gpt-5.6-sol', effort: 'medium', permission: 'yolo' },
    { permission: 'bypassPermissions' },
    { model: 'gpt-5.6-sol', effort: 'xhigh', permission: 'yolo' },
  ])('accepts explicit launch settings %j in a create request', async (launch) => {
    const sideChat = vi.fn(async (request: any) => ({
      schemaVersion: 2 as const,
      type: 'side-chat' as const,
      action: 'create' as const,
      success: false,
      parentSessionId: request.parentSessionId,
      sessionId: null,
      child: null,
      phases: [{ phase: 'resolve', status: 'failed' }],
    }));
    const server = await startDaemonControlServer({
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: vi.fn(),
      sideChat: sideChat as any,
      requestShutdown: vi.fn(),
      onHappyHerdSessionWebhook: vi.fn(),
      onProviderLimited: vi.fn(),
      automations: {} as any,
    });
    stop = server.stop;

    const brief = {
      outcome: 'Deliver one task.',
      scope: 'Owned files only.',
      dependencies: 'Parent context.',
      writeOwnership: 'One isolated worktree.',
      verification: 'Run focused tests.',
      handoff: 'Return evidence.',
    };
    const response = await fetch(`http://127.0.0.1:${server.port}/side-chat-create-with-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({
        action: 'create',
        parentSessionId: 'parent',
        brief,
        launch,
      }),
    });

    expect(response.status).toBe(200);
    expect(sideChat).toHaveBeenCalledWith({
      action: 'create',
      parentSessionId: 'parent',
      brief,
      launch,
    });

    const emptyLaunchResponse = await fetch(`http://127.0.0.1:${server.port}/side-chat-create-with-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({
        action: 'create',
        parentSessionId: 'parent',
        brief,
        launch: {},
      }),
    });
    expect(emptyLaunchResponse.status).toBe(400);
    const emptyPermissionResponse = await fetch(`http://127.0.0.1:${server.port}/side-chat-create-with-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${server!.controlToken}` },
      body: JSON.stringify({ action: 'create', parentSessionId: 'parent', brief, launch: { permission: ' ' } }),
    });
    expect(emptyPermissionResponse.status).toBe(400);
    expect(sideChat).toHaveBeenCalledOnce();
  });
});
