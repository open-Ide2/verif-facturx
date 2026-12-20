import { base64ToBytes, extractFacturxFromPdf } from './pdf-extract.js';
import { checkSiretLive, checkSiretLocal, normalizeDigits, validateFrenchVat } from './siret.js';
import type {
  ExtractedInvoice,
  InvoiceFormat,
  InvoiceLine,
  PartyInfo,
  SiretLiveResult,
  ValidateOptions,
  ValidationIssue,
  ValidationResult,
  VatBreakdown,
} from './types.js';
import { parseXml, pathAll, pathNode, pathText, type XmlNode } from './xml-parser.js';

const VALID_TYPE_CODES = new Set(['380', '381', '384', '386', '389', '393', '751', '261']);
const TOLERANCE = 0.02;

function parseNum(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v.replace(',', '.').trim());
  return Number.isFinite(n) ? n : undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function approxEqual(a: number, b: number, tol = TOLERANCE): boolean {
  return Math.abs(a - b) <= tol;
}

function normalizeDate(raw: string | undefined): { valid: boolean; iso?: string } {
  if (!raw) return { valid: false };
  const clean = raw.trim();
  if (/^\d{8}$/.test(clean)) {
    const y = clean.slice(0, 4);
    const m = clean.slice(4, 6);
    const d = clean.slice(6, 8);
    const iso = `${y}-${m}-${d}`;
    return { valid: isValidIsoDate(iso), iso };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    return { valid: isValidIsoDate(clean), iso: clean };
  }
  return { valid: false };
}

function isValidIsoDate(iso: string): boolean {
  const dt = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return false;
  return dt.toISOString().slice(0, 10) === iso;
}

function detectProfile(guidelineId: string | undefined): string {
  if (!guidelineId) return 'inconnu';
  const g = guidelineId.toLowerCase();
  if (g.includes('peppol')) return 'Peppol BIS Billing 3.0 (EN 16931)';
  if (g.includes('xrechnung')) return 'XRechnung (EN 16931)';
  if (g.includes('extended')) return 'Factur-X EXTENDED';
  if (g.includes('basicwl')) return 'Factur-X BASIC WL';
  if (g.includes('basic')) return 'Factur-X BASIC';
  if (g.includes('minimum')) return 'Factur-X MINIMUM';
  if (g.includes('en16931')) return 'Factur-X EN 16931 (COMFORT)';
  return guidelineId;
}

function extractPartyIds(legalId: string | undefined, globalId: string | undefined): { siret?: string; siren?: string } {
  const candidate = normalizeDigits(legalId ?? globalId ?? '');
  if (/^\d{14}$/.test(candidate)) {
    return { siret: candidate, siren: candidate.slice(0, 9) };
  }
  if (/^\d{9}$/.test(candidate)) {
    return { siren: candidate };
  }
  return {};
}

