import { render } from "ink";
import React from "react";
import { ApiClient } from '@/api/api';
import { CodexAppServerClient } from './codexAppServerClient';
import type { ReasoningEffort } from './codexAppServerTypes';
import { DEFAULT_CODEX_MODEL, DEFAULT_CODEX_PERMISSION_MODE } from './defaults';
import {
    DEFAULT_CODEX_REASONING_EFFORT,
    initialCodexReasoningEffort,
    isReasoningEffort,
    resolveCodexReasoningEffort,
} from './reasoningEffort';
import type { ModelListEntry } from './codexAppServerTypes';
import { CodexPermissionHandler } from './utils/permissionHandler';
import { ReasoningProcessor } from './utils/reasoningProcessor';
import { DiffProcessor } from './utils/diffProcessor';
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { logger } from '@/ui/logger';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { configuration } from '@/configuration';
import packageJson from '../../package.json';
import {
    MessageQueue2,
    queueMessageIdsForResume,
    type MessageQueueBatch,
    type PendingAttachment,
} from '@/utils/MessageQueue2';
import { projectPath } from '@/projectPath';
import { join } from 'node:path';
import { createSessionMetadata, superSessionMetadataForReconnect } from '@/utils/createSessionMetadata';
import { startHappyHerdServer } from '@/claude/utils/startHappyHerdServer';
import { MessageBuffer } from "@/ui/ink/messageBuffer";
import { CodexDisplay } from "@/ui/ink/CodexDisplay";
import { trimIdent } from "@/utils/trimIdent";
import { notifyDaemonSessionStarted } from "@/daemon/controlClient";
import { encodeBase64, decodeBase64 } from '@/api/encryption';
import type { Session as ApiSession, UserMessage } from '@/api/types';
import { registerKillSessionHandler } from "@/claude/registerKillSessionHandler";
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import type { PermissionMode } from '@/api/types';
import type { ApiSessionClient } from '@/api/apiSession';
import { resolveCodexApprovalDisposition, resolveCodexExecutionPolicy } from './executionPolicy';
import {
    mapCodexMcpMessageToSessionEnvelopes,
    mapCodexProcessorMessageToSessionEnvelopes,
} from './utils/sessionProtocolMapper';
import { resumeExistingThread } from './resumeExistingThread';
import { emitReadyIfIdle } from './emitReadyIfIdle';
import { enqueueCodexUserText, isCodexClearText } from './codexClearCommand';
import {
    deliverCodexActiveTurnInput,
    parseCodexRemotePermissionMode,
    shouldSteerCodexUserInput,
} from './codexTurnRouting';
import { downloadCodexFileEventAttachment } from './utils/attachmentEvents';
import { prepareCodexImageInputItems } from './utils/imageInput';
import { createSerialAsyncHandler } from './utils/serialAsyncHandler';
import { buildCodexThreadBackfillEnvelopes } from './utils/threadImageBackfill';
import { registerCodexUserInput } from './userInput';
import { extractCodexAgentOutputImages } from '@/sessionProtocol/providerOutputImages';
import {
    buildCodexDeveloperInstructions,
    buildCodexTurnPrompt,
    hashCodexEnhancedMode,
    shouldInjectCodexDeveloperInstructions,
    type AppliedCodexDeveloperInstructions,
    type CodexEnhancedMode,
} from './codexPrompt';
import { discoverCodexSkillCommands } from './codexSkills';
import {
    codexGoalActionCapabilities,
    mapCodexGoalEventToAgentGoalStatus,
    parseCodexGoalActionParams,
    prepareCodexGoalTurn,
    type CodexGoalCommand,
} from './codexGoalStatus';
import {
    commanderContextReceiptForResume,
    instructionReceiptMetadata,
    readContextPromptFromEnvironment,
} from '@/agentContext/commanderContext';
import { readAutomationBootstrapFromEnvironment } from '@/automations/sessionBootstrap';
import {
    AutomationGoalTerminalGate,
    persistAutomationProviderOutcome,
    persistHeartbeatDeliveryReceipt,
} from '@/automations/providerOutcome';
import { buildHappyHerdAgentMcpServerConfig, readHappyHerdAgentSessionEnvironment } from './agentMcpConfig';
import { classifyCodexHardLimit } from '@/credentialPool/providerLimits';
import { reportProviderHardLimitOnce } from '@/credentialPool/providerLimitNotice';
import { machineSessionSettingsMetadataFromEnvironment } from '@/daemon/sessionLaunchSettings';
import {
    codexUsageIncrement,
    codexUsageReportKey,
    codexUsageSnapshot,
    emptyUsageTokens,
    usageReportKey,
    usageTokens,
    type UsageCounterSnapshot,
} from '@/usage/providerUsage';

/**
 * Extracts a human-readable error from a codex task_complete/turn_aborted event.
 * Returns null if the event represents a successful/clean completion.
 */
function describeCodexFailure(msg: any): string | null {
    const hasFailure = msg?.status === 'failed' || (msg?.error !== undefined && msg?.error !== null);
    if (!hasFailure) return null;
    const err = msg.error;
    if (typeof err === 'string' && err.length > 0) return err;
    if (err && typeof err === 'object' && typeof err.message === 'string' && err.message.length > 0) {
        return err.message;
    }
    return 'Unknown error';
}

function hasCodexSubagentReference(message: Record<string, unknown>): boolean {
    for (const key of ['subagent', 'parent_call_id', 'parentCallId', 'agent_thread_id', 'agentThreadId']) {
        const value = message[key];
        if (typeof value === 'string' && value.length > 0) {
            return true;
        }
    }
    return false;
}

function isAuthoritativeCodexLifecycle(message: Record<string, unknown>): boolean {
    if (message.type === 'task_started') {
        return message.provider_lifecycle === true;
    }
    if (message.type === 'task_complete' || message.type === 'turn_aborted') {
        return message.provider_terminal === true;
    }
    return true;
}

/**
 * Main entry point for the codex command with ink UI
 */
