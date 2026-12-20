export type InvoiceFormat =
  | 'factur-x-pdf'
  | 'factur-x-cii'
  | 'ubl-invoice'
  | 'ubl-creditnote'
  | 'unknown';

export type CheckSeverity = 'error' | 'warning' | 'info';

export interface ValidationIssue {
  code: string;
  severity: CheckSeverity;
  field?: string;
  message: string;
  expected?: string;
  actual?: string;
}

export interface PartyInfo {
  name?: string;
  siret?: string;
  siren?: string;
  vatId?: string;
  country?: string;
  city?: string;
  postalCode?: string;
}

export interface VatBreakdown {
  categoryCode?: string;
  rate?: number;
  basisAmount?: number;
  taxAmount?: number;
}

export interface InvoiceLine {
  id?: string;
  name?: string;
  quantity?: number;
  unitPrice?: number;
  lineTotal?: number;
  vatRate?: number;
}

export interface ExtractedInvoice {
  invoiceNumber?: string;
  issueDate?: string;
  dueDate?: string;
  typeCode?: string;
  currency?: string;
  buyerReference?: string;
  seller: PartyInfo;
  buyer: PartyInfo;
  totals: {
    lineTotal?: number;
    allowanceTotal?: number;
    chargeTotal?: number;
    taxBasisTotal?: number;
    taxTotal?: number;
    grandTotal?: number;
    prepaidAmount?: number;
    duePayable?: number;
  };
  vatBreakdowns: VatBreakdown[];
  lines: InvoiceLine[];
}

export interface SiretLiveResult {
  query: string;
  validFormat: boolean;
  validLuhn: boolean;
  type: 'siret' | 'siren' | 'invalid';
  expectedFrenchVat?: string;
  liveChecked: boolean;
  liveFound?: boolean;
  companyName?: string;
  active?: boolean;
  nafCode?: string;
  address?: string;
  error?: string;
}

export interface ValidationResult {
  valid: boolean;
  score: number;
  format: InvoiceFormat;
  profile: string;
  pdfAttachmentName?: string;
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    checksRun: number;
  };
  invoice: ExtractedInvoice;
  issues: ValidationIssue[];
  siretVerification?: {
    seller?: SiretLiveResult;
    buyer?: SiretLiveResult;
  };
}

export interface ValidateOptions {
  verifySiretLive?: boolean;
  france2026Rules?: boolean;
}