function extractCii(root: XmlNode): { invoice: ExtractedInvoice; profile: string } {
  const guideline = pathText(
    root,
    'ExchangedDocumentContext/GuidelineSpecifiedDocumentContextParameter/ID',
  );
  const doc = pathNode(root, 'ExchangedDocument');
  const tx = pathNode(root, 'SupplyChainTradeTransaction');
  const agreement = pathNode(tx, 'ApplicableHeaderTradeAgreement');
  const settlement = pathNode(tx, 'ApplicableHeaderTradeSettlement');
  const summation = pathNode(settlement, 'SpecifiedTradeSettlementHeaderMonetarySummation');

  const extractParty = (partyNode: XmlNode | undefined): PartyInfo => {
    const legalId = pathText(partyNode, 'SpecifiedLegalOrganization/ID');
    const globalId = pathText(partyNode, 'GlobalID') ?? pathText(partyNode, 'ID');
    const ids = extractPartyIds(legalId, globalId);
    const taxRegs = pathAll(partyNode, 'SpecifiedTaxRegistration');
    let vatId: string | undefined;
    for (const tr of taxRegs) {
      const idNode = pathNode(tr, 'ID');
      if (idNode?.attrs.schemeID === 'VA' || !vatId) {
        vatId = idNode?.text.trim() || vatId;
      }
    }
    return {
      name: pathText(partyNode, 'Name'),
      ...ids,
      vatId,
      country: pathText(partyNode, 'PostalTradeAddress/CountryID'),
      city: pathText(partyNode, 'PostalTradeAddress/CityName'),
      postalCode: pathText(partyNode, 'PostalTradeAddress/PostcodeCode'),
    };
  };

  const vatBreakdowns: VatBreakdown[] = pathAll(settlement, 'ApplicableTradeTax').map((n) => ({
    categoryCode: pathText(n, 'CategoryCode'),
    rate: parseNum(pathText(n, 'RateApplicablePercent')),
    basisAmount: parseNum(pathText(n, 'BasisAmount')),
    taxAmount: parseNum(pathText(n, 'CalculatedAmount')),
  }));

  const lines: InvoiceLine[] = pathAll(tx, 'IncludedSupplyChainTradeLineItem').map((ln) => ({
    id: pathText(ln, 'AssociatedDocumentLineDocument/LineID'),
    name: pathText(ln, 'SpecifiedTradeProduct/Name'),
    quantity: parseNum(pathText(ln, 'SpecifiedLineTradeDelivery/BilledQuantity')),
    unitPrice: parseNum(pathText(ln, 'SpecifiedLineTradeAgreement/NetPriceProductTradePrice/ChargeAmount')),
    lineTotal: parseNum(pathText(ln, 'SpecifiedLineTradeSettlement/SpecifiedTradeSettlementLineMonetarySummation/LineTotalAmount')),
    vatRate: parseNum(pathText(ln, 'SpecifiedLineTradeSettlement/ApplicableTradeTax/RateApplicablePercent')),
  }));

  const invoice: ExtractedInvoice = {
    invoiceNumber: pathText(doc, 'ID'),
    issueDate: pathText(doc, 'IssueDateTime/DateTimeString'),
    dueDate: pathText(settlement, 'SpecifiedTradePaymentTerms/DueDateDateTime/DateTimeString'),
    typeCode: pathText(doc, 'TypeCode'),
    currency: pathText(settlement, 'InvoiceCurrencyCode'),
    buyerReference: pathText(agreement, 'BuyerReference'),
    seller: extractParty(pathNode(agreement, 'SellerTradeParty')),
    buyer: extractParty(pathNode(agreement, 'BuyerTradeParty')),
    totals: {
      lineTotal: parseNum(pathText(summation, 'LineTotalAmount')),
      allowanceTotal: parseNum(pathText(summation, 'AllowanceTotalAmount')),
      chargeTotal: parseNum(pathText(summation, 'ChargeTotalAmount')),
      taxBasisTotal: parseNum(pathText(summation, 'TaxBasisTotalAmount')),
      taxTotal: parseNum(pathText(summation, 'TaxTotalAmount')),
      grandTotal: parseNum(pathText(summation, 'GrandTotalAmount')),
      prepaidAmount: parseNum(pathText(summation, 'TotalPrepaidAmount')),
      duePayable: parseNum(pathText(summation, 'DuePayableAmount')),
    },
    vatBreakdowns,
    lines,
  };

  return { invoice, profile: detectProfile(guideline) };
}

