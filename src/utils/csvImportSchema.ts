import { sanitizeExternalText } from '../lib/sanitization';
import {
  ACCOUNT_TYPES,
  COMPANY_SIZES,
  CompanySize,
  AccountType,
  CustomFieldDefinition,
  DEFAULT_CUSTOM_FIELDS,
  LEAD_SOURCES,
  LIFECYCLE_STAGES,
  LeadSource,
  LifecycleStage,
} from '../types/crm';

export type ContactCoreCsvField =
  | 'fullName'
  | 'firstName'
  | 'lastName'
  | 'email'
  | 'phone'
  | 'companyName'
  | 'jobTitle'
  | 'source'
  | 'lifecycleStage'
  | 'notes';

export type CompanyCoreCsvField =
  | 'name'
  | 'domain'
  | 'industry'
  | 'size'
  | 'annualRevenue'
  | 'phone'
  | 'city'
  | 'country'
  | 'accountType'
  | 'notes';

export type CsvColumnMapping =
  | 'unmapped'
  | 'ignore'
  | ContactCoreCsvField
  | CompanyCoreCsvField
  | `custom:${string}`;

export interface CsvOptionItem {
  value: CsvColumnMapping;
  label: string;
  group: 'Status' | 'Standard Fields' | 'Custom Fields (Schema)';
}

export interface CsvValidationIssue {
  code:
    | 'EMPTY_CSV'
    | 'MISSING_ROWS'
    | 'UNMAPPED_HEADER'
    | 'DUPLICATE_MAPPING'
    | 'MISSING_REQUIRED_FIELD'
    | 'INVALID_FIELD_VALUE';
  message: string;
  columnIndex?: number;
  header?: string;
  rowIndex?: number;
}

export interface ValidatedContactCsvRow {
  rowNumber: number;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  companyName: string;
  jobTitle: string;
  source: LeadSource;
  lifecycleStage: LifecycleStage;
  notes: string;
  customValues: Record<string, string>;
  rowErrors: string[];
}

export interface ValidatedCompanyCsvRow {
  rowNumber: number;
  name: string;
  domain: string;
  industry: string;
  size: CompanySize;
  annualRevenue: number;
  phone: string;
  city: string;
  country: string;
  accountType: AccountType;
  notes: string;
  customValues: Record<string, string>;
  rowErrors: string[];
}

export function normalizeHeaderToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Canonical exact-match key for company names across CSV import & PostgreSQL lookups.
 * Trims, collapses repeated whitespace, and lowercases without fuzzy-merging distinct names.
 */
export function normalizeCompanyNameKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeContactEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function extractPhoneMatchKey(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-8) : '';
}

export function isPlaceholderContactEmail(email: string): boolean {
  const norm = normalizeContactEmail(email);
  return (
    !norm ||
    norm === 'pending@example.com' ||
    norm === 'unknown@example.com' ||
    norm === 'lead@example.com' ||
    norm === 'contact@example.com'
  );
}

const BASIC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isValidCsvEmail(value: string): boolean {
  const norm = normalizeContactEmail(value);
  if (!norm) return true; // blank allowed only if caller has name/phone identity
  if (norm.length > 254) return false;
  return BASIC_EMAIL_REGEX.test(norm);
}

