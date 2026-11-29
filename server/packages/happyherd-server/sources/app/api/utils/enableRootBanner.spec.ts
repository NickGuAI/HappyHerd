import fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { ROOT_BANNER, enableRootBanner } from './enableRootBanner';

const INDEX_HTML = '<!doctype html><html><head><title>HappyHerd</title></head><body>web app</body></html>';
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
});

// Mirrors how startApi registers the root banner and the static web app.
async function startServer(servesWebApp: boolean) {
    const app = fastify();
    cleanups.push(() => app.close());
    enableRootBanner(app, servesWebApp);
    if (servesWebApp) {
        const staticDir = mkdtempSync(join(tmpdir(), 'happyherd-webapp-'));
        cleanups.push(() => rmSync(staticDir, { recursive: true, force: true }));
        writeFileSync(join(staticDir, 'index.html'), INDEX_HTML);
        app.register(fastifyStatic, { root: staticDir, prefix: '/', decorateReply: false, wildcard: false });
    }
    await app.ready();
    return app;
}

function getRoot(app: Awaited<ReturnType<typeof startServer>>, accept: string) {
    return app.inject({ method: 'GET', url: '/', headers: { accept } });
}

describe('root banner', () => {
    describe('when the server also serves the web app', () => {
        it('returns the banner to an app asking for plain text', async () => {
            const app = await startServer(true);

            const response = await getRoot(app, 'text/plain');

            expect(response.statusCode).toBe(200);
            expect(response.headers['content-type']).toMatch(/^text\/plain/);
            expect(response.body).toBe(ROOT_BANNER);
        });

        it('marks the banner as depending on Accept so caches do not serve it to browsers', async () => {
            const app = await startServer(true);

            const response = await getRoot(app, 'text/plain');

            const vary = String(response.headers.vary ?? '').split(',').map((value) => value.trim().toLowerCase());
            expect(vary).toContain('accept');
        });

        it.each([
            ['text/html', 'text/html'],
            ['a browser default', BROWSER_ACCEPT],
            ['any type', '*/*'],
        ])('returns the web app to a request asking for %s', async (_label, accept) => {
            const app = await startServer(true);

            const response = await getRoot(app, accept);

            expect(response.statusCode).toBe(200);
            expect(response.headers['content-type']).toMatch(/^text\/html/);
            expect(response.body).toBe(INDEX_HTML);
        });
    });

    describe('when the server does not serve the web app', () => {
        it.each([
            ['plain text', 'text/plain'],
            ['a browser default', BROWSER_ACCEPT],
        ])('returns the banner to a request asking for %s', async (_label, accept) => {
            const app = await startServer(false);

            const response = await getRoot(app, accept);

            expect(response.statusCode).toBe(200);
            expect(response.body).toBe(ROOT_BANNER);
        });
    });
});