function extractUbl(root: XmlNode, isCreditNote: boolean): { invoice: ExtractedInvoice; profile: string } {
  const guideline = pathText(root, 'CustomizationID') ?? pathText(root, 'ProfileID');

  const extractParty = (partyNode: XmlNode | undefined): PartyInfo => {
    const legalId = pathText(partyNode, 'PartyLegalEntity/CompanyID');
    const globalId = pathText(partyNode, 'EndpointID') ?? pathText(partyNode, 'PartyIdentification/ID');
    const ids = extractPartyIds(legalId, globalId);
    return {
      name: pathText(partyNode, 'PartyLegalEntity/RegistrationName') ?? pathText(partyNode, 'PartyName/Name'),
      ...ids,
      vatId: pathText(partyNode, 'PartyTaxScheme/CompanyID'),
      country: pathText(partyNode, 'PostalAddress/Country/IdentificationCode'),
      city: pathText(partyNode, 'PostalAddress/CityName'),
      postalCode: pathText(partyNode, 'PostalAddress/PostalZone'),
    };
  };

  const vatBreakdowns: VatBreakdown[] = pathAll(root, 'TaxTotal/TaxSubtotal').map((n) => ({
    categoryCode: pathText(n, 'TaxCategory/ID'),
    rate: parseNum(pathText(n, 'TaxCategory/Percent')),
    basisAmount: parseNum(pathText(n, 'TaxableAmount')),
    taxAmount: parseNum(pathText(n, 'TaxAmount')),
  }));

  const lineTag = isCreditNote ? 'CreditNoteLine' : 'InvoiceLine';
  const qtyTag = isCreditNote ? 'CreditedQuantity' : 'InvoicedQuantity';
  const lines: InvoiceLine[] = pathAll(root, lineTag).map((ln) => ({
    id: pathText(ln, 'ID'),
    name: pathText(ln, 'Item/Name'),
    quantity: parseNum(pathText(ln, qtyTag)),
    unitPrice: parseNum(pathText(ln, 'Price/PriceAmount')),
    lineTotal: parseNum(pathText(ln, 'LineExtensionAmount')),
    vatRate: parseNum(pathText(ln, 'Item/ClassifiedTaxCategory/Percent')),
  }));

  const monetary = pathNode(root, 'LegalMonetaryTotal');
  const invoice: ExtractedInvoice = {
    invoiceNumber: pathText(root, 'ID'),
    issueDate: pathText(root, 'IssueDate'),
    dueDate: pathText(root, 'DueDate') ?? pathText(root, 'PaymentMeans/PaymentDueDate'),
    typeCode: pathText(root, isCreditNote ? 'CreditNoteTypeCode' : 'InvoiceTypeCode') ?? (isCreditNote ? '381' : '380'),
    currency: pathText(root, 'DocumentCurrencyCode'),
    buyerReference: pathText(root, 'BuyerReference'),
    seller: extractParty(pathNode(root, 'AccountingSupplierParty/Party')),
    buyer: extractParty(pathNode(root, 'AccountingCustomerParty/Party')),
    totals: {
      lineTotal: parseNum(pathText(monetary, 'LineExtensionAmount')),
      allowanceTotal: parseNum(pathText(monetary, 'AllowanceTotalAmount')),
      chargeTotal: parseNum(pathText(monetary, 'ChargeTotalAmount')),
      taxBasisTotal: parseNum(pathText(monetary, 'TaxExclusiveAmount')),
      taxTotal: parseNum(pathText(root, 'TaxTotal/TaxAmount')),
      grandTotal: parseNum(pathText(monetary, 'TaxInclusiveAmount')),
      prepaidAmount: parseNum(pathText(monetary, 'PrepaidAmount')),
      duePayable: parseNum(pathText(monetary, 'PayableAmount')),
    },
    vatBreakdowns,
    lines,
  };

  return { invoice, profile: detectProfile(guideline) };
}

function emptyInvoice(): ExtractedInvoice {
  return { seller: {}, buyer: {}, totals: {}, vatBreakdowns: [], lines: [] };
}