export function isValidCsvPhone(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (!/^[+\d()\s.\-#extEXT/]+$/.test(trimmed)) return false;
  const digits = trimmed.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

/**
 * Merges DEFAULT_CUSTOM_FIELDS with active workspace custom fields so schema
 * validation always honors DEFAULT_CUSTOM_FIELDS even if workspace fields are partial.
 */
export function getSchemaCustomFields(
  entity: 'contact' | 'company',
  workspaceCustomFields?: CustomFieldDefinition[]
): CustomFieldDefinition[] {
  const byId = new Map<string, CustomFieldDefinition>();
  for (const field of DEFAULT_CUSTOM_FIELDS) {
    if (field.entity === entity) byId.set(field.id, field);
  }
  if (Array.isArray(workspaceCustomFields)) {
    for (const field of workspaceCustomFields) {
      if (field.entity === entity) byId.set(field.id, field);
    }
  }
  return Array.from(byId.values());
}

export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

export function parseRawCsvMatrix(raw: string): { headers: string[]; rows: string[][] } {
  const input = raw.replace(/^\uFEFF/, '');
  if (!input.trim()) return { headers: [], rows: [] };

  const records: string[][] = [];
  let row: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      if (inQuotes && input[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(current.trim());
      current = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(current.trim());
      current = '';
      if (row.some((cell) => cell.length > 0)) {
        records.push(row);
      }
      row = [];
    } else {
      current += ch;
    }
  }
  row.push(current.trim());
  if (row.some((cell) => cell.length > 0)) {
    records.push(row);
  }

  if (records.length === 0) return { headers: [], rows: [] };
  const headers = records[0].map((h, idx) => h || `Column ${idx + 1}`);
  const rows = records.slice(1);
  return { headers, rows };
}

export function getCsvMappingOptions(
  entity: 'contact' | 'company',
  workspaceCustomFields?: CustomFieldDefinition[]
): CsvOptionItem[] {
  const base: CsvOptionItem[] = [
    { value: 'unmapped', label: 'Unmapped (Resolve to Sync)', group: 'Status' },
    { value: 'ignore', label: 'Ignore Column (Explicit Skip)', group: 'Status' },
  ];

  const standard: CsvOptionItem[] =
    entity === 'contact'
      ? [
          { value: 'fullName', label: 'Full Name (Auto-Split)', group: 'Standard Fields' },
          { value: 'firstName', label: 'First Name', group: 'Standard Fields' },
          { value: 'lastName', label: 'Last Name', group: 'Standard Fields' },
          { value: 'email', label: 'Email', group: 'Standard Fields' },
          { value: 'phone', label: 'Phone / Mobile', group: 'Standard Fields' },
          { value: 'companyName', label: 'Company', group: 'Standard Fields' },
          { value: 'jobTitle', label: 'Job Title / Role', group: 'Standard Fields' },
          { value: 'source', label: 'Lead Source', group: 'Standard Fields' },
          { value: 'lifecycleStage', label: 'Lifecycle Stage', group: 'Standard Fields' },
          { value: 'notes', label: 'Notes', group: 'Standard Fields' },
        ]
      : [
          { value: 'name', label: 'Company Name (Required)', group: 'Standard Fields' },
          { value: 'domain', label: 'Website / Domain', group: 'Standard Fields' },
          { value: 'industry', label: 'Industry', group: 'Standard Fields' },
          { value: 'size', label: 'Company Size', group: 'Standard Fields' },
          { value: 'annualRevenue', label: 'Annual Revenue', group: 'Standard Fields' },
          { value: 'phone', label: 'Phone', group: 'Standard Fields' },
          { value: 'city', label: 'City', group: 'Standard Fields' },
          { value: 'country', label: 'Country', group: 'Standard Fields' },
          { value: 'accountType', label: 'Account Type', group: 'Standard Fields' },
          { value: 'notes', label: 'Notes', group: 'Standard Fields' },
        ];

  const schemaFields = getSchemaCustomFields(entity, workspaceCustomFields);
  const custom: CsvOptionItem[] = schemaFields.map((f) => ({
    value: `custom:${f.id}` as const,
    label: `Custom: ${f.label} (${f.type})`,
    group: 'Custom Fields (Schema)',
  }));

  return [...base, ...standard, ...custom];
}

export function guessCsvFieldMapping(
  header: string,
  entity: 'contact' | 'company',
  workspaceCustomFields?: CustomFieldDefinition[]
): CsvColumnMapping {
  const norm = normalizeHeaderToken(header);
  if (!norm) return 'unmapped';

  // Match schema custom fields first (including DEFAULT_CUSTOM_FIELDS)
  const schemaFields = getSchemaCustomFields(entity, workspaceCustomFields);
  for (const field of schemaFields) {
    if (
      norm === normalizeHeaderToken(field.label) ||
      norm === normalizeHeaderToken(field.id) ||
      norm === normalizeHeaderToken(field.id.replace(/^cf_/, ''))
    ) {
      return `custom:${field.id}`;
    }
  }

  if (entity === 'contact') {
    if (norm === 'fullname' || norm === 'name' || norm === 'contactname' || norm === 'person') {
      return 'fullName';
    }
    if (norm === 'firstname' || norm === 'first' || norm === 'fname' || norm === 'givenname') {
      return 'firstName';
    }
    if (norm === 'lastname' || norm === 'last' || norm === 'lname' || norm === 'surname') {
      return 'lastName';
    }
    if (norm === 'email' || norm === 'emailaddress' || norm === 'workemail' || norm === 'mail') {
      return 'email';
    }
    if (
      norm === 'phone' ||
      norm === 'phonenumber' ||
      norm === 'mobile' ||
      norm === 'cell' ||
      norm === 'cellphone' ||
      norm === 'tel'
    ) {
      return 'phone';
    }
    if (
      norm === 'company' ||
      norm === 'companyname' ||
      norm === 'org' ||
      norm === 'organization' ||
      norm === 'business' ||
      norm === 'account'
    ) {
      return 'companyName';
    }
    if (norm === 'jobtitle' || norm === 'title' || norm === 'role' || norm === 'position') {
      return 'jobTitle';
    }
    if (norm === 'source' || norm === 'leadsource' || norm === 'origin' || norm === 'leadorigin' || norm === 'channel') {
      return 'source';
    }
    if (norm === 'lifecyclestage' || norm === 'lifecycle' || norm === 'stage') {
      return 'lifecycleStage';
    }
    if (norm === 'notes' || norm === 'note' || norm === 'comment' || norm === 'comments') {
      return 'notes';
    }
    return 'unmapped';
  }

  // Company headers
  if (
    norm === 'name' ||
    norm === 'company' ||
    norm === 'companyname' ||
    norm === 'account' ||
    norm === 'accountname' ||
    norm === 'organization'
  ) {
    return 'name';
  }
  if (norm === 'domain' || norm === 'website' || norm === 'url' || norm === 'web') {
    return 'domain';
  }
  if (norm === 'industry' || norm === 'sector' || norm === 'vertical') {
    return 'industry';
  }
  if (norm === 'size' || norm === 'companysize' || norm === 'employees' || norm === 'headcount') {
    return 'size';
  }
  if (norm === 'annualrevenue' || norm === 'revenue' || norm === 'arr') {
    return 'annualRevenue';
  }
  if (norm === 'phone' || norm === 'phonenumber' || norm === 'tel') {
    return 'phone';
  }
  if (norm === 'city' || norm === 'town') {
    return 'city';
  }
  if (norm === 'country' || norm === 'nation' || norm === 'region') {
    return 'country';
  }
  if (norm === 'accounttype' || norm === 'type' || norm === 'relationship') {
    return 'accountType';
  }
  if (norm === 'notes' || norm === 'note' || norm === 'description') {
    return 'notes';
  }
  return 'unmapped';
}

function validateCustomFieldValue(
  field: CustomFieldDefinition,
  rawVal: string
): { value: string; error: string | null } {
  const trimmed = sanitizeExternalText(rawVal, 300);
  if (!trimmed) return { value: '', error: null };

  if (field.type === 'select' && field.options.length > 0) {
    const matched = field.options.find((opt) => opt.toLowerCase() === trimmed.toLowerCase());
    if (!matched) {
      return {
        value: trimmed,
        error: `"${field.label}" value "${trimmed}" must be one of: ${field.options.join(', ')}`,
      };
    }
    return { value: matched, error: null };
  }

  if (field.type === 'number') {
    const num = Number(trimmed.replace(/[$,]/g, ''));
    if (!Number.isFinite(num)) {
      return {
        value: trimmed,
        error: `"${field.label}" expects a valid number (got "${trimmed}")`,
      };
    }
    return { value: String(num), error: null };
  }

  if (field.type === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed) && Number.isNaN(Date.parse(trimmed))) {
      return {
        value: trimmed,
        error: `"${field.label}" expects a valid date (YYYY-MM-DD)`,
      };
    }
    return { value: trimmed, error: null };
  }

  return { value: trimmed.slice(0, 300), error: null };
}

export function normalizePhoneDisplay(val: string): string {
  const trimmed = val.trim();
  if (!trimmed) return '';
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  return hasPlus ? `+${digits}` : trimmed;
}

export function validateContactCsvImport(
  headers: string[],
  rows: string[][],
  mappings: CsvColumnMapping[],
  workspaceCustomFields?: CustomFieldDefinition[]
): {
  isValid: boolean;
  hasSchemaErrors: boolean;
  issues: CsvValidationIssue[];
  parsedRows: ValidatedContactCsvRow[];
} {
  const issues: CsvValidationIssue[] = [];
  const schemaFields = getSchemaCustomFields('contact', workspaceCustomFields);
  const schemaFieldMap = new Map(schemaFields.map((f) => [f.id, f]));

  if (headers.length === 0) {
    issues.push({ code: 'EMPTY_CSV', message: 'Upload or paste CSV data with a header row.' });
    return { isValid: false, hasSchemaErrors: true, issues, parsedRows: [] };
  }

  const seenTargets = new Set<string>();
  headers.forEach((header, idx) => {
    const target = mappings[idx] || 'unmapped';
    if (target === 'unmapped') {
      issues.push({
        code: 'UNMAPPED_HEADER',
        columnIndex: idx,
        header,
        message: `Header "${header}" does not match DEFAULT_CUSTOM_FIELDS or Contact schema. Map it or explicitly choose "Ignore Column".`,
      });
    } else if (target !== 'ignore') {
      if (seenTargets.has(target)) {
        issues.push({
          code: 'DUPLICATE_MAPPING',
          columnIndex: idx,
          header,
          message: `Multiple columns are mapped to "${target}". Each target field can only be mapped once.`,
        });
      }
      seenTargets.add(target);
    }
  });

  const hasNameOrEmail =
    seenTargets.has('email') || seenTargets.has('fullName') || seenTargets.has('firstName');
  if (!hasNameOrEmail) {
    issues.push({
      code: 'MISSING_REQUIRED_FIELD',
      message: 'Map at least one identity column (Email, Full Name, or First Name) before syncing.',
    });
  }

  if (rows.length === 0) {
    issues.push({ code: 'MISSING_ROWS', message: 'CSV contains headers but zero data rows.' });
  }

  const parsedRows: ValidatedContactCsvRow[] = rows.map((cells, rIdx) => {
    const rowErrors: string[] = [];
    let firstName = '';
    let lastName = '';
    let email = '';
    let phone = '';
    let companyName = '';
    let jobTitle = '';
    let source: LeadSource = 'Inbound Form';
    let lifecycleStage: LifecycleStage = 'Lead';
    let notes = '';
    const customValues: Record<string, string> = {};

    mappings.forEach((field, idx) => {
      const val = sanitizeExternalText(cells[idx] || '', 2000);
      if (!val || field === 'ignore' || field === 'unmapped') return;

      if (field.startsWith('custom:')) {
        const cfId = field.slice('custom:'.length);
        const cfDef = schemaFieldMap.get(cfId);
        if (cfDef) {
          const checked = validateCustomFieldValue(cfDef, val);
          if (checked.error) {
            rowErrors.push(checked.error);
          } else if (checked.value) {
            customValues[cfId] = checked.value;
          }
        }
        return;
      }

      if (field === 'fullName') {
        const parts = val.split(/\s+/).filter(Boolean);
        firstName = sanitizeExternalText(parts[0] || 'Imported', 80);
        lastName = sanitizeExternalText(parts.slice(1).join(' ') || 'Lead', 80);
      } else if (field === 'firstName') {
        firstName = sanitizeExternalText(val, 80);
      } else if (field === 'lastName') {
        lastName = sanitizeExternalText(val, 80);
      } else if (field === 'email') {
        const cleanedEmail = sanitizeExternalText(val.toLowerCase(), 200);
        if (cleanedEmail && !isValidCsvEmail(cleanedEmail)) {
          rowErrors.push(`Invalid email address "${val}"`);
        }
        email = cleanedEmail;
      } else if (field === 'phone') {
        const rawPhone = sanitizeExternalText(val, 40);
        if (rawPhone && !isValidCsvPhone(rawPhone)) {
          rowErrors.push(`Invalid phone number "${val}"`);
        }
        phone = normalizePhoneDisplay(rawPhone);
      } else if (field === 'companyName') {
        companyName = sanitizeExternalText(val, 160);
      } else if (field === 'jobTitle') {
        jobTitle = sanitizeExternalText(val, 120);
      } else if (field === 'source') {
        const matchedSource = LEAD_SOURCES.find(
          (s) => s.toLowerCase() === val.toLowerCase() || val.toLowerCase().includes(s.toLowerCase())
        );
        source = matchedSource || (val.toLowerCase().includes('cold') ? 'Outbound' : 'Inbound Form');
      } else if (field === 'lifecycleStage') {
        const matchedStage = LIFECYCLE_STAGES.find((s) => s.toLowerCase() === val.toLowerCase());
        if (!matchedStage) {
          rowErrors.push(`Lifecycle Stage "${val}" is not valid (${LIFECYCLE_STAGES.join(', ')})`);
        } else {
          lifecycleStage = matchedStage;
        }
      } else if (field === 'notes') {
        notes = sanitizeExternalText(val, 2000);
      }
    });

    if (!firstName && !lastName && !email && !phone) {
      rowErrors.push('Row must include at least a name, email, or phone number.');
    }

    if (rowErrors.length > 0) {
      issues.push({
        code: 'INVALID_FIELD_VALUE',
        rowIndex: rIdx + 1,
        message: `Row ${rIdx + 1}: ${rowErrors[0]}`,
      });
    }

    return {
      rowNumber: rIdx + 1,
      firstName: firstName || 'Imported',
      lastName: lastName || 'Lead',
      email: email || 'lead@example.com',
      phone,
      companyName: companyName.trim().replace(/\s+/g, ' '),
      jobTitle,
      source,
      lifecycleStage,
      notes,
      customValues,
      rowErrors,
    };
  });

  const hasSchemaErrors = issues.some((i) => i.code !== 'INVALID_FIELD_VALUE');
  return {
    isValid: issues.length === 0 && parsedRows.length > 0,
    hasSchemaErrors,
    issues,
    parsedRows,
  };
}

export function validateCompanyCsvImport(
  headers: string[],
  rows: string[][],
  mappings: CsvColumnMapping[],
  workspaceCustomFields?: CustomFieldDefinition[]
): {
  isValid: boolean;
  issues: CsvValidationIssue[];
  parsedRows: ValidatedCompanyCsvRow[];
} {
  const issues: CsvValidationIssue[] = [];
  const schemaFields = getSchemaCustomFields('company', workspaceCustomFields);
  const schemaFieldMap = new Map(schemaFields.map((f) => [f.id, f]));

  if (headers.length === 0) {
    issues.push({ code: 'EMPTY_CSV', message: 'Upload or paste CSV data with a header row.' });
    return { isValid: false, issues, parsedRows: [] };
  }

  const seenTargets = new Set<string>();
  headers.forEach((header, idx) => {
    const target = mappings[idx] || 'unmapped';
    if (target === 'unmapped') {
      issues.push({
        code: 'UNMAPPED_HEADER',
        columnIndex: idx,
        header,
        message: `Header "${header}" does not match DEFAULT_CUSTOM_FIELDS or Company schema. Map it or explicitly choose "Ignore Column".`,
      });
    } else if (target !== 'ignore') {
      if (seenTargets.has(target)) {
        issues.push({
          code: 'DUPLICATE_MAPPING',
          columnIndex: idx,
          header,
          message: `Multiple columns are mapped to "${target}". Each target field can only be mapped once.`,
        });
      }
      seenTargets.add(target);
    }
  });

  if (!seenTargets.has('name')) {
    issues.push({
      code: 'MISSING_REQUIRED_FIELD',
      message: 'Map a column to "Company Name (Required)" before syncing.',
    });
  }

  if (rows.length === 0) {
    issues.push({ code: 'MISSING_ROWS', message: 'CSV contains headers but zero data rows.' });
  }

  const parsedRows: ValidatedCompanyCsvRow[] = rows.map((cells, rIdx) => {
    const rowErrors: string[] = [];
    let name = '';
    let domain = '';
    let industry = 'General';
    let size: CompanySize = '1-10';
    let annualRevenue = 0;
    let phone = '';
    let city = '';
    let country = '';
    let accountType: AccountType = 'Prospect';
    let notes = '';
    const customValues: Record<string, string> = {};

    mappings.forEach((field, idx) => {
      const val = sanitizeExternalText(cells[idx] || '', 2000);
      if (!val || field === 'ignore' || field === 'unmapped') return;

      if (field.startsWith('custom:')) {
        const cfId = field.slice('custom:'.length);
        const cfDef = schemaFieldMap.get(cfId);
        if (cfDef) {
          const checked = validateCustomFieldValue(cfDef, val);
          if (checked.error) {
            rowErrors.push(checked.error);
          } else if (checked.value) {
            customValues[cfId] = checked.value;
          }
        }
        return;
      }

      if (field === 'name') {
        name = sanitizeExternalText(val, 160);
      } else if (field === 'domain') {
        domain = sanitizeExternalText(
          val.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase(),
          160
        );
      } else if (field === 'industry') {
        industry = sanitizeExternalText(val, 80) || 'General';
      } else if (field === 'size') {
        const matchedSize = COMPANY_SIZES.find((s) => s.toLowerCase() === val.toLowerCase());
        if (!matchedSize) {
          rowErrors.push(`Company Size "${val}" must be one of: ${COMPANY_SIZES.join(', ')}`);
        } else {
          size = matchedSize;
        }
      } else if (field === 'annualRevenue') {
        const num = Number(val.replace(/[$,\s]/g, ''));
        if (!Number.isFinite(num) || num < 0) {
          rowErrors.push(`Annual Revenue "${val}" must be a positive number`);
        } else {
          annualRevenue = Math.min(10000000000, Math.round(num));
        }
      } else if (field === 'phone') {
        phone = normalizePhoneDisplay(sanitizeExternalText(val, 40));
      } else if (field === 'city') {
        city = sanitizeExternalText(val, 80);
      } else if (field === 'country') {
        country = sanitizeExternalText(val, 80);
      } else if (field === 'accountType') {
        const matchedType = ACCOUNT_TYPES.find((t) => t.toLowerCase() === val.toLowerCase());
        if (!matchedType) {
          rowErrors.push(`Account Type "${val}" must be one of: ${ACCOUNT_TYPES.join(', ')}`);
        } else {
          accountType = matchedType;
        }
      } else if (field === 'notes') {
        notes = sanitizeExternalText(val, 2000);
      }
    });

    if (!name) {
      rowErrors.push('Company Name is empty');
    }

    if (rowErrors.length > 0) {
      issues.push({
        code: 'INVALID_FIELD_VALUE',
        rowIndex: rIdx + 1,
        message: `Row ${rIdx + 1}: ${rowErrors[0]}`,
      });
    }

    return {
      rowNumber: rIdx + 1,
      name: name || 'Untitled Company',
      domain,
      industry,
      size,
      annualRevenue,
      phone,
      city,
      country,
      accountType,
      notes,
      customValues,
      rowErrors,
    };
  });

  return {
    isValid: issues.length === 0 && parsedRows.length > 0,
    issues,
    parsedRows,
  };
}
