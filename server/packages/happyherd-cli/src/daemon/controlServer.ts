/**
 * HTTP control server for daemon management
 * Provides endpoints for listing sessions, stopping sessions, and daemon shutdown
 */

import { DevicePairingCreateResponseSchema, DevicePairingCancelResponseSchema } from '@happyherd/wire';
import type { DevicePairingService } from './devicePairing';
import type { LegacySessionRegistrationAdmission } from './legacySessionRegistration';
import fastify from 'fastify';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { SessionTransportReportSchema } from '@/api/sessionTransport';
import type { SessionTransportRecovery } from './sessionTransport';
import { decodeBase64 } from '@/api/encryption';
import { TrackedSession, SessionEncryptionData } from './types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import type { HappyHerdAutomationService } from '@/automations/service';
import { normalizeSideChatLifecycleRequest } from '@/commands/sideChat';
import type { SideChatLifecycleReceipt, SideChatLifecycleRequest } from '@/commands/sideChat';
import type { ProviderLimitNotice } from '@/credentialPool/providerLimitNotice';
import type { DefaultAssistantReceipt } from './defaultAssistant';
import { HappyHerdMachineSessionProviderSchema, HappyHerdMachineSessionSettingsSchema } from '@happyherd/wire';
import {
  LocalSessionSendRequestSchema, LocalSessionSendReceiptSchema,
  LocalSessionInspectRequestSchema, LocalSessionInspectReceiptSchema,
  type LocalSessionSendRequest, type LocalSessionSendReceipt,
  type LocalSessionInspectRequest, type LocalSessionInspectReceipt,
} from './localSessionClient';

const LocalSessionCreationRequestSchema = z.object({
  directory: z.string().min(1),
  agent: HappyHerdMachineSessionProviderSchema,
  modelMode: z.string().optional(),
  effortLevel: z.string().optional(),
  permissionMode: z.string().optional(),
  commanderId: z.string().min(1).optional(),
  isSuperSession: z.boolean().optional(),
  orchestratorSessionId: z.string().min(1).max(256).optional(),
  approvedNewDirectoryCreation: z.boolean(),
}).strict();

const LocalSessionCreationReceiptSchema = z.object({
  success: z.literal(true),
  sessionId: z.string(),
  machine: z.object({ id: z.string(), host: z.string(), platform: z.string() }),
  path: z.string(),
  settings: HappyHerdMachineSessionSettingsSchema,
  commander: z.object({
    id: z.string(), name: z.string(), path: z.string(), workspace: z.string(), agentContextPath: z.string(),
  }).nullable(),
  superSession: z.literal(true).optional(),
  orchestratorSessionId: z.string().optional(),
});

const CredentialAccountMutationCheckSchema = z.object({
  provider: z.enum(['claude', 'codex', 'grok']),
  name: z.string().min(1).max(64),
}).strict();

export type CredentialAccountMutationCheck = z.infer<typeof CredentialAccountMutationCheckSchema>;

export type LocalSessionCreationRequest = z.infer<typeof LocalSessionCreationRequestSchema>;
export type LocalSessionCreationReceipt = z.infer<typeof LocalSessionCreationReceiptSchema>;

