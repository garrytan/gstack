import { describe, expect, test } from 'bun:test';
import {
  applyFollowUpIntent,
  isCancelCommand,
  parseIntent,
  resolveClarification,
} from '../lib/voice-preview/intent';

describe('voice intent: directional feasibility of natural mid-note self-corrections', () => {
  const selfCorrectionCases = [
    { label: 'em-dash + actually wait', transcript: 'add CSV export for all rows — actually wait, filtered rows only', expectedFormat: 'csv', expectedMarker: 'actually wait' },
    { label: 'comma + scratch that', transcript: 'export everything, scratch that, just the filtered ones', expectedFormat: null, expectedMarker: 'scratch that' },
    { label: 'comma + no + only filtered view', transcript: 'CSV for the whole list, no, only the filtered view', expectedFormat: 'csv', expectedMarker: 'no' },
    { label: 'wait no + current filter', transcript: 'add CSV export for all items, wait no, only what matches the current filter', expectedFormat: 'csv', expectedMarker: 'wait no' },
    { label: 'on second thought + format and scope change', transcript: 'download all records as JSON, on second thought make it CSV for the filtered subset', expectedFormat: 'csv', expectedMarker: 'on second thought' },
  ] as const;

  for (const tc of selfCorrectionCases) {
    test(`resolves filtered_only cleanly for phrasing: ${tc.label}`, () => {
      const spec = parseIntent(tc.transcript);
      expect(spec.rowScope).toBe('filtered_only');
      expect(spec.format).toBe(tc.expectedFormat);
      expect(spec.needsClarification).toBe(false);
      expect(spec.clarificationQuestion).toBeNull();
      expect(spec.ambiguities).toEqual([]);
      const scopeCorrection = spec.correctionsApplied.find((c) => c.field === 'rowScope');
      expect(scopeCorrection).toBeDefined();
      expect(scopeCorrection?.superseded).toBe('all_rows');
      expect(scopeCorrection?.resolvedTo).toBe('filtered_only');
      expect(scopeCorrection?.marker).toBe(tc.expectedMarker);
      expect(scopeCorrection?.supersededClause.length).toBeGreaterThan(0);
      expect(scopeCorrection?.replacementClause.length).toBeGreaterThan(0);
    });
  }

  test('does not invert comparative phrases (instead of, rather than, not X) or ordinary word no', () => {
    expect(parseIntent('export the list as csv rather than json').format).toBe('csv');
    expect(parseIntent('use csv instead of json for the export').format).toBe('csv');
    expect(parseIntent('Export as JSON instead of CSV').format).toBe('json');
    expect(parseIntent('Export as PDF, not CSV').format).toBe('pdf');

    const filt1 = parseIntent('export the filtered rows rather than all rows as csv');
    expect(filt1.rowScope).toBe('filtered_only');
    expect(filt1.format).toBe('csv');

    expect(parseIntent('Export filtered rows instead of all rows').rowScope).toBe('filtered_only');
    expect(parseIntent('Export all rows, not filtered rows').rowScope).toBe('all_rows');

    const noBlank = parseIntent('add CSV export for filtered rows with no blank lines');
    expect(noBlank.rowScope).toBe('filtered_only');
    expect(noBlank.correctionsApplied).toEqual([]);

    const hyphenCol = parseIntent('remove auto-cancel');
    expect(hyphenCol.action).toBe('remove_columns');
    expect(hyphenCol.excludedColumns).toEqual(['auto_cancel']);
  });

  test('handles mid-note cancel, replacement columns without trailing instead, action overrides, and filter replacement', () => {
    expect(parseIntent('export all rows — actually wait, cancel').action).toBe('cancel');
    expect(parseIntent('export as CSV, never mind').action).toBe('cancel');
    expect(parseIntent('export as CSV — wait, never mind, cancel that').action).toBe('cancel');

    const colReplace = parseIntent('drop email, actually drop phone instead');
    expect(colReplace.excludedColumns).toEqual(['phone']);

    const actionReplace = parseIntent('Make it nicer — actually wait, add a dark mode toggle');
    expect(actionReplace.action).toBe('add_feature');
    expect(actionReplace.target).toBe('dark_mode_toggle');
    expect(actionReplace.needsClarification).toBe(false);

    const sortReplace = parseIntent('Add a CSV export — scratch that, sort the table by created_at');
    expect(sortReplace.action).toBe('sort_view');

    const filterReplace = parseIntent('export CSV for filtered rows where status is pending — wait no, where status is active');
    expect(filterReplace.action).toBe('add_export');
    expect(filterReplace.target).toBe('csv_export');
    expect(filterReplace.format).toBe('csv');
    expect(filterReplace.rowScope).toBe('filtered_only');
    expect(filterReplace.filters).toHaveLength(1);
    expect(filterReplace.filters[0]?.value).toBe('active');
    expect(filterReplace.correctionsApplied.some((c) => c.field === 'filters' && c.resolvedTo === 'status:eq:active')).toBe(true);

    for (const switchText of [
      'export CSV for filtered rows — actually just filter where status is active',
      'export CSV — scratch that, filter where status is active',
      'export CSV — scratch that, show only active rows',
      'add a dark mode toggle — scratch that, filter by status is active',
      'add a dark mode toggle — scratch that, filter where status is active',
      'sort the table by name — scratch that, filter by status = active',
    ]) {
      const sw = parseIntent(switchText);
      expect(sw.action).toBe('filter_view');
      expect(sw.target).toBe('table_filter');
      expect(sw.format).toBeNull();
      expect(sw.filters[0]?.value).toBe('active');
    }

    const reportScopeKeep = parseIntent('export the report — actually export the filtered rows');
    expect(reportScopeKeep.action).toBe('add_export');
    expect(reportScopeKeep.target).toBe('report');
    expect(reportScopeKeep.rowScope).toBe('filtered_only');

    const sameActionTarget = parseIntent('add a search box — actually add a date picker');
    expect(sameActionTarget.action).toBe('add_feature');
    expect(sameActionTarget.target).toBe('date_picker');
    expect(sameActionTarget.needsClarification).toBe(false);
    expect(sameActionTarget.correctionsApplied.some((c) => c.field === 'target' && c.superseded === 'search_box' && c.resolvedTo === 'date_picker')).toBe(true);

    const followUpTarget = applyFollowUpIntent(parseIntent('add a search box'), 'actually add a date picker');
    expect(followUpTarget.action).toBe('add_feature');
    expect(followUpTarget.target).toBe('date_picker');

    const csvScopePreservesTarget = parseIntent('export CSV for all rows — wait no, export the filtered rows');
    expect(csvScopePreservesTarget.action).toBe('add_export');
    expect(csvScopePreservesTarget.format).toBe('csv');
    expect(csvScopePreservesTarget.target).toBe('csv_export');
    expect(csvScopePreservesTarget.rowScope).toBe('filtered_only');
  });
});

