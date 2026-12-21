import { execSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig } from '@/persistence';
import { createSessionMetadata, superSessionMetadataForReconnect } from './createSessionMetadata';

vi.mock('node:child_process', () => ({
    execSync: vi.fn(),
}));

const mockedExecSync = vi.mocked(execSync);

function createSandboxConfig(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
    return {
        enabled: true,
        workspaceRoot: '~/Developer',
        sessionIsolation: 'workspace',
        customWritePaths: [],
        denyReadPaths: ['~/.ssh', '~/.aws', '~/.gnupg'],
        extraWritePaths: ['/tmp'],
        denyWritePaths: ['.env'],
        networkMode: 'allowed',
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: true,
        ...overrides,
    };
}

describe('createSessionMetadata', () => {
    beforeEach(() => {
        mockedExecSync.mockReset();
        mockedExecSync.mockReturnValue('main\n');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it.each([true, false, undefined])('restores only the refreshed Super Session designation (%s)', (isSuperSession) => {
        vi.stubEnv('HAPPYHERD_SUPER_SESSION', '1');
        const { metadata } = createSessionMetadata({ flavor: 'codex', machineId: 'machine-1' });
        metadata.automationRunId = 'local-run';
        const refreshed = { ...metadata, isSuperSession, automationRunId: 'server-run' };

        const designation = superSessionMetadataForReconnect(refreshed);
        expect(designation).toEqual({ isSuperSession: isSuperSession === true ? true : undefined });
        Object.assign(metadata, designation);
        expect(metadata.isSuperSession).toBe(isSuperSession === true ? true : undefined);
        expect(metadata.automationRunId).toBe('local-run');
    });

    it.each(['claude', 'codex', 'gemini', 'grok', 'dsh', 'opencode', 'agy', 'acp'] as const)(
        'does not publish an unconsumed Commander file receipt for %s metadata',
        (flavor) => {
            const files = [
                { kind: 'commander', path: '/context/COMMANDER.md' },
                { kind: 'working-memory', path: '/context/memory/1-working-memory.md' },
            ];
            vi.stubEnv('HAPPYHERD_COMMANDER_ID', 'athena');
            vi.stubEnv('HAPPYHERD_COMMANDER_CONTEXT_FILES', JSON.stringify(files));
            const { metadata } = createSessionMetadata({ flavor, machineId: 'machine-context' });
            expect(metadata.commanderContextFiles).toBeUndefined();
        },
    );

    it('records the Codex provider home only for Codex sessions', () => {
        vi.stubEnv('CODEX_HOME', '/tmp/original-codex-home');

        const codex = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-codex-home',
        });
        const claude = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-claude-home',
        });

        expect(codex.metadata.codexHome).toBe('/tmp/original-codex-home');
        expect(claude.metadata.codexHome).toBeUndefined();
    });

    it('records the Grok provider home only for Grok sessions', () => {
        vi.stubEnv('GROK_HOME', '/tmp/original-grok-home');

        const grok = createSessionMetadata({
            flavor: 'grok',
            machineId: 'machine-grok-home',
        });
        const claude = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-claude-grok-home',
        });

        expect(grok.metadata.grokHome).toBe('/tmp/original-grok-home');
        expect(claude.metadata.grokHome).toBeUndefined();
    });

    it('sets metadata.sandbox to the config when enabled', () => {
        const sandbox = createSandboxConfig();
        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-1',
            startedBy: 'terminal',
            sandbox,
        });

        expect(metadata.sandbox).toEqual(sandbox);
    });

    it('sets metadata.sandbox to null when sandbox is disabled', () => {
        const sandbox = createSandboxConfig({ enabled: false });
        const { metadata } = createSessionMetadata({
            flavor: 'gemini',
            machineId: 'machine-2',
            startedBy: 'daemon',
            sandbox,
        });

        expect(metadata.sandbox).toBeNull();
    });

    it('sets metadata.sandbox to null when sandbox is not provided', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-3',
        });

        expect(metadata.sandbox).toBeNull();
    });

    it('sets metadata.dangerouslySkipPermissions to null when not provided', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-4',
        });

        expect(metadata.dangerouslySkipPermissions).toBeNull();
    });

    it('sets metadata.dangerouslySkipPermissions when provided', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-5',
            dangerouslySkipPermissions: true,
        });

        expect(metadata.dangerouslySkipPermissions).toBe(true);
    });

    it('sets fork lineage metadata when provided', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-6',
            parentSessionId: 'happyherd-source',
            forkedFromMessageId: 'message-2',
        });

        expect(metadata.parentSessionId).toBe('happyherd-source');
        expect(metadata.forkedFromMessageId).toBe('message-2');
    });

    it('sets fresh provider-continuation lineage from the daemon handoff', () => {
        vi.stubEnv('HAPPYHERD_CONTINUED_FROM_SESSION_ID', 'happyherd-source');

        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-continuation',
        });

        expect(metadata.continuedFromSessionId).toBe('happyherd-source');
        expect(metadata.parentSessionId).toBeUndefined();
    });

    it('records the --notify-parent parent from the daemon handoff without passing it on', () => {
        vi.stubEnv('HAPPYHERD_ORCHESTRATOR_SESSION_ID', 'happyherd-parent');

        const worker = createSessionMetadata({ flavor: 'codex', machineId: 'machine-worker' });
        const later = createSessionMetadata({ flavor: 'codex', machineId: 'machine-worker' });

        expect(worker.metadata.orchestratorSessionId).toBe('happyherd-parent');
        expect(worker.metadata.parentSessionId).toBeUndefined();
        expect(later.metadata.orchestratorSessionId).toBeUndefined();
        expect(process.env.HAPPYHERD_ORCHESTRATOR_SESSION_ID).toBeUndefined();
    });

    it('sets metadata.isSideChat when the session is a side chat', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-side',
            parentSessionId: 'happyherd-parent',
            isSideChat: true,
        });

        expect(metadata.isSideChat).toBe(true);
        expect(metadata.parentSessionId).toBe('happyherd-parent');
    });

    it('persists the daemon Super Session marker in provider metadata', () => {
        vi.stubEnv('HAPPYHERD_SUPER_SESSION', '1');

        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-assistant',
        });

        expect(metadata.isSuperSession).toBe(true);
    });

    it.each(['gemini', 'grok', 'dsh', 'agy'] as const)(
        'sets exact side-chat lineage from the daemon handoff for %s',
        (flavor) => {
            vi.stubEnv('HAPPYHERD_FORKED_FROM_SESSION_ID', 'happyherd-parent');
            vi.stubEnv('HAPPYHERD_SIDE_CHAT', '1');

            const { metadata } = createSessionMetadata({
                flavor,
                machineId: 'machine-side',
            });

            expect(metadata.parentSessionId).toBe('happyherd-parent');
            expect(metadata.isSideChat).toBe(true);
        },
    );

    it('consumes side-chat lineage so a later ordinary provider launch cannot inherit it', () => {
        vi.stubEnv('HAPPYHERD_FORKED_FROM_SESSION_ID', 'happyherd-parent');
        vi.stubEnv('HAPPYHERD_SIDE_CHAT', '1');

        const sideChat = createSessionMetadata({
            flavor: 'gemini',
            machineId: 'machine-side',
        });
        const ordinarySession = createSessionMetadata({
            flavor: 'gemini',
            machineId: 'machine-normal',
        });

        expect(sideChat.metadata).toMatchObject({
            parentSessionId: 'happyherd-parent',
            isSideChat: true,
        });
        expect(ordinarySession.metadata.parentSessionId).toBeUndefined();
        expect(ordinarySession.metadata.isSideChat).toBeUndefined();
        expect(process.env.HAPPYHERD_FORKED_FROM_SESSION_ID).toBeUndefined();
        expect(process.env.HAPPYHERD_SIDE_CHAT).toBeUndefined();
    });

    it('does not accept a parent handoff without the side-chat marker', () => {
        vi.stubEnv('HAPPYHERD_FORKED_FROM_SESSION_ID', 'happyherd-parent');

        const { metadata } = createSessionMetadata({
            flavor: 'gemini',
            machineId: 'machine-normal',
        });

        expect(metadata.parentSessionId).toBeUndefined();
        expect(metadata.isSideChat).toBeUndefined();
    });

    it('persists target-daemon confirmed launch settings from the scoped handoff', () => {
        vi.stubEnv('HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON', JSON.stringify({
            provider: 'codex',
            model: 'gpt-5.6-sol',
            effort: 'high',
            permission: 'yolo',
        }));

        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-remote',
            startedBy: 'daemon',
        });

        expect(metadata.spawnSettings).toEqual({
            provider: 'codex',
            model: 'gpt-5.6-sol',
            effort: 'high',
            permission: 'yolo',
        });
    });

    it('lets the target-daemon handoff override direct launch settings', () => {
        vi.stubEnv('HAPPYHERD_MACHINE_SESSION_SETTINGS_JSON', JSON.stringify({
            provider: 'grok',
            model: 'grok-build',
            effort: null,
            permission: 'dontAsk',
        }));

        const { metadata } = createSessionMetadata({
            flavor: 'grok',
            machineId: 'machine-remote',
            startedBy: 'daemon',
            spawnSettings: {
                provider: 'grok',
                model: 'grok-build',
                effort: null,
                permission: 'bypassPermissions',
            },
        });

        expect(metadata.spawnSettings?.permission).toBe('dontAsk');
    });

    it('omits metadata.isSideChat for a normal session', () => {
        const { metadata } = createSessionMetadata({
            flavor: 'claude',
            machineId: 'machine-normal',
        });

        expect(metadata.isSideChat).toBeUndefined();
    });

    it('records only the opaque governed Discord surface id from session context', () => {
        const previous = process.env.HAPPYHERD_AGENT_SURFACE_ID;
        process.env.HAPPYHERD_AGENT_SURFACE_ID = 'dm:discord-user-1';
        try {
            const { metadata } = createSessionMetadata({
                flavor: 'codex',
                machineId: 'machine-1',
            });
            expect(metadata.happyHerdAgentSurfaceId).toBe('dm:discord-user-1');
        } finally {
            if (previous === undefined) {
                delete process.env.HAPPYHERD_AGENT_SURFACE_ID;
            } else {
                process.env.HAPPYHERD_AGENT_SURFACE_ID = previous;
            }
        }
    });

    it('records exact automation run provenance without affecting ordinary sessions', () => {
        const automationId = crypto.randomUUID();
        const runId = crypto.randomUUID();
        process.env.HAPPYHERD_AUTOMATION_ID = automationId;
        process.env.HAPPYHERD_AUTOMATION_RUN_ID = runId;
        process.env.HAPPYHERD_AUTOMATION_KIND = 'heartbeat';
        try {
            const automated = createSessionMetadata({
                flavor: 'codex',
                machineId: 'machine-automation',
                startedBy: 'daemon',
            });
            expect(automated.metadata).toMatchObject({
                automationId,
                automationRunId: runId,
                automationKind: 'heartbeat',
            });
        } finally {
            delete process.env.HAPPYHERD_AUTOMATION_ID;
            delete process.env.HAPPYHERD_AUTOMATION_RUN_ID;
            delete process.env.HAPPYHERD_AUTOMATION_KIND;
        }

        const ordinary = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-ordinary',
            startedBy: 'daemon',
        });
        expect(ordinary.metadata.automationId).toBeUndefined();
        expect(ordinary.metadata.automationRunId).toBeUndefined();
    });

    it('sets metadata.gitBranch when a git branch is detected', () => {
        mockedExecSync.mockReturnValue('fix/session-status\n');

        const { metadata } = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-7',
        });

        expect(metadata.gitBranch).toBe('fix/session-status');
        expect(mockedExecSync).toHaveBeenCalledWith('git rev-parse --abbrev-ref HEAD', expect.objectContaining({
            cwd: process.cwd(),
        }));
    });

    it('records stable provider account identity only with a valid credential revision', () => {
        vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT', 'renamed');
        vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT_ID', '00000000-0000-4000-8000-000000000003');
        vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION', '4');

        const { metadata } = createSessionMetadata({ flavor: 'codex', machineId: 'machine-account' });

        expect(metadata).toMatchObject({
            providerAccount: 'renamed',
            providerAccountId: '00000000-0000-4000-8000-000000000003',
            providerAccountCredentialVersion: 4,
        });

        vi.stubEnv('HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION', 'invalid');
        const invalid = createSessionMetadata({ flavor: 'codex', machineId: 'machine-invalid' });
        expect(invalid.metadata.providerAccountId).toBeUndefined();
        expect(invalid.metadata.providerAccountCredentialVersion).toBeUndefined();
    });

    it('omits metadata.gitBranch when git is unavailable or detached', () => {
        mockedExecSync.mockReturnValue('HEAD\n');

        const detached = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-8',
        });

        expect(detached.metadata.gitBranch).toBeUndefined();

        mockedExecSync.mockImplementation(() => {
            throw new Error('not a git repository');
        });

        const unavailable = createSessionMetadata({
            flavor: 'codex',
            machineId: 'machine-9',
        });

        expect(unavailable.metadata.gitBranch).toBeUndefined();
    });
});
