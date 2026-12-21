import { describe, expect, it } from 'vitest';

import {
    HAPPYHERD_AGY_MODEL_NAMES,
    HAPPYHERD_AGY_EFFORTS,
    HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS,
    HAPPYHERD_CLAUDE_OPUS_5_5_MODEL_SLUG,
    HAPPYHERD_CLAUDE_OPUS_5_5_EFFORTS,
    HAPPYHERD_DEFAULT_CLAUDE_OPUS_5_5_EFFORT,
    HAPPYHERD_DEFAULT_AGY_MODEL,
    HAPPYHERD_DEFAULT_AGY_EFFORT,
    HAPPYHERD_CLAUDE_MODEL_SLUGS,
    HAPPYHERD_DEFAULT_CLAUDE_MODEL_SLUG,
    normalizeHappyHerdClaudeModelSlug,
} from './providerModels';

describe('HappyHerd provider model catalog', () => {
    it('contains only canonical Claude model slugs', () => {
        expect(HAPPYHERD_CLAUDE_MODEL_SLUGS).toEqual([
            'claude-fable-5-2',
            'claude-fable-5-1',
            'claude-fable-5',
            'claude-opus-5-5',
            'claude-opus-5',
            'claude-opus-5[1m]',
            'claude-opus-4-8',
            'claude-opus-4-6',
            'claude-sonnet-5',
            'claude-haiku-4-5',
        ]);
        expect(HAPPYHERD_CLAUDE_MODEL_SLUGS.every((slug) => /^claude-[a-z]+-\d(?:-\d+)?(?:\[1m\])?$/.test(slug))).toBe(true);
        expect(HAPPYHERD_DEFAULT_CLAUDE_MODEL_SLUG).toBe('claude-opus-5');
        expect(HAPPYHERD_CLAUDE_OPUS_5_5_MODEL_SLUG).toBe('claude-opus-5-5');
        expect(HAPPYHERD_CLAUDE_OPUS_5_5_EFFORTS).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
        expect(HAPPYHERD_DEFAULT_CLAUDE_OPUS_5_5_EFFORT).toBe('medium');
        expect(HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS['claude-fable-5-2']).toBe(1_000_000);
        expect(HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS['claude-fable-5-1']).toBe(1_000_000);
        expect(HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS['claude-opus-5-5']).toBe(1_000_000);
        expect(HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS['claude-opus-5']).toBe(1_000_000);
        expect(HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS['claude-sonnet-5-5']).toBe(1_000_000);
        expect(HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS['claude-haiku-5-5']).toBe(1_000_000);
        expect(HAPPYHERD_CLAUDE_MODEL_CONTEXT_WINDOWS['claude-sonnet-5']).toBeUndefined();
    });

    it('normalizes persisted aliases without advertising them', () => {
        expect(normalizeHappyHerdClaudeModelSlug('opus')).toBe('claude-opus-5');
        expect(normalizeHappyHerdClaudeModelSlug('claude-opus-4-6')).toBe('claude-opus-4-6');
    });

    it('shares the approved Antigravity default and model catalog', () => {
        expect(HAPPYHERD_AGY_EFFORTS).toEqual(['low', 'medium', 'high', 'xhigh']);
        expect(HAPPYHERD_DEFAULT_AGY_EFFORT).toBe('xhigh');
        expect(HAPPYHERD_DEFAULT_AGY_MODEL).toBe('Gemini 4 Hydrogen');
        expect(HAPPYHERD_AGY_MODEL_NAMES).toEqual([
            'Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Argon', 'Gemini 4 Hydrogen',
            'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Orchestrator (Argon)',
            'Gemini 3.8 Flash', 'Claude Opus 5.5', 'Claude Sonnet 5.5',
            'GPT-OSS 120B (Medium)',
        ]);
    });

});
