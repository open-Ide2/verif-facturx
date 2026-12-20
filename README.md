# verif-facturx

REST API, web UI, and Streamable HTTP **MCP server** for validating **Factur-X** (PDF/A-3 & UN/CEFACT CII) and **UBL 2.1** electronic invoices against **EN 16931** and **France 2026–2027 e-invoicing rules**.

- **Live Web UI:** https://verif-facturx.m2ftbcnnzv.workers.dev
- **MCP Endpoint (`streamable-http`):** `https://verif-facturx.m2ftbcnnzv.workers.dev/mcp`
- **Official MCP Registry:** `io.github.open-Ide2/verif-facturx`
- **MCP Server Card:** https://verif-facturx.m2ftbcnnzv.workers.dev/.well-known/mcp/server-card.json
- **OpenAPI Spec:** https://verif-facturx.m2ftbcnnzv.workers.dev/openapi.json

No invoice files are stored. Public endpoint rate limit: 60 req/min.

## What it checks

- **Formats:** Factur-X PDF/A-3 (raw or `FlateDecode` embedded XML), Factur-X CII (`CrossIndustryInvoice`), UBL 2.1 (`Invoice` / `CreditNote`).
- **EN 16931 core rules:** mandatory fields (`BT-1`..`BT-55`), line totals, VAT breakdown, HT/TVA/TTC arithmetic consistency (`BR-CO-10`..`BR-CO-16`).
- **France 2026–2027 rules:** seller & buyer SIRET/SIREN Luhn checksum, French VAT key (`FRxx + SIREN`), optional live lookup against the official French SIRENE API (`recherche-entreprises.api.gouv.fr`).

## Connect as an MCP Server

### Claude Desktop / Cursor / Windsurf / Hermes

```json
{
  "mcpServers": {
    "verif-facturx": {
      "type": "http",
      "url": "https://verif-facturx.m2ftbcnnzv.workers.dev/mcp"
    }
  }
}
```

### Available MCP Tools

| Tool | Purpose |
| --- | --- |
| `validate_facturx_xml` | Validate Factur-X CII or UBL 2.1 XML against EN 16931 + France 2026 rules |
| `validate_facturx_pdf` | Extract embedded XML from a base64 Factur-X PDF/A-3 and validate it |
| `check_siret_tva` | Validate SIRET/SIREN (Luhn), French VAT key, and optional live SIRENE status |
| `sample_facturx` | Return a valid Factur-X CII or UBL 2.1 XML sample for testing |

## REST API Examples

Validate an XML invoice:

```bash
curl -X POST https://verif-facturx.m2ftbcnnzv.workers.dev/api/validate \
  -H "Content-Type: application/xml" \
  --data-binary @facture.xml
```

Validate a Factur-X PDF/A-3:

```bash
curl -X POST https://verif-facturx.m2ftbcnnzv.workers.dev/api/validate \
  -H "Content-Type: application/pdf" \
  --data-binary @facture.pdf
```

Check a French SIRET or VAT number:

```bash
curl https://verif-facturx.m2ftbcnnzv.workers.dev/api/siret/55210055400013
```

## Local Development & Tests

```bash
npm install
npm test
npm run worker:dev
```

## Pro API / Higher Rate Limits

Need higher volume, batch validation, or dedicated deployment? Submit a request on the [web page](https://verif-facturx.m2ftbcnnzv.workers.dev) or via `POST /api/pro-lead`.

## License

MIT
