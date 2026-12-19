import { describe, it, expect } from 'vitest';
import { SettingsSchema, settingsParse, applySettings, settingsDefaults, settingsToSyncPayload, type Settings } from './settings';

describe('settings', () => {
    describe('Streamline settings sync', () => {
        it('adds defaults to older settings without importing Advanced preferences', () => {
            const settings = settingsParse({ schemaVersion: 1, lastUsedAgent: 'codex', agentDefaultOverrides: { claude: { permissionMode: 'bypassPermissions' } } });
            expect(settings.newSessionMode).toBe('streamline');
            expect(settings.streamlineAgent).toBe('claude');
            expect(settings.streamlineAgentDefaults).toEqual({});
            expect(settings.streamlineGithubWorktree).toBe(true);
            expect(settings.agentDefaultOverrides.claude?.permissionMode).toBe('bypassPermissions');
        });

        it.each(['streamline', 'advanced'] as const)('round trips %s and per-agent overrides through account sync', (newSessionMode) => {
            const delta = {
                newSessionMode,
                streamlineAgent: 'codex',
                streamlineAgentDefaults: { claude: { modelMode: 'claude-opus-5-5' }, codex: { effortLevel: 'high', permissionMode: 'default' }, gemini: { permissionMode: 'autoEdit' } },
                streamlineGithubWorktree: false,
            };
            const settings = applySettings(settingsDefaults, delta);
            expect(settingsParse(JSON.parse(JSON.stringify(settingsToSyncPayload(settings))))).toMatchObject(delta);
        });

        it('compacts both defaults fields independently without losing future preferences', () => {
            const settings = settingsParse({
                streamlineAgent: 'future-agent',
                streamlineAgentDefaults: { claude: {}, codex: { futureField: 'keep' }, futureAgent: { modelMode: 'future-model' } },
                agentDefaultOverrides: { claude: {} },
                futureSetting: true,
            });
            const payload = settingsToSyncPayload(settings);
            expect(payload).not.toHaveProperty('agentDefaultOverrides');
            expect(payload.streamlineAgentDefaults).toEqual({ codex: { futureField: 'keep' }, futureAgent: { modelMode: 'future-model' } });
            expect(payload.streamlineAgent).toBe('future-agent');
            expect(payload).toHaveProperty('futureSetting', true);
            expect(settings.streamlineAgentDefaults.claude).toEqual({});
            expect(settingsToSyncPayload(settingsDefaults)).not.toHaveProperty('streamlineAgentDefaults');
        });

        it.each([
            { newSessionMode: 'future-mode' },
            { streamlineAgent: 7 },
            { streamlineAgentDefaults: { codex: { effortLevel: 7 } } },
            { streamlineGithubWorktree: 'yes' },
        ])('uses the existing malformed-settings fallback: %j', (invalid) => {
            expect(settingsParse({ ...invalid, futureField: 'keep' })).toEqual({ ...settingsDefaults, futureField: 'keep' });
        });
    });

    it.each(['flat', 'project', 'personal-project'] as const)('preserves the %s session list preference through sync', (mode) => {
        const settings = settingsParse({ sessionListGrouping: mode });
        expect(settings.sessionListGrouping).toBe(mode);
        expect(settingsParse(settingsToSyncPayload(settings)).sessionListGrouping).toBe(mode);
    });

    it('defaults local voice off and syncs the selected voice machine separately from each feature opt-in', () => {
        expect(settingsParse({})).toMatchObject({
            localVoiceMachineId: null,
            localVoiceSttEnabled: false,
            localVoiceTtsEnabled: false,
        });
        const chosen = applySettings(settingsDefaults, {
            localVoiceMachineId: 'account-machine',
            localVoiceSttEnabled: true,
        });
        const roundTrip = settingsParse(JSON.parse(JSON.stringify(settingsToSyncPayload(chosen))));
        expect(roundTrip.localVoiceMachineId).toBe('account-machine');
        expect(roundTrip.localVoiceSttEnabled).toBe(true);
        expect(roundTrip.localVoiceTtsEnabled).toBe(false);
    });

    it('defaults an unknown session list mode to the flat view', () => {
        expect(settingsParse({ sessionListGrouping: 'unknown-view' }).sessionListGrouping).toBe('flat');
    });

    describe('focus mode sync', () => {
        const focus = { projectId: 'project-1', endsAt: 1_800_001_800_000 };

        it('defaults older settings to no active timer', () => {
            expect(settingsDefaults.focusMode).toBeNull();
            expect(settingsParse({}).focusMode).toBeNull();
        });

        it.each([focus, null])('preserves the start or exit value through account sync: %j', (focusMode) => {
            const settings = applySettings(settingsDefaults, { focusMode });
            const payload = settingsToSyncPayload(settings);
            expect(payload.focusMode).toEqual(focusMode);
            expect(settingsParse(JSON.parse(JSON.stringify(payload))).focusMode).toEqual(focusMode);
        });

        it('preserves unknown settings and focus fields through an unrelated update', () => {
            const focusMode = { ...focus, futureField: 'keep-me' };
            const settings = settingsParse({ focusMode, futureSetting: true });
            const payload = settingsToSyncPayload(applySettings(settings, { viewInline: true }));
            expect(payload.focusMode).toEqual(focusMode);
            expect(payload).toHaveProperty('futureSetting', true);
            expect(settingsParse(payload).focusMode).toEqual(focusMode);
        });

        it('rejects malformed timers using the existing settings default behavior', () => {
            expect(settingsParse({ focusMode: { projectId: 'project-1' } }).focusMode).toBeNull();
            expect(settingsParse({ focusMode: { ...focus, endsAt: 'later' } }).focusMode).toBeNull();
        });
    });

    describe('settingsParse', () => {
        it('should return defaults when given invalid input', () => {
            expect(settingsParse(null)).toEqual(settingsDefaults);
            expect(settingsParse(undefined)).toEqual(settingsDefaults);
            expect(settingsParse('invalid')).toEqual(settingsDefaults);
            expect(settingsParse(123)).toEqual(settingsDefaults);
            expect(settingsParse([])).toEqual(settingsDefaults);
        });

        it('should return defaults when given empty object', () => {
            expect(settingsParse({})).toEqual(settingsDefaults);
        });

        it('should parse valid settings object', () => {
            const validSettings = {
                viewInline: true
            };
            expect(settingsParse(validSettings)).toEqual({
                ...settingsDefaults,
                viewInline: true
            });
        });

        it('should ignore invalid field types and use defaults', () => {
            const invalidSettings = {
                viewInline: 'not a boolean'
            };
            expect(settingsParse(invalidSettings)).toEqual(settingsDefaults);
        });

        it('should preserve unknown fields (loose schema)', () => {
            const settingsWithExtra = {
                viewInline: true,
                unknownField: 'some value',
                anotherField: 123
            };
            const result = settingsParse(settingsWithExtra);
            expect(result).toEqual({
                ...settingsDefaults,
                viewInline: true,
                unknownField: 'some value',
                anotherField: 123
            });
        });

        it('should handle partial settings and merge with defaults', () => {
            const partialSettings = {
                viewInline: true
            };
            expect(settingsParse(partialSettings)).toEqual({
                ...settingsDefaults,
                viewInline: true
            });
        });

        it('migrates legacy locale variants to canonical JSON catalog codes', () => {
            expect(settingsParse({ preferredLanguage: 'zh-Hans' }).preferredLanguage).toBe('cn');
            expect(settingsParse({ preferredLanguage: 'zh-CN' }).preferredLanguage).toBe('cn');
            expect(settingsParse({ preferredLanguage: 'de-DE' }).preferredLanguage).toBe('de');
            expect(settingsParse({ preferredLanguage: 'en-US' }).preferredLanguage).toBe('en');
        });

        it('defaults User Safeguard off and preserves an enabled synced value', () => {
            expect(settingsParse({}).userSafeguardEnabled).toBe(false);
            expect(settingsParse({ userSafeguardEnabled: true }).userSafeguardEnabled).toBe(true);
        });

        it('should handle settings with null/undefined values', () => {
            const settingsWithNull = {
                viewInline: null,
                someOtherField: undefined
            };
            expect(settingsParse(settingsWithNull)).toEqual({
                ...settingsDefaults,
                someOtherField: undefined
            });
        });

        it('should handle nested objects as extra fields', () => {
            const settingsWithNested = {
                viewInline: false,
                image: {
                    url: 'http://example.com',
                    width: 100,
                    height: 200
                }
            };
            const result = settingsParse(settingsWithNested);
            expect(result).toEqual({
                ...settingsDefaults,
                viewInline: false,
                image: {
                    url: 'http://example.com',
                    width: 100,
                    height: 200
                }
            });
        });
    });

    describe('applySettings', () => {
        const makeSettings = (overrides: Partial<Settings> = {}): Settings => ({
            ...settingsDefaults,
            ...overrides,
        });

        it('should apply delta to existing settings', () => {
            const currentSettings = makeSettings({ schemaVersion: 1, avatarStyle: 'gradient' });
            const delta: Partial<Settings> = { viewInline: true };
            expect(applySettings(currentSettings, delta)).toEqual({
                ...currentSettings,
                viewInline: true,
            });
        });

        it('should merge with defaults', () => {
            const currentSettings = makeSettings({ schemaVersion: 1, avatarStyle: 'gradient' });
            const delta: Partial<Settings> = {};
            expect(applySettings(currentSettings, delta)).toEqual(currentSettings);
        });

        it('should override existing values with delta', () => {
            const currentSettings = makeSettings({ viewInline: true, avatarStyle: 'gradient' });
            const delta: Partial<Settings> = { viewInline: false };
            expect(applySettings(currentSettings, delta)).toEqual({
                ...currentSettings,
                viewInline: false
            });
        });

        it('should handle empty delta', () => {
            const currentSettings = makeSettings({ viewInline: true, avatarStyle: 'gradient' });
            expect(applySettings(currentSettings, {})).toEqual(currentSettings);
        });

        it('should handle extra fields in current settings', () => {
            const currentSettings: any = {
                viewInline: true,
                extraField: 'value'
            };
            const delta: Partial<Settings> = {
                viewInline: false
            };
            expect(applySettings(currentSettings, delta)).toEqual({
                ...settingsDefaults,
                viewInline: false,
                extraField: 'value'
            });
        });

        it('should handle extra fields in delta', () => {
            const currentSettings = makeSettings({ viewInline: true, avatarStyle: 'gradient' });
            const delta: any = {
                viewInline: false,
                newField: 'new value'
            };
            expect(applySettings(currentSettings, delta)).toEqual({
                ...currentSettings,
                viewInline: false,
                newField: 'new value'
            });
        });

        it('should preserve unknown fields from both current and delta', () => {
            const currentSettings: any = {
                viewInline: true,
                existingExtra: 'keep me'
            };
            const delta: any = {
                viewInline: false,
                newExtra: 'add me'
            };
            expect(applySettings(currentSettings, delta)).toEqual({
                ...settingsDefaults,
                viewInline: false,
                existingExtra: 'keep me',
                newExtra: 'add me'
            });
        });
    });

    describe('settingsDefaults', () => {
        it('documents the features controlled by experimental enrollment', () => {
            expect(SettingsSchema.shape.experiments.description).toContain('Rig session file browser');
            expect(SettingsSchema.shape.experiments.description).toContain('Usage settings page');
        });

        it('should have correct default values', () => {
            expect(settingsDefaults).toEqual({
                schemaVersion: 2,
                viewInline: false,
                expandTodos: true,
                showLineNumbers: true,
                showLineNumbersInToolViews: false,
                wrapLinesInDiffs: true,
                diffStyle: 'unified',
                inferenceOpenAIKey: null,
                experiments: false,
                alwaysShowContextSize: false,
                agentInputEnterToSend: true,
                avatarStyle: 'brutalist',
                avatarMonochrome: false,
                sessionListGrouping: 'flat',
                focusMode: null,
                showFlavorIcons: false,
                showHarnessIconInSessionHeader: true,
                userMessageBubbleColor: 'gray',
                sessionStatusBarDisplay: 'hidden',
                usageLimitShowRemaining: false,
                hideInactiveSessions: true,
                sortSessionsByActivity: true,
                expResumeSession: true,
                fileDiffsSidebar: false,
                groupToolCalls: false,
                compactToolCalls: true,
                expContextWindow: false,
                expImageUpload: false,
                commanderProfilePictures: false,
                userSafeguardEnabled: false,
                voiceInputEnabled: false,
                localVoiceMachineId: null,
                localVoiceSttEnabled: false,
                localVoiceTtsEnabled: false,
                machineWorkspace: false,
                reviewPromptAnswered: false,
                reviewPromptLikedApp: null,
                voiceAssistantLanguage: null,
                voiceCustomAgentId: null,
                voiceBypassToken: false,
                preferredLanguage: null,
                recentMachinePaths: [],
                favoriteMachinePaths: [],
                lastUsedAgent: null,
                lastUsedPermissionMode: null,
                lastUsedModelMode: null,
                agentDefaultOverrides: {},
                newSessionMode: 'streamline',
                streamlineAgent: 'claude',
                streamlineAgentDefaults: {},
                streamlineGithubWorktree: true,
                dismissedCLIWarnings: { perMachine: {}, global: {} },
            });
        });

        it('keeps the legacy list setting while defaulting the header setting on', () => {
            expect(settingsParse({ showFlavorIcons: true })).toMatchObject({
                showFlavorIcons: true,
                showHarnessIconInSessionHeader: true,
            });
        });

        it('should be a valid Settings object', () => {
            const parsed = settingsParse(settingsDefaults);
            expect(parsed).toEqual(settingsDefaults);
        });
    });

    describe('settingsToSyncPayload', () => {
        it('omits empty agent default overrides', () => {
            expect(settingsToSyncPayload(settingsDefaults)).not.toHaveProperty('agentDefaultOverrides');
        });

        it('omits empty per-agent override objects', () => {
            expect(settingsToSyncPayload({
                ...settingsDefaults,
                agentDefaultOverrides: {
                    codex: {},
                },
            })).not.toHaveProperty('agentDefaultOverrides');
        });

        it('keeps user-selected agent default overrides', () => {
            const settings = {
                ...settingsDefaults,
                agentDefaultOverrides: {
                    codex: { modelMode: 'gpt-5.4' },
                },
            };

            expect(settingsToSyncPayload(settings)).toMatchObject({
                agentDefaultOverrides: {
                    codex: { modelMode: 'gpt-5.4' },
                },
            });
        });

        it('persists Claude and Rig overrides under independent provider keys', () => {
            const payload = settingsToSyncPayload({
                ...settingsDefaults,
                agentDefaultOverrides: {
                    claude: { modelMode: 'claude-opus-5' },
                    rig: { modelMode: 'provider:model', permissionMode: 'rig-mode' },
                },
            });

            expect(payload.agentDefaultOverrides).toEqual({
                claude: { modelMode: 'claude-opus-5' },
                rig: { modelMode: 'provider:model', permissionMode: 'rig-mode' },
            });
            expect(settingsParse(payload).agentDefaultOverrides).toEqual(payload.agentDefaultOverrides);
        });
    });

    describe('forward/backward compatibility', () => {
        it('should handle settings from older version (missing new fields)', () => {
            const oldVersionSettings = {};
            const parsed = settingsParse(oldVersionSettings);
            expect(parsed).toEqual(settingsDefaults);
        });

        it('should handle settings from newer version (extra fields)', () => {
            const newVersionSettings = {
                viewInline: true,
                futureFeature: 'some value',
                anotherNewField: { complex: 'object' }
            };
            const parsed = settingsParse(newVersionSettings);
            expect(parsed.viewInline).toBe(true);
            expect((parsed as any).futureFeature).toBe('some value');
            expect((parsed as any).anotherNewField).toEqual({ complex: 'object' });
        });

        it('should preserve unknown fields when applying changes', () => {
            const settingsWithFutureFields: any = {
                viewInline: false,
                futureField1: 'value1',
                futureField2: 42
            };
            const delta: Partial<Settings> = {
                viewInline: true
            };
            const result = applySettings(settingsWithFutureFields, delta);
            expect(result).toEqual({
                ...settingsDefaults,
                viewInline: true,
                futureField1: 'value1',
                futureField2: 42
            });
        });

        it('drops the analytics opt-out but keeps a value an older app version stored', () => {
            expect(SettingsSchema.shape).not.toHaveProperty('analyticsOptOut');
            expect(settingsDefaults).not.toHaveProperty('analyticsOptOut');

            const stored = settingsParse({ viewInline: true, analyticsOptOut: true });
            const payload = settingsToSyncPayload(applySettings(stored, { experiments: true }));

            expect(payload).toMatchObject({ viewInline: true, experiments: true, analyticsOptOut: true });
        });
    });

    describe('edge cases', () => {
        it('should handle circular references gracefully', () => {
            const circular: any = { viewInline: true };
            circular.self = circular;

            // Should not throw and should return defaults due to parse error
            expect(() => settingsParse(circular)).not.toThrow();
        });

        it('should handle very large objects', () => {
            const largeSettings: any = { viewInline: true };
            for (let i = 0; i < 1000; i++) {
                largeSettings[`field${i}`] = `value${i}`;
            }
            const parsed = settingsParse(largeSettings);
            expect(parsed.viewInline).toBe(true);
            expect(Object.keys(parsed).length).toBeGreaterThan(1000);
        });

        it('should handle settings with prototype pollution attempts', () => {
            const maliciousSettings = {
                viewInline: true,
                '__proto__': { evil: true },
                'constructor': { prototype: { evil: true } }
            };
            const parsed = settingsParse(maliciousSettings);
            expect(parsed.viewInline).toBe(true);
            // Zod's loose() mode doesn't preserve __proto__ as a regular property
            // which is actually good for security
            expect((parsed as any).__proto__).not.toEqual({ evil: true });
            // Constructor property is preserved as a regular property
            expect((parsed as any).constructor).toEqual({ prototype: { evil: true } });
            // Verify no prototype pollution occurred
            expect(({} as any).evil).toBeUndefined();
        });
    });

    describe('version-mismatch scenario', () => {
        it('should preserve pending changes when merging server settings', () => {
            const serverSettings: Partial<Settings> = {
                viewInline: true,
            };

            const pendingChanges: Partial<Settings> = {
                experiments: true,
            };

            const parsedServerSettings = settingsParse(serverSettings);
            expect(parsedServerSettings.experiments).toBe(false);

            const mergedSettings = applySettings(parsedServerSettings, pendingChanges);
            expect(mergedSettings.experiments).toBe(true);
            expect(mergedSettings.viewInline).toBe(true);
        });

        it('should handle multiple pending changes during version-mismatch', () => {
            const serverSettings = settingsParse({
                viewInline: false,
                experiments: false
            });

            const pendingChanges: Partial<Settings> = {
                experiments: true,
                alwaysShowContextSize: true,
            };

            const merged = applySettings(serverSettings, pendingChanges);

            expect(merged.experiments).toBe(true);
            expect(merged.alwaysShowContextSize).toBe(true);
            expect(merged.viewInline).toBe(false);
        });

        it('should handle empty server settings (server reset scenario)', () => {
            const serverSettings = settingsParse({});

            const pendingChanges: Partial<Settings> = {
                experiments: true
            };

            const merged = applySettings(serverSettings, pendingChanges);
            expect(merged.experiments).toBe(true);
            expect(merged.viewInline).toBe(false);
        });

        it('should preserve user flag when server lacks field', () => {
            const serverSettings = settingsParse({
                schemaVersion: 1,
                viewInline: false,
            });

            const pendingChanges: Partial<Settings> = {
                experiments: true
            };

            const merged = applySettings(serverSettings, pendingChanges);
            expect(merged.experiments).toBe(true);
        });

        it('should handle server settings with extra fields + pending changes', () => {
            const serverSettings = settingsParse({
                viewInline: true,
                futureFeature: 'some value',
                anotherNewField: 123
            });

            const pendingChanges: Partial<Settings> = {
                experiments: true
            };

            const merged = applySettings(serverSettings, pendingChanges);

            expect(merged.experiments).toBe(true);
            expect(merged.viewInline).toBe(true);
            expect((merged as any).futureFeature).toBe('some value');
            expect((merged as any).anotherNewField).toBe(123);
        });

        it('should handle empty pending (no local changes)', () => {
            const serverSettings = settingsParse({
                experiments: true,
                viewInline: true
            });

            const pendingChanges: Partial<Settings> = {};

            const merged = applySettings(serverSettings, pendingChanges);
            expect(merged).toEqual(serverSettings);
        });

        it('should handle delta overriding multiple server fields', () => {
            const serverSettings = settingsParse({
                viewInline: false,
                experiments: false,
                alwaysShowContextSize: false
            });

            const pendingChanges: Partial<Settings> = {
                viewInline: true,
                alwaysShowContextSize: true
            };

            const merged = applySettings(serverSettings, pendingChanges);

            expect(merged.viewInline).toBe(true);
            expect(merged.alwaysShowContextSize).toBe(true);
            expect(merged.experiments).toBe(false);
        });

        it('should preserve complex nested structures during merge', () => {
            const serverSettings = settingsParse({
                dismissedCLIWarnings: {
                    perMachine: { 'machine-1': { claude: true } },
                    global: { codex: true }
                }
            });

            const pendingChanges: Partial<Settings> = {
                experiments: true,
                dismissedCLIWarnings: {
                    perMachine: { 'machine-2': { claude: true } },
                    global: {}
                }
            };

            const merged = applySettings(serverSettings, pendingChanges);

            expect(merged.experiments).toBe(true);
            expect(merged.dismissedCLIWarnings).toEqual(pendingChanges.dismissedCLIWarnings);
        });
    });
});