export async function runCodex(opts: {
    credentials: Credentials;
    startedBy?: 'daemon' | 'terminal';
    noSandbox?: boolean;
    resumeThreadId?: string;
    permissionMode?: PermissionMode;
    model?: string;
    effort?: ReasoningEffort;
}): Promise<void> {
    const happyHerdContextPrompt = await readContextPromptFromEnvironment();
    const automationBootstrap = await readAutomationBootstrapFromEnvironment();
    const automationGoalGate = new AutomationGoalTerminalGate();
    // Early check: ensure Codex CLI is installed before proceeding
    try {
        execSync('codex --version', { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
    } catch {
        console.error('\n\x1b[1m\x1b[33mCodex CLI is not installed\x1b[0m\n');
        console.error('Please install Codex CLI using one of these methods:\n');
        console.error('\x1b[1mOption 1 - npm (recommended):\x1b[0m');
        console.error('  \x1b[36mnpm install -g @openai/codex\x1b[0m\n');
        console.error('\x1b[1mOption 2 - Homebrew (macOS):\x1b[0m');
        console.error('  \x1b[36mbrew install --cask codex\x1b[0m\n');
        console.error('Alternatively, use Claude Code:');
        console.error('  \x1b[36mhappyherd claude\x1b[0m\n');
        process.exit(1);
    }

    type EnhancedMode = CodexEnhancedMode;

    //
    // Define session
    //

    const sessionTag = randomUUID();

    // Set backend for offline warnings (before any API calls)
    connectionState.setBackend('Codex');

    const api = await ApiClient.create(opts.credentials);

    // Log startup options
    logger.debug(`[codex] Starting with options: startedBy=${opts.startedBy || 'terminal'}`);

    //
    // Machine
    //

    const settings = await readSettings();
    let machineId = settings?.machineId;
    const sandboxConfig = opts.noSandbox ? undefined : settings?.sandboxConfig;
    const agentSession = readHappyHerdAgentSessionEnvironment();
    if (!machineId) {
        console.error(`[START] No machine ID found in settings, which is unexpected since authAndSetupMachineIfNeeded should have created it. Please report this issue on https://github.com/NickGuAI/HappyHerd/issues`);
        process.exit(1);
    }
    logger.debug(`Using machineId: ${machineId}`);
    await api.getOrCreateMachine({
        machineId,
        metadata: initialMachineMetadata
    });

    //
    // Create session
    //

    const daemonLaunchSettings = machineSessionSettingsMetadataFromEnvironment().spawnSettings;
    const codexDaemonLaunchSettings = daemonLaunchSettings?.provider === 'codex'
        ? daemonLaunchSettings
        : null;
    const optionPermission = opts.permissionMode
        ? parseCodexRemotePermissionMode(opts.permissionMode)
        : null;
    if (opts.permissionMode && !optionPermission) {
        throw new Error(`Unsupported Codex permission mode: ${opts.permissionMode}`);
    }
    const daemonPermission = codexDaemonLaunchSettings?.permission;
    const parsedDaemonPermission = daemonPermission
        ? parseCodexRemotePermissionMode(daemonPermission)
        : null;
    if (daemonPermission && !parsedDaemonPermission) {
        throw new Error(`Unsupported Codex permission mode: ${daemonPermission}`);
    }
    const initialPermissionMode = parsedDaemonPermission
        ?? optionPermission
        ?? DEFAULT_CODEX_PERMISSION_MODE;
    const initialModel = codexDaemonLaunchSettings?.model
        ?? opts.model
        ?? DEFAULT_CODEX_MODEL;
    const daemonEffort = codexDaemonLaunchSettings?.effort;
    if (daemonEffort !== null && daemonEffort !== undefined && !isReasoningEffort(daemonEffort)) {
        throw new Error(`Unsupported Codex effort level: ${daemonEffort}`);
    }
    const initialEffort = initialCodexReasoningEffort(
        (daemonEffort ?? opts.effort) as ReasoningEffort | undefined,
    );
    if (agentSession && initialPermissionMode !== 'read-only') {
        throw new Error('HappyHerd Agent Codex sessions must start in read-only permission mode');
    }
    if (agentSession && !sandboxConfig?.enabled) {
        throw new Error('HappyHerd Agent Codex sessions require the dedicated HappyHerd OS sandbox');
    }
    // Lineage from the daemon's spawn RPC (set by app-side fork / duplicate).
    const forkedFromSessionId = process.env.HAPPYHERD_FORKED_FROM_SESSION_ID;
    const forkedFromMessageId = process.env.HAPPYHERD_FORKED_FROM_MESSAGE_ID;
    const isSideChat = process.env.HAPPYHERD_SIDE_CHAT === '1';

    const { state, metadata } = createSessionMetadata({
        flavor: 'codex',
        machineId,
        startedBy: opts.startedBy,
        sandbox: sandboxConfig,
        dangerouslySkipPermissions: initialPermissionMode === 'yolo' || initialPermissionMode === 'bypassPermissions',
        spawnSettings: {
            provider: 'codex',
            model: initialModel,
            effort: initialEffort,
            permission: initialPermissionMode,
        },
        ...(forkedFromSessionId ? { parentSessionId: forkedFromSessionId } : {}),
        ...(forkedFromMessageId ? { forkedFromMessageId } : {}),
        ...(isSideChat ? { isSideChat: true } : {}),
    });
    const resumedContextMetadata = opts.resumeThreadId ? {
        commanderId: metadata.commanderId,
        contextHash: metadata.contextHash,
        commanderContextFiles: metadata.commanderContextFiles,
    } : undefined;
    if (resumedContextMetadata) {
        // Keep the previous delivered receipt while native history is loading.
        // resumeExistingThread publishes this bundle only after native injection.
        delete metadata.contextHash;
        delete metadata.commanderContextFiles;
    }
    const effectiveLaunchSettings = metadata.spawnSettings?.provider === 'codex'
        ? metadata.spawnSettings
        : null;
    metadata.permissionMode = effectiveLaunchSettings?.permission ?? initialPermissionMode;
    metadata.modelMode = effectiveLaunchSettings?.model ?? initialModel;
    metadata.effortLevel = effectiveLaunchSettings?.effort ?? initialEffort;

    const skillCommands = await discoverCodexSkillCommands();
    if (skillCommands.length > 0) {
        metadata.skills = skillCommands;
        metadata.slashCommands = Array.from(new Set([...(metadata.slashCommands ?? []), ...skillCommands]));
    }

    // Check for session reconnection env vars (set by daemon for resume-in-place)
    const reconnectSessionId = process.env.HAPPYHERD_RECONNECT_SESSION_ID;
    const reconnectKeyBase64 = process.env.HAPPYHERD_RECONNECT_ENCRYPTION_KEY;
    const reconnectVariant = process.env.HAPPYHERD_RECONNECT_ENCRYPTION_VARIANT as 'legacy' | 'dataKey' | undefined;
    const reconnectSeq = process.env.HAPPYHERD_RECONNECT_SEQ;
    const reconnectMetadataVersion = process.env.HAPPYHERD_RECONNECT_METADATA_VERSION;
    const reconnectAgentStateVersion = process.env.HAPPYHERD_RECONNECT_AGENT_STATE_VERSION;
    if (happyHerdContextPrompt && !opts.resumeThreadId) {
        Object.assign(metadata, instructionReceiptMetadata({
            provider: 'codex',
            layer: 'developer',
            deliveredInstruction: happyHerdContextPrompt,
        }));
    }

    let response: ApiSession | null;
    if (reconnectSessionId && reconnectKeyBase64 && reconnectVariant) {
        logger.debug(`[START] Reconnecting to existing session ${reconnectSessionId}`);
        response = {
            id: reconnectSessionId,
            seq: parseInt(reconnectSeq || '0', 10),
            encryptionKey: decodeBase64(reconnectKeyBase64),
            encryptionVariant: reconnectVariant,
            metadata,
            metadataVersion: parseInt(reconnectMetadataVersion || '0', 10),
            agentState: state,
            agentStateVersion: parseInt(reconnectAgentStateVersion || '0', 10),
        };
        response = await api.refreshSessionForReconnect(response);
        Object.assign(metadata, superSessionMetadataForReconnect(response.metadata));
    } else {
        response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
    }

    // Handle server unreachable case - create offline stub with hot reconnection
    let session: ApiSessionClient;
    // Permission handler declared here so it can be updated in onSessionSwap callback
    // (assigned later at line ~385 after client setup)
    let permissionHandler: CodexPermissionHandler;
    let client!: CodexAppServerClient;
    let modelCatalog: ModelListEntry[] = [];
    let reasoningProcessor!: ReasoningProcessor;
    let abortInProgress: Promise<void> | null = null;
    const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
        api,
        sessionTag,
        metadata,
        state,
        response,
        onSessionSwap: (newSession) => {
            session = newSession;
            // Update permission handler with new session to avoid stale reference
            if (permissionHandler) {
                permissionHandler.updateSession(newSession);
            }
        }
    });
    session = initialSession;
    const interruptedQueueMessageIds = new Set(response?.agentState?.messageQueue?.currentMessageIds ?? []);
    const reconnectQueueMessageIds = reconnectSessionId && response
        ? Array.from(new Set([
            ...queueMessageIdsForResume(response.agentState?.messageQueue, { includeCurrent: false }),
            ...(process.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID
                && !interruptedQueueMessageIds.has(process.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID)
                ? [process.env.HAPPYHERD_RECONNECT_QUEUE_MESSAGE_ID]
                : []),
        ]))
        : [];

    // On reconnect, un-archive the session and skip replaying old messages.
    if (reconnectSessionId) {
        session.suppressNextArchiveSignal();
        session.skipExistingMessages(reconnectQueueMessageIds, response?.seq ?? Number.MAX_SAFE_INTEGER);
        session.updateMetadata((meta) => ({
            ...meta,
            ...commanderContextReceiptForResume(metadata, meta),
            lifecycleState: 'running',
            lifecycleStateSince: undefined,
            archivedBy: undefined,
            archiveReason: undefined,
        }));
    }

    // Always report to daemon if it exists (skip if offline)
    if (response) {
        try {
            logger.debug(`[START] Reporting session ${response.id} to daemon`);
            const result = await notifyDaemonSessionStarted(response.id, metadata, {
                encryptionKey: encodeBase64(response.encryptionKey),
                encryptionVariant: response.encryptionVariant,
                seq: response.seq,
                metadataVersion: response.metadataVersion,
                agentStateVersion: response.agentStateVersion,
            });
            if (result.error) {
                logger.debug(`[START] Failed to report to daemon (may not be running):`, result.error);
            } else {
                logger.debug(`[START] Reported session ${response.id} to daemon`);
            }
        } catch (error) {
            logger.debug('[START] Failed to report to daemon (may not be running):', error);
        }
    }

    const messageQueue = new MessageQueue2<EnhancedMode>(hashCodexEnhancedMode);
    messageQueue.restorePendingQueueMessageIds(reconnectQueueMessageIds);
    if (reconnectSessionId) {
        messageQueue.retainInterruptedCurrentQueueMessageIds(
            response?.agentState?.messageQueue?.currentMessageIds ?? [],
        );
    }
    messageQueue.setOnQueueStateChange((messageQueueState) => {
        return session.updateAgentState((currentState) => ({
            ...currentState,
            messageQueue: messageQueueState,
        }));
    });
    session.updateAgentState((currentState) => ({
        ...currentState,
        messageQueue: messageQueue.getQueueState(),
    }));

    session.onFileEvent((fileEvent) => {
        const ev = fileEvent.content.data.ev;
        logger.debug('[Codex] File event received', {
            size: ev.size,
            hasMimeType: Boolean(ev.mimeType),
        });
        session.trackAttachmentDownload(
            downloadCodexFileEventAttachment(session, fileEvent),
            fileEvent.meta?.queueMessageId,
        );
    });

    // Track current overrides to apply per message
    // Use shared PermissionMode type from api/types for cross-agent compatibility
    let currentPermissionMode: PermissionMode | undefined = initialPermissionMode;
    let activeTurnPermissionMode: PermissionMode | undefined = undefined;
    let activeTurnDeveloperInstructions: string | undefined;
    let currentModel: string | undefined = initialModel;
    let currentEffort: ReasoningEffort = initialEffort;
    let currentAppAppendSystemPrompt: string | undefined;
    let currentUserSafeguardEnabled: boolean | undefined;
    const codexTurnsWithUsage = new Set<string>();
    const previousCodexUsageByThread = new Map<string, UsageCounterSnapshot>(
        Object.entries(session.getAgentState()?.usageCursors?.codexTokens ?? {}),
    );
    let codexPromptInFlight = false;

    const resetCurrentModeDefaults = () => {
        // Reset permission mode and prompts to what the session was launched
        // with. The post-abort grace window remains pinned to
        // activeTurnPermissionMode until the running turn finishes.
        // Model and effort are deliberately NOT reset here. The app sends them
        // only when the user changes the picker, so resetting them on abort
        // silently desyncs the picker from what the next turn actually runs.
        currentPermissionMode = initialPermissionMode;
        currentAppAppendSystemPrompt = undefined;
        currentUserSafeguardEnabled = undefined;
        logger.debug('[Codex] Reset current mode defaults after abort');
    };

    const handleUserMessage = createSerialAsyncHandler<UserMessage>(async (message) => {
        if (automationBootstrap?.instruction === null && messageQueue.isClosed()) return;
        const queueMessageId = message.meta?.deliveryMode === 'queue'
            ? message.localKey ?? message.meta.queueMessageId
            : undefined;
        const incomingPermission = message.meta?.permissionMode
            ? parseCodexRemotePermissionMode(message.meta.permissionMode)
            : undefined;
        if (message.meta?.permissionMode && !incomingPermission) {
            const error = `Unsupported Codex permission mode: ${message.meta.permissionMode}`;
            logger.debug(`[Codex] ${error}`);
            session.sendSessionEvent({ type: 'message', message: error });
            return;
        }
        const attachmentsForThisMessage = await session.drainAttachmentsForUserMessage(queueMessageId);

        // Resolve permission mode (validate against Codex-native modes)
        let messagePermissionMode = currentPermissionMode;
        if (agentSession) {
            messagePermissionMode = 'read-only';
            currentPermissionMode = 'read-only';
        } else if (incomingPermission) {
            messagePermissionMode = incomingPermission;
            currentPermissionMode = messagePermissionMode;
            logger.debug(`[Codex] Permission mode updated from user message to: ${currentPermissionMode}`);
        } else {
            logger.debug(`[Codex] User message received with no permission mode override, using current: ${currentPermissionMode ?? 'default (effective)'}`);
        }

        // Resolve model; explicit null resets to default (undefined)
        let messageModel = currentModel;
        if (message.meta?.hasOwnProperty('model')) {
            messageModel = message.meta.model || undefined;
            currentModel = messageModel;
            logger.debug(`[Codex] Model updated from user message: ${messageModel || 'reset to default'}`);
        } else {
            logger.debug(`[Codex] User message received with no model override, using current: ${currentModel || 'default'}`);
        }

        // Resolve effort — passed straight to sendTurnAndWait. Machine model
        // catalogs are provider-owned and can add values without a CLI release,
        // so validate the wire shape here and let Codex enforce compatibility.
        let messageEffort = currentEffort;
        if (message.meta?.hasOwnProperty('effort')) {
            const incoming = (message.meta as Record<string, unknown>).effort;
            if (incoming === null || incoming === undefined) {
                messageEffort = DEFAULT_CODEX_REASONING_EFFORT;
                currentEffort = DEFAULT_CODEX_REASONING_EFFORT;
                logger.debug(`[Codex] Effort reset to default: ${DEFAULT_CODEX_REASONING_EFFORT}`);
            } else if (isReasoningEffort(incoming)) {
                messageEffort = incoming;
                currentEffort = messageEffort;
                logger.debug(`[Codex] Effort updated from user message: ${messageEffort}`);
            } else {
                logger.debug(`[Codex] Ignoring invalid effort from user message: ${String(incoming)}`);
            }
        } else {
            logger.debug(`[Codex] User message received with no effort override, using current: ${currentEffort ?? 'default'}`);
        }

        const heartbeat = message.meta?.heartbeat;

        // Heartbeats must neither consume nor alter the retained Human prompt
        // state. Their explicit automation boundary is applied below; the next
        // Human turn composes its own current enabled/disabled instructions.
        if (agentSession) {
            currentAppAppendSystemPrompt = undefined;
            currentUserSafeguardEnabled = undefined;
        } else if (!heartbeat) {
            if (message.meta?.hasOwnProperty('appendSystemPrompt')) {
                currentAppAppendSystemPrompt = message.meta.appendSystemPrompt?.trim() || undefined;
                logger.debug(`[Codex] Human appended instruction updated: ${currentAppAppendSystemPrompt ? 'set' : 'reset'}`);
            } else {
                logger.debug(`[Codex] Human message received with no append system prompt override, using current: ${currentAppAppendSystemPrompt ? 'set' : 'none'}`);
            }
            if (message.meta?.hasOwnProperty('userSafeguardEnabled')) {
                currentUserSafeguardEnabled = message.meta.userSafeguardEnabled;
                logger.debug(`[Codex] Human safeguard updated: ${currentUserSafeguardEnabled ? 'enabled' : 'disabled'}`);
            }
        }

        const developerInstructions = agentSession
            ? undefined
            : buildCodexDeveloperInstructions({
                appAppendSystemPrompt: currentAppAppendSystemPrompt,
                userSafeguardEnabled: currentUserSafeguardEnabled,
                automation: Boolean(heartbeat),
            });

        const enhancedMode: EnhancedMode = {
            permissionMode: messagePermissionMode || 'default',
            model: messageModel,
            developerInstructions,
            effort: messageEffort,
        };

        if (heartbeat) {
            if (queueMessageId !== heartbeat.occurrenceId) {
                logger.warn('[HEARTBEAT] Ignoring heartbeat marker whose queue identity does not match its occurrence');
                return;
            }
            messageQueue.pushIsolated(
                message.content.text,
                { ...enhancedMode, heartbeat },
                attachmentsForThisMessage,
                queueMessageId,
            );
            if (automationBootstrap?.instruction === null) messageQueue.close();
            logger.debug(`[HEARTBEAT] Queued isolated Codex occurrence ${heartbeat.occurrenceId}`);
            return;
        }

        const activeTurnId = client?.activeTurnId ?? null;
        if (shouldSteerCodexUserInput(
            message.content.text,
            activeTurnId,
            message.meta?.deliveryMode,
            activeTurnPermissionMode,
            enhancedMode.permissionMode,
            messageQueue.size() > 0,
            activeTurnDeveloperInstructions,
            enhancedMode.developerInstructions,
        )) {
            const imageInputs = await prepareCodexImageInputItems(attachmentsForThisMessage, {
                sessionId: session.sessionId,
            });
            const hasUserText = message.content.text.trim().length > 0;
            if (attachmentsForThisMessage.length > 0 && imageInputs.inputItems.length === 0 && !hasUserText) {
                session.sendSessionEvent({
                    type: 'message',
                    message: 'No supported images were available to steer into Codex.',
                });
                return;
            }

            try {
                const delivery = await deliverCodexActiveTurnInput({
                    steer: () => client.steerTurn(message.content.text, {
                        extraInputItems: imageInputs.inputItems,
                    }),
                    text: message.content.text,
                    mode: enhancedMode,
                    queue: messageQueue,
                    attachments: attachmentsForThisMessage,
                });
                if (delivery === 'steered') {
                    if (hasUserText) {
                        messageBuffer.addMessage(message.content.text, 'user');
                    }
                    logger.debug(`[Codex] Steered follow-up into active turn ${activeTurnId}`);
                } else {
                    logger.warn(`[Codex] Active turn ${activeTurnId} ended before steering; queued follow-up as the next turn`);
                }
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                logger.warn('[Codex] Failed to steer active turn', { activeTurnId, reason });
                session.sendSessionEvent({
                    type: 'message',
                    message: `Could not steer the active Codex turn: ${reason}`,
                });
            }
            return;
        }

        const enqueueResult = enqueueCodexUserText({
            text: message.content.text,
            mode: enhancedMode,
            queue: messageQueue,
            attachments: attachmentsForThisMessage,
            queueMessageId,
        });
        if (automationBootstrap?.instruction === null) messageQueue.close();
        if (enqueueResult === 'clear') {
            logger.debug('[Codex] /clear command pushed to isolated queue');
        }
    }, (error) => {
        logger.warn('[Codex] Failed to handle user message', {
            errorName: error instanceof Error ? error.name : typeof error,
        });
    });
    session.onUserMessage(handleUserMessage);
    if (automationBootstrap && automationBootstrap.instruction !== null) {
        enqueueCodexUserText({
            text: automationBootstrap.instruction,
            mode: {
                permissionMode: currentPermissionMode || 'default',
                model: currentModel,
                effort: currentEffort,
            },
            queue: messageQueue,
            attachments: [],
        });
        messageQueue.close();
        logger.debug(`[AUTOMATIONS] Queued initial Codex instruction for ${automationBootstrap.automationId}`);
    }
    let thinking = false;
    let currentTurnId: string | null = null;
    let lastTurnId: string | null = null;
    let codexStartedSubagents = new Set<string>();
    let codexActiveSubagents = new Set<string>();
    let codexSubagentTurnIds = new Map<string, string>();
    let codexSubagentStops = new Map<string, {
        status: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown';
        authoritative: boolean;
    }>();
    let codexProviderSubagentToSessionSubagent = new Map<string, string>();
    let codexSubagentTitles = new Map<string, string>();
    let codexCollabReceiverThreadIdsByCall = new Map<string, string[]>();
    let codexCollabTurnIdsByCall = new Map<string, string>();
    let codexCollabToolByCall = new Map<string, string>();
    let automationTerminalEvent: { status: 'completed' | 'failed'; message: string | null } | null = null;
    session.keepAlive(thinking, 'remote');
    // Periodic keep-alive; store handle so we can clear on exit
    const keepAliveInterval = setInterval(() => {
        session.keepAlive(thinking, 'remote');
    }, 2000);

    const sendReady = () => {
        session.sendSessionEvent({ type: 'ready' });
        try {
            api.push().sendSessionNotification({
                kind: 'done',
                metadata: session.getMetadata(),
                data: {
                    sessionId: session.sessionId,
                    type: 'ready',
                    provider: 'codex',
                }
            });
        } catch (pushError) {
            logger.debug('[Codex] Failed to send ready push', pushError);
        }
    };

    // Debug helper: log active handles/requests if DEBUG is enabled
    function logActiveHandles(tag: string) {
        if (!process.env.DEBUG) return;
        const anyProc: any = process as any;
        const handles = typeof anyProc._getActiveHandles === 'function' ? anyProc._getActiveHandles() : [];
        const requests = typeof anyProc._getActiveRequests === 'function' ? anyProc._getActiveRequests() : [];
        logger.debug(`[codex][handles] ${tag}: handles=${handles.length} requests=${requests.length}`);
        try {
            const kinds = handles.map((h: any) => (h && h.constructor ? h.constructor.name : typeof h));
            logger.debug(`[codex][handles] kinds=${JSON.stringify(kinds)}`);
        } catch { }
    }

    //
    // Abort handling
    // IMPORTANT: There are two different operations:
    // 1. Abort (handleAbort): Stops the current inference/task but keeps the session alive
    //    - Used by the 'abort' RPC from mobile app
    //    - Similar to Claude Code's abort behavior
    //    - Allows continuing with new prompts after aborting
    // 2. Kill (handleKillSession): Terminates the entire process
    //    - Used by the 'killSession' RPC
    //    - Completely exits the CLI process
    //

    // AbortController is used ONLY to wake messageQueue.waitForMessages when idle.
    // Turn cancellation uses client.interruptTurn() — no AbortController hack needed.
    let abortController = new AbortController();
    let shouldExit = false;
    let automationTerminalStatus: 'completed' | 'failed' | null = null;

    const finishAutomationSession = async (
        status: 'completed' | 'failed',
        message: string | null,
    ): Promise<void> => {
        if (!automationBootstrap) return;
        await automationGoalGate.wait();
        await persistAutomationProviderOutcome(
            session,
            automationBootstrap,
            status,
            message,
        );
        automationTerminalStatus = status;
        shouldExit = true;
    };

    /**
     * Handles aborting the current task/inference without exiting the process.
     * This is the equivalent of Claude Code's abort - it stops what's currently
     * happening but keeps the session alive for new prompts.
     */
    async function handleAbort() {
        if (abortInProgress) {
            await abortInProgress;
            return;
        }

        logger.debug('[Codex] Abort requested - stopping current task');
        abortInProgress = (async () => {
            try {
                // Resolve any pending permission requests as 'abort' first.
                if (permissionHandler) {
                    permissionHandler.abortAll();
                }

                // Request interruption, then force-restart Codex app-server if
                // it doesn't settle quickly (long-running shell commands).
                if (client) {
                    const abortResult = await client.abortTurnWithFallback({
                        gracePeriodMs: 3000,
                        forceRestartOnTimeout: true,
                    });
                    if (abortResult.forcedRestart) {
                        logger.warn('[Codex] Forced app-server restart after interrupt timeout');
                        session.sendSessionEvent({
                            type: 'message',
                            message: abortResult.resumedThread
                                ? 'Force-stopped active task after interrupt timeout. Codex backend was restarted and the previous thread was resumed.'
                                : 'Force-stopped active task after interrupt timeout. Codex backend was restarted, but the previous thread could not be resumed.',
                        });
                    }
                }

                if (reasoningProcessor) {
                    reasoningProcessor.abort();
                }
                logger.debug('[Codex] Abort completed - session remains active');
            } catch (error) {
                logger.debug('[Codex] Error during abort:', error);
            } finally {
                resetCurrentModeDefaults();
                // Wake up message queue wait if idle
                abortController.abort();
                abortController = new AbortController();
            }
        })();

        await abortInProgress;
        abortInProgress = null;
    }

    /**
     * Handles session termination and process exit.
     * This is called when the session needs to be completely killed (not just aborted).
     * Abort stops the current inference but keeps the session alive.
     * Kill terminates the entire process.
     */
    const handleKillSession = async () => {
        logger.debug('[Codex] Kill session requested - terminating process');
        await handleAbort();
        logger.debug('[Codex] Abort completed, proceeding with termination');

        try {
            // Update lifecycle state to archived before closing
            if (session) {
                session.updateMetadata((currentMetadata) => ({
                    ...currentMetadata,
                    lifecycleState: 'archived',
                    lifecycleStateSince: Date.now(),
                    archivedBy: 'cli',
                    archiveReason: 'User terminated'
                }));
                
                // Send session death message
                session.sendSessionDeath();
                await session.flush();
                await session.close();
            }

            // Force close Codex transport (best-effort) so we don't leave stray processes
            try {
                await client.disconnect();
            } catch (e) {
                logger.debug('[Codex] Error disconnecting Codex during termination', e);
            }
            // Stop HappyHerd MCP server
            happyherdServer?.stop();

            logger.debug('[Codex] Session termination complete, exiting');
            process.exit(0);
        } catch (error) {
            logger.debug('[Codex] Error during session termination:', error);
            process.exit(1);
        }
    };

    // Register abort handler
    session.rpcHandlerManager.registerHandler('abort', handleAbort);

    registerKillSessionHandler(session.rpcHandlerManager, handleKillSession);

    //
    // Initialize Ink UI
    //

    const messageBuffer = new MessageBuffer();
    const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
    let inkInstance: any = null;

    if (hasTTY) {
        console.clear();
        inkInstance = render(React.createElement(CodexDisplay, {
            messageBuffer,
            logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
            onExit: async () => {
                // Exit the agent
                logger.debug('[codex]: Exiting agent via Ctrl-C');
                shouldExit = true;
                await handleAbort();
            }
        }), {
            exitOnCtrlC: false,
            patchConsole: false
        });
    }

    if (hasTTY) {
        process.stdin.resume();
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
        }
        process.stdin.setEncoding("utf8");
    }

    //
    // Start Context 
    //

    const agentPolicyEntrypoint = join(projectPath(), 'bin', 'happyherd-agent-codex-policy.mjs');
    if (agentSession && !existsSync(agentPolicyEntrypoint)) {
        throw new Error(`HappyHerd Agent Codex policy entrypoint is missing: ${agentPolicyEntrypoint}`);
    }
    client = new CodexAppServerClient(sandboxConfig, agentSession ? {
        agentPolicyEntrypoint,
        requireSandbox: true,
    } : {});

    permissionHandler = new CodexPermissionHandler(session);
    // Drop any permission requests left in agent state from a previous CLI
    // process that died while a tool prompt was open — see the matching
    // call in claudeRemoteLauncher for the full rationale.
    permissionHandler.reset('Previous CLI process exited before responding');
    let codexProtocolQueue: Promise<void> = Promise.resolve();
    const enqueueCodexProtocolWork = (work: () => void | Promise<void>) => {
        codexProtocolQueue = codexProtocolQueue
            .then(work)
            .catch((error) => {
                logger.debug('[Codex] Failed to preserve provider output event', error);
            });
    };
    reasoningProcessor = new ReasoningProcessor((message) => {
        enqueueCodexProtocolWork(() => {
            const mapped = mapCodexProcessorMessageToSessionEnvelopes(message, { currentTurnId });
            currentTurnId = mapped.currentTurnId;
            for (const envelope of mapped.envelopes) {
                session.sendSessionProtocolMessage(envelope);
            }
        });
    });
    const diffProcessor = new DiffProcessor((message) => {
        enqueueCodexProtocolWork(() => {
            const mapped = mapCodexProcessorMessageToSessionEnvelopes(message, { currentTurnId });
            currentTurnId = mapped.currentTurnId;
            for (const envelope of mapped.envelopes) {
                session.sendSessionProtocolMessage(envelope);
            }
        });
    });
    const updateCodexGoalState = (message: Record<string, unknown>) => {
        const capabilities = codexGoalActionCapabilities(client.supportsGoalActions());
        const goalStatus = mapCodexGoalEventToAgentGoalStatus(
            message,
            client.threadId,
            capabilities ? { capabilities } : undefined,
        );
        if (!goalStatus) {
            return;
        }
        if (automationBootstrap) {
            automationGoalGate.observe(goalStatus);
        }
        session.updateAgentState((currentState) => ({
            ...currentState,
            agentGoalStatus: goalStatus,
        }));
    };
    const handleCodexGoalCommand = async (
        command: CodexGoalCommand,
        threadId: string,
    ): Promise<boolean> => {
        try {
            if (command.type === 'clear') {
                const result = await client.clearGoal({ threadId });
                if (result.cleared !== false) {
                    updateCodexGoalState({
                        type: 'thread_goal_cleared',
                        threadId,
                    });
                }
                messageBuffer.addMessage('Goal cleared', 'status');
                return true;
            }

            const result = await client.setGoal({
                threadId,
                objective: command.objective,
            });
            updateCodexGoalState({
                type: 'thread_goal_updated',
                threadId,
                goal: result.goal,
            });
            messageBuffer.addMessage('Goal updated', 'status');
            return true;
        } catch (error) {
            logger.debug(
                command.type === 'set'
                    ? '[Codex] Goal set API failed; falling back to one normal turn:'
                    : '[Codex] Goal clear API failed; keeping clear state-only:',
                error,
            );
            return false;
        }
    };
    session.rpcHandlerManager.registerHandler('goal-action', async (params: Record<string, unknown>) => {
        const command = parseCodexGoalActionParams(params);
        if (!command) {
            throw new Error('Unsupported Codex goal action');
        }

        const threadId = client.threadId;
        if (!threadId) {
            throw new Error('No active Codex thread');
        }

        const handled = await handleCodexGoalCommand(command, threadId);
        if (!handled) {
            throw new Error('Codex goal actions are not supported by this runtime');
        }

        return { ok: true };
    });

    registerCodexUserInput(client, session);

    // Approval handler: routes server → client approval requests to our permission handler
    client.setApprovalHandler(async (params) => {
        const toolName = params.type === 'exec'
            ? 'CodexBash'
            : params.type === 'patch'
                ? 'CodexPatch'
                : (params.toolName ?? 'McpTool');
        const input = params.type === 'exec'
            ? { command: params.command, cwd: params.cwd }
            : params.type === 'patch'
                ? { changes: params.fileChanges }
                : (params.input ?? {});
        const activePermissionMode = activeTurnPermissionMode ?? currentPermissionMode ?? DEFAULT_CODEX_PERMISSION_MODE;
        const approvalDisposition = resolveCodexApprovalDisposition(activePermissionMode, client.sandboxEnabled);

        if (approvalDisposition === 'approved') {
            logger.debug(`[Codex] Auto-approving ${params.type} approval in ${activePermissionMode} mode`);
            return 'approved';
        }

        if (automationBootstrap) {
            const message = `Unattended Codex automation requested interactive permission for ${toolName}`;
            logger.warn(`[AUTOMATIONS] ${message}`);
            automationTerminalEvent = { status: 'failed', message };
            // Returning abort asks the provider to end this exact turn without
            // ever publishing a pending approval that nobody can answer.
            return 'abort';
        }

        if (approvalDisposition === 'denied') {
            logger.debug(`[Codex] Denying late ${params.type} approval without prompting in ${activePermissionMode} mode`);
            return 'denied';
        }

        try {
            const result = await permissionHandler.handleToolCall(params.callId, toolName, input);
            logger.debug('[Codex] Permission result:', result.decision);
            return result.decision;
        } catch (error) {
            logger.debug('[Codex] Error handling permission:', error);
            return 'denied';
        }
    });

    // Event handler: same EventMsg types as the legacy MCP server — no changes needed
    client.setEventHandler((msg) => {
        logger.debug(msg.type === 'provider_output_item'
            ? '[Codex] Event: provider_output_item'
            : `[Codex] Event: ${JSON.stringify(msg)}`);
        const isSubagentScopedEvent = hasCodexSubagentReference(msg as Record<string, unknown>);
        const isAuthoritativeLifecycle = isAuthoritativeCodexLifecycle(msg as Record<string, unknown>);
        const hardLimit = classifyCodexHardLimit(msg);
        if (hardLimit) {
            void (async () => {
                await reportProviderHardLimitOnce({
                    sessionId: session.sessionId,
                    ...hardLimit,
                });
            })();
        }

        if (msg.type === 'token_count') {
            const usageMessage = msg as Record<string, unknown>;
            const threadId = typeof usageMessage.thread_id === 'string'
                ? usageMessage.thread_id
                : (typeof usageMessage.threadId === 'string' ? usageMessage.threadId : null);
            const turnId = typeof usageMessage.turn_id === 'string'
                ? usageMessage.turn_id
                : (typeof usageMessage.turnId === 'string' ? usageMessage.turnId : null);
            if (threadId && turnId) {
                const wasPromptInFlight = codexPromptInFlight;
                const usageOccurredAt = Date.now();
                const usageModel = currentModel ?? null;
                enqueueCodexProtocolWork(async () => {
                    const cumulative = codexUsageSnapshot(usageMessage, 'total');
                    if (!wasPromptInFlight && !previousCodexUsageByThread.has(threadId)) {
                        // App-server publishes the retained cumulative snapshot
                        // while resuming a thread. Seed the baseline but do not
                        // attribute the parent's final response to this session.
                        if (cumulative) previousCodexUsageByThread.set(threadId, cumulative);
                        return;
                    }
                    // Codex `last` covers only the latest upstream model response,
                    // so a tool-loop turn can emit several distinct snapshots.
                    // Serialize reports and advance the cumulative baseline only
                    // after the exact delta is durable in the local outbox.
                    const usage = codexUsageIncrement(
                        usageMessage,
                        previousCodexUsageByThread.get(threadId),
                    );
                    if (usage) {
                        await session.sendProviderUsageReport({
                            key: codexUsageReportKey(threadId, turnId, usage.cumulative),
                            provider: 'codex',
                            model: usageModel,
                            source: 'codex-thread-token-usage',
                            occurredAt: usageOccurredAt,
                            tokens: usageTokens(usage.increment),
                            cost: { total: 0 },
                            costBasis: 'unavailable',
                            tokensAvailable: true,
                            costAvailable: false,
                            limitations: ['cost-not-reported-by-provider'],
                        }, {
                            mutateAgentState: (currentState) => ({
                                ...currentState,
                                usageCursors: {
                                    ...currentState.usageCursors,
                                    codexTokens: {
                                        ...currentState.usageCursors?.codexTokens,
                                        [threadId]: usage.cumulative,
                                    },
                                },
                            }),
                            onDurable: () => {
                                previousCodexUsageByThread.set(threadId, usage.cumulative);
                                if (wasPromptInFlight) codexTurnsWithUsage.add(turnId);
                            },
                        });
                    } else if (cumulative) {
                        previousCodexUsageByThread.set(threadId, cumulative);
                    }
                });
            }
        }

        if ((msg.type === 'task_complete' || msg.type === 'turn_aborted') && isAuthoritativeLifecycle) {
            const turnId = typeof (msg as Record<string, unknown>).turn_id === 'string'
                ? (msg as Record<string, unknown>).turn_id as string
                : null;
            if (turnId) {
                const usageOccurredAt = Date.now();
                const usageModel = currentModel ?? null;
                enqueueCodexProtocolWork(async () => {
                    if (!codexTurnsWithUsage.has(turnId)) {
                        await session.sendProviderUsageReport({
                            key: usageReportKey(['codex', 'limitation', turnId]),
                            provider: 'codex',
                            model: usageModel,
                            source: 'codex-thread-token-usage',
                            occurredAt: usageOccurredAt,
                            tokens: emptyUsageTokens(),
                            cost: { total: 0 },
                            costBasis: 'unavailable',
                            tokensAvailable: false,
                            costAvailable: false,
                            limitations: ['tokens-not-reported-by-provider', 'cost-not-reported-by-provider'],
                        });
                    }
                    codexTurnsWithUsage.delete(turnId);
                });
            }
        }

        // Add messages to the ink UI buffer based on message type
        if (msg.type === 'agent_message') {
            messageBuffer.addMessage((msg as any).message, 'assistant');
        } else if (msg.type === 'agent_reasoning_delta') {
            // Skip reasoning deltas in the UI to reduce noise
        } else if (msg.type === 'agent_reasoning' && !isSubagentScopedEvent) {
            messageBuffer.addMessage(`[Thinking] ${(msg as any).text.substring(0, 100)}...`, 'system');
        } else if (msg.type === 'exec_command_begin') {
            messageBuffer.addMessage(`Executing: ${(msg as any).command}`, 'tool');
        } else if (msg.type === 'exec_command_end') {
            const output = (msg as any).output || (msg as any).error || 'Command completed';
            const truncatedOutput = output.substring(0, 200);
            messageBuffer.addMessage(
                `Result: ${truncatedOutput}${output.length > 200 ? '...' : ''}`,
                'result'
            );
        } else if (msg.type === 'task_started' && isAuthoritativeLifecycle) {
            messageBuffer.addMessage('Starting task...', 'status');
        } else if (msg.type === 'task_complete' && isAuthoritativeLifecycle) {
            // Ready is emitted from the main loop's idle check so pushes only fire once
            // after the queue is actually drained.
            const failure = describeCodexFailure(msg);
            if (failure) {
                messageBuffer.addMessage(`Task failed: ${failure}`, 'status');
                session.sendSessionEvent({ type: 'message', message: `Codex error: ${failure}` });
            } else {
                messageBuffer.addMessage('Task completed', 'status');
            }
            if (automationBootstrap) {
                automationTerminalEvent = failure
                    ? { status: 'failed', message: failure }
                    : { status: 'completed', message: null };
            }
        } else if (msg.type === 'turn_aborted' && isAuthoritativeLifecycle) {
            const failure = describeCodexFailure(msg);
            if (failure) {
                messageBuffer.addMessage(`Turn aborted: ${failure}`, 'status');
                session.sendSessionEvent({ type: 'message', message: `Codex error: ${failure}` });
            } else {
                messageBuffer.addMessage('Turn aborted', 'status');
            }
            if (automationBootstrap) {
                automationTerminalEvent = {
                    status: 'failed',
                    message: failure ?? 'Codex automation turn was aborted.',
                };
            }
        }

        if (msg.type === 'task_started' && isAuthoritativeLifecycle) {
            if (!thinking) {
                logger.debug('thinking started');
                thinking = true;
                session.keepAlive(thinking, 'remote');
            }
        }
        if ((msg.type === 'task_complete' || msg.type === 'turn_aborted') && isAuthoritativeLifecycle) {
            if (thinking) {
                logger.debug('thinking completed');
                thinking = false;
                session.keepAlive(thinking, 'remote');
            }
            // Reset diff processor on task end or abort
            diffProcessor.reset();
        }
        if (msg.type === 'agent_reasoning_section_break' && !isSubagentScopedEvent) {
            reasoningProcessor.handleSectionBreak();
        }
        if (msg.type === 'agent_reasoning_delta' && !isSubagentScopedEvent) {
            reasoningProcessor.processDelta((msg as any).delta);
        }
        if (msg.type === 'agent_reasoning' && !isSubagentScopedEvent) {
            reasoningProcessor.complete((msg as any).text);
        }
        if (msg.type === 'patch_apply_begin') {
            const { changes } = msg as any;
            const changeCount = Object.keys(changes).length;
            const filesMsg = changeCount === 1 ? '1 file' : `${changeCount} files`;
            messageBuffer.addMessage(`Modifying ${filesMsg}...`, 'tool');
        }
        if (msg.type === 'patch_apply_end') {
            const { stdout, stderr, success } = msg as any;
            if (success) {
                const message = stdout || 'Files modified successfully';
                messageBuffer.addMessage(message.substring(0, 200), 'result');
            } else {
                const errorMsg = stderr || 'Failed to modify files';
                messageBuffer.addMessage(`Error: ${errorMsg.substring(0, 200)}`, 'result');
            }
        }
        if (msg.type === 'turn_diff') {
            if ((msg as any).unified_diff) {
                diffProcessor.processDiff((msg as any).unified_diff);
            }
        }
        if (msg.type === 'thread_goal_updated' || msg.type === 'thread_goal_cleared') {
            updateCodexGoalState(msg);
        }

        // Convert events into the unified session-protocol envelope stream.
        // Reasoning deltas are handled by ReasoningProcessor to avoid duplicate text output.
        // Subagent-scoped reasoning bypasses the processor, so only forward the
        // FINAL agent_reasoning for subagents — the mapper renders deltas and
        // the final text identically, and forwarding both would emit one
        // thinking bubble per fragment plus a duplicate full-text bubble.
        const isReasoningEvent = msg.type === 'agent_reasoning_delta'
            || msg.type === 'agent_reasoning'
            || msg.type === 'agent_reasoning_section_break';
        const isForwardableSubagentReasoning = isSubagentScopedEvent && msg.type === 'agent_reasoning';
        const isLifecycleEvent = msg.type === 'task_started'
            || msg.type === 'task_complete'
            || msg.type === 'turn_aborted';
        if (msg.type !== 'turn_diff'
            && (!isLifecycleEvent || isAuthoritativeLifecycle)
            && (!isReasoningEvent || isForwardableSubagentReasoning)) {
            enqueueCodexProtocolWork(async () => {
                const mapped = mapCodexMcpMessageToSessionEnvelopes(msg, {
                    currentTurnId,
                    lastTurnId,
                    startedSubagents: codexStartedSubagents,
                    activeSubagents: codexActiveSubagents,
                    subagentTurnIds: codexSubagentTurnIds,
                    subagentStops: codexSubagentStops,
                    providerSubagentToSessionSubagent: codexProviderSubagentToSessionSubagent,
                    subagentTitles: codexSubagentTitles,
                    collabReceiverThreadIdsByCall: codexCollabReceiverThreadIdsByCall,
                    collabTurnIdsByCall: codexCollabTurnIdsByCall,
                    collabToolByCall: codexCollabToolByCall,
                });
                currentTurnId = mapped.currentTurnId;
                lastTurnId = mapped.lastTurnId;
                codexStartedSubagents = mapped.startedSubagents;
                codexActiveSubagents = mapped.activeSubagents;
                codexSubagentTurnIds = mapped.subagentTurnIds;
                codexSubagentStops = mapped.subagentStops;
                codexProviderSubagentToSessionSubagent = mapped.providerSubagentToSessionSubagent;
                codexSubagentTitles = mapped.subagentTitles;
                codexCollabReceiverThreadIdsByCall = mapped.collabReceiverThreadIdsByCall;
                codexCollabTurnIdsByCall = mapped.collabTurnIdsByCall;
                codexCollabToolByCall = mapped.collabToolByCall;
                for (const envelope of mapped.envelopes) {
                    session.sendSessionProtocolMessage(envelope);
                }

                if (msg.type === 'provider_output_item') {
                    const item = msg.item;
                    const images = extractCodexAgentOutputImages(item);
                    const providerSubagent = typeof msg.agent_thread_id === 'string'
                        ? msg.agent_thread_id
                        : (typeof msg.agentThreadId === 'string' ? msg.agentThreadId : undefined);
                    const subagent = providerSubagent
                        ? codexProviderSubagentToSessionSubagent.get(providerSubagent)
                        : undefined;
                    const imageTurn = subagent
                        ? codexSubagentTurnIds.get(subagent) ?? currentTurnId ?? lastTurnId
                        : currentTurnId ?? lastTurnId;
                    const itemId = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
                        ? (item as { id: string }).id
                        : undefined;
                    for (let index = 0; index < images.length; index += 1) {
                        try {
                            const envelope = await session.uploadImageAttachmentEnvelope(images[index], 'agent', {
                                ...(imageTurn ? { turn: imageTurn } : {}),
                                ...(subagent ? { subagent } : {}),
                                ...(itemId ? { codexItemId: itemId, id: `${itemId}:output-image:${index + 1}` } : {}),
                            });
                            session.sendSessionProtocolMessage(envelope);
                        } catch (error) {
                            logger.debug('[Codex] Failed to upload agent output image', {
                                itemId,
                                imageIndex: index,
                                error,
                            });
                        }
                    }
                }
            });
        }
    });

    // Governed agent sessions expose only their manifest-backed MCP. Other sessions retain the
    // HappyHerd change-title MCP server.
    const happyherdServer = agentSession ? null : await startHappyHerdServer(session);
    // Launch the bridge via `node <path>` (rather than relying on the .mjs shebang)
    // so it works on Windows, where Windows can't execute shebang scripts directly.
    // codex would otherwise fail to start the MCP server, the change_title tool would
    // not be visible to the model, and the model would improvise with shell echoes.
    const bridgeEntrypoint = join(projectPath(), 'bin', 'happyherd-mcp.mjs');
    const mcpServers: Record<string, {
        command: string;
        args: string[];
        env?: Record<string, string>;
        enabled_tools?: string[];
        required?: boolean;
    }> = {};
    if (happyherdServer) {
        mcpServers.happyherd = {
            command: process.execPath,
            args: ['--no-warnings', '--no-deprecation', bridgeEntrypoint, '--url', happyherdServer.url]
        };
    }
    const agentBridgeEntrypoint = join(projectPath(), 'bin', 'happyherd-agent-mcp.mjs');
    const agentMcpServer = buildHappyHerdAgentMcpServerConfig({
        nodeExecutable: process.execPath,
        entrypoint: agentBridgeEntrypoint,
    });
    if (agentMcpServer) {
        mcpServers.happyherd_agent = agentMcpServer;
    }
    let first = true;
    let appliedDeveloperInstructions: AppliedCodexDeveloperInstructions | undefined;
    try {
        logger.debug('[codex]: client.connect begin');
        await client.connect();
        logger.debug('[codex]: client.connect done');
        try {
            modelCatalog = await client.listModels({ includeHidden: true });
        } catch (error) {
            logger.warn('[Codex] Could not read the model effort catalog; Codex will validate the requested effort', error);
        }

        if (opts.resumeThreadId) {
            const resumeExecutionPolicy = resolveCodexExecutionPolicy(
                initialPermissionMode,
                client.sandboxEnabled,
            );
            const restored = await resumeExistingThread({
                client,
                session,
                messageBuffer,
                threadId: opts.resumeThreadId,
                model: initialModel,
                cwd: process.cwd(),
                mcpServers,
                developerInstructions: happyHerdContextPrompt,
                contextMetadata: resumedContextMetadata,
                approvalPolicy: resumeExecutionPolicy.approvalPolicy,
                sandbox: resumeExecutionPolicy.sandbox,
                // Side chats start empty — keep the resume notice out of the UI.
                announce: !isSideChat,
            });
            const rotationResumeId = process.env.HAPPYHERD_ROTATION_RESUME_ID;
            if (rotationResumeId && rotationResumeId !== restored.threadId) {
                throw new Error(`Codex restored unexpected thread ${restored.threadId}`);
            }
            if (response && rotationResumeId) {
                await notifyDaemonSessionStarted(response.id, { ...session.getMetadata(), ...metadata, codexThreadId: restored.threadId }, {
                    encryptionKey: encodeBase64(response.encryptionKey),
                    encryptionVariant: response.encryptionVariant,
                    seq: response.seq,
                    metadataVersion: response.metadataVersion,
                    agentStateVersion: response.agentStateVersion,
                }, restored.threadId);
            }
            first = false;
        }

        const forkCodexThreadId = process.env.HAPPYHERD_FORK_CODEX_THREAD_ID;
        if (!reconnectSessionId && forkCodexThreadId) {
            // Side chats inherit the forked thread's context inside the model
            // (thread/fork copies it), but we deliberately do NOT replay the
            // pre-fork history into the UI: a side chat starts empty from the
            // moment it was opened, so the user only sees the aside they began.
            if (!isSideChat) {
                try {
                    const { thread } = await client.readThread({
                        threadId: forkCodexThreadId,
                        includeTurns: true,
                    });
                    const envelopes = await buildCodexThreadBackfillEnvelopes({
                        thread,
                        uploadLocalImage: (attachment, imageOpts) => (
                            session.uploadLocalImageAttachmentEnvelope(attachment, imageOpts)
                        ),
                        uploadAgentImage: (attachment, imageOpts) => (
                            session.uploadImageAttachmentEnvelope(attachment, 'agent', imageOpts)
                        ),
                    });
                    for (const envelope of envelopes) {
                        session.sendSessionProtocolMessage(envelope);
                    }
                    logger.debug(`[CODEX FORK BACKFILL] Replayed ${envelopes.length} historical envelopes from thread ${forkCodexThreadId}`);
                } catch (error) {
                    logger.debug(`[CODEX FORK BACKFILL] Failed to read thread ${forkCodexThreadId}:`, error);
                }
            }
            session.updateMetadata((currentMetadata) => ({
                ...currentMetadata,
                codexThreadId: forkCodexThreadId,
            }));
        }

        let pending: MessageQueueBatch<EnhancedMode> | null = null;

        while (!shouldExit) {
            logActiveHandles('loop-top');
            let message: MessageQueueBatch<EnhancedMode> | null = pending;
            pending = null;
            if (!message) {
                // Capture the current signal to distinguish idle-abort from queue close
                const waitSignal = abortController.signal;
                const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
                if (!batch) {
                    // If wait was aborted (e.g., remote abort with no active inference), ignore and continue
                    if (waitSignal.aborted && !shouldExit) {
                        logger.debug('[codex]: Wait aborted while idle; ignoring and continuing');
                        continue;
                    }
                    logger.debug(`[codex]: batch=${!!batch}, shouldExit=${shouldExit}`);
                    break;
                }
                message = batch;
            }

            // Defensive check for TS narrowing
            if (!message) {
                break;
            }

            if (message.mode.heartbeat) {
                await persistHeartbeatDeliveryReceipt(session, message.mode.heartbeat, 'started');
            }

            if (isCodexClearText(message.message)) {
                logger.debug('[Codex] Handling /clear command - resetting Codex thread state');
                await messageQueue.markBatchStarted(message.queueMessageIds);
                client.clearThreadState();
                currentTurnId = null;
                lastTurnId = null;
                codexStartedSubagents = new Set<string>();
                codexActiveSubagents = new Set<string>();
                codexSubagentTurnIds = new Map<string, string>();
                codexSubagentStops = new Map();
                codexProviderSubagentToSessionSubagent = new Map<string, string>();
                codexSubagentTitles = new Map<string, string>();
                codexCollabReceiverThreadIdsByCall = new Map<string, string[]>();
                codexCollabTurnIdsByCall = new Map<string, string>();
                codexCollabToolByCall = new Map<string, string>();
                permissionHandler.reset();
                reasoningProcessor.abort();
                diffProcessor.reset();
                appliedDeveloperInstructions = undefined;
                activeTurnDeveloperInstructions = undefined;
                thinking = false;
                session.keepAlive(thinking, 'remote');
                messageBuffer.addMessage('Context was reset', 'status');
                session.sendSessionEvent({ type: 'message', message: 'Context was reset' });
                session.updateMetadata((currentMetadata) => {
                    const nextMetadata = { ...currentMetadata };
                    delete nextMetadata.codexThreadId;
                    return nextMetadata;
                });
                messageQueue.completeCurrentBatch(message.queueMessageIds);
                emitReadyIfIdle({
                    pending,
                    queueSize: () => messageQueue.size(),
                    shouldExit,
                    sendReady,
                });
                await finishAutomationSession('completed', 'Codex automation reset the session context.');
                continue;
            }

            // Display user messages in the UI
            if (message.message.trim().length > 0) {
                messageBuffer.addMessage(message.message, 'user');
            }

            let automationCaughtFailure: string | null = null;
            let heartbeatFailure: string | null = null;
            try {
                // Map permission mode to approval policy and sandbox.
                // With app-server, these are per-turn — no restart needed on mode change.
                const sandboxManagedByHappyHerd = client.sandboxEnabled;
                const executionPolicy = resolveCodexExecutionPolicy(
                    message.mode.permissionMode,
                    sandboxManagedByHappyHerd,
                );
                activeTurnPermissionMode = message.mode.permissionMode;

                // Commander/project context remains thread configuration.
                // App and safeguard state is applied through developer items
                // below because Codex ignores developerInstructions overrides
                // once a thread is loaded. Injected items persist, so the exact
                // state is re-injected only when it changes.
                let activeThreadId = client.threadId;
                if (!client.hasActiveThread() || !activeThreadId) {
                    const startedThread = await client.startThread({
                        model: message.mode.model,
                        cwd: process.cwd(),
                        approvalPolicy: executionPolicy.approvalPolicy,
                        sandbox: executionPolicy.sandbox,
                        mcpServers,
                        developerInstructions: happyHerdContextPrompt,
                    });
                    activeThreadId = startedThread.threadId;
                    session.updateMetadata((currentMetadata) => ({
                        ...currentMetadata,
                        codexThreadId: startedThread.threadId,
                    }));
                }

                const goalTurnText = await prepareCodexGoalTurn(
                    message.message,
                    (command) => handleCodexGoalCommand(command, activeThreadId),
                );
                if (goalTurnText === null) {
                    await messageQueue.completeUnsubmittedBatch(message.queueMessageIds);
                    await finishAutomationSession('completed', 'Codex automation completed a state-only goal command.');
                    continue;
                }

                const imageInputs = await prepareCodexImageInputItems(message.attachments, {
                    sessionId: session.sessionId,
                });
                if ((message.attachments?.length ?? 0) > 0) {
                    logger.debug('[Codex] Prepared image inputs for turn', {
                        inputCount: imageInputs.inputItems.length,
                        skippedCount: imageInputs.skipped,
                    });
                }
                const hasUserText = message.message.trim().length > 0;
                if ((message.attachments?.length ?? 0) > 0 && imageInputs.inputItems.length === 0 && !hasUserText) {
                    session.sendSessionEvent({
                        type: 'message',
                        message: 'No supported images were available to send to Codex.',
                    });
                    await messageQueue.completeUnsubmittedBatch(message.queueMessageIds);
                    await finishAutomationSession('failed', 'No supported images were available to send to Codex.');
                    continue;
                }
                const turnPrompt = buildCodexTurnPrompt({
                    message: goalTurnText,
                    includeTitleInstruction: first,
                });

                const turnEffort = resolveCodexReasoningEffort(
                    message.mode.effort,
                    message.mode.model,
                    modelCatalog,
                );
                const developerInstructions = message.mode.developerInstructions;
                if (developerInstructions && shouldInjectCodexDeveloperInstructions(
                    activeThreadId,
                    developerInstructions,
                    appliedDeveloperInstructions,
                )) {
                    await client.injectDeveloperInstructions({
                        threadId: activeThreadId,
                        instructions: developerInstructions,
                    });
                    appliedDeveloperInstructions = {
                        threadId: activeThreadId,
                        instructions: developerInstructions,
                    };
                }
                activeTurnDeveloperInstructions = message.mode.developerInstructions;
                let result: Awaited<ReturnType<typeof client.sendTurnAndWait>>;
                await messageQueue.markBatchStarted(message.queueMessageIds);
                codexPromptInFlight = true;
                try {
                    result = await client.sendTurnAndWait(turnPrompt, {
                        model: message.mode.model,
                        approvalPolicy: executionPolicy.approvalPolicy,
                        sandbox: executionPolicy.sandbox,
                        effort: turnEffort,
                        extraInputItems: imageInputs.inputItems,
                    });
                } finally {
                    codexPromptInFlight = false;
                }
                await codexProtocolQueue;
                first = false;

                if (result.aborted) {
                    // Turn was aborted (user abort or permission cancel).
                    // UI handling already done by the event handler (turn_aborted).
                    logger.debug('[Codex] Turn aborted');
                    heartbeatFailure = 'Codex heartbeat turn was aborted.';
                    if (automationBootstrap && !automationTerminalEvent) {
                        automationTerminalEvent = {
                            status: 'failed',
                            message: 'Codex automation turn was aborted.',
                        };
                    }
                }
            } catch (error) {
                // Only actual errors reach here (process crash, connection failure, etc.)
                logger.warn('Error in codex session:', error);
                messageBuffer.addMessage('Process exited unexpectedly', 'status');
                session.sendSessionEvent({ type: 'message', message: 'Process exited unexpectedly' });
                automationCaughtFailure = error instanceof Error ? error.message : String(error);
                heartbeatFailure = automationCaughtFailure;
            } finally {
                // Reset permission handler, reasoning processor, and diff processor
                permissionHandler.reset();
                reasoningProcessor.abort();  // Use abort to properly finish any in-progress tool calls
                diffProcessor.reset();
                activeTurnPermissionMode = undefined;
                activeTurnDeveloperInstructions = undefined;
                thinking = false;
                session.keepAlive(thinking, 'remote');
                if (message.mode.heartbeat) {
                    await persistHeartbeatDeliveryReceipt(
                        session,
                        message.mode.heartbeat,
                        heartbeatFailure ? 'failed' : 'completed',
                        heartbeatFailure,
                    );
                }
                messageQueue.completeCurrentBatch(message.queueMessageIds);
                emitReadyIfIdle({
                    pending,
                    queueSize: () => messageQueue.size(),
                    shouldExit,
                    sendReady,
                });
                logActiveHandles('after-turn');
            }

            if (automationBootstrap) {
                const terminal = automationCaughtFailure
                    ? { status: 'failed' as const, message: automationCaughtFailure }
                    : automationTerminalEvent ?? {
                        status: 'failed' as const,
                        message: 'Codex automation ended without authoritative provider terminal evidence.',
                    };
                await finishAutomationSession(terminal.status, terminal.message);
            }
        }

    } finally {
        // Clean up resources when main loop exits
        logger.debug('[codex]: Final cleanup start');
        await codexProtocolQueue;
        logActiveHandles('cleanup-start');

        // Cancel offline reconnection if still running
        if (reconnectionHandle) {
            logger.debug('[codex]: Cancelling offline reconnection');
            reconnectionHandle.cancel();
        }

        try {
            logger.debug('[codex]: sendSessionDeath');
            session.sendSessionDeath();
            logger.debug('[codex]: flush begin');
            await session.flush();
            logger.debug('[codex]: flush done');
            logger.debug('[codex]: session.close begin');
            await session.close();
            logger.debug('[codex]: session.close done');
        } catch (e) {
            logger.debug('[codex]: Error while closing session', e);
        }
        logger.debug('[codex]: client.disconnect begin');
        await client.disconnect();
        logger.debug('[codex]: client.disconnect done');
        // Stop HappyHerd MCP server
        logger.debug('[codex]: happyherdServer.stop');
        happyherdServer?.stop();

        // Clean up ink UI
        if (process.stdin.isTTY) {
            logger.debug('[codex]: setRawMode(false)');
            try { process.stdin.setRawMode(false); } catch { }
        }
        // Stop reading from stdin so the process can exit
        if (hasTTY) {
            logger.debug('[codex]: stdin.pause()');
            try { process.stdin.pause(); } catch { }
        }
        // Clear periodic keep-alive to avoid keeping event loop alive
        logger.debug('[codex]: clearInterval(keepAlive)');
        clearInterval(keepAliveInterval);
        if (inkInstance) {
            logger.debug('[codex]: inkInstance.unmount()');
            inkInstance.unmount();
        }
        messageBuffer.clear();

        logActiveHandles('cleanup-end');
        logger.debug('[codex]: Final cleanup completed');
        if (automationTerminalStatus) {
            process.exit(automationTerminalStatus === 'completed' ? 0 : 1);
        }
    }
}
