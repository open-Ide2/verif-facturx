import { SAMPLE_FACTURX_CII, SAMPLE_UBL_INVOICE } from './samples.js';
import { checkSiretLive, checkSiretLocal, validateFrenchVat } from './siret.js';
import { validateInvoicePdf, validateInvoiceXml } from './validator.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const SERVER_INFO = {
  name: 'verif-facturx',
  version: '0.1.0',
};

export const MCP_TOOLS = [
  {
    name: 'validate_facturx_xml',
    description:
      'Valide une facture XML Factur-X (UN/CEFACT CII) ou UBL 2.1 (Invoice/CreditNote) selon EN 16931 et les regles France 2026 (mentions obligatoires, calculs HT/TVA/TTC, Luhn SIRET/SIREN, cle TVA FR).',
    inputSchema: {
      type: 'object',
      properties: {
        xml: { type: 'string', description: 'Contenu XML complet de la facture.' },
        verify_siret_live: {
          type: 'boolean',
          description: 'Interroge en plus l API officielle Recherche d Entreprises (data.gouv.fr) pour verifier l existence et l etat actif des SIRET/SIREN.',
          default: false,
        },
        france_2026_rules: {
          type: 'boolean',
          description: 'Active les controles specifiques reforme e-invoicing France 2026 (SIRET acheteur, etc.).',
          default: true,
        },
      },
      required: ['xml'],
    },
  },
  {
    name: 'validate_facturx_pdf',
    description:
      'Extrait le XML embarque (factur-x.xml / ZUGFeRD / UBL) d un PDF/A-3 encode en base64 et execute la validation EN 16931 + France 2026.',
    inputSchema: {
      type: 'object',
      properties: {
        pdf_base64: { type: 'string', description: 'Fichier PDF Factur-X encode en base64.' },
        verify_siret_live: { type: 'boolean', default: false },
        france_2026_rules: { type: 'boolean', default: true },
      },
      required: ['pdf_base64'],
    },
  },
  {
    name: 'check_siret_tva',
    description:
      'Verifie un SIRET (14 chiffres), un SIREN (9 chiffres) ou un numero de TVA intracommunautaire FR (Luhn, cle TVA, et verification live SIRENE optionnelle).',
    inputSchema: {
      type: 'object',
      properties: {
        identifier: { type: 'string', description: 'SIRET, SIREN ou numero de TVA FR.' },
        live: { type: 'boolean', description: 'Interroger la base SIRENE officielle (data.gouv.fr).', default: true },
      },
      required: ['identifier'],
    },
  },
  {
    name: 'sample_facturx',
    description: 'Retourne un exemple valide de facture XML Factur-X (CII EN 16931) ou UBL 2.1 pour tests et integration.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['cii', 'ubl'], default: 'cii' },
      },
    },
  },
];

function ok(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function err(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export async function handleMcpRequest(body: unknown): Promise<Record<string, unknown> | null> {
  const req = body as JsonRpcRequest;
  if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
    return err(null, -32600, 'Invalid JSON-RPC request');
  }
  const id = req.id ?? null;

  if (req.method === 'notifications/initialized') {
    return null;
  }

  if (req.method === 'initialize') {
    return ok(id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
  }

  if (req.method === 'ping') {
    return ok(id, {});
  }

  if (req.method === 'tools/list') {
    return ok(id, { tools: MCP_TOOLS });
  }

  if (req.method === 'tools/call') {
    const params = (req.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    const name = params.name;
    const args = params.arguments ?? {};

    try {
      if (name === 'validate_facturx_xml') {
        const xml = typeof args.xml === 'string' ? args.xml : '';
        if (!xml) return err(id, -32602, 'Parametre xml requis');
        const res = await validateInvoiceXml(xml, {
          verifySiretLive: Boolean(args.verify_siret_live),
          france2026Rules: args.france_2026_rules !== false,
        });
        return ok(id, {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        });
      }

      if (name === 'validate_facturx_pdf') {
        const pdfBase64 = typeof args.pdf_base64 === 'string' ? args.pdf_base64 : '';
        if (!pdfBase64) return err(id, -32602, 'Parametre pdf_base64 requis');
        const res = await validateInvoicePdf(pdfBase64, {
          verifySiretLive: Boolean(args.verify_siret_live),
          france2026Rules: args.france_2026_rules !== false,
        });
        return ok(id, {
          content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
          structuredContent: res,
          isError: false,
        });
      }

      if (name === 'check_siret_tva') {
        const identifier = typeof args.identifier === 'string' ? args.identifier.trim() : '';
        if (!identifier) return err(id, -32602, 'Parametre identifier requis');
        const live = args.live !== false;
        if (/^[A-Za-z]{2}/.test(identifier)) {
          const vat = validateFrenchVat(identifier);
          const siretInfo = vat.siren ? (live ? await checkSiretLive(vat.siren) : checkSiretLocal(vat.siren)) : undefined;
          const payload = { vat, company: siretInfo };
          return ok(id, {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
          });
        }
        const payload = live ? await checkSiretLive(identifier) : checkSiretLocal(identifier);
        return ok(id, {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        });
      }

      if (name === 'sample_facturx') {
        const fmt = args.format === 'ubl' ? 'ubl' : 'cii';
        const xml = fmt === 'ubl' ? SAMPLE_UBL_INVOICE : SAMPLE_FACTURX_CII;
        return ok(id, {
          content: [{ type: 'text', text: xml }],
          structuredContent: { format: fmt, xml },
        });
      }

      return err(id, -32601, `Outil inconnu : ${String(name)}`);
    } catch (e) {
      return err(id, -32603, e instanceof Error ? e.message : 'Erreur interne');
    }
  }

  return err(id, -32601, `Methode MCP non supportee : ${req.method}`);
}