describe('voice intent: follow-up column exclusions strictly preserve prior scope and filters', () => {
  test('follow-up remove email merges into excludedColumns while preserving filtered_only and active filters', () => {
    const initial = parseIntent('add CSV export for filtered rows only where status is active and region is west');
    expect(initial.rowScope).toBe('filtered_only');
    expect(initial.filters).toHaveLength(2);
    expect(initial.filters.map((f) => `${f.field}:${f.value}`)).toEqual(['status:active', 'region:west']);

    const updated = applyFollowUpIntent(initial, 'remove email');
    expect(updated.excludedColumns).toEqual(['email']);
    expect(updated.rowScope).toBe('filtered_only');
    expect(updated.filters).toEqual(initial.filters);
    expect(updated.format).toBe('csv');
    expect(updated.target).toBe('csv_export');
    expect(updated.action).toBe('add_export');
    expect(updated.needsClarification).toBe(false);
    expect(initial.excludedColumns).toEqual([]);
  });

  test('follow-up drop column, scope update phrasings, and null-prior guard work cleanly', () => {
    const initial = parseIntent('export everything, scratch that, just the filtered ones where tier equals enterprise');
    const step1 = applyFollowUpIntent(initial, 'drop the email column');
    expect(step1.excludedColumns).toEqual(['email']);
    expect(step1.rowScope).toBe('filtered_only');
    expect(step1.filters).toEqual(initial.filters);

    const step2 = applyFollowUpIntent(step1, 'also exclude email and internal notes fields');
    expect(step2.excludedColumns).toEqual(['email', 'internal_notes']);
    expect(step2.rowScope).toBe('filtered_only');

    const allSpec = parseIntent('add CSV export for all rows');
    expect(applyFollowUpIntent(allSpec, 'Actually only the filtered items').rowScope).toBe('filtered_only');
    expect(applyFollowUpIntent(allSpec, 'Use the current filter').rowScope).toBe('filtered_only');

    const fromNull = applyFollowUpIntent(null, 'add CSV export for filtered rows only');
    expect(fromNull.format).toBe('csv');
    expect(fromNull.rowScope).toBe('filtered_only');

    const filteredInit = parseIntent('add CSV export for filtered rows only where status is active');
    const toAll = applyFollowUpIntent(filteredInit, 'actually make it all rows');
    expect(toAll.rowScope).toBe('all_rows');
    expect(toAll.filters).toEqual([]);

    const allWithFilter = parseIntent('export all records where status is active as csv');
    expect(allWithFilter.rowScope).toBe('all_rows');
    expect(allWithFilter.filters).toHaveLength(1);
    expect(allWithFilter.filters[0]).toMatchObject({ field: 'status', operator: 'eq', value: 'active' });
    const switchedFmt = applyFollowUpIntent(allWithFilter, 'make it json');
    expect(switchedFmt.format).toBe('json');
    expect(switchedFmt.rowScope).toBe('all_rows');
    expect(switchedFmt.filters).toEqual(allWithFilter.filters);
    const droppedCol = applyFollowUpIntent(allWithFilter, 'also remove the email column');
    expect(droppedCol.excludedColumns).toEqual(['email']);
    expect(droppedCol.filters).toEqual(allWithFilter.filters);
    const clearedExplicit = applyFollowUpIntent(allWithFilter, 'export all rows instead');
    expect(clearedExplicit.rowScope).toBe('all_rows');
    expect(clearedExplicit.filters).toEqual([]);

    const featInit = parseIntent('add a dark mode toggle to the settings header');
    const toCsv = applyFollowUpIntent(featInit, 'also export as CSV');
    expect(toCsv.action).toBe('add_export');
    expect(toCsv.target).toBe('csv_export');
  });
});

