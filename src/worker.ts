import { handleMcpRequest, MCP_TOOLS } from './mcp.js';
import { SAMPLE_FACTURX_CII, SAMPLE_UBL_INVOICE } from './samples.js';
import { checkSiretLive, checkSiretLocal, validateFrenchVat } from './siret.js';
import { validateInvoicePdf, validateInvoiceXml } from './validator.js';

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerEnv {
  ASSETS?: { fetch(req: Request): Promise<Response> };
  STATS_KV?: KVNamespaceLike;
  RATE_LIMIT_MAX?: string;
  RATE_LIMIT_WINDOW_MS?: string;
}

type MetricName = 'api_validate' | 'api_siret' | 'mcp_tools_call' | 'mcp_other' | 'pro_lead';
const METRIC_NAMES: MetricName[] = ['api_validate', 'api_siret', 'mcp_tools_call', 'mcp_other', 'pro_lead'];

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

async function incrementMetric(kv: KVNamespaceLike, metric: MetricName): Promise<void> {
  const day = todayKey();
  const keys = [`metric:total:${metric}`, `metric:day:${day}:${metric}`];
  await Promise.all(
    keys.map(async (key) => {
      const cur = Number((await kv.get(key)) ?? '0') || 0;
      await kv.put(key, String(cur + 1));
    }),
  );
}

function trackMetric(env: WorkerEnv, ctx: ExecutionContextLike | undefined, metric: MetricName): Promise<void> | void {
  if (!env.STATS_KV) return;
  const task = incrementMetric(env.STATS_KV, metric).catch(() => {});
  if (ctx) {
    ctx.waitUntil(task);
    return;
  }
  return task;
}

async function readStats(env: WorkerEnv) {
  const day = todayKey();
  const totals: Record<MetricName, number> = {
    api_validate: 0,
    api_siret: 0,
    mcp_tools_call: 0,
    mcp_other: 0,
    pro_lead: 0,
  };
  const today: Record<MetricName, number> = { ...totals };
  if (env.STATS_KV) {
    await Promise.all(
      METRIC_NAMES.map(async (m) => {
        const [t, d] = await Promise.all([
          env.STATS_KV!.get(`metric:total:${m}`),
          env.STATS_KV!.get(`metric:day:${day}:${m}`),
        ]);
        totals[m] = Number(t ?? '0') || 0;
        today[m] = Number(d ?? '0') || 0;
      }),
    );
  }
  return {
    service: 'verif-facturx',
    date: day,
    kv_enabled: Boolean(env.STATS_KV),
    totals,
    today,
  };
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(ip: string, env: WorkerEnv): { allowed: boolean; remaining: number } {
  const max = Number(env.RATE_LIMIT_MAX ?? 60) || 60;
  const windowMs = Number(env.RATE_LIMIT_WINDOW_MS ?? 60000) || 60000;
  const now = Date.now();
  const existing = rateBuckets.get(ip);
  if (!existing || now > existing.resetAt) {
    rateBuckets.set(ip, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: max - 1 };
  }
  if (existing.count >= max) {
    return { allowed: false, remaining: 0 };
  }
  existing.count++;
  return { allowed: true, remaining: max - existing.count };
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, Authorization',
  'X-Content-Type-Options': 'nosniff',
};

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extra,
    },
  });
}

function buildServerCard(origin: string) {
  return {
    name: 'verif-facturx',
    version: '0.1.0',
    description:
      'Validateur Factur-X (PDF/A-3 & CII) et UBL 2.1 conforme EN 16931 + regles France 2026 (mentions obligatoires, calculs HT/TVA/TTC, Luhn SIRET/SIREN, cle TVA FR et verification SIRENE live).',
    mcp_endpoint: `${origin}/mcp`,
    transport: 'streamable-http',
    tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
  };
}

