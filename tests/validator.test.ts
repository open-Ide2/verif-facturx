import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { handleMcpRequest } from '../src/mcp.js';
import { SAMPLE_FACTURX_CII, SAMPLE_UBL_INVOICE } from '../src/samples.js';
import { checkSiretLocal, computeFrenchVatFromSiren, validateFrenchVat } from '../src/siret.js';
import { validateInvoicePdf, validateInvoiceXml } from '../src/validator.js';
import { handleRequest } from '../src/worker.js';

test('SIRET / SIREN Luhn et cle TVA FR', () => {
  const ok = checkSiretLocal('552 100 554 00013');
  assert.equal(ok.validFormat, true);
  assert.equal(ok.validLuhn, true);
  assert.equal(ok.expectedFrenchVat, 'FR96552100554');

  const bad = checkSiretLocal('55210055400019');
  assert.equal(bad.validLuhn, false);

  assert.equal(computeFrenchVatFromSiren('732829320'), 'FR44732829320');
  assert.equal(validateFrenchVat('FR44732829320').valid, true);
  assert.equal(validateFrenchVat('FR99732829320').valid, false);
});

test('Validation Factur-X CII EN 16931 valide', async () => {
  const res = await validateInvoiceXml(SAMPLE_FACTURX_CII);
  assert.equal(res.valid, true);
  assert.equal(res.score, 100);
  assert.equal(res.format, 'factur-x-cii');
  assert.equal(res.profile, 'Factur-X EN 16931 (COMFORT)');
  assert.equal(res.invoice.totals.grandTotal, 1200);
  assert.equal(res.issues.length, 0);
});

test('Validation UBL 2.1 Invoice valide', async () => {
  const res = await validateInvoiceXml(SAMPLE_UBL_INVOICE);
  assert.equal(res.valid, true);
  assert.equal(res.score, 100);
  assert.equal(res.format, 'ubl-invoice');
  assert.equal(res.invoice.invoiceNumber, 'UBL-2026-0099');
  assert.equal(res.issues.length, 0);
});

test('Detection erreurs calculs TVA/TTC + SIRET/TVA invalides', async () => {
  const broken = SAMPLE_FACTURX_CII
    .replace('55210055400013', '55210055400019')
    .replace('FR96552100554', 'FR00552100554')
    .replace('<ram:GrandTotalAmount>1200.00</ram:GrandTotalAmount>', '<ram:GrandTotalAmount>1250.00</ram:GrandTotalAmount>');
  const res = await validateInvoiceXml(broken);
  assert.equal(res.valid, false);
  const codes = new Set(res.issues.map((i) => i.code));
  assert.ok(codes.has('FR-SIRET-SELLER'));
  assert.ok(codes.has('FR-VAT-SELLER'));
  assert.ok(codes.has('BR-CO-15'));
  assert.ok(codes.has('BR-CO-16'));
});

test('Extraction et validation PDF/A-3 Factur-X compresse FlateDecode', async () => {
  const compressed = deflateSync(Buffer.from(SAMPLE_FACTURX_CII, 'utf-8'));
  const header = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /EmbeddedFile /F (factur-x.xml) /Filter /FlateDecode >>\nstream\n',
    'latin1',
  );
  const footer = Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1');
  const fakePdf = Buffer.concat([header, compressed, footer]);

  const res = await validateInvoicePdf(fakePdf);
  assert.equal(res.valid, true);
  assert.equal(res.format, 'factur-x-pdf');
  assert.equal(res.pdfAttachmentName, 'factur-x.xml');
  assert.equal(res.invoice.invoiceNumber, 'FAC-2026-0042');
});

test('MCP JSON-RPC initialize, tools/list et tools/call', async () => {
  const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.ok(init && 'result' in init);

  const list = (await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as {
    result: { tools: Array<{ name: string }> };
  };
  assert.equal(list.result.tools.length, 4);

  const call = (await handleMcpRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'validate_facturx_xml', arguments: { xml: SAMPLE_UBL_INVOICE } },
  })) as { result: { structuredContent: { valid: boolean } } };
  assert.equal(call.result.structuredContent.valid, true);
});

test('Worker HTTP routes (/health, /api/validate, /mcp, server-card)', async () => {
  const h = await handleRequest(new Request('https://example.test/health'));
  assert.equal(h.status, 200);

  const card = await handleRequest(new Request('https://example.test/.well-known/mcp/server-card.json'));
  assert.equal(card.status, 200);
  const cardJson = (await card.json()) as { name: string; tools: unknown[] };
  assert.equal(cardJson.name, 'verif-facturx');
  assert.equal(cardJson.tools.length, 4);

  const v = await handleRequest(
    new Request('https://example.test/api/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml' },
      body: SAMPLE_FACTURX_CII,
    }),
  );
  assert.equal(v.status, 200);
  const vJson = (await v.json()) as { valid: boolean; score: number };
  assert.equal(vJson.valid, true);
  assert.equal(vJson.score, 100);
});

test('Telemetrie KV (/api/stats) et formulaire Pro (/api/pro-lead)', async () => {
  const store = new Map<string, string>();
  const mockKv = {
    async get(k: string) { return store.get(k) ?? null; },
    async put(k: string, v: string) { store.set(k, v); },
  };
  const env = { STATS_KV: mockKv };

  await handleRequest(
    new Request('https://example.test/api/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml' },
      body: SAMPLE_FACTURX_CII,
    }),
    env,
  );
  await handleRequest(
    new Request('https://example.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'check_french_siret_vat', arguments: { identifier: '55210055400013', live: false } },
      }),
    }),
    env,
  );

  const badLead = await handleRequest(
    new Request('https://example.test/api/pro-lead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email' }),
    }),
    env,
  );
  assert.equal(badLead.status, 400);

  const goodLead = await handleRequest(
    new Request('https://example.test/api/pro-lead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'dev@acme.fr', volume: 'mcp-agent', use_case: 'Batch Factur-X' }),
    }),
    env,
  );
  assert.equal(goodLead.status, 201);

  const statsRes = await handleRequest(new Request('https://example.test/api/stats'), env);
  assert.equal(statsRes.status, 200);
  const stats = (await statsRes.json()) as {
    kv_enabled: boolean;
    totals: { api_validate: number; mcp_tools_call: number; pro_lead: number };
  };
  assert.equal(stats.kv_enabled, true);
  assert.equal(stats.totals.api_validate, 1);
  assert.equal(stats.totals.mcp_tools_call, 1);
  assert.equal(stats.totals.pro_lead, 1);
  assert.ok([...store.keys()].some((k) => k.startsWith('lead:')));
});
