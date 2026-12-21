import { render } from "ink";
import { Session } from "./session";
import { MessageBuffer } from "@/ui/ink/messageBuffer";
import { RemoteModeDisplay } from "@/ui/ink/RemoteModeDisplay";
import React from "react";
import { claudeRemote, ClaudeRequiredResumeError } from "./claudeRemote";
import { claudeProviderAuthErrorMessage } from './utils/providerAuth';
import { PermissionHandler } from "./utils/permissionHandler";
import { mergeUsageLimits } from "./utils/usageLimits";
import { Future } from "@/utils/future";
import { SDKAssistantMessage, SDKMessage, SDKUserMessage } from "./sdk";
import { formatClaudeMessageForInk } from "@/ui/messageFormatterInk";
import { logger } from "@/ui/logger";
import { SDKToLogConverter } from "./utils/sdkToLogConverter";
import { EnhancedMode } from "./loop";
import { RawJSONLines } from "@/claude/types";
import { OutgoingMessageQueue } from "./utils/OutgoingMessageQueue";
import { getToolName } from "./utils/getToolName";
import { getAskUserQuestionToolCallIds } from "./utils/questionNotification";
import { launchFailureMessage } from "./utils/launchFailureMessage";
import { cleanupStdinAfterInk } from "@/utils/terminalStdinCleanup";
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { MessageQueueBatch } from '@/utils/MessageQueue2';
import type { HappyHerdHeartbeatMessageMarker } from '@happyherd/wire';
import { persistHeartbeatDeliveryReceipt } from '@/automations/providerOutcome';
import { reportProviderHardLimitOnce } from '@/credentialPool/providerLimitNotice';
import { credentialAccountEnvironment, readCredentialPoolState } from '@/credentialPool/store';
import type { CredentialAccount } from '@/credentialPool/types';
import {
    claudeModelUsageSnapshot,
    cumulativeCostDelta,
    emptyUsageTokens,
    usageCounterDelta,
    usageReportKey,
    usageTokens,
    type ClaudeUsageCursor,
    type ClaudeModelUsageLike,
} from '@/usage/providerUsage';

interface PermissionsField {
    date: number;
    result: 'approved' | 'denied';
    mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk';
    allowedTools?: string[];
}