function buildOpenApi(origin: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'verif-facturx API',
      version: '0.1.0',
      description: 'Validation Factur-X (PDF/A-3, CII) et UBL 2.1 (EN 16931 + France 2026) + serveur MCP.',
    },
    servers: [{ url: origin }],
    paths: {
      '/health': { get: { summary: 'Etat du service' } },
      '/api/validate': {
        post: {
          summary: 'Valide un XML Factur-X/UBL ou un PDF/A-3 Factur-X (JSON, XML brut, PDF brut ou multipart)',
        },
      },
      '/api/siret/{id}': {
        get: { summary: 'Verifie un SIRET, SIREN ou numero de TVA FR (Luhn + SIRENE live)' },
      },
      '/api/sample': {
        get: { summary: 'Retourne un exemple valide Factur-X CII ou UBL 2.1' },
      },
      '/api/stats': {
        get: { summary: 'Compteurs agreges d usage API & MCP (aucune donnee personnelle)' },
      },
      '/api/pro-lead': {
        post: { summary: 'Demande de cle API Pro / volume ou integration MCP dediee' },
      },
      '/mcp': {
        post: { summary: 'Point d entree MCP Streamable HTTP (JSON-RPC 2.0)' },
      },
    },
  };
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv = {},
  ctx?: ExecutionContextLike,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === '/health' && request.method === 'GET') {
    return json({ status: 'ok', service: 'verif-facturx', version: '0.1.0' });
  }

  if (path === '/.well-known/mcp/server-card.json' && request.method === 'GET') {
    return json(buildServerCard(url.origin));
  }

  if (path === '/openapi.json' && request.method === 'GET') {
    return json(buildOpenApi(url.origin));
  }

  if (path === '/api/sample' && request.method === 'GET') {
    const fmt = url.searchParams.get('format') === 'ubl' ? 'ubl' : 'cii';
    const xml = fmt === 'ubl' ? SAMPLE_UBL_INVOICE : SAMPLE_FACTURX_CII;
    if (url.searchParams.get('raw') === '1') {
      return new Response(xml, {
        status: 200,
        headers: { 'Content-Type': 'application/xml; charset=utf-8', ...CORS_HEADERS },
      });
    }
    return json({ format: fmt, xml });
  }

  // Rate limit sur les routes API et MCP
  if (path.startsWith('/api/') || path === '/mcp') {
    const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
    const rl = checkRateLimit(ip, env);
    if (!rl.allowed) {
      return json({ error: 'Trop de requetes. Reessayez dans une minute.' }, 429);
    }
  }

  if (path === '/api/stats' && request.method === 'GET') {
    return json(await readStats(env));
  }

  if (path === '/api/pro-lead' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        email?: string;
        volume?: string;
        use_case?: string;
        source?: string;
      };
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return json({ error: 'Adresse e-mail invalide.' }, 400);
      }
      const record = {
        email,
        volume: typeof body.volume === 'string' ? body.volume.slice(0, 64) : 'unspecified',
        use_case: typeof body.use_case === 'string' ? body.use_case.trim().slice(0, 240) : '',
        source: typeof body.source === 'string' ? body.source.trim().slice(0, 64) : 'api',
        country: request.headers.get('CF-IPCountry') ?? null,
        createdAt: new Date().toISOString(),
      };
      if (env.STATS_KV) {
        const leadKey = `lead:${record.createdAt}:${Math.random().toString(36).slice(2, 8)}`;
        await env.STATS_KV.put(leadKey, JSON.stringify(record));
      }
      await trackMetric(env, ctx, 'pro_lead');
      return json(
        { ok: true, message: 'Demande enregistree. Vous recevrez votre acces API Pro par e-mail.' },
        201,
      );
    } catch {
      return json({ error: 'Corps JSON invalide.' }, 400);
    }
  }

  if (path.startsWith('/api/siret/') && request.method === 'GET') {
    const id = decodeURIComponent(path.slice('/api/siret/'.length)).trim();
    if (!id) return json({ error: 'Identifiant manquant.' }, 400);
    const live = url.searchParams.get('live') !== 'false';
    await trackMetric(env, ctx, 'api_siret');
    if (/^[A-Za-z]{2}/.test(id)) {
      const vat = validateFrenchVat(id);
      const company = vat.siren ? (live ? await checkSiretLive(vat.siren) : checkSiretLocal(vat.siren)) : undefined;
      return json({ vat, company });
    }
    const result = live ? await checkSiretLive(id) : checkSiretLocal(id);
    return json(result);
  }

  if (path === '/api/validate' && request.method === 'POST') {
    const ct = (request.headers.get('Content-Type') ?? '').toLowerCase();
    const verifySiretLive = url.searchParams.get('verify_siret_live') === 'true';
    const france2026Rules = url.searchParams.get('france_2026_rules') !== 'false';

    try {
      if (ct.includes('application/pdf')) {
        const buf = new Uint8Array(await request.arrayBuffer());
        if (buf.byteLength > 10 * 1024 * 1024) {
          return json({ error: 'Fichier PDF trop volumineux (max 10 Mo).' }, 413);
        }
        const result = await validateInvoicePdf(buf, { verifySiretLive, france2026Rules });
        await trackMetric(env, ctx, 'api_validate');
        return json(result);
      }

      if (ct.includes('xml') || ct.includes('text/plain')) {
        const xml = await request.text();
        const result = await validateInvoiceXml(xml, { verifySiretLive, france2026Rules });
        await trackMetric(env, ctx, 'api_validate');
        return json(result);
      }

      if (ct.includes('multipart/form-data')) {
        const form = await request.formData();
        const file = form.get('file');
        const liveFlag = form.get('verify_siret_live') === 'true' || verifySiretLive;
        if (file && typeof file !== 'string') {
          const buf = new Uint8Array(await file.arrayBuffer());
          const isPdf = file.name.toLowerCase().endsWith('.pdf') || (buf[0] === 0x25 && buf[1] === 0x50);
          const result = isPdf
            ? await validateInvoicePdf(buf, { verifySiretLive: liveFlag, france2026Rules })
            : await validateInvoiceXml(new TextDecoder().decode(buf), { verifySiretLive: liveFlag, france2026Rules });
          await trackMetric(env, ctx, 'api_validate');
          return json(result);
        }
        const xmlField = form.get('xml');
        if (typeof xmlField === 'string' && xmlField.trim()) {
          const result = await validateInvoiceXml(xmlField, { verifySiretLive: liveFlag, france2026Rules });
          await trackMetric(env, ctx, 'api_validate');
          return json(result);
        }
        return json({ error: 'Aucun fichier ou champ xml fourni.' }, 400);
      }

      const body = (await request.json()) as {
        xml?: string;
        pdf_base64?: string;
        verify_siret_live?: boolean;
        france_2026_rules?: boolean;
      };
      const opts = {
        verifySiretLive: Boolean(body.verify_siret_live ?? verifySiretLive),
        france2026Rules: body.france_2026_rules !== false && france2026Rules,
      };
      if (typeof body.pdf_base64 === 'string' && body.pdf_base64.trim()) {
        const result = await validateInvoicePdf(body.pdf_base64, opts);
        await trackMetric(env, ctx, 'api_validate');
        return json(result);
      }
      if (typeof body.xml === 'string' && body.xml.trim()) {
        const result = await validateInvoiceXml(body.xml, opts);
        await trackMetric(env, ctx, 'api_validate');
        return json(result);
      }
      return json({ error: 'Fournissez xml ou pdf_base64 dans le corps JSON.' }, 400);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : 'Erreur de lecture de la requete.' }, 400);
    }
  }

  if (path === '/mcp') {
    if (request.method === 'GET') {
      return json(buildServerCard(url.origin));
    }
    if (request.method === 'POST') {
      try {
        const body = (await request.json()) as { method?: string };
        await trackMetric(env, ctx, body?.method === 'tools/call' ? 'mcp_tools_call' : 'mcp_other');
        const response = await handleMcpRequest(body);
        if (response === null) {
          return new Response(null, { status: 202, headers: CORS_HEADERS });
        }
        return json(response);
      } catch {
        return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
      }
    }
  }

  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }

  return json({ error: 'Route introuvable', endpoints: ['/health', '/api/validate', '/api/siret/:id', '/api/sample', '/api/stats', '/api/pro-lead', '/mcp', '/openapi.json'] }, 404);
}

export default {
  fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContextLike): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
