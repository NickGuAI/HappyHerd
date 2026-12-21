import { ensureHookSettingsFile } from './utils/generateHookSettings';
import { EnhancedMode } from "./loop";
import { query, type CanCallToolOptions, type QueryOptions, type SDKMessage, type SDKSystemMessage, AbortError, SDKUserMessage } from '@/claude/sdk'
import type { MessageParam } from '@anthropic-ai/sdk/resources'
import { mapToClaudeMode } from "./utils/permissionMode";
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { join } from 'node:path';
import { parseSpecialCommand } from "@/parsers/specialCommands";
import { logger } from "@/lib";
import { PushableAsyncIterable } from "@/utils/PushableAsyncIterable";
import { getProjectPath } from "./utils/path";
import { awaitFileExist } from "@/modules/watcher/awaitFileExist";
import { systemPrompt } from "./utils/systemPrompt";
import { PermissionResult } from "./sdk/types";
import type { JsRuntime } from "./runClaude";
import { fromRateLimitEvent, windowsFromGetUsage, type UnboundRateLimit, type UsageLimitsPatch, type RateLimitEventInfo } from "./utils/usageLimits";
import type { UsageLimitWindow } from "@/api/types";
import {
    classifyClaudeApiHardLimit,
    classifyClaudeHardLimit,
    type ProviderHardLimit,
} from '@/credentialPool/providerLimits';
import { pluginsFromArgs } from './utils/pluginsFromArgs';
import { claudeProviderAuthMessage } from './utils/providerAuth';
import type { ClaudeModelUsageLike } from '@/usage/providerUsage';

