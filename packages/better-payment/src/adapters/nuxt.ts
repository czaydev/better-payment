/**
 * better-payment/nuxt: a Nuxt/Nitro (h3) event handler.
 *
 * @example
 * ```ts
 * // server/api/pay/[...path].ts
 * import { toH3Handler } from 'better-payment/nuxt';
 * import { getBetterPayment } from '~~/server/utils/payment';
 *
 * export default toH3Handler(getBetterPayment);
 * ```
 */
import { toFetchHandler, type AdapterOptions, type HandlerSource } from 'better-payment';

export type { AdapterOptions, HandlerSource };

/** The request parts exposed by h3 v2 and h3 v1 */
export interface H3EventLike {
  /** A web `Request` in h3 v2, Node's `IncomingMessage` in h3 v1 */
  req?: unknown;
  /** h3 v1 when a web request is already available */
  web?: { request: Request };
  /** h3 v1 on Node.js, and Nitro's serverless presets with a mock request */
  node?: { req: object };
}

/** The parts of Node's `IncomingMessage` the adapter uses */
interface NodeRequest extends AsyncIterable<Uint8Array> {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
  readableEnded?: boolean;
}

type H3V1Module = {
  toWebRequest?: (event: unknown) => Request;
};

let h3Module: Promise<H3V1Module> | undefined;

const isWebRequest = (req: unknown): req is Request =>
  typeof (req as Request | undefined)?.headers?.get === 'function';

/** Where h3 v1 keeps a body that was already read, parsed or buffered by a preset */
const BUFFERED_BODY_KEYS = [Symbol.for('h3RawBody'), 'rawBody', 'body', '__unenv__'];

/** The Node request of an h3 v1 event, when its body has not been read yet */
function unreadNodeRequest(event: H3EventLike): NodeRequest | undefined {
  const req = event.node?.req;
  if (!req || !(Symbol.asyncIterator in req) || (event as { _requestBody?: unknown })._requestBody)
    return undefined;
  if (BUFFERED_BODY_KEYS.some((key) => key in req)) return undefined;
  const nodeRequest = req as NodeRequest;
  return nodeRequest.readableEnded ? undefined : nodeRequest;
}

/**
 * Like h3 v1's `toWebRequest`, but the body is read on demand and can be cancelled.
 * h3's own stream buffers the whole upload, and throws outside any try/catch when it
 * is cancelled, so `maxBodySize` could not be enforced on it.
 */
function fromNodeRequest(req: NodeRequest): Request {
  const method = (req.method ?? 'GET').toUpperCase();
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  // The handler only uses the path and the query
  const url = `http://localhost${req.originalUrl ?? req.url ?? '/'}`;
  if (method === 'GET' || method === 'HEAD') return new Request(url, { method, headers });

  const chunks = req[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
    },
    { highWaterMark: 0 }
  );
  return new Request(url, { method, headers, body, duplex: 'half' } as RequestInit);
}

async function requestOf(event: H3EventLike): Promise<Request> {
  if (isWebRequest(event.req)) return event.req;
  if (event.web?.request) return event.web.request;

  const nodeRequest = unreadNodeRequest(event);
  if (nodeRequest) return fromNodeRequest(nodeRequest);

  // The body was already read or buffered: only h3 v1 knows where it is. Nuxt/Nitro
  // already provides h3, so load its converter only for that case.
  h3Module ??= import('h3') as Promise<H3V1Module>;
  const { toWebRequest } = await h3Module;
  if (toWebRequest) return toWebRequest(event);

  throw new TypeError('Unsupported h3 event: no web Request is available');
}

export function toH3Handler(
  source: HandlerSource,
  options: AdapterOptions = {}
): (event: H3EventLike) => Promise<Response> {
  const handler = toFetchHandler(source, options);
  return async (event) => handler(await requestOf(event));
}
