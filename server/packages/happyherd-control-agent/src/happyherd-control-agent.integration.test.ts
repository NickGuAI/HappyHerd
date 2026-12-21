import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { decodeBase64, encodeBase64, libsodiumEncryptForPublicKey } from './encryption';
import { testCliEnvironment } from './test-support/cliEnvironment';

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(__dirname, '..');
const repoRoot = resolve(packageDir, '..', '..');
// The integration runner initializes scratch before collection; manager subprocesses inherit it.
const environmentsDataDir = join(tmpdir(), 'dev-environments');
const environmentsDir = join(environmentsDataDir, 'envs');
const currentEnvironmentPath = join(environmentsDataDir, 'current.json');
const binPath = resolve(packageDir, 'bin', 'happyherd-control-agent.mjs');
const happyherdBinPath = resolve(repoRoot, 'packages', 'happyherd-cli', 'bin', 'happyherd.mjs');
const keepIntegrationEnv = ['1', 'true', 'yes'].includes((process.env.HAPPYHERD_AGENT_KEEP_ENV ?? '').toLowerCase());

type EnvironmentConfig = {
    name: string;
    serverPort: number;
    expoPort: number;
};

type DaemonState = {
    httpPort?: number;
    pid?: number;
};

let previousCurrentEnv: string | null = null;
let integrationEnvName: string | null = null;
let integrationEnvDir: string | null = null;
let integrationConfig: EnvironmentConfig | null = null;
let agentHomeDir: string | null = null;
let activeMachineId: string | null = null;
let testProjectDir: string | null = null;
let testWorktreeDir: string | null = null;
const spawnedSessionIds = new Set<string>();

function runPnpm(args: string[], cwd = repoRoot): string {
    return runCommand('pnpm', args, cwd, process.env);
}

function runCommand(command: string, args: string[], cwd = repoRoot, env: NodeJS.ProcessEnv = process.env): string {
    const result = spawnSync(command, args, {
        cwd,
        env,
        encoding: 'utf-8',
        maxBuffer: 20_000_000,
    });

    if (result.status !== 0) {
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
        throw new Error(`${command} ${args.join(' ')} failed with code ${result.status}\n${output}`);
    }

    return result.stdout;
}

function readCurrentEnvName(): string | null {
    if (!existsSync(currentEnvironmentPath)) {
        return null;
    }

    const parsed = JSON.parse(readFileSync(currentEnvironmentPath, 'utf-8')) as { current?: string };
    return parsed.current ?? null;
}

function environmentExists(name: string): boolean {
    return existsSync(join(environmentsDir, name, 'environment.json'));
}

function readEnvironmentConfig(envName: string): EnvironmentConfig {
    return JSON.parse(
        readFileSync(join(environmentsDir, envName, 'environment.json'), 'utf-8'),
    ) as EnvironmentConfig;
}

function readSeededCliCredentials(envDir: string): { token: string; secret: Uint8Array } {
    const credentialPath = join(envDir, 'cli', 'home', 'access.key');
    const parsed = JSON.parse(readFileSync(credentialPath, 'utf-8')) as { token: string; secret: string };
    return {
        token: parsed.token,
        secret: decodeBase64(parsed.secret),
    };
}

function readDaemonState(envDir: string): DaemonState | null {
    const daemonStatePath = join(envDir, 'cli', 'home', 'daemon.state.json');
    if (!existsSync(daemonStatePath)) {
        return null;
    }
    return JSON.parse(readFileSync(daemonStatePath, 'utf-8')) as DaemonState;
}

function agentEnvVars(serverPort: number, homeDir: string): NodeJS.ProcessEnv {
    return testCliEnvironment(homeDir, `http://localhost:${serverPort}`);
}

function runAgentCli(args: string[], env: NodeJS.ProcessEnv): string {
    return execFileSync(process.execPath, [
        '--no-warnings',
        '--no-deprecation',
        binPath,
        ...args,
    ], {
        env,
        encoding: 'utf-8',
        maxBuffer: 10_000_000,
    });
}