export class ClaudeRequiredResumeError extends Error {
    constructor(cause: unknown) {
        super(`Claude retained-session restoration failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
}

export async function claudeRemote(opts: {

    // Fixed parameters
    sessionId: string | null,
    requiredSessionId?: string,
    path: string,
    mcpServers?: Record<string, any>,
    claudeEnvVars?: Record<string, string>,
    claudeArgs?: string[],
    allowedTools: string[],
    signal?: AbortSignal,
    canCallTool: (toolName: string, input: unknown, mode: EnhancedMode, options: CanCallToolOptions) => Promise<PermissionResult>,
    /** Called when the Query object is ready — allows permission handler to call setPermissionMode */
    onQueryReady?: (query: { setPermissionMode: (mode: string) => Promise<void> }) => void,
    /** Session-owned temporary settings and the current SessionStart hook server port. */
    hookSettingsPort: number,
    hookSettingsPath: string,
    /** JavaScript runtime to use for spawning Claude Code (default: 'node') */
    jsRuntime?: JsRuntime,

    /** Exact retained native session; the hook subscription is active only for this query. */
    nativeResume?: {
        sessionId: string;
        mode: EnhancedMode;
        subscribe: (callback: (sessionId: string, source?: string) => void) => () => void;
        onRestored: () => Promise<void>;
        onAborted: () => Promise<void>;
    },

    // Dynamic parameters
    nextMessage: () => Promise<{ message: MessageParam['content'], mode: EnhancedMode; queueMessageIds?: string[]; defer?: () => void } | null>,
    /** Persist queue ownership before a user prompt is submitted to the SDK. */
    onMessageHandoff?: (message: {
        mode: EnhancedMode;
        queueMessageIds: readonly string[];
    }) => Promise<void>,
    onReady: (status?: 'failed') => void | Promise<void>,
    isAborted: (toolCallId: string) => boolean,

    // Callbacks
    onSessionFound: (id: string) => void,
    onThinkingChange?: (thinking: boolean) => void,
    onMessage: (message: SDKMessage) => void,
    onCompletionEvent?: (message: string) => void,
    onSessionReset?: () => void,
    onSDKMetadata?: (metadata: { tools?: string[]; slashCommands?: string[]; mcpServers?: { name: string; status: string }[]; skills?: string[]; model?: string }) => void,
    /** Per-turn plan rate-limit delta; the launcher merges it into agent state. */
    onUsageLimits?: (patch: UsageLimitsPatch) => void,
    /** Cumulative model usage restored by the provider when resuming a session. */
    onUsageBaseline?: (baseline: {
        sessionId: string;
        available: boolean;
        modelUsage?: Record<string, ClaudeModelUsageLike>;
    }) => void | Promise<void>,
    /** One coalesced hard-limit signal for credential-pool rotation. Return false when delivery failed and may be retried. */
    onProviderHardLimit?: (limit: ProviderHardLimit) => boolean | void | Promise<boolean | void>,
}): Promise<'quota-exhausted' | void> {

    // A daemon resume must never silently fall back to a fresh conversation.
    const requiredSessionId = opts.nativeResume?.sessionId ?? opts.requiredSessionId;
    if (requiredSessionId && opts.sessionId && opts.sessionId !== requiredSessionId) {
        throw new ClaudeRequiredResumeError('session ID mismatch');
    }
    let startFrom = requiredSessionId ?? opts.sessionId;
    if (!requiredSessionId && opts.sessionId && !claudeCheckSession(opts.sessionId, opts.path)) {
        startFrom = null;
    }

    // Extract --resume from claudeArgs if present (for first spawn)
    if (!startFrom && opts.claudeArgs) {
        for (let i = 0; i < opts.claudeArgs.length; i++) {
            if (opts.claudeArgs[i] === '--resume') {
                // Check if next arg exists and looks like a session ID
                if (i + 1 < opts.claudeArgs.length) {
                    const nextArg = opts.claudeArgs[i + 1];
                    // If next arg doesn't start with dash and contains dashes, it's likely a UUID
                    if (!nextArg.startsWith('-') && nextArg.includes('-')) {
                        startFrom = nextArg;
                        logger.debug(`[claudeRemote] Found --resume with session ID: ${startFrom}`);
                        break;
                    } else {
                        // Just --resume without UUID - SDK doesn't support this
                        logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                        break;
                    }
                } else {
                    // --resume at end of args - SDK doesn't support this
                    logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                    break;
                }
            }
        }
    }

    // Set environment variables for Claude Code SDK
    if (opts.claudeEnvVars) {
        Object.entries(opts.claudeEnvVars).forEach(([key, value]) => {
            process.env[key] = value;
        });
    }
    const providerAccount = process.env.HAPPYHERD_PROVIDER_ACCOUNT?.trim() || undefined;

    // Normal launches use the first message's mode. Native restoration must
    // initialize the resumptive query first, with the saved mode and no input.
    let initial = opts.nativeResume ? null : await opts.nextMessage();
    if (!opts.nativeResume && !initial) return;
    const initialMode = opts.nativeResume?.mode ?? initial!.mode;
    // Preserve the ordinary launcher's special-command and handoff ordering.
    if (initial) {
        const text = typeof initial.message === 'string' ? initial.message
            : (initial.message.find((b) => b.type === 'text') as { type: 'text'; text: string } | undefined)?.text ?? '';
        const isClear = parseSpecialCommand(text).type === 'clear';
        if (!requiredSessionId || isClear) {
            await opts.onMessageHandoff?.({ mode: initial.mode, queueMessageIds: initial.queueMessageIds ?? [] });
        }
        if (isClear) {
            opts.onCompletionEvent?.('Context was reset');
            opts.onSessionReset?.();
            await opts.onReady();
            return;
        }
    }

    // Prepare SDK options
    let mode = initialMode;
    const appendedInstructions = [initialMode.appendSystemPrompt, systemPrompt]
        .filter((part): part is string => Boolean(part))
        .join('\n\n');
    const customInstructions = initialMode.customSystemPrompt
        ? [initialMode.customSystemPrompt, appendedInstructions].filter(Boolean).join('\n\n')
        : undefined;
    const sdkOptions: QueryOptions = {
        cwd: opts.path,
        resume: startFrom ?? undefined,
        mcpServers: opts.mcpServers,
        plugins: pluginsFromArgs(opts.claudeArgs, opts.path),
        permissionMode: mapToClaudeMode(initialMode.permissionMode),
        // The same SDK query serves later messages and can change mode through
        // Query.setPermissionMode(). Opt in at spawn so a later switch into
        // bypassPermissions is effective as well as an initial bypass turn.
        // This flag enables the mode; it does not select it.
        allowDangerouslySkipPermissions: true,
        model: initialMode.model,
        fallbackModel: initialMode.fallbackModel,
        customSystemPrompt: customInstructions,
        appendSystemPrompt: customInstructions ? undefined : appendedInstructions,
        allowedTools: initialMode.allowedTools ? initialMode.allowedTools.concat(opts.allowedTools) : opts.allowedTools,
        disallowedTools: initialMode.disallowedTools,
        effort: initialMode.effort,
        canCallTool: (toolName: string, input: unknown, options: CanCallToolOptions) => opts.canCallTool(toolName, input, mode, options),
        abort: opts.signal,
        settingsPath: opts.hookSettingsPath,
        settingSources: ['user', 'local'],
    }

    // Per-turn only: do not retain stale auth state after a user retries.
    let providerAuthFailed = false;

    // Track thinking state
    let thinking = false;
    const updateThinking = (newThinking: boolean) => {
        if (thinking !== newThinking) {
            thinking = newThinking;
            logger.debug(`[claudeRemote] Thinking state changed to: ${thinking}`);
            if (opts.onThinkingChange) {
                opts.onThinkingChange(thinking);
            }
        }
    };

    // Create the input stream empty. A resumed Claude process restores its
    // session ledger during initialization, before it accepts the first user
    // message, so read that baseline before pushing the prompt.
    let messages = new PushableAsyncIterable<SDKUserMessage>();
    let nextMessageFailed = false;
    let nextMessageFailure: unknown;
    // Subscribe before query construction: SessionStart can precede SDK init.
    let unsubscribe = () => {};
    let rejectHook: ((error: Error) => void) | undefined;
    const hook = opts.nativeResume ? new Promise<void>((resolve, reject) => {
        rejectHook = reject;
        unsubscribe = opts.nativeResume!.subscribe((id, source) => {
            if (id === opts.nativeResume!.sessionId && source === 'resume') resolve();
        });
    }) : null;
    const abortHook = () => rejectHook?.(new Error('Claude native resume aborted'));
    if (opts.nativeResume) opts.signal?.addEventListener('abort', abortHook, { once: true });
    // Start the loop
    let response: ReturnType<typeof query>;
    try {
        ensureHookSettingsFile(opts.hookSettingsPath, opts.hookSettingsPort);
        response = query({ prompt: messages, options: sdkOptions });
    } catch (error) {
        unsubscribe();
        opts.signal?.removeEventListener('abort', abortHook);
        messages.end();
        if (requiredSessionId) throw new ClaudeRequiredResumeError(error);
        throw error;
    }

    // Expose query control methods to permission handler
    try {
        opts.onQueryReady?.({
            setPermissionMode: async (mode: string) => { await response.setPermissionMode(mode as any); },
        });
    } catch (error) {
        unsubscribe();
        opts.signal?.removeEventListener('abort', abortHook);
        messages.end();
        response.close();
        if (opts.nativeResume) throw new ClaudeRequiredResumeError(error);
        throw error;
    }

    if (opts.nativeResume) {
        let aborted = false;
        let receiptAcknowledged = false;
        try {
            if (opts.signal?.aborted) throw new Error('Claude native resume aborted');
            await Promise.all([response.initializationResult(), hook]);
            if (opts.signal?.aborted) throw new Error('Claude native resume aborted');
            await opts.nativeResume.onRestored();
            receiptAcknowledged = true;
            if (opts.signal?.aborted) {
                messages.end();
                response.close();
                aborted = true;
            }
        } catch (error) {
            messages.end();
            response.close();
            if (opts.signal?.aborted) aborted = true;
            else throw new ClaudeRequiredResumeError(error);
        } finally {
            unsubscribe();
            opts.signal?.removeEventListener('abort', abortHook);
        }
        if (aborted) {
            // The query is gone and can no longer produce a receipt. Tell the
            // daemon to settle its waiter, then preserve normal user-abort
            // behavior: the launcher remains idle until another queued prompt.
            if (!receiptAcknowledged) {
                try {
                    await opts.nativeResume.onAborted();
                } catch (error) {
                    logger.debug('[claudeRemote] could not report cancelled native resume', error);
                }
            }
            return;
        }
    }

    // Re-entry must also fail rather than silently accepting an unsuccessful
    // restore and sending a pending batch to a fresh conversation.
    if (requiredSessionId && !opts.nativeResume) {
        try {
            await response.initializationResult();
        } catch (error) {
            messages.end();
            response.close();
            if (opts.signal?.aborted) return;
            throw new ClaudeRequiredResumeError(error);
        }
    }

    if (startFrom) {
        let resumedSessionId = startFrom;
        let baselineAvailable = false;
        let modelUsage: Record<string, ClaudeModelUsageLike> | undefined;
        try {
            if (!requiredSessionId) await response.initializationResult();
            const usageFn = (response as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
            if (typeof usageFn !== 'function') {
                throw new Error('Claude SDK does not expose get_usage for resumed usage baseline');
            }
            const usage = await usageFn.call(response, { skipBehaviors: true });
            const restoredModelUsage = usage?.session?.model_usage;
            if (restoredModelUsage && typeof restoredModelUsage === 'object' && !Array.isArray(restoredModelUsage)) {
                modelUsage = restoredModelUsage as Record<string, ClaudeModelUsageLike>;
                baselineAvailable = true;
            } else {
                throw new Error('Claude SDK get_usage did not return session.model_usage');
            }
        } catch (error) {
            logger.debug('[claudeRemote] resumed usage baseline lookup failed (ignored)', error);
        }
        try {
            await opts.onUsageBaseline?.({
                sessionId: resumedSessionId,
                available: baselineAvailable,
                ...(modelUsage ? { modelUsage } : {}),
            });
        } catch (error) {
            logger.debug('[claudeRemote] resumed usage baseline callback failed (ignored)', error);
        }
    }

    if (opts.nativeResume) {
        // An abort may arrive while optional usage/baseline work is pending.
        // Do not consume a queued batch once the restored query is cancelled.
        if (opts.signal?.aborted) {
            messages.end();
            response.close();
            return;
        }
        try {
            initial = await opts.nextMessage();
        } catch (error) {
            messages.end();
            response.close();
            throw error;
        }
        if (opts.signal?.aborted) {
            initial?.defer?.();
            messages.end();
            response.close();
            return;
        }
        if (!initial) {
            messages.end();
            response.close();
            return;
        }
    }
    if (requiredSessionId) {
        try {
            await opts.onMessageHandoff?.({ mode: initial!.mode, queueMessageIds: initial!.queueMessageIds ?? [] });
        } catch (error) {
            messages.end();
            response.close();
            throw error;
        }
    }
    const initialText = typeof initial!.message === 'string'
        ? initial!.message
        : (initial!.message.find((b) => b.type === 'text') as { type: 'text'; text: string } | undefined)?.text ?? '';
    const specialCommand = parseSpecialCommand(initialText);
    if (specialCommand.type === 'clear') {
        messages.end();
        response.close();
        opts.onCompletionEvent?.('Context was reset');
        opts.onSessionReset?.();
        await opts.onReady();
        return;
    }
    let isCompactCommand = false;
    if (specialCommand.type === 'compact') {
        isCompactCommand = true;
        opts.onCompletionEvent?.('Compaction started');
    }

    messages.push({
        type: 'user',
        parent_tool_use_id: null,
        message: {
            role: 'user',
            content: initial!.message,
        },
    });

    // Plan rate-limit accumulation: events are buffered and flushed once per
    // result (coalescing agent-state writes to at most one per turn). The seed
    // runs on the first result of this invocation — the Query object does not
    // exist before the first user message, so there is no session-start hook.
    const pendingUsageWindows = new Map<string, UsageLimitWindow>();
    let pendingUnbound: UnboundRateLimit | null = null;
    let usageSeeded = false;
    let lastUsageSignature: string | null = null;
    let lastUsageEmittedAt = 0;
    let pendingApiHardLimit: ProviderHardLimit | null = null;
    // A failed daemon delivery does not make the interrupted turn complete.
    // Keep this separate from acknowledgement and from the coalescing buffer.
    let providerHardLimitObserved = false;
    let providerHardLimitDelivered = false;
    let providerHardLimitFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let providerHardLimitRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let providerHardLimitDelivery: Promise<void> = Promise.resolve();
    const deliverProviderHardLimit = (limit: ProviderHardLimit): Promise<void> => {
        providerHardLimitObserved = true;
        if (providerHardLimitDelivered || opts.signal?.aborted) return providerHardLimitDelivery;
        if (providerHardLimitFallbackTimer) {
            clearTimeout(providerHardLimitFallbackTimer);
            providerHardLimitFallbackTimer = null;
        }
        pendingApiHardLimit = null;
        providerHardLimitDelivery = providerHardLimitDelivery.then(async () => {
            if (providerHardLimitDelivered || opts.signal?.aborted) return;
            if (providerHardLimitRetryTimer) {
                clearTimeout(providerHardLimitRetryTimer);
                providerHardLimitRetryTimer = null;
            }
            try {
                const accepted = await opts.onProviderHardLimit?.(limit);
                providerHardLimitDelivered = accepted !== false;
            } catch (error) {
                logger.debug('[claudeRemote] provider hard-limit delivery failed (retry remains available)', error);
            }
            // The SDK may close after rejection. Keep delivering this same
            // notice while the launcher waits for daemon-owned rotation.
            // This retries notification only; it never resubmits user work.
            if (!providerHardLimitDelivered && opts.signal && !opts.signal.aborted) {
                providerHardLimitRetryTimer = setTimeout(() => {
                    providerHardLimitRetryTimer = null;
                    void deliverProviderHardLimit(limit);
                }, 1_000);
            }
        });
        return providerHardLimitDelivery;
    };
    const scheduleProviderHardLimitFallback = () => {
        if (providerHardLimitDelivered || !pendingApiHardLimit || providerHardLimitFallbackTimer) return;
        // A typed rate_limit_event can trail the synthetic assistant/result
        // frames. Give that authoritative signal a brief event-loop grace
        // period before committing the compatibility fallback.
        providerHardLimitFallbackTimer = setTimeout(() => {
            providerHardLimitFallbackTimer = null;
            if (pendingApiHardLimit) void deliverProviderHardLimit(pendingApiHardLimit);
        }, 25);
    };
    const flushProviderHardLimitFallback = async () => {
        if (providerHardLimitFallbackTimer) {
            clearTimeout(providerHardLimitFallbackTimer);
            providerHardLimitFallbackTimer = null;
        }
        if (!providerHardLimitDelivered && pendingApiHardLimit) {
            await deliverProviderHardLimit(pendingApiHardLimit);
        }
        await providerHardLimitDelivery;
    };
    // Identical data still gets re-written occasionally so the snapshot's
    // capturedAt (the app's "as of" footer) doesn't misreport freshness.
    const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
    const flushUsageLimits = async () => {
        if (!opts.onUsageLimits) return;
        let seededThisFlush = false;
        if (!usageSeeded) {
            usageSeeded = true;
            // typeof-gated: the method is experimental and absent in older SDKs.
            const usageFn = (response as any).usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
            if (typeof usageFn === 'function') {
                try {
                    const usage = await usageFn.call(response);
                    if (usage?.rate_limits_available && usage.rate_limits) {
                        for (const w of windowsFromGetUsage(usage.rate_limits)) {
                            // Events are fresher than the seed for the same
                            // window, but allowed events carry no utilization —
                            // backfill the snapshot's percentage so it isn't
                            // dropped on the floor.
                            const pending = pendingUsageWindows.get(w.id);
                            if (!pending) {
                                pendingUsageWindows.set(w.id, w);
                            } else if (pending.utilization === null || pending.utilization === undefined) {
                                pendingUsageWindows.set(w.id, {
                                    ...pending,
                                    utilization: w.utilization,
                                    resetsAt: pending.resetsAt ?? w.resetsAt,
                                });
                            }
                        }
                        seededThisFlush = true;
                    }
                } catch (e) {
                    logger.debug('[claudeRemote] usage seed failed (ignored)', e);
                }
            }
        }
        if (pendingUsageWindows.size === 0 && !pendingUnbound) return;
        const patch: UsageLimitsPatch = {
            ...(providerAccount ? { providerAccount } : {}),
            capturedAt: Date.now(),
            windows: [...pendingUsageWindows.values()],
            unbound: pendingUnbound ?? undefined,
            // A full snapshot replaces persisted windows so ones the backend
            // stopped reporting don't linger with a stale status.
            replace: seededThisFlush || undefined,
        };
        pendingUsageWindows.clear();
        pendingUnbound = null;
        const signature = JSON.stringify([patch.windows, patch.unbound ?? null]);
        if (signature === lastUsageSignature && Date.now() - lastUsageEmittedAt < USAGE_REFRESH_INTERVAL_MS) return;
        lastUsageSignature = signature;
        lastUsageEmittedAt = Date.now();
        // get_usage includes inactive models and synthesizes display statuses
        // from utilization. It is not evidence that this request was rejected.
        // Only provider rejection events below may trigger quota rotation.
        opts.onUsageLimits(patch);
    };
    // Serialized: a second result must not interleave with a flush that is
    // still awaiting the seed, or it would drain the buffer mid-merge and
    // emit a second, out-of-order patch.
    let usageFlushChain: Promise<void> = Promise.resolve();
    const scheduleUsageFlush = () => {
        usageFlushChain = usageFlushChain
            .then(flushUsageLimits)
            .catch((e) => {
                logger.debug('[claudeRemote] usage flush failed (ignored)', e);
            });
    };

    updateThinking(true);
    try {
        logger.debug(`[claudeRemote] Starting to iterate over response`);

        for await (const message of response) {
            const authMessage = claudeProviderAuthMessage(message, process.env.HAPPYHERD_PROVIDER_ACCOUNT_ID || process.env.HAPPYHERD_PROVIDER_ACCOUNT);
            if (authMessage && !providerAuthFailed) {
                providerAuthFailed = true;
                opts.onCompletionEvent?.(authMessage);
            }
            logger.debugLargeJson(`[claudeRemote] Message ${message.type}`, message);

            // Handle messages. During /compact, Claude emits the generated
            // summary as a normal assistant text message before the result.
            // Mark it so downstream UI/protocol mapping can treat it as
            // housekeeping instead of a real assistant response.
            const outboundMessage = isCompactCommand && message.type === 'assistant'
                ? { ...message, isCompactSummary: true } as SDKMessage
                : message;
            opts.onMessage(outboundMessage);

            // Some Claude SDK versions omit rate_limit_event and expose only
            // their synthetic API-error assistant frame. Hold that narrow
            // fallback until the turn boundary so a typed event from the same
            // incident takes precedence and contributes its real reset time.
            const apiHardLimit = classifyClaudeApiHardLimit(message);
            if (apiHardLimit && !providerHardLimitDelivered) {
                providerHardLimitObserved = true;
                pendingApiHardLimit = apiHardLimit;
            }

            // Handle special system messages
            if (message.type === 'system' && message.subtype === 'init') {
                // Start thinking when session initializes
                updateThinking(true);

                const systemInit = message as SDKSystemMessage;

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                // Emit SDK metadata (tools, slash commands) from init message
                if (opts.onSDKMetadata) {
                    opts.onSDKMetadata({
                        tools: systemInit.tools,
                        slashCommands: systemInit.slash_commands,
                        mcpServers: systemInit.mcp_servers?.map(s => ({ name: s.name, status: s.status })),
                        skills: systemInit.skills,
                        model: systemInit.model,
                    });
                }

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                if (systemInit.session_id) {
                    logger.debug(`[claudeRemote] Waiting for session file to be written to disk: ${systemInit.session_id}`);
                    const projectDir = getProjectPath(opts.path);
                    const found = await awaitFileExist(join(projectDir, `${systemInit.session_id}.jsonl`), 30000);
                    logger.debug(`[claudeRemote] Session file found: ${systemInit.session_id} ${found}`);
                    if (!found) {
                        // The transcript never landed on disk within the grace
                        // window. We still register the id so the (now
                        // bounded) scanner watcher can pick it up if it shows
                        // up late and otherwise drops it cleanly instead of
                        // wedging — but surface the anomaly so a stuck remote
                        // launch is visible in the app rather than a silent
                        // "dead instance".
                        logger.debug(`[claudeRemote] WARNING: session transcript ${systemInit.session_id} never appeared after 30s`);
                        opts.onCompletionEvent?.('⚠️ Claude session did not produce a transcript — the agent may be unresponsive. Try sending your message again.');
                    }
                    opts.onSessionFound(systemInit.session_id);
                }
            }

            // Buffer plan rate-limit events; flushed on the next result
            if (message.type === 'rate_limit_event') {
                const info = (message as { rate_limit_info?: RateLimitEventInfo }).rate_limit_info;
                if (info) {
                    const normalized = fromRateLimitEvent(info);
                    if (normalized.window) {
                        pendingUsageWindows.set(normalized.window.id, normalized.window);
                    } else if (normalized.unbound) {
                        pendingUnbound = normalized.unbound;
                    }
                    if (info.status === 'rejected') {
                        const rejectedPatch: UsageLimitsPatch = {
                            ...(providerAccount ? { providerAccount } : {}),
                            capturedAt: Date.now(),
                            windows: normalized.window ? [normalized.window] : [],
                            unbound: normalized.unbound,
                        };
                        opts.onUsageLimits?.(rejectedPatch);
                        const typedHardLimit = classifyClaudeHardLimit(rejectedPatch);
                        if (typedHardLimit) {
                            await deliverProviderHardLimit(typedHardLimit);
                        }
                    }
                }
            }

            // Handle result messages
            if (message.type === 'result') {
                updateThinking(false);
                logger.debug('[claudeRemote] Result received');

                // Successful turns do not wait on optional usage telemetry.
                // A failed turn must flush its usage snapshot before it
                // can discard the current batch as completed.
                scheduleUsageFlush();
                if (message.subtype !== 'success' && !providerHardLimitObserved) {
                    await usageFlushChain;
                }

                if (providerHardLimitObserved) {
                    // Ambient auth has no account for the daemon to rotate.
                    // End this failed query; the launcher can await a separately
                    // initiated turn without completing this one successfully.
                    // Drain trailing telemetry while ending the SDK's input.
                    if (!providerAccount) messages.end();
                    // onReady completes the persisted queue batch and emits
                    // "done". Neither that nor claiming another batch is valid
                    // while the daemon is rotating this interrupted session.
                    scheduleProviderHardLimitFallback();
                    continue;
                }

                // SDK failure results are not successful work, even when their
                // cause is outside the narrowly classified auth/quota errors.
                const resultFailed = providerAuthFailed || !(message.subtype === 'success' && message.is_error !== true);

                // Send completion messages
                if (isCompactCommand) {
                    logger.debug('[claudeRemote] Compaction completed');
                    if (opts.onCompletionEvent && !resultFailed) {
                        opts.onCompletionEvent('Compaction completed');
                    }
                    isCompactCommand = false;
                }

                // Send ready event
                if (resultFailed) {
                    await opts.onReady('failed');
                } else {
                    await opts.onReady();
                }
                providerAuthFailed = false;
                scheduleProviderHardLimitFallback();

                // Wait for next user message without blocking the message loop.
                // Background task messages (task_started, task_progress, task_notification)
                // continue flowing through while we wait for user input.
                opts.nextMessage().then(async (next) => {
                    if (!next) {
                        messages.end();
                    } else {
                        mode = next.mode;
                        await opts.onMessageHandoff?.({ mode: next.mode, queueMessageIds: next.queueMessageIds ?? [] });
                        messages.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: next.message } });
                    }
                }).catch((error) => {
                    nextMessageFailed = true;
                    nextMessageFailure = error;
                    messages.end();
                });
            }

            // Handle tool result
            if (message.type === 'user') {
                const msg = message as SDKUserMessage;
                if (msg.message.role === 'user' && Array.isArray(msg.message.content)) {
                    for (let c of msg.message.content) {
                        if (c.type === 'tool_result' && c.tool_use_id && opts.isAborted(c.tool_use_id)) {
                            logger.debug('[claudeRemote] Tool aborted, exiting claudeRemote');
                            return;
                        }
                    }
                }
            }
        }

        if (nextMessageFailed) {
            throw nextMessageFailure;
        }
    } catch (e) {
        if (e instanceof AbortError) {
            logger.debug(`[claudeRemote] Aborted`);
            // Ignore
        } else {
            throw e;
        }
    } finally {
        await flushProviderHardLimitFallback();
        updateThinking(false);
        // A provider can close its stream after rejection. Do not let the
        // launcher's outer loop consume another batch with the same account
        // before the daemon stops this process. Explicit user abort remains
        // available through the existing controller; SIGTERM owns rotation.
        const signal = opts.signal;
        try {
            if (providerHardLimitObserved && providerAccount && signal && !signal.aborted) {
                await new Promise<void>((resolve) => {
                    signal.addEventListener('abort', () => resolve(), { once: true });
                });
            }
        } finally {
            if (providerHardLimitRetryTimer) clearTimeout(providerHardLimitRetryTimer);
        }
    }
    if (providerHardLimitObserved && !providerAccount) return 'quota-exhausted';
}
