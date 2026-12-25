import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDate, parseGender } from '../src/import';
import {
  detectFormat,
  excelSerialToDate,
  readCsv,
  readSheet,
  SheetError,
  writeXlsx,
} from '../src/sheet';

describe('CSV', () => {
  it('reads quotes, doubled quotes, CRLF, BOM and semicolons', () => {
    expect(readCsv('a,b\r\n"x, y","say ""hi"""\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
    ]);
    expect(readCsv('a;b\n1;2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...strToU8('name\nAsha\n\n')]);
    expect(readSheet(bom, 'csv')).toEqual([['name'], ['Asha']]);
  });

  it('refuses text that is not UTF-8 and unclosed quotes', () => {
    expect(() => readSheet(new Uint8Array([0x61, 0xff, 0x62]), 'csv')).toThrow(SheetError);
    expect(() => readCsv('"open')).toThrow(SheetError);
  });
});

describe('XLSX', () => {
  it('reads what writeXlsx writes, including unicode and blanks', () => {
    const rows = [
      ['full_name', 'group', 'note'],
      ['Ananya Sharma', '6 / A', ''],
      ['José <&> "Q"', 'JEE 2027 / Morning', 'x'],
    ];
    const bytes = writeXlsx(rows);
    expect(detectFormat(bytes, 'students.xlsx')).toBe('xlsx');
    expect(readSheet(bytes, 'xlsx')).toEqual(rows);
  });

  it('reads shared strings, numbers and date-styled serials', () => {
    const xml = (s: string) => strToU8(`<?xml version="1.0"?>${s}`);
    const bytes = zipSync({
      '[Content_Types].xml': xml('<Types/>'),
      'xl/workbook.xml': xml(
        '<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
      ),
      'xl/_rels/workbook.xml.rels': xml(
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ),
      'xl/sharedStrings.xml': xml(
        '<sst><si><t>name</t></si><si><r><t>Ri</t></r><r><t>ya</t></r></si></sst>',
      ),
      'xl/styles.xml': xml(
        '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      ),
      'xl/worksheets/sheet1.xml': xml(
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>42</v></c></row>' +
          '<row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" s="1"><v>45292</v></c><c r="C3" t="b"><v>1</v></c></row></sheetData></worksheet>',
      ),
    });
    expect(readSheet(bytes, 'xlsx')).toEqual([
      ['name', '', '42'],
      [],
      ['Riya', '2024-01-01', 'TRUE'],
    ]);
    expect(excelSerialToDate(45292)).toBe('2024-01-01');
  });

  it('refuses macro workbooks, old .xls and broken files', () => {
    expect(() => detectFormat(new Uint8Array([0x50, 0x4b]), 'x.xlsm')).toThrow(SheetError);
    expect(() => detectFormat(new Uint8Array([0xd0, 0xcf, 0x11]), 'x.bin')).toThrow(SheetError);
    expect(() => readSheet(new Uint8Array([0x50, 0x4b, 1, 2, 3]), 'xlsx')).toThrow(SheetError);
    const macro = zipSync({
      '[Content_Types].xml': strToU8(
        '<Types><Override ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/></Types>',
      ),
      'xl/workbook.xml': strToU8('<workbook/>'),
    });
    expect(() => readSheet(macro, 'xlsx')).toThrow(/Macro/);
  });
});

describe('import values', () => {
  it('parses dates day-first outside the US and month-first in the US', () => {
    expect(parseDate('2014-03-09', 'IN')).toBe('2014-03-09');
    expect(parseDate('09/03/2014', 'IN')).toBe('2014-03-09');
    expect(parseDate('03/09/2014', 'US')).toBe('2014-03-09');
    expect(parseDate('31/02/2014', 'IN')).toBeUndefined();
    expect(parseDate('', 'IN')).toBeNull();
    expect(parseDate('soon', 'IN')).toBeUndefined();
  });

  it('parses gender words', () => {
    expect(parseGender('F')).toBe('female');
    expect(parseGender('Boy')).toBe('male');
    expect(parseGender('')).toBeNull();
    expect(parseGender('x?')).toBeUndefined();
  });
});
