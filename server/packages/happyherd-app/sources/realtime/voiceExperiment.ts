export type VoiceUpsellVariant =
    | 'show-paywall-before-first-voice-chat'
    | 'voice-onboarding-and-upsell'
    | 'control';

export type VoiceUpsellVariantSource = 'override' | 'default';

export type VoiceGatingMode = 'direct-byo-agent' | 'happyherd-server';

export function getVoiceUpsellVariantLabel(variant: VoiceUpsellVariant): string {
    switch (variant) {
        case 'control':
            return 'Control';
        case 'show-paywall-before-first-voice-chat':
            return 'Soft paywall before first voice chat';
        case 'voice-onboarding-and-upsell':
            return 'Voice onboarding and upsell';
    }
}

export function getVoiceUpsellVariant(options?: {
    override?: VoiceUpsellVariant | null;
    overrideEnabled?: boolean;
}): VoiceUpsellVariant {
    if (options?.overrideEnabled && options.override) {
        return options.override;
    }
    return 'control';
}

export function getVoiceExperimentStatus(options: {
    voiceBypassToken: boolean;
    voiceCustomAgentId: string | null | undefined;
    voiceUpsellOverride?: VoiceUpsellVariant | null;
    voiceUpsellOverrideEnabled?: boolean;
}): {
    upsellVariant: VoiceUpsellVariant;
    upsellVariantSource: VoiceUpsellVariantSource;
    gatingMode: VoiceGatingMode;
} {
    const gatingMode: VoiceGatingMode = options.voiceBypassToken && !!options.voiceCustomAgentId
        ? 'direct-byo-agent'
        : 'happyherd-server';
    const hasOverride = !!options.voiceUpsellOverrideEnabled && !!options.voiceUpsellOverride;

    return {
        upsellVariant: getVoiceUpsellVariant({
            override: options.voiceUpsellOverride,
            overrideEnabled: options.voiceUpsellOverrideEnabled,
        }),
        upsellVariantSource: hasOverride ? 'override' : 'default',
        gatingMode,
    };
}