describe('voice intent: ambiguity detection, clarification resolution, and 0/N false-positive over-asks', () => {
  test('ambiguous notes set needsClarification=true with ONE concise blocking question', () => {
    for (const note of ['export the report', 'make it nicer', 'send me that list']) {
      const spec = parseIntent(note);
      expect(spec.needsClarification).toBe(true);
      expect(spec.ambiguities.length).toBeGreaterThan(0);
      expect(typeof spec.clarificationQuestion).toBe('string');
      expect(spec.clarificationQuestion!.endsWith('?')).toBe(true);
      expect(spec.clarificationQuestion!.split('?').length - 1).toBe(1);
    }
  });

  test('resolveClarification merges clear voice or structured tap replies and returns VOICE_CLARIFY_EXHAUSTED when still unclear', () => {
    const vague = parseIntent('export the report');
    const byVoice = resolveClarification(vague, 'CSV, filtered rows only', { clarificationsUsed: 1, maxClarifications: 1 });
    expect(byVoice.ok).toBe(true);
    if (byVoice.ok) {
      expect(byVoice.cancelled).toBe(false);
      expect(byVoice.spec.needsClarification).toBe(false);
      expect(byVoice.spec.format).toBe('csv');
      expect(byVoice.spec.rowScope).toBe('filtered_only');
    }

    const byTap = resolveClarification(vague, 'format=json;scope=all_rows', { clarificationsUsed: 1, maxClarifications: 1 });
    expect(byTap.ok).toBe(true);
    if (byTap.ok) { expect(byTap.spec.format).toBe('json'); expect(byTap.spec.rowScope).toBe('all_rows'); }

    const cancelled = resolveClarification(vague, 'Cancel', { clarificationsUsed: 1, maxClarifications: 1 });
    expect(cancelled.ok && cancelled.cancelled && cancelled.spec.action === 'cancel').toBe(true);

    const exhausted = resolveClarification(vague, 'sure just do whatever works', { clarificationsUsed: 1, maxClarifications: 1 });
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) { expect(exhausted.code).toBe('VOICE_CLARIFY_EXHAUSTED'); expect(exhausted.spec.needsClarification).toBe(true); }
  });

  test('0/4 false-positive over-asks across diverse domain-agnostic clear voice notes', () => {
    const clearNotes = [
      'add CSV export for filtered rows only',
      'add a dark mode toggle to the settings header',
      'sort the table by created date descending and hide the internal id column',
      'filter the orders list where status is open and export as JSON',
    ];
    let overAsks = 0;
    for (const note of clearNotes) {
      const spec = parseIntent(note);
      if (spec.needsClarification) overAsks += 1;
      expect(spec.clarificationQuestion).toBeNull();
    }
    expect(overAsks).toBe(0);
  });

  test('isCancelCommand recognizes explicit cancel commands without matching mid-note self-corrections', () => {
    expect(isCancelCommand('Cancel')).toBe(true);
    expect(isCancelCommand('/cancel')).toBe(true);
    expect(isCancelCommand('never mind')).toBe(true);
    expect(isCancelCommand('export all rows, never mind, filtered rows only')).toBe(false);
  });
});
