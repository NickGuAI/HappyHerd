/**
 * Canonical Claude model IDs exposed by HappyHerd.
 *
 * Claude Code accepts full model IDs through `--model`. The SDK provides the
 * installed runtime catalog; this release list supplies fallback metadata when
 * runtime discovery is unavailable.
 */
export const HAPPYHERD_CLAUDE_FABLE_5_2_MODEL_SLUG = 'claude-fable-5-2';
export const HAPPYHERD_CLAUDE_FABLE_5_2_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const HAPPYHERD_DEFAULT_CLAUDE_FABLE_5_2_EFFORT = 'high';

export const HAPPYHERD_CLAUDE_OPUS_5_5_MODEL_SLUG = 'claude-opus-5-5';

export const HAPPYHERD_CLAUDE_MODEL_SLUGS = [
    HAPPYHERD_CLAUDE_FABLE_5_2_MODEL_SLUG,
    'claude-fable-5-1',
    'claude-fable-5',
    HAPPYHERD_CLAUDE_OPUS_5_5_MODEL_SLUG,
    'claude-opus-5',
    'claude-opus-5[1m]',
    'claude-opus-4-8',
    'claude-opus-4-6',
    'claude-sonnet-5',
    'claude-haiku-4-5',
] as const;

export const HAPPYHERD_CLAUDE_OPUS_5_5_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const HAPPYHERD_DEFAULT_CLAUDE_OPUS_5_5_EFFORT = 'medium';

export const HAPPYHERD_DEFAULT_CLAUDE_MODEL_SLUG = 'claude-opus-5';

/** Release-owned provider metadata; selectable membership still comes from the exact machine. */
export const HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
    'claude-fable-5-2': 1_000_000,
    'claude-fable-5-1': 1_000_000,
    'claude-opus-5-5': 1_000_000,
    'claude-opus-5': 1_000_000,
    'claude-opus-5[1m]': 1_000_000,
    'claude-sonnet-5-5': 1_000_000,
    'claude-haiku-5-5': 1_000_000,
};

/** Logical Antigravity choices; the adapter resolves Gemini's independent effort. */
export const HAPPYHERD_AGY_MODEL_NAMES = [
    'Gemini 4 Neon',
    'Gemini 4 Carbon',
    'Gemini 4 Argon',
    'Gemini 4 Hydrogen',
    'Orchestrator (Neon)',
    'Orchestrator (Carbon)',
    'Orchestrator (Argon)',
    'Gemini 3.8 Flash',
    'Claude Opus 5.5',
    'Claude Sonnet 5.5',
    'GPT-OSS 120B (Medium)',
] as const;

export const HAPPYHERD_DEFAULT_AGY_MODEL = 'Gemini 4 Hydrogen';
export const HAPPYHERD_AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const HAPPYHERD_DEFAULT_AGY_EFFORT = 'xhigh';
export const HAPPYHERD_AGY_EFFORTS_BY_MODEL: Readonly<Record<string, readonly string[]>> = {
    'Gemini 4 Neon': HAPPYHERD_AGY_EFFORTS,
    'Gemini 4 Hydrogen': HAPPYHERD_AGY_EFFORTS,
    'Gemini 4 Carbon': ['low', 'medium', 'high'],
    'Gemini 4 Argon': ['low', 'medium', 'high'],
    'Gemini 3.8 Flash': ['low', 'medium', 'high'],
    'Claude Opus 5.5': ['low', 'medium', 'high'],
    'Claude Sonnet 5.5': ['low', 'medium', 'high'],
};


const LEGACY_CLAUDE_MODEL_ALIASES: Readonly<Record<string, string>> = {
    fable: 'claude-fable-5',
    opus: 'claude-opus-5',
    sonnet: 'claude-sonnet-5',
    haiku: 'claude-haiku-4-5',
};

/** Migrate persisted pre-slug selections without putting aliases back in UI catalogs. */
export function normalizeHappyHerdClaudeModelSlug(value: string): string {
    return LEGACY_CLAUDE_MODEL_ALIASES[value] ?? value;
}