export async function validateInvoiceXml(
  xml: string,
  options: ValidateOptions = {},
  overrideFormat?: InvoiceFormat,
  pdfAttachmentName?: string,
): Promise<ValidationResult> {
  const issues: ValidationIssue[] = [];
  let checksRun = 0;
  const add = (issue: ValidationIssue) => issues.push(issue);

  checksRun++;
  const parsed = parseXml(xml);
  if (!parsed.root) {
    add({
      code: 'XML-01',
      severity: 'error',
      message: parsed.error ?? 'XML invalide.',
    });
    return finalize(overrideFormat ?? 'unknown', 'inconnu', emptyInvoice(), issues, checksRun, pdfAttachmentName);
  }

  const rootName = parsed.root.localName;
  let format: InvoiceFormat = 'unknown';
  let extracted: { invoice: ExtractedInvoice; profile: string };

  checksRun++;
  if (rootName === 'CrossIndustryInvoice') {
    format = overrideFormat ?? 'factur-x-cii';
    extracted = extractCii(parsed.root);
  } else if (rootName === 'Invoice') {
    format = overrideFormat ?? 'ubl-invoice';
    extracted = extractUbl(parsed.root, false);
  } else if (rootName === 'CreditNote') {
    format = overrideFormat ?? 'ubl-creditnote';
    extracted = extractUbl(parsed.root, true);
  } else {
    add({
      code: 'FMT-01',
      severity: 'error',
      message: `Element racine <${rootName}> non reconnu. Attendu : CrossIndustryInvoice (Factur-X CII), Invoice ou CreditNote (UBL 2.1).`,
    });
    return finalize('unknown', 'inconnu', emptyInvoice(), issues, checksRun, pdfAttachmentName);
  }

  const { invoice, profile } = extracted;
  const fr2026 = options.france2026Rules ?? true;

  // 1. Mentions obligatoires EN 16931 (BR-01 .. BR-15)
  checksRun++;
  if (!invoice.invoiceNumber) {
    add({ code: 'BR-02', severity: 'error', field: 'invoiceNumber', message: 'Numero de facture manquant (BT-1).' });
  }

  checksRun++;
  const issueDateCheck = normalizeDate(invoice.issueDate);
  if (!invoice.issueDate) {
    add({ code: 'BR-03', severity: 'error', field: 'issueDate', message: 'Date de facture manquante (BT-2).' });
  } else if (!issueDateCheck.valid) {
    add({ code: 'BR-03', severity: 'error', field: 'issueDate', message: 'Date de facture invalide.', actual: invoice.issueDate });
  } else {
    invoice.issueDate = issueDateCheck.iso;
  }

  if (invoice.dueDate) {
    checksRun++;
    const dueCheck = normalizeDate(invoice.dueDate);
    if (!dueCheck.valid) {
      add({ code: 'BT-09', severity: 'warning', field: 'dueDate', message: 'Date d echeance mal formatee.', actual: invoice.dueDate });
    } else {
      invoice.dueDate = dueCheck.iso;
    }
  }

  checksRun++;
  if (!invoice.typeCode) {
    add({ code: 'BR-04', severity: 'error', field: 'typeCode', message: 'Code type de facture manquant (BT-3, ex. 380).' });
  } else if (!VALID_TYPE_CODES.has(invoice.typeCode)) {
    add({ code: 'BR-04', severity: 'warning', field: 'typeCode', message: `Code type inhabituel (${invoice.typeCode}). Attendu : 380 (facture), 381 (avoir), 384, 386, 389.` });
  }

  checksRun++;
  if (!invoice.currency || !/^[A-Z]{3}$/.test(invoice.currency)) {
    add({ code: 'BR-05', severity: 'error', field: 'currency', message: 'Code devise ISO 4217 manquant ou invalide (BT-5, ex. EUR).', actual: invoice.currency });
  }

  checksRun++;
  if (!invoice.seller.name) {
    add({ code: 'BR-06', severity: 'error', field: 'seller.name', message: 'Nom du vendeur manquant (BT-27).' });
  }
  checksRun++;
  if (!invoice.buyer.name) {
    add({ code: 'BR-07', severity: 'error', field: 'buyer.name', message: 'Nom de l acheteur manquant (BT-44).' });
  }
  checksRun++;
  if (!invoice.seller.country || !/^[A-Z]{2}$/.test(invoice.seller.country)) {
    add({ code: 'BR-09', severity: 'error', field: 'seller.country', message: 'Code pays vendeur ISO 3166-1 manquant ou invalide (BT-40).', actual: invoice.seller.country });
  }
  checksRun++;
  if (!invoice.buyer.country || !/^[A-Z]{2}$/.test(invoice.buyer.country)) {
    add({ code: 'BR-11', severity: 'error', field: 'buyer.country', message: 'Code pays acheteur ISO 3166-1 manquant ou invalide (BT-55).', actual: invoice.buyer.country });
  }

  // 2. Controles SIRET / SIREN & TVA (local + France 2026)
  const checkPartyIds = (role: 'seller' | 'buyer', party: PartyInfo) => {
    const label = role === 'seller' ? 'vendeur' : 'acheteur';
    const idVal = party.siret ?? party.siren;
    if (idVal) {
      checksRun++;
      const res = checkSiretLocal(idVal);
      if (!res.validLuhn) {
        add({
          code: role === 'seller' ? 'FR-SIRET-SELLER' : 'FR-SIRET-BUYER',
          severity: 'error',
          field: `${role}.${res.type === 'siret' ? 'siret' : 'siren'}`,
          message: `Le ${res.type.toUpperCase()} ${label} (${idVal}) echoue au controle Luhn.`,
          actual: idVal,
        });
      }
    } else if (fr2026 && party.country === 'FR') {
      checksRun++;
      add({
        code: role === 'seller' ? 'FR-2026-SELLER-ID' : 'FR-2026-BUYER-ID',
        severity: role === 'seller' ? 'error' : 'warning',
        field: `${role}.siret`,
        message: `SIRET/SIREN ${label} absent (obligatoire pour la facturation electronique B2B France 2026).`,
      });
    }

    if (party.vatId) {
      checksRun++;
      const vatCheck = validateFrenchVat(party.vatId);
      if (!vatCheck.valid) {
        add({
          code: role === 'seller' ? 'FR-VAT-SELLER' : 'FR-VAT-BUYER',
          severity: 'error',
          field: `${role}.vatId`,
          message: `TVA intracommunautaire ${label} invalide : ${vatCheck.reason ?? ''}`,
          expected: vatCheck.expected,
          actual: party.vatId,
        });
      } else if (vatCheck.isFrench && vatCheck.siren && party.siren && vatCheck.siren !== party.siren) {
        add({
          code: role === 'seller' ? 'FR-VAT-MATCH-SELLER' : 'FR-VAT-MATCH-BUYER',
          severity: 'error',
          field: `${role}.vatId`,
          message: `Incoherence entre le SIREN (${party.siren}) et la TVA FR (${party.vatId}) du ${label}.`,
          expected: party.siren,
          actual: vatCheck.siren,
        });
      }
    } else if (role === 'seller' && (invoice.totals.taxTotal ?? 0) > 0) {
      checksRun++;
      add({
        code: 'BR-CO-09',
        severity: 'warning',
        field: 'seller.vatId',
        message: 'TVA facturee > 0 mais numero de TVA vendeur (BT-31) absent.',
      });
    }
  };

  checkPartyIds('seller', invoice.seller);
  checkPartyIds('buyer', invoice.buyer);

  // 3. Controles arithmetiques EN 16931 (BR-CO-10 .. BR-CO-16)
  const t = invoice.totals;
  checksRun++;
  if (t.taxBasisTotal === undefined) {
    add({ code: 'BR-13', severity: 'error', field: 'totals.taxBasisTotal', message: 'Total HT (BT-109) manquant.' });
  }
  checksRun++;
  if (t.grandTotal === undefined) {
    add({ code: 'BR-14', severity: 'error', field: 'totals.grandTotal', message: 'Total TTC (BT-112) manquant.' });
  }
  checksRun++;
  if (t.duePayable === undefined) {
    add({ code: 'BR-15', severity: 'error', field: 'totals.duePayable', message: 'Net a payer (BT-115) manquant.' });
  }

  // Lignes vs LineTotalAmount (BR-CO-10)
  if (invoice.lines.length > 0) {
    let sumLines = 0;
    for (const ln of invoice.lines) {
      if (ln.quantity !== undefined && ln.unitPrice !== undefined && ln.lineTotal !== undefined) {
        checksRun++;
        const expectedLine = round2(ln.quantity * ln.unitPrice);
        if (!approxEqual(expectedLine, ln.lineTotal, 0.05)) {
          add({
            code: 'BR-LINE-CALC',
            severity: 'warning',
            field: `lines[${ln.id ?? '?'}].lineTotal`,
            message: `Ligne ${ln.id ?? '?'}: quantite (${ln.quantity}) x PU (${ln.unitPrice}) != total ligne (${ln.lineTotal}) (remise/frais de ligne possible).`,
            expected: expectedLine.toFixed(2),
            actual: ln.lineTotal.toFixed(2),
          });
        }
      }
      if (ln.lineTotal !== undefined) sumLines += ln.lineTotal;
    }
    if (t.lineTotal !== undefined) {
      checksRun++;
      if (!approxEqual(sumLines, t.lineTotal)) {
        add({
          code: 'BR-CO-10',
          severity: 'error',
          field: 'totals.lineTotal',
          message: 'La somme des montants nets de lignes ne correspond pas au total lignes HT (BT-106).',
          expected: round2(sumLines).toFixed(2),
          actual: t.lineTotal.toFixed(2),
        });
      }
    }
  }

  // TaxBasisTotal = LineTotal - AllowanceTotal + ChargeTotal (BR-CO-13)
  if (t.lineTotal !== undefined && t.taxBasisTotal !== undefined) {
    checksRun++;
    const expectedBasis = round2(t.lineTotal - (t.allowanceTotal ?? 0) + (t.chargeTotal ?? 0));
    if (!approxEqual(expectedBasis, t.taxBasisTotal)) {
      add({
        code: 'BR-CO-13',
        severity: 'error',
        field: 'totals.taxBasisTotal',
        message: 'Total HT (BT-109) incoherent avec Total lignes - remises + frais.',
        expected: expectedBasis.toFixed(2),
        actual: t.taxBasisTotal.toFixed(2),
      });
    }
  }

  // Ventilation TVA (BR-CO-14 & calcul par taux)
  if (invoice.vatBreakdowns.length > 0) {
    let sumTax = 0;
    let sumBasis = 0;
    for (let i = 0; i < invoice.vatBreakdowns.length; i++) {
      const vb = invoice.vatBreakdowns[i];
      if (!vb) continue;
      if (vb.basisAmount !== undefined) sumBasis += vb.basisAmount;
      if (vb.taxAmount !== undefined) sumTax += vb.taxAmount;
      if (vb.basisAmount !== undefined && vb.rate !== undefined && vb.taxAmount !== undefined) {
        checksRun++;
        const expectedTax = round2((vb.basisAmount * vb.rate) / 100);
        if (!approxEqual(expectedTax, vb.taxAmount)) {
          add({
            code: 'BR-VAT-CALC',
            severity: 'error',
            field: `vatBreakdowns[${i}].taxAmount`,
            message: `Montant TVA incoherent pour le taux ${vb.rate}% (base ${vb.basisAmount}).`,
            expected: expectedTax.toFixed(2),
            actual: vb.taxAmount.toFixed(2),
          });
        }
      }
    }
    if (t.taxTotal !== undefined) {
      checksRun++;
      if (!approxEqual(sumTax, t.taxTotal)) {
        add({
          code: 'BR-CO-14',
          severity: 'error',
          field: 'totals.taxTotal',
          message: 'Total TVA (BT-110) different de la somme des ventilations TVA.',
          expected: round2(sumTax).toFixed(2),
          actual: t.taxTotal.toFixed(2),
        });
      }
    }
    if (t.taxBasisTotal !== undefined && sumBasis > 0) {
      checksRun++;
      if (!approxEqual(sumBasis, t.taxBasisTotal)) {
        add({
          code: 'BR-CO-13-VAT',
          severity: 'error',
          field: 'totals.taxBasisTotal',
          message: 'La somme des bases HT de ventilation TVA ne correspond pas au Total HT (BT-109).',
          expected: round2(sumBasis).toFixed(2),
          actual: t.taxBasisTotal.toFixed(2),
        });
      }
    }
  }

  // GrandTotal = TaxBasisTotal + TaxTotal (BR-CO-15)
  if (t.taxBasisTotal !== undefined && t.grandTotal !== undefined) {
    checksRun++;
    const expectedGrand = round2(t.taxBasisTotal + (t.taxTotal ?? 0));
    if (!approxEqual(expectedGrand, t.grandTotal)) {
      add({
        code: 'BR-CO-15',
        severity: 'error',
        field: 'totals.grandTotal',
        message: 'Total TTC (BT-112) different de Total HT + Total TVA.',
        expected: expectedGrand.toFixed(2),
        actual: t.grandTotal.toFixed(2),
      });
    }
  }

  // DuePayable = GrandTotal - Prepaid (BR-CO-16)
  if (t.grandTotal !== undefined && t.duePayable !== undefined) {
    checksRun++;
    const expectedDue = round2(t.grandTotal - (t.prepaidAmount ?? 0));
    if (!approxEqual(expectedDue, t.duePayable)) {
      add({
        code: 'BR-CO-16',
        severity: 'error',
        field: 'totals.duePayable',
        message: 'Net a payer (BT-115) different de Total TTC - acomptes.',
        expected: expectedDue.toFixed(2),
        actual: t.duePayable.toFixed(2),
      });
    }
  }

  // 4. Verification live SIRET (optionnelle, API officielle data.gouv.fr)
  let siretVerification: { seller?: SiretLiveResult; buyer?: SiretLiveResult } | undefined;
  if (options.verifySiretLive) {
    const sellerId = invoice.seller.siret ?? invoice.seller.siren;
    const buyerId = invoice.buyer.siret ?? invoice.buyer.siren;
    const [sellerRes, buyerRes] = await Promise.all([
      sellerId ? checkSiretLive(sellerId) : Promise.resolve(undefined),
      buyerId ? checkSiretLive(buyerId) : Promise.resolve(undefined),
    ]);
    siretVerification = { seller: sellerRes, buyer: buyerRes };
    for (const [role, res] of [
      ['seller', sellerRes],
      ['buyer', buyerRes],
    ] as const) {
      if (!res || !res.liveChecked) continue;
      checksRun++;
      if (res.liveFound === false) {
        add({
          code: `LIVE-SIRET-${role.toUpperCase()}`,
          severity: 'error',
          field: `${role}.siret`,
          message: `SIRET/SIREN ${role === 'seller' ? 'vendeur' : 'acheteur'} (${res.query}) introuvable dans la base SIRENE officielle.`,
        });
      } else if (res.liveFound && res.active === false) {
        add({
          code: `LIVE-SIRET-CLOSED-${role.toUpperCase()}`,
          severity: 'warning',
          field: `${role}.siret`,
          message: `Etablissement ${role === 'seller' ? 'vendeur' : 'acheteur'} (${res.companyName ?? res.query}) marque comme ferme dans SIRENE.`,
        });
      }
    }
  }

  return finalize(format, profile, invoice, issues, checksRun, pdfAttachmentName, siretVerification);
}