function runHappyHerdCli(args: string[], env: NodeJS.ProcessEnv): string {
    return execFileSync(process.execPath, [
        '--no-warnings',
        '--no-deprecation',
        happyherdBinPath,
        ...args,
    ], {
        env,
        encoding: 'utf-8',
        maxBuffer: 10_000_000,
    });
}

function writeFile(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf-8');
}

function createGitProject(envDir: string): { projectDir: string; worktreeDir: string } {
    const projectDir = join(envDir, 'happyherd-control-agent-test-project');
    const worktreeDir = join(projectDir, '.dev', 'worktree', 'feature-branch');

    mkdirSync(projectDir, { recursive: true });
    runCommand('git', ['init', '--initial-branch=main'], projectDir);
    runCommand('git', ['config', 'user.name', 'HappyHerd Agent Test'], projectDir);
    runCommand('git', ['config', 'user.email', 'happyherd-control-agent-tests@example.com'], projectDir);

    writeFile(join(projectDir, 'README.md'), '# HappyHerd Agent Test Project\n');
    writeFile(join(projectDir, 'src', 'index.ts'), 'export const answer = 42;\n');
    runCommand('git', ['add', '.'], projectDir);
    runCommand('git', ['commit', '-m', 'Initial commit'], projectDir);
    runCommand('git', ['worktree', 'add', '-b', 'feature-branch', worktreeDir], projectDir);

    return { projectDir, worktreeDir };
}

function parseJson<T>(value: string): T {
    return JSON.parse(value) as T;
}

function isUserTextMessage(message: unknown, expectedText: string): boolean {
    if (message == null || typeof message !== 'object' || Array.isArray(message)) {
        return false;
    }

    const payload = message as {
        role?: unknown;
        content?: {
            type?: unknown;
            text?: unknown;
        };
    };

    return payload.role === 'user'
        && payload.content?.type === 'text'
        && payload.content?.text === expectedText;
}

async function waitForSessionInList(sessionId: string, env: NodeJS.ProcessEnv): Promise<void> {
    await waitFor(async () => {
        const sessions = parseJson<Array<{ id: string }>>(runAgentCli(['list', '--json'], env));
        return sessions.some(session => session.id === sessionId);
    }, 20_000, `session ${sessionId} to appear in happyherd-control-agent list`);
}

async function waitForHistoryMessage(sessionId: string, expectedText: string, env: NodeJS.ProcessEnv): Promise<void> {
    await waitFor(async () => {
        const history = parseJson<Array<{ content?: unknown }>>(runAgentCli(['history', sessionId, '--json'], env));
        return history.some(message => isUserTextMessage(message.content, expectedText));
    }, 20_000, `message "${expectedText}" in session ${sessionId} history`);
}

async function waitForSessionStatus<T>(
    sessionId: string,
    env: NodeJS.ProcessEnv,
    predicate: (status: T) => boolean,
    label: string,
): Promise<T> {
    let lastStatus: T | null = null;
    await waitFor(async () => {
        lastStatus = parseJson<T>(runAgentCli(['status', sessionId, '--json'], env));
        return predicate(lastStatus);
    }, 20_000, label);
    return lastStatus as T;
}

async function waitForFile(path: string): Promise<void> {
    await waitFor(async () => existsSync(path), 60_000, `file ${path}`);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        if (await check()) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error(`Timed out waiting for ${label}`);
}

async function approveAgentLogin(
    serverUrl: string,
    token: string,
    secret: Uint8Array,
    publicKeyBase64: string,
): Promise<void> {
    const publicKey = decodeBase64(publicKeyBase64);
    const encryptedSecret = libsodiumEncryptForPublicKey(secret, publicKey);

    const response = await fetch(`${serverUrl}/v1/auth/account/response`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Happy-Client': 'cli-control-plane/0.1.0',
        },
        body: JSON.stringify({
            publicKey: publicKeyBase64,
            response: encodeBase64(encryptedSecret),
        }),
    });

    if (!response.ok) {
        throw new Error(`Account auth approval failed: ${response.status} ${await response.text()}`);
    }
}

