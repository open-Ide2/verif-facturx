/**
 * Extracteur XML embarque dans un PDF/A-3 Factur-X (ou ZUGFeRD / XRechnung).
 * Compatible Node.js >=20 et Cloudflare Workers (DecompressionStream Web standard).
 */

export interface PdfExtractResult {
  ok: boolean;
  xml?: string;
  attachmentName?: string;
  isPdf: boolean;
  error?: string;
}

const KNOWN_FILENAMES = [
  'factur-x.xml',
  'zugferd-invoice.xml',
  'ZUGFeRD-invoice.xml',
  'xrechnung.xml',
  'order-x.xml',
];

async function inflateZlib(bytes: Uint8Array): Promise<Uint8Array | null> {
  for (const format of ['deflate', 'deflate-raw'] as const) {
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      void writer.write(copy).then(() => writer.close()).catch(() => {});
      const reader = ds.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      if (out.byteLength > 0) return out;
    } catch {
      // try next format
    }
  }
  return null;
}

function looksLikeInvoiceXml(text: string): boolean {
  const head = text.slice(0, 1200);
  return (
    head.includes('CrossIndustryInvoice') ||
    head.includes('<Invoice') ||
    head.includes(':Invoice') ||
    head.includes('<CreditNote') ||
    head.includes(':CreditNote')
  );
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, start = 0): number {
  outer: for (let i = start; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export function base64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const bin = atob(cleaned);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function extractFacturxFromPdf(pdfBytes: Uint8Array): Promise<PdfExtractResult> {
  const latin1 = new TextDecoder('latin1').decode(pdfBytes);
  if (!latin1.startsWith('%PDF-')) {
    return { ok: false, isPdf: false, error: 'Le fichier ne commence pas par %PDF-.' };
  }

  let attachmentName: string | undefined;
  for (const name of KNOWN_FILENAMES) {
    if (latin1.toLowerCase().includes(name.toLowerCase())) {
      attachmentName = name;
      break;
    }
  }

  const encoder = new TextEncoder();
  const decoderUtf8 = new TextDecoder('utf-8', { fatal: false });
  const streamMarker = encoder.encode('stream');
  const endstreamMarker = encoder.encode('endstream');

  let pos = 0;
  while (pos < pdfBytes.length) {
    const sIdx = indexOfBytes(pdfBytes, streamMarker, pos);
    if (sIdx === -1) break;

    if (sIdx >= 3 && latin1.slice(sIdx - 3, sIdx) === 'end') {
      pos = sIdx + 6;
      continue;
    }

    let dataStart = sIdx + 6;
    if (pdfBytes[dataStart] === 0x0d && pdfBytes[dataStart + 1] === 0x0a) {
      dataStart += 2;
    } else if (pdfBytes[dataStart] === 0x0a) {
      dataStart += 1;
    } else {
      pos = sIdx + 6;
      continue;
    }

    const eIdx = indexOfBytes(pdfBytes, endstreamMarker, dataStart);
    if (eIdx === -1) break;

    let dataEnd = eIdx;
    while (dataEnd > dataStart && (pdfBytes[dataEnd - 1] === 0x0a || pdfBytes[dataEnd - 1] === 0x0d)) {
      dataEnd--;
    }

    const slice = pdfBytes.subarray(dataStart, dataEnd);
    pos = eIdx + 9;

    if (slice.byteLength < 40) continue;

    const rawText = decoderUtf8.decode(slice);
    if (looksLikeInvoiceXml(rawText)) {
      return {
        ok: true,
        isPdf: true,
        xml: rawText.trim(),
        attachmentName: attachmentName ?? 'factur-x.xml',
      };
    }

    const headerWindow = latin1.slice(Math.max(0, sIdx - 400), sIdx);
    if (headerWindow.includes('FlateDecode') || slice[0] === 0x78) {
      const inflated = await inflateZlib(slice);
      if (inflated) {
        const text = decoderUtf8.decode(inflated);
        if (looksLikeInvoiceXml(text)) {
          return {
            ok: true,
            isPdf: true,
            xml: text.trim(),
            attachmentName: attachmentName ?? 'factur-x.xml',
          };
        }
      }
    }
  }

  return {
    ok: false,
    isPdf: true,
    attachmentName,
    error: 'Aucun flux XML Factur-X (CII) ou UBL embarque trouve dans ce PDF.',
  };
}
