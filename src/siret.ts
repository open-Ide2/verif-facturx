import type { SiretLiveResult } from './types.js';

export function normalizeDigits(input: string): string {
  return input.replace(/[\s.-]/g, '').trim();
}

export function isValidLuhn(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  if (digits.length === 14 && digits.startsWith('356000000')) {
    let s = 0;
    for (const ch of digits) s += Number(ch);
    return s % 5 === 0;
  }
  let sum = 0;
  const parity = digits.length % 2;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[i]);
    if (i % 2 === parity) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function computeFrenchVatFromSiren(siren: string): string | undefined {
  const clean = normalizeDigits(siren);
  if (!/^\d{9}$/.test(clean)) return undefined;
  const num = Number(clean);
  const key = (12 + 3 * (num % 97)) % 97;
  return `FR${String(key).padStart(2, '0')}${clean}`;
}

export function validateFrenchVat(vatId: string): {
  valid: boolean;
  isFrench: boolean;
  siren?: string;
  expected?: string;
  reason?: string;
} {
  const clean = vatId.replace(/\s+/g, '').toUpperCase();
  if (!clean.startsWith('FR')) {
    const euOk = /^[A-Z]{2}[A-Z0-9]{2,13}$/.test(clean);
    return {
      valid: euOk,
      isFrench: false,
      reason: euOk ? undefined : 'Format TVA intracommunautaire invalide.',
    };
  }
  if (!/^FR[0-9A-HJ-NP-Z]{2}\d{9}$/.test(clean)) {
    return {
      valid: false,
      isFrench: true,
      reason: 'Un numero de TVA FR doit contenir FR + 2 caracteres + 9 chiffres (SIREN).',
    };
  }
  const keyStr = clean.slice(2, 4);
  const siren = clean.slice(4);
  if (!isValidLuhn(siren)) {
    return {
      valid: false,
      isFrench: true,
      siren,
      reason: `Le SIREN integre (${siren}) echoue au controle Luhn.`,
    };
  }
  if (/^\d{2}$/.test(keyStr)) {
    const expected = computeFrenchVatFromSiren(siren);
    if (expected && expected !== clean) {
      return {
        valid: false,
        isFrench: true,
        siren,
        expected,
        reason: `Cle TVA FR incoherente (attendu : ${expected}).`,
      };
    }
  }
  return { valid: true, isFrench: true, siren };
}

export function checkSiretLocal(raw: string): SiretLiveResult {
  const clean = normalizeDigits(raw);
  if (/^\d{14}$/.test(clean)) {
    const ok = isValidLuhn(clean);
    const siren = clean.slice(0, 9);
    return {
      query: clean,
      validFormat: true,
      validLuhn: ok && isValidLuhn(siren),
      type: 'siret',
      expectedFrenchVat: computeFrenchVatFromSiren(siren),
      liveChecked: false,
    };
  }
  if (/^\d{9}$/.test(clean)) {
    const ok = isValidLuhn(clean);
    return {
      query: clean,
      validFormat: true,
      validLuhn: ok,
      type: 'siren',
      expectedFrenchVat: computeFrenchVatFromSiren(clean),
      liveChecked: false,
    };
  }
  return {
    query: clean,
    validFormat: false,
    validLuhn: false,
    type: 'invalid',
    liveChecked: false,
  };
}

interface ApiGouvResponse {
  results?: Array<{
    siren?: string;
    nom_complet?: string;
    etat_administratif?: string;
    activite_principale?: string;
    siege?: {
      siret?: string;
      adresse?: string;
      etat_administratif?: string;
    };
    matching_etablissements?: Array<{
      siret?: string;
      adresse?: string;
      etat_administratif?: string;
    }>;
  }>;
}

export async function checkSiretLive(raw: string): Promise<SiretLiveResult> {
  const base = checkSiretLocal(raw);
  if (!base.validFormat || !base.validLuhn) {
    return base;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `https://recherche-entreprises.api.gouv.fr/search?q=${encodeURIComponent(base.query)}&page=1&per_page=1`;
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'verif-facturx/0.1' },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ...base, liveChecked: true, error: `API data.gouv HTTP ${res.status}` };
    }
    const data = (await res.json()) as ApiGouvResponse;
    const hit = data.results?.[0];
    if (!hit) {
      return { ...base, liveChecked: true, liveFound: false };
    }
    const sirenExpected = base.query.slice(0, 9);
    if (hit.siren && hit.siren !== sirenExpected) {
      return { ...base, liveChecked: true, liveFound: false };
    }
    const etab =
      base.type === 'siret'
        ? hit.matching_etablissements?.find((e) => e.siret === base.query) ??
          (hit.siege?.siret === base.query ? hit.siege : undefined)
        : hit.siege;
    const etat = etab?.etat_administratif ?? hit.etat_administratif;
    return {
      ...base,
      liveChecked: true,
      liveFound: true,
      companyName: hit.nom_complet,
      active: etat === 'A',
      nafCode: hit.activite_principale,
      address: etab?.adresse ?? hit.siege?.adresse,
    };
  } catch (err) {
    return {
      ...base,
      liveChecked: true,
      error: err instanceof Error ? err.message : 'Erreur reseau API data.gouv',
    };
  } finally {
    clearTimeout(timer);
  }
}