async function runAgentAuthLogin(env: NodeJS.ProcessEnv, approval: { serverUrl: string; token: string; secret: Uint8Array }): Promise<string> {
    return await new Promise<string>((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [
            '--no-warnings',
            '--no-deprecation',
            binPath,
            'auth',
            'login',
        ], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let settled = false;
        let approvalStarted = false;

        const timeout = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            child.kill('SIGKILL');
            rejectPromise(new Error(`Timed out waiting for happyherd-control-agent auth login.\n${stdout}\n${stderr}`));
        }, 60_000);

        const finish = (error?: Error, output?: string) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeout);
            if (error) {
                rejectPromise(error);
            } else {
                resolvePromise(output ?? stdout);
            }
        };

        const maybeApprove = () => {
            if (approvalStarted) {
                return;
            }
            const match = stdout.match(/- Public Key: `([^`]+)`/);
            if (!match) {
                return;
            }
            approvalStarted = true;

            void approveAgentLogin(approval.serverUrl, approval.token, approval.secret, match[1]).catch(error => {
                try {
                    child.kill('SIGTERM');
                } catch {
                    // ignore
                }
                finish(error instanceof Error ? error : new Error(String(error)));
            });
        };

        child.stdout.on('data', (chunk: Buffer | string) => {
            stdout += chunk.toString();
            maybeApprove();
        });

        child.stderr.on('data', (chunk: Buffer | string) => {
            stderr += chunk.toString();
        });

        child.on('error', error => {
            finish(error);
        });

        child.on('close', code => {
            if (code !== 0) {
                finish(new Error(`happyherd-control-agent auth login exited with code ${code}\n${stdout}\n${stderr}`));
                return;
            }
            finish(undefined, stdout);
        });
    });
}

async function listDaemonSessions(httpPort: number): Promise<Array<{ happySessionId: string; pid: number; startedBy: string }>> {
    const response = await fetch(`http://127.0.0.1:${httpPort}/list`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: '{}',
    });
    if (!response.ok) {
        throw new Error(`Daemon session list failed: ${response.status}`);
    }
    const parsed = await response.json() as { children: Array<{ happySessionId: string; pid: number; startedBy: string }> };
    return parsed.children;
}

async function stopDaemonSession(httpPort: number, sessionId: string): Promise<boolean> {
    const response = await fetch(`http://127.0.0.1:${httpPort}/stop-session`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sessionId }),
    });
    if (!response.ok) {
        return false;
    }
    const parsed = await response.json() as { success?: boolean };
    return parsed.success === true;
}

describe('integration environment fixture paths', () => {
    it('shares isolated environment data and the current pointer with the manager subprocess', () => {
        const scratch = process.env.TMPDIR;
        expect(scratch).toBeTruthy();
        if (!scratch) throw new Error('Integration runner must initialize test scratch');
        expect(process.env.TEMP).toBe(scratch);
        expect(process.env.TMP).toBe(scratch);
        expect(process.env.VITEST).toBe('true');

        // Seed only synthetic metadata: no services, authentication, or provider calls.
        const dataDir = join(scratch, 'dev-environments');
        const envsDir = join(dataDir, 'envs');
        mkdirSync(envsDir, { recursive: true });
        const fixtureDir = mkdtempSync(join(envsDir, 'control-paths-'));
        const name = basename(fixtureDir);
        const pointerPath = join(dataDir, 'current.json');
        const previousPointer = existsSync(pointerPath) ? readFileSync(pointerPath) : null;
        const config = { name, serverPort: 32123, expoPort: 32124 };

        try {
            writeFileSync(join(fixtureDir, 'environment.json'), JSON.stringify(config));
            writeFileSync(join(fixtureDir, 'env.sh'), '# Synthetic path fixture\n');
            runPnpm(['env:use', name]);
            expect(runPnpm(['env:current'])).toContain(join(fixtureDir, 'env.sh'));

            // Exercise the same readers and path used by authenticated integration setup.
            expect(readCurrentEnvName()).toBe(name);
            expect(environmentExists(name)).toBe(true);
            expect(readEnvironmentConfig(name)).toEqual(config);
            expect(join(environmentsDir, name)).toBe(fixtureDir);
        } finally {
            rmSync(fixtureDir, { recursive: true, force: true });
            if (previousPointer) writeFileSync(pointerPath, previousPointer);
            else rmSync(pointerPath, { force: true });
        }
    });
});

