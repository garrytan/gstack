import { describe, expect, test } from 'bun:test';
import { parseLine } from '../src/snapshot';

describe('parseLine — unquoted ariaSnapshot entries', () => {
  test('parses standard role, name, props, and inline children', () => {
    expect(parseLine('- heading "Test" [level=1]')).toEqual({
      indent: 0,
      role: 'heading',
      name: 'Test',
      props: '[level=1]',
      children: '',
      rawLine: '- heading "Test" [level=1]',
    });

    expect(parseLine('  - link "Link A":')).toEqual({
      indent: 2,
      role: 'link',
      name: 'Link A',
      props: '',
      children: '',
      rawLine: '  - link "Link A":',
    });

    expect(parseLine('- textbox "Name"')).toEqual({
      indent: 0,
      role: 'textbox',
      name: 'Name',
      props: '',
      children: '',
      rawLine: '- textbox "Name"',
    });

    expect(parseLine('- paragraph: Some text')).toEqual({
      indent: 0,
      role: 'paragraph',
      name: null,
      props: '',
      children: 'Some text',
      rawLine: '- paragraph: Some text',
    });

    expect(parseLine('- generic')).toEqual({
      indent: 0,
      role: 'generic',
      name: null,
      props: '',
      children: '',
      rawLine: '- generic',
    });
  });

  test('parses empty name and colons inside unquoted names', () => {
    expect(parseLine('- button ""')).toMatchObject({
      role: 'button',
      name: '',
      props: '',
      children: '',
    });

    expect(parseLine('- button "Trailing:"')).toMatchObject({
      role: 'button',
      name: 'Trailing:',
      props: '',
      children: '',
    });

    expect(parseLine('- link "Trailing:":')).toMatchObject({
      role: 'link',
      name: 'Trailing:',
      props: '',
      children: '',
    });

    expect(parseLine('- link "https://example.com":')).toMatchObject({
      role: 'link',
      name: 'https://example.com',
      props: '',
      children: '',
    });
  });

  test('parses multiple bracket attributes and inline text containing brackets', () => {
    expect(parseLine('- checkbox "Agree" [checked] [disabled]')).toMatchObject({
      role: 'checkbox',
      name: 'Agree',
      props: '[checked] [disabled]',
      children: '',
    });

    expect(parseLine('- paragraph: text with [brackets]')).toMatchObject({
      role: 'paragraph',
      name: null,
      props: '',
      children: 'text with [brackets]',
    });
  });

  test('unescapes JSON-escaped double quotes and backslashes in unquoted entries', () => {
    expect(parseLine('- button "Say \\"hello\\""')).toMatchObject({
      role: 'button',
      name: 'Say "hello"',
      props: '',
      children: '',
    });

    expect(parseLine('- button "Path C:\\\\Users\\\\test"')).toMatchObject({
      role: 'button',
      name: 'Path C:\\Users\\test',
      props: '',
      children: '',
    });
  });
});

