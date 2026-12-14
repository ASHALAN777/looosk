import { describe, expect, it } from 'vitest';
import { DEFAULT_CUSTOM_FIELDS } from '../../src/types/crm';
import {
  getCsvMappingOptions,
  getSchemaCustomFields,
  guessCsvFieldMapping,
  normalizeHeaderToken,
  normalizePhoneDisplay,
  parseCsvLine,
  parseRawCsvMatrix,
  validateCompanyCsvImport,
  validateContactCsvImport,
} from '../../src/utils/csvImportSchema';

describe('CSV parsing primitives & normalization', () => {
  it('parses quoted fields with embedded commas and escaped double quotes', () => {
    const line = `"Lin-O'Connor, ""Maya""",MAYA@ACME.IO,"(206) 555-0144","""Quoted"" Note, line 1"`;
    expect(parseCsvLine(line)).toEqual([
      `Lin-O'Connor, "Maya"`,
      'MAYA@ACME.IO',
      '(206) 555-0144',
      '"Quoted" Note, line 1',
    ]);
  });

  it('handles CRLF, empty lines, blank header fallback, and empty CSV input', () => {
    expect(parseRawCsvMatrix('   \r\n  ')).toEqual({ headers: [], rows: [] });

    const matrix = parseRawCsvMatrix('Full Name,,Email\r\n\r\nAlice,ignored,alice@acme.io\r\n');
    expect(matrix.headers).toEqual(['Full Name', 'Column 2', 'Email']);
    expect(matrix.rows).toEqual([['Alice', 'ignored', 'alice@acme.io']]);
  });

  it('normalizes header tokens and formats phone numbers consistently', () => {
    expect(normalizeHeaderToken(' Preferred Contact_Channel! ')).toBe('preferredcontactchannel');
    expect(normalizePhoneDisplay('')).toBe('');
    expect(normalizePhoneDisplay('2065550144')).toBe('(206) 555-0144');
    expect(normalizePhoneDisplay('+1 415 555 0172')).toBe('+1 (415) 555-0172');
    expect(normalizePhoneDisplay('+44 20 7946 0958')).toBe('+442079460958');
  });
});