export function createDaemonControlServer({
  getChildren,
  sessionTransport,
  stopSession,
  spawnSession,
  sideChat,
  onProviderLimited,
  requestShutdown,
  onHappyHerdSessionWebhook,
  automations,
  ensureDefaultAssistant,
  createLocalSession,
  sendLocalMessage,
  inspectLocalSession,
  assertCredentialAccountMutationAllowed,
  devicePairing,
  admitLegacySessionRegistration,
}: {
  sessionTransport?: SessionTransportRecovery;
  devicePairing?: () => DevicePairingService | undefined;
  getChildren: () => TrackedSession[];
  stopSession: (sessionId: string) => boolean;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  sideChat: (request: SideChatLifecycleRequest) => Promise<SideChatLifecycleReceipt>;
  onProviderLimited: (notice: ProviderLimitNotice) => boolean;
  requestShutdown: () => void;
  onHappyHerdSessionWebhook: (sessionId: string, metadata: Metadata, encryption?: SessionEncryptionData, nativeResumeId?: string, nativeResumeFailed?: boolean) => void | Promise<void>;
  automations: HappyHerdAutomationService;
  ensureDefaultAssistant?: (fresh?: boolean) => Promise<DefaultAssistantReceipt>;
  createLocalSession?: (request: LocalSessionCreationRequest) => Promise<LocalSessionCreationReceipt>;
  sendLocalMessage?: (request: LocalSessionSendRequest) => Promise<LocalSessionSendReceipt>;
  inspectLocalSession?: (request: LocalSessionInspectRequest) => Promise<LocalSessionInspectReceipt>;
  assertCredentialAccountMutationAllowed?: (request: CredentialAccountMutationCheck) => Promise<void>;
  /** Admits a tokenless registration from a session started by an older CLI. */
  admitLegacySessionRegistration?: LegacySessionRegistrationAdmission;
}) {
  const controlToken = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${controlToken}`);
  const app = fastify({ logger: false });
  const legacyRegistrations = new WeakSet<object>();
  app.addHook('onRequest', async (request, reply) => {
    // Only a registration without any Authorization header may continue
    // tokenless; its handler admits it or rejects it before any effect.
    if (admitLegacySessionRegistration && request.headers.authorization === undefined
      && request.method === 'POST' && request.routeOptions.url === '/session-started') {
      legacyRegistrations.add(request);
      return;
    }
    const provided = Buffer.from(request.headers.authorization ?? '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  });
  app.register(async (app) => {

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();

    typed.post('/session-transport', { schema: { body: SessionTransportReportSchema } }, async (request, reply) => {
      if (!sessionTransport) return reply.code(503).send({ error: 'Session transport recovery is unavailable' });
      return sessionTransport.exchange(request.body);
    });
    for (const action of ['status', 'recover'] as const) {
      typed.post(`/session-transport/${action}`, {
        schema: { body: z.object({ sessionId: z.string().min(1) }).strict() },
      }, async (request, reply) => {
        if (!sessionTransport) return reply.code(503).send({ error: 'Session transport recovery is unavailable' });
        return sessionTransport[action](request.body.sessionId);
      });
    }

    typed.post('/device-pairing/create', { schema: { body: z.object({}).strict() } }, async (_request, reply) => {
      const pairing = devicePairing?.();
      if (!pairing) return reply.code(503).send({ error: 'Device pairing is unavailable; wait for this daemon to finish starting' });
      return DevicePairingCreateResponseSchema.parse(pairing.create());
    });

    typed.post('/device-pairing/cancel', { schema: { body: z.object({}).strict() } }, async (_request, reply) => {
      const pairing = devicePairing?.();
      if (!pairing) return reply.code(503).send({ error: 'Device pairing is unavailable; wait for this daemon to finish starting' });
      return DevicePairingCancelResponseSchema.parse(pairing.cancel());
    });

    typed.post('/ensure-assistant', {
      schema: { body: z.object({ fresh: z.boolean().optional() }) },
    }, async (request, reply) => {
      if (!ensureDefaultAssistant) return reply.code(503).send({ error: 'Default Assistant setup is unavailable' });
      return ensureDefaultAssistant(request.body.fresh);
    });

    typed.post('/create-session', {
      schema: { body: LocalSessionCreationRequestSchema },
    }, async (request, reply) => {
      if (!createLocalSession) return reply.code(503).send({ error: 'Local session creation is unavailable' });
      return LocalSessionCreationReceiptSchema.parse(await createLocalSession(request.body));
    });

    typed.post('/session-send', { schema: { body: LocalSessionSendRequestSchema } }, async (request, reply) => {
      if (!sendLocalMessage) return reply.code(503).send({ error: 'Local session messaging is unavailable' });
      return LocalSessionSendReceiptSchema.parse(await sendLocalMessage(request.body));
    });

    typed.post('/session-inspect', { schema: { body: LocalSessionInspectRequestSchema } }, async (request, reply) => {
      if (!inspectLocalSession) return reply.code(503).send({ error: 'Local session inspection is unavailable' });
      return LocalSessionInspectReceiptSchema.parse(await inspectLocalSession(request.body));
    });

    typed.post('/credential-account-mutation-check', {
      schema: { body: CredentialAccountMutationCheckSchema },
    }, async (request, reply) => {
      if (!assertCredentialAccountMutationAllowed) {
        return reply.code(503).send({ error: 'Credential account management is unavailable' });
      }
      await assertCredentialAccountMutationAllowed(request.body);
      return { status: 'allowed' as const };
    });

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any(),
          encryption: z.object({
            encryptionKey: z.string(),
            encryptionVariant: z.enum(['legacy', 'dataKey']),
            seq: z.number(),
            metadataVersion: z.number(),
            agentStateVersion: z.number(),
          }).optional(),
          nativeResumeId: z.string().min(1).optional(),
          nativeResumeFailed: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            status: z.literal('ok')
          }),
          401: z.object({ error: z.string() }),
        }
      }
    }, async (request, reply) => {
      if (legacyRegistrations.has(request) && !await admitLegacySessionRegistration!(request.body)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      const { sessionId, metadata, encryption, nativeResumeId, nativeResumeFailed } = request.body;

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);

      let encryptionData: SessionEncryptionData | undefined;
      if (encryption) {
        encryptionData = {
          encryptionKey: decodeBase64(encryption.encryptionKey),
          encryptionVariant: encryption.encryptionVariant,
          seq: encryption.seq,
          metadataVersion: encryption.metadataVersion,
          agentStateVersion: encryption.agentStateVersion,
        };
      }

      await onHappyHerdSessionWebhook(sessionId, metadata, encryptionData, nativeResumeId, nativeResumeFailed);

      return { status: 'ok' as const };
    });

    typed.post('/provider-limited', {
      schema: {
        body: z.object({
          sessionId: z.string().min(1),
          provider: z.enum(['claude', 'codex', 'grok', 'dsh']),
          account: z.string().min(1).optional(),
          accountId: z.string().uuid().optional(),
          credentialVersion: z.number().int().positive().optional(),
          sourcePid: z.number().int().positive().optional(),
          limitedUntil: z.number().int().positive(),
        }),
        response: {
          200: z.object({ status: z.enum(['scheduled', 'ignored']) }),
        },
      },
    }, async (request) => {
      return { status: onProviderLimited(request.body) ? 'scheduled' as const : 'ignored' as const };
    });

    // List all tracked sessions
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number()
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return {
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => ({
            startedBy: child.startedBy,
            happySessionId: child.happySessionId!,
            pid: child.pid
          }))
      }
    });

    // Stop specific session
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string()
        }),
        response: {
          200: z.object({
            success: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Stop session request: ${sessionId}`);
      const success = stopSession(sessionId);
      return { success };
    });

    typed.post('/automations', {
      schema: {
        body: z.object({
          action: z.enum(['list', 'create', 'update', 'pause', 'resume', 'delete', 'run-now', 'history', 'stop-run', 'abandon-run']),
          id: z.string().optional(),
          runId: z.string().optional(),
          input: z.any().optional(),
        }),
        response: { 200: z.any() },
      },
    }, async (request) => {
      const id = request.body.id;
      switch (request.body.action) {
        case 'list': return automations.list();
        case 'create': return automations.create(request.body.input);
        case 'update':
          if (!id) throw new Error('id is required');
          return automations.update(id, request.body.input ?? {});
        case 'pause':
          if (!id) throw new Error('id is required');
          return automations.pause(id);
        case 'resume':
          if (!id) throw new Error('id is required');
          return automations.resume(id);
        case 'delete':
          if (!id) throw new Error('id is required');
          await automations.delete(id);
          return { deleted: true };
        case 'run-now':
          if (!id) throw new Error('id is required');
          return automations.runNow(id);
        case 'history':
          if (!id) throw new Error('id is required');
          return automations.history(id);
        case 'stop-run':
          if (!id || !request.body.runId) throw new Error('id and runId are required');
          return automations.stopRun({ automationId: id, runId: request.body.runId });
        case 'abandon-run':
          if (!id || !request.body.runId) throw new Error('id and runId are required');
          return automations.abandonRun({
            automationId: id,
            runId: request.body.runId,
            sessionId: request.body.input?.sessionId ?? null,
            confirmation: request.body.input?.confirmation,
          });
      }
    });

    // Spawn new session
    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional(),
          agent: z.enum(['claude', 'codex', 'gemini', 'grok', 'dsh', 'agy']).optional(),
          permissionMode: z.string().optional(),
          modelMode: z.string().optional(),
          effortLevel: z.string().optional(),
          environmentVariables: z.record(z.string(), z.string()).optional(),
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional()
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional()
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}, agent=${agent || 'default'}`);
      const result = await spawnSession({ directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            approvedNewDirectoryCreation: true
          };

        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return {
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };

        case 'error':
          reply.code(500);
          return {
            success: false,
            error: result.errorMessage
          };
      }
    });

    const sideChatDelegationBriefSchema = z.object({
      outcome: z.string().trim().min(1),
      scope: z.string().trim().min(1),
      dependencies: z.string().trim().min(1),
      writeOwnership: z.string().trim().min(1),
      verification: z.string().trim().min(1),
      handoff: z.string().trim().min(1),
    }).strict();
    const sideChatLaunchOptionsSchema = z.object({
      provider: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1).optional(),
      effort: z.string().trim().min(1).optional(),
      permission: z.string().trim().min(1).optional(),
    }).strict().refine((value) => value.provider !== undefined || value.model !== undefined || value.effort !== undefined || value.permission !== undefined, {
      message: 'At least one side-chat launch option is required',
    });
    const sideChatRequestSchema = z.discriminatedUnion('action', [
      z.object({
        action: z.literal('create'),
        parentSessionId: z.string().min(1),
        brief: sideChatDelegationBriefSchema,
        launch: sideChatLaunchOptionsSchema.optional(),
        context: z.enum(['inherit', 'fresh']).optional(),
      }),
      z.object({ action: z.literal('list'), parentSessionId: z.string().min(1) }),
      z.object({ action: z.literal('status'), sessionId: z.string().min(1) }),
      z.object({ action: z.literal('inspect'), sessionId: z.string().min(1) }),
      z.object({ action: z.literal('stop'), sessionId: z.string().min(1) }),
      z.object({ action: z.literal('pause'), sessionId: z.string().min(1) }),
      z.object({ action: z.literal('close'), sessionId: z.string().min(1) }),
      z.object({ action: z.literal('reopen'), sessionId: z.string().min(1) }),
      z.object({ action: z.literal('resume'), sessionId: z.string().min(1) }),
      z.object({ action: z.literal('close-all'), parentSessionId: z.string().min(1) }),
    ]);
    const sideChatCreateWithSettingsRequestSchema = z.object({
      action: z.literal('create'),
      parentSessionId: z.string().min(1),
      brief: sideChatDelegationBriefSchema,
      launch: sideChatLaunchOptionsSchema,
      context: z.enum(['inherit', 'fresh']).optional(),
    }).strict();

    // Keep launch-bearing requests off the legacy endpoint. Older daemons do
    // not own this route and therefore fail closed instead of silently
    // discarding launch settings before spawning a child with defaults.
    typed.post('/side-chat-create-with-settings', {
      schema: {
        body: sideChatCreateWithSettingsRequestSchema,
        response: {
          200: z.any(),
          500: z.object({ error: z.string() }),
        },
      },
    }, async (request, reply) => {
      try {
        return await sideChat(normalizeSideChatLifecycleRequest(request.body));
      } catch (error) {
        reply.code(500);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    });

    // The daemon owns side-chat process state and encrypted session metadata;
    // all lifecycle actions therefore cross this one local control boundary.
    typed.post('/side-chat', {
      schema: {
        body: sideChatRequestSchema,
        response: {
          200: z.any(),
          500: z.object({ error: z.string() }),
        },
      },
    }, async (request, reply) => {
      try {
        return await sideChat(normalizeSideChatLifecycleRequest(request.body));
      } catch (error) {
        reply.code(500);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    });

    // Stop daemon
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop daemon request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering daemon shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

  });
  return { app, controlToken };
}

export async function startDaemonControlServer(options: Parameters<typeof createDaemonControlServer>[0]) {
  const { app, controlToken } = createDaemonControlServer(options);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = Number(new URL(address).port);
  logger.debug(`[CONTROL SERVER] Started on port ${port}`);
  return { port, controlToken, stop: () => app.close() };
}
