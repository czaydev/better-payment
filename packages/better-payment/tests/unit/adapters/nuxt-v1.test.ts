import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, eventHandler, readBody, toNodeListener } from 'h3-v1';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The adapter loads the app's own h3: here v1, as in Nuxt 3 and 4
vi.mock('h3', () => vi.importActual('h3-v1'));

import { toH3Handler, type AdapterOptions, type HandlerSource } from 'better-payment/nuxt';

describe('Nuxt/Nitro on h3 v1 and Node.js', () => {
  let server: ReturnType<typeof createServer>;

  afterEach(() => new Promise((resolve) => server.close(resolve)));

  async function serve(
    handle: (request: unknown) => Promise<unknown>,
    options?: AdapterOptions,
    middleware?: Parameters<typeof eventHandler>[0]
  ) {
    const handler = toH3Handler({ handle } as unknown as HandlerSource, options);
    const app = createApp();
    if (middleware) app.use(eventHandler(middleware));
    server = createServer(toNodeListener(app.use(eventHandler(handler))));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  }

  it('passes a form-urlencoded callback to the handler as raw text', async () => {
    const handle = vi.fn(async () => ({ status: 200, headers: {}, body: 'OK' }));
    const origin = await serve(handle);

    const response = await fetch(`${origin}/api/pay/paytr/callback`, {
      method: 'POST',
      body: new URLSearchParams({ merchant_oid: 'order-1', status: 'success' }),
    });

    expect(await response.text()).toBe('OK');
    expect(handle).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: expect.stringMatching(/\/api\/pay\/paytr\/callback$/),
        body: 'merchant_oid=order-1&status=success',
      })
    );
  });

  it('handles requests without a body', async () => {
    const origin = await serve(async () => ({ status: 200, headers: {}, body: { ok: true } }));

    const response = await fetch(`${origin}/api/pay/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('uses a body that a middleware already read', async () => {
    const handle = vi.fn(async () => ({ status: 200, headers: {}, body: 'OK' }));
    const origin = await serve(handle, {}, async (event) => {
      await readBody(event);
    });

    await fetch(`${origin}/api/pay/paytr/callback`, {
      method: 'POST',
      body: new URLSearchParams({ merchant_oid: 'order-1' }),
    });

    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ body: 'merchant_oid=order-1' }));
  });

  it.each(['chunked', 'with a content-length'])(
    'stops reading a %s body above maxBodySize and keeps serving',
    async (kind) => {
      const handle = vi.fn(async () => ({ status: 200, headers: {}, body: 'OK' }));
      const origin = await serve(handle, { maxBodySize: 1024 });
      const chunk = Buffer.alloc(64 * 1024, 'x');
      const chunkCount = 16;

      const status = await new Promise((resolve, reject) => {
        const req = request(`${origin}/api/pay/paytr/callback`, {
          method: 'POST',
          headers: kind === 'chunked' ? {} : { 'content-length': chunk.length * chunkCount },
        });
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        for (let i = 0; i < chunkCount; i++) req.write(chunk);
        req.end();
      });

      expect(status).toBe(413);
      expect(handle).not.toHaveBeenCalled();
      expect((await fetch(`${origin}/api/pay/health`)).status).toBe(200);
    }
  );
});