describe('csvImportSchema against DEFAULT_CUSTOM_FIELDS', () => {
  it('always merges DEFAULT_CUSTOM_FIELDS for contacts and exposes schema options', () => {
    const contactFields = getSchemaCustomFields('contact', []);
    const defaultContactField = DEFAULT_CUSTOM_FIELDS.find((f) => f.entity === 'contact');
    expect(defaultContactField).toBeDefined();
    expect(contactFields.some((f) => f.id === defaultContactField?.id)).toBe(true);

    const options = getCsvMappingOptions('contact');
    expect(options.some((o) => o.value === 'custom:cf_budget_tier' && o.group === 'Custom Fields (Schema)')).toBe(
      true
    );
  });

  it('auto-maps contact headers including Preferred Contact Channel and custom field IDs', () => {
    const headers = [
      'Full Name',
      'Email Address',
      'Cell #',
      'Org',
      'Preferred Contact Channel',
      'budget_tier',
    ];
    const mappings = headers.map((h) => guessCsvFieldMapping(h, 'contact'));
    expect(mappings).toEqual([
      'fullName',
      'email',
      'phone',
      'companyName',
      'custom:cf_budget_tier',
      'custom:cf_budget_tier',
    ]);
  });

  it('rejects empty CSV and header-only CSV without data rows', () => {
    const empty = validateContactCsvImport([], [], []);
    expect(empty.isValid).toBe(false);
    expect(empty.issues[0]?.code).toBe('EMPTY_CSV');

    const headerOnly = validateContactCsvImport(['Full Name', 'Email'], [], ['fullName', 'email']);
    expect(headerOnly.isValid).toBe(false);
    expect(headerOnly.issues.some((i) => i.code === 'MISSING_ROWS')).toBe(true);
  });

  it('blocks Contact CSV sync when an unrecognized header stays unmapped', () => {
    const raw = `Full Name,Email,MysteryColumn\nAlice Doe,alice@acme.io,xyz`;
    const { headers, rows } = parseRawCsvMatrix(raw);
    const mappings = headers.map((h) => guessCsvFieldMapping(h, 'contact'));
    expect(mappings[2]).toBe('unmapped');

    const result = validateContactCsvImport(headers, rows, mappings);
    expect(result.isValid).toBe(false);
    expect(result.issues.some((i) => i.code === 'UNMAPPED_HEADER' && i.header === 'MysteryColumn')).toBe(
      true
    );

    const resolvedMappings = [...mappings];
    resolvedMappings[2] = 'ignore';
    const resolved = validateContactCsvImport(headers, rows, resolvedMappings);
    expect(resolved.isValid).toBe(true);
    expect(resolved.parsedRows).toHaveLength(1);
  });

  it('rejects invalid select, number, date, and lifecycleStage values on Contact rows', () => {
    const customFields = [
      {
        id: 'cf_deal_budget',
        entity: 'contact' as const,
        label: 'Estimated Budget',
        type: 'number' as const,
        options: [],
      },
      {
        id: 'cf_renewal_date',
        entity: 'contact' as const,
        label: 'Renewal Date',
        type: 'date' as const,
        options: [],
      },
    ];

    const badRaw = [
      'Full Name,Email,Lifecycle Stage,Preferred Contact Channel,Estimated Budget,Renewal Date',
      'Bob Lee,bob@acme.io,VIP,CarrierPigeon,not-a-number,not-a-date',
    ].join('\n');
    const badParsed = parseRawCsvMatrix(badRaw);
    const badMappings = badParsed.headers.map((h) =>
      guessCsvFieldMapping(h, 'contact', customFields)
    );
    const badResult = validateContactCsvImport(
      badParsed.headers,
      badParsed.rows,
      badMappings,
      customFields
    );
    expect(badResult.isValid).toBe(false);
    expect(badResult.parsedRows[0].rowErrors.length).toBe(4);

    const goodRaw = [
      'Full Name,Email,Lifecycle Stage,Lead Source,Preferred Contact Channel,Estimated Budget,Renewal Date',
      'Madonna,BOB@ACME.IO,SQL,Cold Outreach,whatsapp,"$4,500",2026-12-01',
    ].join('\n');
    const goodParsed = parseRawCsvMatrix(goodRaw);
    const goodMappings = goodParsed.headers.map((h) =>
      guessCsvFieldMapping(h, 'contact', customFields)
    );
    const goodResult = validateContactCsvImport(
      goodParsed.headers,
      goodParsed.rows,
      goodMappings,
      customFields
    );
    expect(goodResult.isValid).toBe(true);
    expect(goodResult.parsedRows[0]).toMatchObject({
      firstName: 'Madonna',
      lastName: 'Lead',
      email: 'bob@acme.io',
      source: 'Outbound',
      lifecycleStage: 'SQL',
      customValues: {
        cf_budget_tier: 'WhatsApp',
        cf_deal_budget: '4500',
        cf_renewal_date: '2026-12-01',
      },
    });
  });

  it('rejects duplicate column mappings and missing required identity fields', () => {
    const raw = `ColA,ColB\nalice@acme.io,other@acme.io`;
    const { headers, rows } = parseRawCsvMatrix(raw);

    const dupResult = validateContactCsvImport(headers, rows, ['email', 'email']);
    expect(dupResult.isValid).toBe(false);
    expect(dupResult.issues.some((i) => i.code === 'DUPLICATE_MAPPING')).toBe(true);

    const missingIdentity = validateContactCsvImport(headers, rows, ['notes', 'ignore']);
    expect(missingIdentity.isValid).toBe(false);
    expect(missingIdentity.issues.some((i) => i.code === 'MISSING_REQUIRED_FIELD')).toBe(true);
  });

  it('validates Company CSV headers, custom fields, sizes, revenue bounds, and account types strictly', () => {
    const companyCustom = [
      {
        id: 'cf_region_tier',
        entity: 'company' as const,
        label: 'Territory Tier',
        type: 'select' as const,
        options: ['West', 'East', 'Global'],
      },
    ];

    const badRaw = `Company Name,Industry,UnknownCol,Territory Tier,Company Size,Annual Revenue,Account Type\n,SaaS,foo,West,Huge,-100,VIP`;
    const badParsed = parseRawCsvMatrix(badRaw);
    const badMappings = badParsed.headers.map((h) =>
      guessCsvFieldMapping(h, 'company', companyCustom)
    );
    expect(badMappings[2]).toBe('unmapped');

    const badResult = validateCompanyCsvImport(
      badParsed.headers,
      badParsed.rows,
      badMappings,
      companyCustom
    );
    expect(badResult.isValid).toBe(false);
    expect(badResult.issues.some((i) => i.code === 'UNMAPPED_HEADER')).toBe(true);
    expect(badResult.parsedRows[0].rowErrors).toEqual(
      expect.arrayContaining([
        'Company Name is empty',
        expect.stringContaining('Company Size "Huge"'),
        expect.stringContaining('Annual Revenue "-100"'),
        expect.stringContaining('Account Type "VIP"'),
      ])
    );

    const goodRaw = `Company Name,Website,Industry,Company Size,Annual Revenue,Account Type,Territory Tier\nNorthwind,https://northwind.io/,SaaS,11-50,$2500000,Partner,Global`;
    const goodParsed = parseRawCsvMatrix(goodRaw);
    const goodMappings = goodParsed.headers.map((h) =>
      guessCsvFieldMapping(h, 'company', companyCustom)
    );
    const goodResult = validateCompanyCsvImport(
      goodParsed.headers,
      goodParsed.rows,
      goodMappings,
      companyCustom
    );
    expect(goodResult.isValid).toBe(true);
    expect(goodResult.parsedRows[0]).toMatchObject({
      name: 'Northwind',
      domain: 'northwind.io',
      industry: 'SaaS',
      size: '11-50',
      annualRevenue: 2500000,
      accountType: 'Partner',
      customValues: { cf_region_tier: 'Global' },
    });
  });
});