describe('parseLine — YAML single-quoted ariaSnapshot entries (#5065)', () => {
  test('parses accessible names containing ": "', () => {
    const line = `- 'textbox "Which colour: dark OR light?"'`;
    expect(parseLine(line)).toEqual({
      indent: 0,
      role: 'textbox',
      name: 'Which colour: dark OR light?',
      props: '',
      children: '',
      rawLine: line,
    });
  });

  test('parses single-quoted entries with trailing colon for nested children/metadata', () => {
    const line = `- 'link "Step 1: start"':`;
    expect(parseLine(line)).toEqual({
      indent: 0,
      role: 'link',
      name: 'Step 1: start',
      props: '',
      children: '',
      rawLine: line,
    });

    expect(parseLine(`  - 'textbox "Email: work"':   `)).toMatchObject({
      indent: 2,
      role: 'textbox',
      name: 'Email: work',
      props: '',
      children: '',
    });
  });

  test('unescapes doubled single quotes inside YAML single-quoted entries', () => {
    expect(parseLine(`- 'textbox "Ann''s answer: yes"'`)).toMatchObject({
      indent: 0,
      role: 'textbox',
      name: "Ann's answer: yes",
      props: '',
      children: '',
    });

    expect(parseLine(`- 'button "Don''t stop: ''now''"'`)).toMatchObject({
      role: 'button',
      name: "Don't stop: 'now'",
    });

    expect(parseLine(`- 'button "Ends with quote: ''"'`)).toMatchObject({
      role: 'button',
      name: "Ends with quote: '",
    });
  });

  test('parses single-quoted entries with bracket attributes', () => {
    expect(parseLine(`- 'heading "Section 2: Details" [level=2]'`)).toMatchObject({
      role: 'heading',
      name: 'Section 2: Details',
      props: '[level=2]',
      children: '',
    });

    expect(parseLine(`- 'button "Action: disabled" [disabled]'`)).toMatchObject({
      role: 'button',
      name: 'Action: disabled',
      props: '[disabled]',
      children: '',
    });

    expect(parseLine(`- 'checkbox "Option: A" [checked] [disabled]'`)).toMatchObject({
      role: 'checkbox',
      name: 'Option: A',
      props: '[checked] [disabled]',
      children: '',
    });
  });

  test('parses other Playwright YAML-quoting triggers (#, braces, backticks) and indentation', () => {
    expect(parseLine(`- 'link "Issue #5065"':`)).toMatchObject({
      indent: 0,
      role: 'link',
      name: 'Issue #5065',
    });

    expect(parseLine(`- 'button "Format {json}"'`)).toMatchObject({
      role: 'button',
      name: 'Format {json}',
    });

    expect(parseLine('- \'button "Run `cmd`"\'')).toMatchObject({
      role: 'button',
      name: 'Run `cmd`',
    });

    expect(parseLine(`    - 'button "Inner: Go"'`)).toMatchObject({
      indent: 4,
      role: 'button',
      name: 'Inner: Go',
    });
  });

  test('parses single-quoted entries combining escaped double quotes and doubled apostrophes', () => {
    expect(parseLine('- \'button "Say \\"hello\\": Ann\'\'s turn"\'')).toMatchObject({
      role: 'button',
      name: `Say "hello": Ann's turn`,
      props: '',
      children: '',
    });

    expect(parseLine(String.raw`- 'button "C:\\''s: test"'`)).toMatchObject({
      role: 'button',
      name: "C:\\'s: test",
    });
  });

  test('parses single-quoted entries with inline children after colon', () => {
    expect(parseLine("- 'paragraph': Some text")).toMatchObject({
      indent: 0,
      role: 'paragraph',
      name: null,
      props: '',
      children: 'Some text',
    });

    expect(parseLine("- 'paragraph': It's Ann's text")).toMatchObject({
      indent: 0,
      role: 'paragraph',
      name: null,
      props: '',
      children: "It's Ann's text",
    });

    expect(parseLine(`- 'heading "Note: 1" [level=2]': "Inline: text"`)).toMatchObject({
      role: 'heading',
      name: 'Note: 1',
      props: '[level=2]',
      children: '"Inline: text"',
    });
  });
});

describe('parseLine — YAML double-quoted entries', () => {
  test('parses YAML double-quoted keys with escaped inner quotes, props, and inline children', () => {
    expect(parseLine('- "textbox \\"Which colour: dark OR light?\\""')).toMatchObject({
      indent: 0,
      role: 'textbox',
      name: 'Which colour: dark OR light?',
      props: '',
      children: '',
    });

    expect(parseLine('- "link \\"Step 1: start\\"":')).toMatchObject({
      role: 'link',
      name: 'Step 1: start',
      props: '',
      children: '',
    });

    expect(parseLine('- "button \\"Say \\\\\\"hi\\\\\\"\\" [disabled]"')).toMatchObject({
      role: 'button',
      name: 'Say "hi"',
      props: '[disabled]',
      children: '',
    });

    expect(parseLine('- "paragraph": Some text')).toMatchObject({
      role: 'paragraph',
      name: null,
      props: '',
      children: 'Some text',
    });

    expect(parseLine('- "heading \\"A: B\\" [level=2]": "Inline: val"')).toMatchObject({
      role: 'heading',
      name: 'A: B',
      props: '[level=2]',
      children: '"Inline: val"',
    });
  });
});

describe('parseLine — metadata, malformed inputs, and CRLF', () => {
  test('returns null for metadata lines (unquoted, single-quoted, double-quoted)', () => {
    expect(parseLine('- /url: /a')).toBeNull();
    expect(parseLine('  - /url: https://example.com')).toBeNull();
    expect(parseLine('  - /placeholder: Enter email')).toBeNull();
    expect(parseLine("- '/url': /a")).toBeNull();
    expect(parseLine("  - '/placeholder': Enter email")).toBeNull();
    expect(parseLine('- "/url": /a')).toBeNull();
  });

  test('returns null for malformed or non-node lines', () => {
    expect(parseLine('')).toBeNull();
    expect(parseLine('not a list item')).toBeNull();
    expect(parseLine(`- 'textbox "unclosed`)).toBeNull();
    expect(parseLine('- "textbox \\"unclosed')).toBeNull();
    expect(parseLine(`- 'textbox "Name"' trailing-garbage`)).toBeNull();
    expect(parseLine('- button "unclosed')).toBeNull();
    expect(parseLine('- button "Name" extra')).toBeNull();
    expect(parseLine('- button"NoSpace"')).toBeNull();
  });

  test('handles Windows CRLF trailing carriage return', () => {
    expect(parseLine(`- 'textbox "Which colour: dark OR light?"'\r`)).toMatchObject({
      role: 'textbox',
      name: 'Which colour: dark OR light?',
    });
    expect(parseLine("- 'paragraph': Some text\r")).toMatchObject({
      role: 'paragraph',
      children: 'Some text',
    });
    expect(parseLine('- paragraph: Some text\r')).toMatchObject({
      role: 'paragraph',
      children: 'Some text',
    });
  });
});