describe('happyherd-control-agent integration', { timeout: 180_000 }, () => {
    beforeAll(async () => {
        previousCurrentEnv = readCurrentEnvName();

        runPnpm(['env:up:authenticated']);

        integrationEnvName = readCurrentEnvName();
        if (!integrationEnvName) {
            throw new Error('Failed to determine integration environment name');
        }

        integrationEnvDir = join(environmentsDir, integrationEnvName);
        integrationConfig = readEnvironmentConfig(integrationEnvName);
        agentHomeDir = join(integrationEnvDir, 'cli', 'home');

        const testProject = createGitProject(integrationEnvDir);
        testProjectDir = testProject.projectDir;
        testWorktreeDir = testProject.worktreeDir;

        if (keepIntegrationEnv) {
            console.log(`[happyherd-control-agent integration] keeping environment: ${integrationEnvName}`);
            console.log(`[happyherd-control-agent integration] environment dir: ${integrationEnvDir}`);
        }
    });

    afterAll(async () => {
        if (keepIntegrationEnv) {
            return;
        }

        try {
            if (integrationEnvDir) {
                const daemonState = readDaemonState(integrationEnvDir);
                if (daemonState?.httpPort) {
                    for (const sessionId of spawnedSessionIds) {
                        await stopDaemonSession(daemonState.httpPort, sessionId).catch(() => false);
                    }
                }
            }
        } finally {
            if (integrationEnvName) {
                try {
                    runPnpm(['env:down']);
                } catch {
                    // ignore cleanup failures here and continue best effort
                }

                try {
                    runPnpm(['env:remove', integrationEnvName]);
                } catch {
                    // ignore cleanup failures here and continue best effort
                }
            }

            if (
                previousCurrentEnv
                && previousCurrentEnv !== integrationEnvName
                && environmentExists(previousCurrentEnv)
            ) {
                try {
                    runPnpm(['env:use', previousCurrentEnv]);
                } catch {
                    // ignore restore failures
                }
            }
        }
    });

    it('authenticates, lists machines, and spawns a session through the real daemon RPC path', async () => {
        if (!integrationEnvDir || !integrationConfig || !agentHomeDir || !testProjectDir || !testWorktreeDir) {
            throw new Error('Integration environment not initialized');
        }

        const serverUrl = `http://localhost:${integrationConfig.serverPort}`;
        const seededCredentials = readSeededCliCredentials(integrationEnvDir);
        const agentEnv = agentEnvVars(integrationConfig.serverPort, agentHomeDir);

        const authOutput = await runAgentAuthLogin(agentEnv, {
            serverUrl,
            token: seededCredentials.token,
            secret: seededCredentials.secret,
        });

        expect(authOutput).toContain('- Status: Authenticated');
        expect(existsSync(join(agentHomeDir, 'agent.key'))).toBe(true);

        const machineOutput = runAgentCli(['machines'], agentEnv);
        expect(machineOutput).toContain('## Machines');

        const machines = JSON.parse(runAgentCli(['machines', '--json'], agentEnv)) as Array<{
            id: string;
            active: boolean;
            metadata?: {
                homeDir?: string;
                resumeSupport?: {
                    rpcAvailable?: boolean;
                    happyAgentAuthenticated?: boolean;
                };
            };
        }>;
        expect(machines.length).toBeGreaterThan(0);

        const machine = machines.find(item => item.active) ?? machines[0];
        expect(machine.id).toBeTruthy();
        activeMachineId = machine.id;

        await waitFor(async () => {
            const refreshedMachines = JSON.parse(runAgentCli(['machines', '--json'], agentEnv)) as Array<{
                id: string;
                metadata?: {
                    resumeSupport?: {
                        rpcAvailable?: boolean;
                        happyAgentAuthenticated?: boolean;
                    };
                };
            }>;
            const refreshedMachine = refreshedMachines.find(item => item.id === machine.id);
            return refreshedMachine?.metadata?.resumeSupport?.rpcAvailable === true
                && refreshedMachine.metadata.resumeSupport.happyAgentAuthenticated === true;
        }, 20_000, `machine ${machine.id} to advertise resume RPC support`);

        const spawnResult = JSON.parse(
            runAgentCli([
                'spawn',
                '--machine',
                machine.id,
                '--path',
                testProjectDir,
                '--json',
            ], agentEnv),
        ) as {
            type: string;
            sessionId?: string;
            machineId?: string;
            directory?: string;
        };

        expect(spawnResult.type).toBe('success');
        expect(spawnResult.sessionId).toBeTruthy();
        expect(spawnResult.machineId).toBe(machine.id);
        expect(spawnResult.directory).toBe(testProjectDir);

        const sessionId = spawnResult.sessionId!;
        spawnedSessionIds.add(sessionId);

        await waitForSessionInList(sessionId, agentEnv);

        const status = JSON.parse(
            runAgentCli(['status', sessionId, '--json'], agentEnv),
        ) as {
            id: string;
            metadata?: { path?: string; flavor?: string };
        };

        expect(status.id).toBe(sessionId);
        expect(status.metadata?.path).toBe(testProjectDir);
        expect(status.metadata?.flavor).toBe('claude');

        const daemonState = readDaemonState(integrationEnvDir);
        expect(daemonState?.httpPort).toBeTruthy();

        await waitFor(async () => {
            const sessions = await listDaemonSessions(daemonState!.httpPort!);
            return sessions.some(session => session.happySessionId === sessionId);
        }, 20_000, 'spawned session to be tracked by daemon');
    });

    it('creates through native happyherd and accepts a first turn on the tracked session', async () => {
        if (!activeMachineId || !integrationConfig || !agentHomeDir || !testProjectDir) {
            throw new Error('Integration environment not initialized');
        }

        const agentEnv = agentEnvVars(integrationConfig.serverPort, agentHomeDir);
        const prompt = 'native happyherd machine-session message';
        const machineReceipt = parseJson<{
            type: 'machine-list';
            machines: Array<{
                id: string;
                online: boolean;
                providers: Record<string, {
                    models: Array<{
                        code: string;
                        isDefault?: boolean;
                        effortLevels?: Array<{ code: string }>;
                    }>;
                    effortLevels: Array<{ code: string }>;
                    permissionModes: Array<{ code: string }>;
                }>;
            }>;
        }>(runHappyHerdCli(['machine', 'list', '--json'], agentEnv));
        const target = machineReceipt.machines.find((machine) => machine.id === activeMachineId);
        expect(target?.online).toBe(true);
        const launch = (['claude', 'codex'] as const).flatMap((provider) => {
            const catalog = target?.providers[provider];
            if (!catalog) return [];
            const model = catalog.models.find((candidate) => {
                const efforts = candidate.effortLevels ?? catalog.effortLevels;
                return candidate.code !== 'default' && efforts.length > 0;
            });
            const effort = model ? (model.effortLevels ?? catalog.effortLevels)[0] : undefined;
            const permission = catalog.permissionModes[0];
            return model && effort && permission
                ? [{ provider, model: model.code, effort: effort.code, permission: permission.code }]
                : [];
        })[0];
        if (!launch) {
            throw new Error(`Machine ${activeMachineId} did not advertise a Claude or Codex model, effort, and permission tuple`);
        }
        const spawnResult = parseJson<{
            type: 'session-created';
            sessionId: string;
            machine: { id: string };
            path: string;
            settings: { provider: string; model: string | null; effort: string | null; permission: string | null };
        }>(
            runHappyHerdCli([
                'session',
                'create',
                '--machine',
                activeMachineId,
                '--path',
                testProjectDir,
                '--provider',
                launch.provider,
                '--model',
                launch.model,
                '--effort',
                launch.effort,
                '--permission',
                launch.permission,
                '--json',
            ], agentEnv),
        );

        expect(spawnResult).toMatchObject({
            type: 'session-created',
            machine: { id: activeMachineId },
            path: testProjectDir,
            settings: launch,
        });

        const sessionId = spawnResult.sessionId;
        spawnedSessionIds.add(sessionId);

        await waitForSessionInList(sessionId, agentEnv);

        const status = parseJson<{
            id: string;
            metadata?: { path?: string; spawnSettings?: typeof launch };
        }>(runAgentCli(['status', sessionId, '--json'], agentEnv));
        expect(status.id).toBe(sessionId);
        expect(status.metadata?.path).toBe(testProjectDir);
        expect(status.metadata?.spawnSettings).toEqual(launch);

        const sendResult = parseJson<{ sessionId: string; message: string; sent: boolean; permissionMode: string | null }>(
            runAgentCli(['send', sessionId, prompt, '--json'], agentEnv),
        );
        expect(sendResult).toEqual({
            sessionId,
            message: prompt,
            sent: true,
            permissionMode: null,
        });

        await waitForHistoryMessage(sessionId, prompt, agentEnv);
    });

    it('spawns in a git worktree and sends a message through happyherd-control-agent CLI', async () => {
        if (!activeMachineId || !integrationConfig || !agentHomeDir || !testWorktreeDir) {
            throw new Error('Integration environment not initialized');
        }

        const agentEnv = agentEnvVars(integrationConfig.serverPort, agentHomeDir);
        const prompt = 'happyherd-control-agent worktree message';
        const spawnResult = parseJson<{
            type: 'success' | 'requestToApproveDirectoryCreation' | 'error';
            sessionId?: string;
            machineId?: string;
            directory?: string;
        }>(
            runAgentCli([
                'spawn',
                '--machine',
                activeMachineId,
                '--path',
                testWorktreeDir,
                '--json',
            ], agentEnv),
        );

        expect(spawnResult.type).toBe('success');
        expect(spawnResult.directory).toBe(testWorktreeDir);

        const sessionId = spawnResult.sessionId!;
        spawnedSessionIds.add(sessionId);

        await waitForSessionInList(sessionId, agentEnv);

        const status = parseJson<{
            id: string;
            metadata?: { path?: string };
        }>(runAgentCli(['status', sessionId, '--json'], agentEnv));
        expect(status.id).toBe(sessionId);
        expect(status.metadata?.path).toBe(testWorktreeDir);

        const sendResult = parseJson<{ sessionId: string; message: string; sent: boolean; permissionMode: string | null }>(
            runAgentCli(['send', sessionId, prompt, '--json'], agentEnv),
        );
        expect(sendResult).toEqual({
            sessionId,
            message: prompt,
            sent: true,
            permissionMode: null,
        });

        await waitForHistoryMessage(sessionId, prompt, agentEnv);
    });

    it('resumes an existing Codex session through the same daemon RPC used by the app', async () => {
        if (!activeMachineId || !integrationConfig || !agentHomeDir || !testProjectDir) {
            throw new Error('Integration environment not initialized');
        }

        const agentEnv = agentEnvVars(integrationConfig.serverPort, agentHomeDir);
        const prompt = 'Reply with exactly: codex resume ready';
        const spawnResult = parseJson<{
            type: 'success' | 'requestToApproveDirectoryCreation' | 'error';
            sessionId?: string;
            machineId?: string;
            directory?: string;
            agent?: string | null;
        }>(
            runAgentCli([
                'spawn',
                '--machine',
                activeMachineId,
                '--path',
                testProjectDir,
                '--agent',
                'codex',
                '--json',
            ], agentEnv),
        );

        expect(spawnResult.type).toBe('success');
        expect(spawnResult.directory).toBe(testProjectDir);
        expect(spawnResult.agent).toBe('codex');

        const sourceSessionId = spawnResult.sessionId!;
        spawnedSessionIds.add(sourceSessionId);
        await waitForSessionInList(sourceSessionId, agentEnv);

        const sendResult = parseJson<{ sessionId: string; message: string; sent: boolean; permissionMode: string | null }>(
            runAgentCli(['send', sourceSessionId, prompt, '--wait', '--json'], agentEnv),
        );
        expect(sendResult).toEqual({
            sessionId: sourceSessionId,
            message: prompt,
            sent: true,
            permissionMode: null,
        });
        await waitForHistoryMessage(sourceSessionId, prompt, agentEnv);

        const sourceStatus = await waitForSessionStatus<{
            id: string;
            metadata?: { path?: string; flavor?: string; claudeSessionId?: string; codexThreadId?: string };
        }>(
            sourceSessionId,
            agentEnv,
            (status) => Boolean(status.metadata?.codexThreadId),
            `session ${sourceSessionId} to expose a resumable backend identifier`,
        );

        expect(sourceStatus.id).toBe(sourceSessionId);
        expect(sourceStatus.metadata?.path).toBe(testProjectDir);
        expect(sourceStatus.metadata?.flavor).toBe('codex');

        const resumeResult = parseJson<{
            type: 'success' | 'requestToApproveDirectoryCreation' | 'error';
            sessionId?: string;
            sourceSessionId?: string;
            machineId?: string;
        }>(
            runAgentCli(['resume', sourceSessionId, '--json'], agentEnv),
        );

        expect(resumeResult.type).toBe('success');
        expect(resumeResult.sourceSessionId).toBe(sourceSessionId);
        expect(resumeResult.machineId).toBe(activeMachineId);
        expect(resumeResult.sessionId).toBeTruthy();
        expect(resumeResult.sessionId).not.toBe(sourceSessionId);

        const resumedSessionId = resumeResult.sessionId!;
        spawnedSessionIds.add(resumedSessionId);
        await waitForSessionInList(resumedSessionId, agentEnv);

        const resumedStatus = await waitForSessionStatus<{
            id: string;
            metadata?: { path?: string; flavor?: string };
        }>(
            resumedSessionId,
            agentEnv,
            (status) => status.metadata?.path === testProjectDir,
            `resumed session ${resumedSessionId} to report the original path`,
        );

        expect(resumedStatus.id).toBe(resumedSessionId);
        expect(resumedStatus.metadata?.path).toBe(testProjectDir);
        expect(resumedStatus.metadata?.flavor).toBe(sourceStatus.metadata?.flavor);
    });

    it('spawns Codex, applies yolo permissions via message metadata, and creates a file in the test project', async () => {
        if (!activeMachineId || !integrationConfig || !agentHomeDir || !testProjectDir) {
            throw new Error('Integration environment not initialized');
        }

        const agentEnv = agentEnvVars(integrationConfig.serverPort, agentHomeDir);
        const proofFile = join(testProjectDir, 'codex-yolo-proof.txt');
        const prompt = 'Run a shell command to create ./codex-yolo-proof.txt with the exact contents yolo-codex-ok, then finish.';

        const spawnResult = parseJson<{
            type: 'success' | 'requestToApproveDirectoryCreation' | 'error';
            sessionId?: string;
            machineId?: string;
            directory?: string;
            agent?: string | null;
        }>(
            runAgentCli([
                'spawn',
                '--machine',
                activeMachineId,
                '--path',
                testProjectDir,
                '--agent',
                'codex',
                '--json',
            ], agentEnv),
        );

        expect(spawnResult.type).toBe('success');
        expect(spawnResult.directory).toBe(testProjectDir);
        expect(spawnResult.agent).toBe('codex');

        const sessionId = spawnResult.sessionId!;
        spawnedSessionIds.add(sessionId);

        await waitForSessionInList(sessionId, agentEnv);

        const status = parseJson<{
            id: string;
            metadata?: { path?: string; flavor?: string };
        }>(runAgentCli(['status', sessionId, '--json'], agentEnv));
        expect(status.id).toBe(sessionId);
        expect(status.metadata?.path).toBe(testProjectDir);
        expect(status.metadata?.flavor).toBe('codex');

        const sendResult = parseJson<{ sessionId: string; message: string; sent: boolean; permissionMode: string | null }>(
            runAgentCli(['send', sessionId, prompt, '--yolo', '--wait', '--json'], agentEnv),
        );
        expect(sendResult).toEqual({
            sessionId,
            message: prompt,
            sent: true,
            permissionMode: 'yolo',
        });
        await waitForFile(proofFile);

        expect(readFileSync(proofFile, 'utf-8').trim()).toBe('yolo-codex-ok');
        await waitForHistoryMessage(sessionId, prompt, agentEnv);
    });
});
