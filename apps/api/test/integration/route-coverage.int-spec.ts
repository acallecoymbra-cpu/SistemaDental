import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { IS_PUBLIC } from '../../src/auth/auth.decorators';
import { startTestApp, TEST_WEB_ORIGIN, type TestApp } from './helpers';

/**
 * F7 · API5 (autorización a nivel de función): recorre TODOS los controladores registrados.
 * - Las rutas públicas deben ser exactamente las de la lista: una ruta pública nueva obliga a
 *   cambiar esta prueba a propósito (y a revisarla).
 * - Toda ruta no pública responde 401 sin sesión, con cualquier parámetro.
 */
const EXPECTED_PUBLIC = [
  'GET /api/v1/appointments/:id',
  'GET /api/v1/availability/days',
  'GET /api/v1/availability/slots',
  'GET /api/v1/clinic',
  'GET /api/v1/health',
  'GET /api/v1/treatments',
  'POST /api/v1/appointments',
  'POST /api/v1/appointments/:id/payment-proof',
  'POST /api/v1/appointments/lookup',
  'POST /api/v1/auth/login',
];

interface Route {
  method: string;
  path: string;
  isPublic: boolean;
}

function joinPath(...parts: (string | string[] | undefined)[]): string {
  const segments = parts
    .flatMap((p) => (Array.isArray(p) ? p : [p]))
    .filter((p): p is string => typeof p === 'string' && p !== '' && p !== '/')
    .map((p) => p.replace(/^\/+|\/+$/g, ''));
  return '/' + ['api/v1', ...segments].join('/');
}

function collectRoutes(ctx: TestApp): Route[] {
  const routes: Route[] = [];
  for (const module of ctx.app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: unknown[]) => unknown) | undefined;
      if (!controller) continue;
      const classPath = Reflect.getMetadata(PATH_METADATA, controller) as string | undefined;
      const classPublic = Reflect.getMetadata(IS_PUBLIC, controller) === true;
      const proto = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const methodPath = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        if (methodPath === undefined) continue;
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
        routes.push({
          method: method!,
          path: joinPath(classPath, methodPath),
          isPublic: classPublic || Reflect.getMetadata(IS_PUBLIC, handler) === true,
        });
      }
    }
  }
  return routes;
}

describe('cobertura de autorización en todas las rutas (F7 · API5)', () => {
  let ctx: TestApp;
  let routes: Route[];

  beforeAll(async () => {
    ctx = await startTestApp();
    routes = collectRoutes(ctx);
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it('encuentra las rutas de la app (la prueba no está vacía)', () => {
    expect(routes.length).toBeGreaterThan(EXPECTED_PUBLIC.length + 10);
  });

  it('las rutas públicas son exactamente las esperadas', () => {
    const publicRoutes = routes
      .filter((r) => r.isPublic)
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect(publicRoutes).toEqual([...EXPECTED_PUBLIC].sort());
  });

  it('toda ruta no pública responde 401 sin sesión', async () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const failures: string[] = [];
    for (const route of routes.filter((r) => !r.isPublic)) {
      const url = route.path.replace(/:[A-Za-z]+/g, uuid);
      const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
      const res = await ctx.http()[method](url).set('Origin', TEST_WEB_ORIGIN).send({});
      if (res.status !== 401) failures.push(`${route.method} ${route.path} → ${res.status}`);
    }
    expect(failures).toEqual([]);
  });
});