export async function validateInvoicePdf(
  pdfBytesOrBase64: Uint8Array | string,
  options: ValidateOptions = {},
): Promise<ValidationResult> {
  const bytes = typeof pdfBytesOrBase64 === 'string' ? base64ToBytes(pdfBytesOrBase64) : pdfBytesOrBase64;
  const extracted = await extractFacturxFromPdf(bytes);
  if (!extracted.ok || !extracted.xml) {
    return finalize(
      'factur-x-pdf',
      'inconnu',
      emptyInvoice(),
      [{
        code: extracted.isPdf ? 'PDF-NO-XML' : 'PDF-INVALID',
        severity: 'error',
        message: extracted.error ?? 'Extraction XML impossible depuis ce PDF.',
      }],
      1,
      extracted.attachmentName,
    );
  }
  return validateInvoiceXml(extracted.xml, options, 'factur-x-pdf', extracted.attachmentName);
}

function finalize(
  format: InvoiceFormat,
  profile: string,
  invoice: ExtractedInvoice,
  issues: ValidationIssue[],
  checksRun: number,
  pdfAttachmentName?: string,
  siretVerification?: { seller?: SiretLiveResult; buyer?: SiretLiveResult },
): ValidationResult {
  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warning').length;
  const infos = issues.filter((i) => i.severity === 'info').length;
  const score = Math.max(0, Math.min(100, 100 - errors * 20 - warnings * 5));
  return {
    valid: errors === 0,
    score,
    format,
    profile,
    ...(pdfAttachmentName ? { pdfAttachmentName } : {}),
    summary: { errors, warnings, infos, checksRun },
    invoice,
    issues,
    ...(siretVerification ? { siretVerification } : {}),
  };
}