export async function claudeRemoteLauncher(
    session: Session,
    opts: {
        onProviderResult?: (result: { status: 'completed' | 'failed'; message: string | null }) => void;
        unattended?: boolean;
    } = {},
): Promise<'switch' | 'exit'> {
    logger.debug('[claudeRemoteLauncher] Starting remote launcher');

    // Check if we have a TTY for UI rendering
    const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
    logger.debug(`[claudeRemoteLauncher] TTY available: ${hasTTY}`);

    // Configure terminal
    let messageBuffer = new MessageBuffer();
    let inkInstance: any = null;

    if (hasTTY) {
        console.clear();
        inkInstance = render(React.createElement(RemoteModeDisplay, {
            messageBuffer,
            logPath: process.env.DEBUG ? session.logPath : undefined,
            onExit: async () => {
                // Exit the entire client
                logger.debug('[remote]: Exiting client via Ctrl-C');
                if (!exitReason) {
                    exitReason = 'exit';
                }
                await abort();
            },
            onSwitchToLocal: () => {
                // Switch to local mode
                logger.debug('[remote]: Switching to local mode via double space');
                doSwitch();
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

    // Handle abort
    let exitReason: 'switch' | 'exit' | null = null;
    let abortController: AbortController | null = null;
    let abortFuture: Future<void> | null = null;

    async function abort() {
        if (abortController && !abortController.signal.aborted) {
            abortController.abort();
        }
        await abortFuture?.promise;
    }

    async function doAbort() {
        logger.debug('[remote]: doAbort');
        session.onAbort();
        await abort();
    }

    async function doSwitch() {
        logger.debug('[remote]: doSwitch');
        if (!exitReason) {
            exitReason = 'switch';
        }
        await abort();
    }

    // When to abort
    session.client.rpcHandlerManager.registerHandler('abort', doAbort); // When abort clicked
    session.client.rpcHandlerManager.registerHandler('switch', doSwitch); // When switch clicked
    // Removed catch-all stdin handler - now handled by RemoteModeDisplay keyboard handlers

    // Create permission handler
    const permissionHandler = new PermissionHandler(session, { unattended: opts.unattended });

    // Drop any permission requests left over in agent state from a
    // previous CLI process that died while a tool prompt was open. The
    // in-memory pendingRequests map is fresh and empty, but the server
    // still has `requests: { [id]: {...} }` and the app shows a spinner
    // + "Permission required" banner that no click can clear — the
    // previous process is gone and the new one has no record of the id.
    // reset() moves any stale entries to completedRequests with status
    // 'canceled' so the UI reflects what actually happened.
    permissionHandler.reset('Previous CLI process exited before responding');

    // Create outgoing message queue
    const messageQueue = new OutgoingMessageQueue(
        (logMessage) => session.client.sendClaudeSessionMessageWithAgentImages(logMessage, { reportUsage: false })
    );

    // Set up callback to release delayed messages when permission is requested
    permissionHandler.setOnPermissionRequest((toolCallId: string) => {
        messageQueue.releaseToolCall(toolCallId);
    });

    // Create SDK to Log converter (pass responses from permissions)
    const sdkToLogConverter = new SDKToLogConverter({
        sessionId: session.sessionId || 'unknown',
        cwd: session.path,
        version: process.env.npm_package_version
    }, permissionHandler.getResponseLookup());


    // Handle messages
    let ongoingToolCalls = new Map<string, { parentToolCallId: string | null }>();
    let notifiedQuestionToolCalls = new Set<string>();
    let heartbeatProviderResult: { status: 'completed' | 'failed'; message: string | null } | null = null;
    const previousUsageBySessionModel = new Map<string, Map<string, ClaudeUsageCursor>>(
        Object.entries(session.client.getAgentState?.()?.usageCursors?.claudeTokens ?? {})
            .map(([providerSessionId, modelCursors]) => [providerSessionId, new Map(Object.entries(modelCursors))]),
    );
    const reportedUsageEventIds = new Set<string>();
    const resumedBaselineUnavailableSessions = new Set<string>();
    let usageReportChain: Promise<void> = Promise.resolve();

    const applyUsageBaseline = (baseline: {
        sessionId: string;
        available: boolean;
        modelUsage?: Record<string, ClaudeModelUsageLike>;
    }) => {
        if (!baseline.available) {
            resumedBaselineUnavailableSessions.add(baseline.sessionId);
            return;
        }

        const baselineCursors = new Map<string, ClaudeUsageCursor>();
        for (const [model, rawUsage] of Object.entries(baseline.modelUsage ?? {})) {
            const snapshot = claudeModelUsageSnapshot(rawUsage);
            baselineCursors.set(model, {
                tokens: snapshot.tokens,
                ...(snapshot.costUsd !== undefined ? { costUsd: snapshot.costUsd } : {}),
            });
        }

        // This provider snapshot is authoritative for a resumed session, even
        // when it is empty (which means the restored provider ledger reset).
        previousUsageBySessionModel.set(baseline.sessionId, baselineCursors);
        resumedBaselineUnavailableSessions.delete(baseline.sessionId);
    };

    const sendProviderUsageReportDurably = (
        report: Parameters<typeof session.client.sendProviderUsageReport>[0],
        options?: Parameters<typeof session.client.sendProviderUsageReport>[1],
    ) => new Promise<void>((resolve, reject) => {
        let durable = false;
        const onDurable = () => {
            durable = true;
            try {
                options?.onDurable?.();
            } finally {
                resolve();
            }
        };
        let delivery: Promise<void>;
        try {
            delivery = session.client.sendProviderUsageReport(report, {
                ...options,
                onDurable,
            });
        } catch (error) {
            reject(error);
            return;
        }
        void delivery.then(() => {
            if (!durable) reject(new Error('Provider usage report completed before its durable callback'));
        }, (error) => {
            if (!durable) reject(error);
        });
    });

    const reportResultUsage = async (
        message: Extract<SDKMessage, { type: 'result' }>,
        usageOccurredAt: number,
    ) => {
        const modelUsage = message.modelUsage ?? {};
        const entries = Object.entries(modelUsage);
        const usageEventId = typeof message.uuid === 'string' ? message.uuid : null;
        const providerSessionId = typeof message.session_id === 'string'
            ? message.session_id
            : session.sessionId;
        const succeeded = message.subtype === 'success' && message.is_error !== true;
        if (entries.length === 0 && usageEventId) {
            await sendProviderUsageReportDurably({
                key: usageReportKey(['claude', 'sdk-result', usageEventId, 'unavailable']),
                provider: 'claude',
                model: null,
                source: 'claude-sdk-result-model-usage',
                occurredAt: usageOccurredAt,
                tokens: emptyUsageTokens(),
                cost: { total: 0 },
                costBasis: 'unavailable',
                tokensAvailable: false,
                costAvailable: false,
                limitations: [
                    'tokens-not-reported-by-provider',
                    'cost-not-reported-by-provider',
                    ...(providerSessionId && resumedBaselineUnavailableSessions.has(providerSessionId)
                        ? ['resumed-session-baseline-unavailable']
                        : []),
                ],
            }, {
                onDurable: () => reportedUsageEventIds.add(usageReportKey(['claude', 'sdk-result', usageEventId, 'unavailable'])),
            });
        }
        if (!usageEventId || !providerSessionId) {
            if (entries.length > 0) {
                logger.debug('[remote]: Claude result usage lacked a stable event or provider session id; skipping report');
            }
            return;
        }

        let unknownBaselineSeeded = false;
        for (const [model, rawUsage] of entries) {
            const reportKey = usageReportKey(['claude', 'sdk-result', usageEventId, model]);
            if (reportedUsageEventIds.has(reportKey)) continue;

            const current = claudeModelUsageSnapshot(rawUsage);
            const sessionCursors = previousUsageBySessionModel.get(providerSessionId);
            const previous = sessionCursors?.get(model);
            const unknownResumedBaseline = resumedBaselineUnavailableSessions.has(providerSessionId) && !previous;
            // Claude documents zeroed modelUsage placeholders on startup and
            // crash failures. They are not measured usage or a new baseline.
            const zeroFailurePlaceholder = !succeeded
                && current.tokens.total === 0
                && (current.costUsd ?? 0) === 0;
            const tokenDelta = zeroFailurePlaceholder || unknownResumedBaseline
                ? emptyUsageTokens()
                : usageTokens(usageCounterDelta(current.tokens, previous?.tokens));
            const costAvailable = !zeroFailurePlaceholder && !unknownResumedBaseline && current.costUsd !== undefined;
            const costTotal = costAvailable
                ? cumulativeCostDelta(current.costUsd!, previous?.costUsd)
                : 0;
            const nextCursor: ClaudeUsageCursor = {
                tokens: current.tokens,
                ...(current.costUsd !== undefined
                    ? { costUsd: current.costUsd }
                    : previous?.costUsd !== undefined ? { costUsd: previous.costUsd } : {}),
            };

            // A replayed result can already be represented by its durable
            // cursor. Do not upsert a zero delta over its original event.
            if (!zeroFailurePlaceholder
                && tokenDelta.total === 0
                && costTotal === 0
                && previous
                && current.tokens.total === previous.tokens.total) {
                reportedUsageEventIds.add(reportKey);
                continue;
            }

            await sendProviderUsageReportDurably({
                key: reportKey,
                provider: 'claude',
                model,
                source: 'claude-sdk-result-model-usage',
                occurredAt: usageOccurredAt,
                tokens: tokenDelta,
                cost: { total: costTotal },
                costBasis: costAvailable ? 'provider-estimate' : 'unavailable',
                tokensAvailable: !zeroFailurePlaceholder && !unknownResumedBaseline,
                costAvailable,
                limitations: zeroFailurePlaceholder || unknownResumedBaseline
                    ? ['tokens-not-reported-by-provider', 'cost-not-reported-by-provider']
                        .concat(unknownResumedBaseline ? ['resumed-session-baseline-unavailable'] : [])
                    : (costAvailable ? [] : ['cost-not-reported-by-provider']),
            }, {
                ...(zeroFailurePlaceholder ? {} : {
                    mutateAgentState: (currentState) => ({
                        ...currentState,
                        usageCursors: {
                            ...currentState.usageCursors,
                            claudeTokens: {
                                ...currentState.usageCursors?.claudeTokens,
                                [providerSessionId]: Object.fromEntries(
                                    new Map(sessionCursors).set(model, nextCursor),
                                ),
                            },
                        },
                    }),
                }),
                onDurable: () => {
                    reportedUsageEventIds.add(reportKey);
                    if (!zeroFailurePlaceholder) {
                        const currentSessionCursors = previousUsageBySessionModel.get(providerSessionId)
                            ?? new Map<string, ClaudeUsageCursor>();
                        currentSessionCursors.set(model, nextCursor);
                        previousUsageBySessionModel.set(providerSessionId, currentSessionCursors);
                    }
                },
            });
            if (unknownResumedBaseline && !zeroFailurePlaceholder) {
                unknownBaselineSeeded = true;
            }
        }
        if (unknownBaselineSeeded) resumedBaselineUnavailableSessions.delete(providerSessionId);
    };

    function onMessage(message: SDKMessage) {

        if (message.type === 'result') {
            const usageOccurredAt = Date.now();
            const succeeded = message.subtype === 'success' && message.is_error !== true;
            usageReportChain = usageReportChain
                .then(() => reportResultUsage(message, usageOccurredAt))
                .catch((error) => {
                    logger.debug('[remote]: Claude usage report failed; cursor remains unchanged', error);
                });
            const detail = succeeded
                ? null
                : ('errors' in message && Array.isArray(message.errors) && message.errors.length > 0
                    ? message.errors.join('; ')
                    : `Claude automation ended with ${message.subtype}.`);
            heartbeatProviderResult = {
                status: succeeded ? 'completed' : 'failed',
                message: detail,
            };
            opts.onProviderResult?.({
                status: succeeded ? 'completed' : 'failed',
                message: detail,
            });
        }

        // Write to message log
        formatClaudeMessageForInk(message, messageBuffer);

        // Track active tool calls
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use') {
                        logger.debug('[remote]: detected tool use ' + c.id! + ' parent: ' + umessage.parent_tool_use_id);
                        ongoingToolCalls.set(c.id!, { parentToolCallId: umessage.parent_tool_use_id ?? null });
                    }
                }
            }
        }

        // Notify once when Claude asks the user a native clarifying question
        for (const toolCallId of getAskUserQuestionToolCallIds(message)) {
            if (notifiedQuestionToolCalls.has(toolCallId)) {
                continue;
            }
            notifiedQuestionToolCalls.add(toolCallId);
            session.api.push().sendSessionNotification({
                kind: 'question',
                metadata: session.client.getMetadata(),
                data: {
                    sessionId: session.client.sessionId,
                    tool: 'AskUserQuestion',
                    toolCallId,
                    type: 'question_request',
                    provider: 'claude',
                }
            });
        }

        if (message.type === 'user') {
            let umessage = message as SDKUserMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        ongoingToolCalls.delete(c.tool_use_id);

                        // When tool result received, release any delayed messages for this tool call
                        messageQueue.releaseToolCall(c.tool_use_id);
                    }
                }
            }
        }

        // Convert SDK message to log format and send to client
        const logMessage = sdkToLogConverter.convert(message);
        if (logMessage) {
            // Add permissions field to tool result content
            if (logMessage.type === 'user' && logMessage.message?.content) {
                const content = Array.isArray(logMessage.message.content)
                    ? logMessage.message.content
                    : [];

                // Modify the content array to add permissions to each tool_result
                for (let i = 0; i < content.length; i++) {
                    const c = content[i];
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        const response = permissionHandler.getResponseForToolUseId(c.tool_use_id);

                        if (response) {
                            const permissions: PermissionsField = {
                                date: response.receivedAt || Date.now(),
                                result: response.approved ? 'approved' : 'denied'
                            };

                            // Add optional fields if they exist
                            if (response.mode) {
                                permissions.mode = response.mode;
                            }

                            if (response.allowTools && response.allowTools.length > 0) {
                                permissions.allowedTools = response.allowTools;
                            }

                            // Add permissions directly to the tool_result content object
                            content[i] = {
                                ...c,
                                permissions
                            };
                        }
                    }
                }
            }

            // Queue message with optional delay for tool calls
            if (logMessage.type === 'assistant' && message.type === 'assistant') {
                const assistantMsg = message as SDKAssistantMessage;
                const toolCallIds: string[] = [];

                if (assistantMsg.message.content && Array.isArray(assistantMsg.message.content)) {
                    for (const block of assistantMsg.message.content) {
                        if (block.type === 'tool_use' && block.id) {
                            toolCallIds.push(block.id);
                        }
                    }
                }

                if (toolCallIds.length > 0) {
                    // Check if this is a sidechain tool call (has parent_tool_use_id)
                    const isSidechain = assistantMsg.parent_tool_use_id !== undefined;

                    if (!isSidechain) {
                        // Top-level tool call - queue with delay
                        messageQueue.enqueue(logMessage, {
                            delay: 250,
                            toolCallIds
                        });
                        return; // Don't queue again below
                    }
                }
            }

            // Queue all other messages immediately (no delay)
            messageQueue.enqueue(logMessage);
        }

        // Insert a fake message to start the sidechain
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use' && c.name === 'Task' && c.input && typeof (c.input as any).prompt === 'string') {
                        const logMessage2 = sdkToLogConverter.convertSidechainUserMessage(c.id!, (c.input as any).prompt);
                        if (logMessage2) {
                            messageQueue.enqueue(logMessage2);
                        }
                    }
                }
            }
        }
    }

    try {
        let pending: MessageQueueBatch<EnhancedMode> | null = null;
        let activeHeartbeat: HappyHerdHeartbeatMessageMarker | null = null;
        const finishHeartbeat = async (status: 'completed' | 'failed', message: string | null) => {
            if (!activeHeartbeat) return;
            const marker = activeHeartbeat;
            await persistHeartbeatDeliveryReceipt(session.client, marker, status, message);
            activeHeartbeat = null;
        };
        const finishQuotaFailure = async () => {
            await finishHeartbeat('failed', heartbeatProviderResult?.message ?? 'Claude quota exhausted.');
            session.client.closeClaudeSessionTurn('failed');
            session.queue.completeCurrentBatch();
        };

        // Track session ID to detect when it actually changes
        // This prevents context loss when mode changes (permission mode, model, etc.)
        // without starting a new session. Only reset parent chain when session ID
        // actually changes (e.g., new session started or /clear command used).
        // See: https://github.com/anthropics/happy-cli/issues/143
        let previousSessionId: string | null = null;
        while (!exitReason) {
            logger.debug('[remote]: launch');
            messageBuffer.addMessage('═'.repeat(40), 'status');

            // Only reset parent chain and show "new session" message when session ID actually changes
            const isNewSession = session.sessionId !== previousSessionId;
            if (isNewSession) {
                messageBuffer.addMessage('Starting new Claude session...', 'status');
                permissionHandler.reset(); // Reset permissions before starting new session
                sdkToLogConverter.resetParentChain(); // Reset parent chain for new conversation
                logger.debug(`[remote]: New session detected (previous: ${previousSessionId}, current: ${session.sessionId})`);
            } else {
                messageBuffer.addMessage('Continuing Claude session...', 'status');
                logger.debug(`[remote]: Continuing existing session: ${session.sessionId}`);
            }

            previousSessionId = session.sessionId;
            const controller = new AbortController();
            abortController = controller;
            abortFuture = new Future<void>();
            const nativeResume = session.nativeResume;
            // Only the first query owns the daemon's retained-session receipt.
            session.nativeResume = undefined;
            let modeHash: string | null = nativeResume ? session.queue.modeHasher(nativeResume.mode) : null;
            let mode: EnhancedMode | null = null;
            let refreshedAccount: Extract<CredentialAccount, { provider: 'claude' }> | undefined;
            try {
                session.recoveryQueryActive = Boolean(session.requiredSessionId);
                // A previous query has ended. Its setter must never receive an
                // initial mode for the next resumptive query.
                permissionHandler.clearPermissionModeUpdater();
                const remoteResult = await claudeRemote({
                    sessionId: session.sessionId,
                    requiredSessionId: session.requiredSessionId,
                    nativeResume: nativeResume ? {
                        ...nativeResume,
                        onRestored: async () => {
                            await nativeResume.onRestored();
                            session.recoveryConfirmed = true;
                        },
                    } : undefined,
                    path: session.path,
                    allowedTools: session.allowedTools ?? [],
                    mcpServers: session.mcpServers,
                    hookSettingsPath: session.hookSettingsPath,
                    hookSettingsPort: session.hookSettingsPort,
                    jsRuntime: session.jsRuntime,
                    canCallTool: permissionHandler.handleToolCall,
                    isAborted: (toolCallId: string) => {
                        return permissionHandler.isAborted(toolCallId);
                    },
                    nextMessage: async () => {
                        // Deferred batches use the same attachment conversion as
                        // a newly acquired batch. Only a newly acquired batch is
                        // compared against the query's current mode.
                        const fromPending = pending !== null;
                        const msg = pending ?? await session.queue.waitForMessagesAndGetAsString(controller.signal);
                        pending = null;
                        if (msg) {
                            if (nativeResume && controller.signal.aborted) {
                                pending = msg;
                                return null;
                            }
                            const accountId = process.env.HAPPYHERD_PROVIDER_ACCOUNT_TYPE === 'claude'
                                ? process.env.HAPPYHERD_PROVIDER_ACCOUNT_ID : undefined;
                            const version = Number(process.env.HAPPYHERD_PROVIDER_ACCOUNT_CREDENTIAL_VERSION);
                            if (accountId && Number.isInteger(version) && version > 0) {
                                try {
                                    const state = await readCredentialPoolState(undefined, { tryOnce: true });
                                    const account = state.accounts.find((candidate) => candidate.provider === 'claude' && candidate.id === accountId);
                                    if (account && account.provider === 'claude' && account.credentialVersion > version
                                        && (account.limitedUntil === null || account.limitedUntil <= Date.now())) {
                                        pending = msg;
                                        refreshedAccount = account;
                                        return null;
                                    }
                                } catch (error) {
                                    logger.debug('[remote]: could not read account for credential refresh', error);
                                }
                            }
                            if (!fromPending && ((modeHash && msg.hash !== modeHash) || msg.isolate)) {
                                logger.debug('[remote]: mode has changed, pending message');
                                pending = msg;
                                return null;
                            }
                            modeHash = msg.hash;
                            mode = msg.mode;
                            try {
                                await permissionHandler.handleModeChange(mode.permissionMode);
                            } catch (error) {
                                if (nativeResume && controller.signal.aborted) {
                                    pending = msg;
                                    return null;
                                }
                                throw error;
                            }
                            if (nativeResume && controller.signal.aborted) {
                                pending = msg;
                                return null;
                            }
                            // If cancellation lands as nextMessage resolves, the
                            // restored query can return this unclaimed batch.
                            const defer = nativeResume ? () => { pending = msg; } : undefined;

                            // Per-message attachments are already claimed by the message
                            // when it was pushed onto the queue, so there is no race window
                            // to wait out here — just consume what travelled with the batch.
                            const attachments = msg.attachments ?? [];
                            if (attachments.length > 0) {
                                const contentBlocks: ContentBlockParam[] = [];
                                for (const att of attachments) {
                                    // Detect media type from the decrypted bytes' magic header
                                    // rather than trusting the wire-supplied mimeType. iOS image
                                    // pickers happily report things like "image/heic" or no
                                    // mimeType at all, which the Anthropic API rejects with a
                                    // strict enum validation error. If the bytes look like one
                                    // of the four formats Claude accepts, send that label —
                                    // otherwise skip the attachment with a debug log.
                                    const detected = detectClaudeImageMime(att.data);
                                    if (!detected) {
                                        logger.debug(`[remote] Skipping unsupported attachment (no magic-byte match): ${att.name}, claimed mimeType=${att.mimeType}`);
                                        continue;
                                    }
                                    contentBlocks.push({
                                        type: 'image' as const,
                                        source: {
                                            type: 'base64' as const,
                                            media_type: detected,
                                            data: Buffer.from(att.data).toString('base64'),
                                        },
                                    });
                                }
                                contentBlocks.push({ type: 'text' as const, text: msg.message });
                                logger.debug(`[remote] Combined ${contentBlocks.length - 1} image(s) with text message`);
                                return {
                                    message: contentBlocks,
                                    mode: msg.mode,
                                    queueMessageIds: msg.queueMessageIds,
                                    ...(defer ? { defer } : {}),
                                };
                            }

                            return {
                                message: msg.message,
                                mode: msg.mode,
                                queueMessageIds: msg.queueMessageIds,
                                ...(defer ? { defer } : {}),
                            }
                        }

                        // Exit
                        return null;
                    },
                    onMessageHandoff: async ({ mode, queueMessageIds }) => {
                        await session.queue.markBatchStarted(queueMessageIds);
                        activeHeartbeat = mode.heartbeat ?? null;
                        heartbeatProviderResult = null;
                        if (activeHeartbeat) {
                            await persistHeartbeatDeliveryReceipt(session.client, activeHeartbeat, 'started');
                        }
                    },
                    onSessionFound: (sessionId) => {
                        // Update converter's session ID when new session is found
                        sdkToLogConverter.updateSessionId(sessionId);
                        session.onSessionFound(sessionId);
                    },
                    onSDKMetadata: (metadata) => {
                        logger.debug('[remote] SDK metadata received, updating session:', metadata);
                        session.client.updateMetadata((currentMetadata) => ({
                            ...currentMetadata,
                            tools: metadata.tools,
                            slashCommands: metadata.slashCommands,
                            mcpServers: metadata.mcpServers,
                            skills: metadata.skills,
                            // The model this turn runs: what the app's model chip shows while it has no pick.
                            ...(metadata.model ? { currentModelCode: metadata.model } : {}),
                        }));
                    },
                    onUsageLimits: (patch) => {
                        // Merging against currentAgentState re-hydrates window
                        // state across claudeRemote re-entries (mode switches).
                        session.client.updateAgentState((currentAgentState) => ({
                            ...currentAgentState,
                            usageLimits: mergeUsageLimits(currentAgentState.usageLimits, patch),
                        }));
                    },
                    onUsageBaseline: (baseline) => {
                        usageReportChain = usageReportChain
                            .then(() => applyUsageBaseline(baseline))
                            .catch((error) => {
                                logger.debug('[remote]: Claude resumed usage baseline could not be persisted', error);
                            });
                        return usageReportChain;
                    },
                    onProviderHardLimit: (hardLimit) => {
                        return reportProviderHardLimitOnce({
                            sessionId: session.client.sessionId,
                            ...hardLimit,
                        });
                    },
                    onQueryReady: (q) => {
                        permissionHandler.setPermissionModeUpdater(async (mode) => {
                            await q.setPermissionMode(mode);
                        });
                    },
                    onThinkingChange: session.onThinkingChange,
                    claudeEnvVars: session.claudeEnvVars,
                    claudeArgs: session.claudeArgs,
                    onMessage,
                    onCompletionEvent: (message: string) => {
                        logger.debug(`[remote]: Completion event: ${message}`);
                        session.client.sendSessionEvent({ type: 'message', message });
                    },
                    onSessionReset: () => {
                        logger.debug('[remote]: Session reset');
                        session.clearSessionId();
                    },
                    onReady: async (status) => {
                        if (status !== 'failed' && session.requiredSessionId) {
                            if (session.recoveryUnexpectedSessionId || session.sessionId !== session.requiredSessionId) {
                                throw new ClaudeRequiredResumeError('session ID changed during recovery');
                            }
                            // A successful turn ends the recovery boundary; later
                            // provider-native session changes retain normal behavior.
                            session.requiredSessionId = undefined;
                        }
                        const result = heartbeatProviderResult ?? {
                            status: 'failed' as const,
                            message: 'Claude heartbeat turn ended without a classified result.',
                        };
                        await finishHeartbeat(status ?? result.status, result.message);
                        if (status === 'failed') await messageQueue.flush();
                        session.client.closeClaudeSessionTurn(status ?? 'completed');
                        session.queue.completeCurrentBatch();
                        if (status !== 'failed' && !pending && session.queue.size() === 0) {
                            session.api.push().sendSessionNotification({
                                kind: 'done',
                                metadata: session.client.getMetadata(),
                                data: {
                                    sessionId: session.client.sessionId,
                                    type: 'ready',
                                    provider: 'claude',
                                }
                            });
                        }
                    },
                    signal: abortController.signal,
                });
                await usageReportChain;

                if (refreshedAccount) {
                    const account = refreshedAccount;
                    await session.client.updateMetadata((metadata) => ({
                        ...metadata,
                        providerAccount: account.name,
                        providerAccountId: account.id,
                        providerAccountCredentialVersion: account.credentialVersion,
                    }), undefined, true);
                    Object.assign(process.env, credentialAccountEnvironment(account));
                    if (session.claudeEnvVars && 'CLAUDE_CODE_OAUTH_TOKEN' in session.claudeEnvVars) {
                        session.claudeEnvVars.CLAUDE_CODE_OAUTH_TOKEN = account.credential.token;
                    }
                }

                if (remoteResult === 'quota-exhausted') {
                    await finishQuotaFailure();
                }

                // Closing one-shot input stops admission, not work already
                // deferred to the next query (for example a mode change).
                if (session.queue.isClosed() && !pending && session.queue.size() === 0) {
                    exitReason = 'exit';
                }
                
                // Consume one-time Claude flags after spawn
                session.consumeOneTimeFlags();
                
                if (!exitReason && abortController.signal.aborted) {
                    await finishHeartbeat('failed', 'Claude heartbeat turn was aborted.');
                    session.client.closeClaudeSessionTurn('cancelled');
                    session.queue.completeCurrentBatch();
                    session.client.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
                }
            } catch (e) {
                logger.debug('[remote]: launch error', e);
                // A failed required native restore must terminate the process so
                // the daemon observes failure; never loop into a fresh query.
                if (e instanceof ClaudeRequiredResumeError) throw e;
                if (!exitReason) {
                    const authMessage = claudeProviderAuthErrorMessage(e, process.env.HAPPYHERD_PROVIDER_ACCOUNT_ID || process.env.HAPPYHERD_PROVIDER_ACCOUNT);
                    if (authMessage) await messageQueue.flush();
                    await finishHeartbeat('failed', e instanceof Error ? e.message : String(e));
                    session.client.closeClaudeSessionTurn('failed');
                    session.queue.completeCurrentBatch();
                    session.client.sendSessionEvent({ type: 'message', message: authMessage ?? launchFailureMessage(e) });
                    if (session.queue.isClosed()) {
                        opts.onProviderResult?.({
                            status: 'failed',
                            message: e instanceof Error ? e.message : String(e),
                        });
                        exitReason = 'exit';
                    }
                    continue;
                }
            } finally {
                session.recoveryQueryActive = false;
                logger.debug('[remote]: launch finally');
                // onReady owns the normal transition; this is the terminal
                // safety net for launcher exits that never emitted ready.
                await finishHeartbeat('failed', 'Claude heartbeat turn ended without a terminal result.');
                session.queue.completeCurrentBatch();

                // Terminate all ongoing tool calls
                for (let [toolCallId, { parentToolCallId }] of ongoingToolCalls) {
                    const converted = sdkToLogConverter.generateInterruptedToolResult(toolCallId, parentToolCallId);
                    if (converted) {
                        logger.debug('[remote]: terminating tool call ' + toolCallId + ' parent: ' + parentToolCallId);
                        session.client.sendClaudeSessionMessage(converted);
                    }
                }
                ongoingToolCalls.clear();

                // Flush any remaining messages in the queue
                logger.debug('[remote]: flushing message queue');
                await messageQueue.flush();
                messageQueue.destroy();
                logger.debug('[remote]: message queue flushed');

                // Reset abort controller and future
                abortController = null;
                abortFuture?.resolve(undefined);
                abortFuture = null;
                logger.debug('[remote]: launch done');
                permissionHandler.reset();
                modeHash = null;
                mode = null;
            }
        }
    } finally {

        // Clean up permission handler
        permissionHandler.reset();

        // Reset Terminal
        const t0 = Date.now();
        logger.debug(`[remote]: cleanup begin exitReason=${exitReason} hasInk=${!!inkInstance} rawMode=${(process.stdin as any).isRaw}`);
        if (inkInstance) {
            inkInstance.unmount();
        }
        logger.debug(`[remote]: ink.unmount() done +${Date.now() - t0}ms rawMode=${(process.stdin as any).isRaw}`);

        // Drain any keystrokes that landed in stdin while Ink owned it (e.g.
        // extra spaces from the double-space switch confirmation, or anything
        // typed before the user perceives that the switch has completed) so
        // they don't leak into the next interactive child process when local
        // mode takes stdin back via stdio: 'inherit'. Raw mode stays on for
        // the whole window so the kernel does not echo any in-flight bytes
        // at whatever screen position Ink last left the cursor.
        await cleanupStdinAfterInk({
            stdin: process.stdin,
            drainMs: 150,
            onDebug: (event) => {
                logger.debug(`[remote]: stdin drain ${event.bytes}B / ${event.chunks} chunk(s) +${Date.now() - t0}ms`);
            },
        });
        logger.debug(`[remote]: cleanup done +${Date.now() - t0}ms rawMode=${(process.stdin as any).isRaw}`);
        messageBuffer.clear();

        // Resolve abort future
        if (abortFuture) { // Just in case of error
            abortFuture.resolve(undefined);
        }
    }

    return exitReason || 'exit';
}

/**
 * Detect the image media type Claude accepts from the decrypted blob's
 * magic-byte header. The wire-supplied mimeType is unreliable (iOS picker
 * reports things like "image/heic" or no value at all), and the Anthropic
 * API enforces a strict enum on `image.source.base64.media_type`. Returning
 * null when the bytes don't match a supported format causes the caller to
 * drop the attachment instead of shipping an invalid request that the API
 * rejects with HTTP 400.
 */
function detectClaudeImageMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | null {
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
        return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
        return 'image/jpeg';
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
        return 'image/gif';
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'image/webp';
    }
    return null;
}
