import type {
    FastifyBaseLogger,
    FastifyInstance,
    FastifyTypeProvider,
    RawReplyDefaultExpression,
    RawRequestDefaultExpression,
    RawServerBase,
} from 'fastify';

export const ROOT_BANNER = 'Welcome to HappyHerd Server!';

// The apps recognize a server by requesting `/` as plain text and checking for
// the banner. When the server also serves the web app, a request for plain text
// that does not ask for HTML still gets the banner; browsers get the web app.
export function enableRootBanner<
    RawServer extends RawServerBase,
    RawRequest extends RawRequestDefaultExpression<RawServer>,
    RawReply extends RawReplyDefaultExpression<RawServer>,
    Logger extends FastifyBaseLogger,
    TypeProvider extends FastifyTypeProvider,
>(
    app: FastifyInstance<RawServer, RawRequest, RawReply, Logger, TypeProvider>,
    servesWebApp: boolean,
): void {
    if (!servesWebApp) {
        app.get('/', function (request, reply) {
            reply.send(ROOT_BANNER);
        });
        return;
    }
    app.addHook('onRequest', async (request, reply) => {
        if (request.method !== 'GET' || request.url.split('?')[0] !== '/') return;
        const mediaTypes = (request.headers.accept ?? '')
            .split(',')
            .map((part) => part.split(';')[0].trim().toLowerCase());
        if (mediaTypes.includes('text/plain') && !mediaTypes.includes('text/html')) {
            reply.header('vary', 'Accept');
            return reply.type('text/plain; charset=utf-8').send(ROOT_BANNER);
        }
    });
}
