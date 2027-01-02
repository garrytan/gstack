/**
 * Plan B4: what the /autoplan runner loads of a review skill. A manifest
 * section's `scope` is optional (default `always`), and a scoped section stays
 * whenever its scope is uncertain.
 */
import { describe, expect, test } from 'bun:test';
import { sectionLoadFor, sectionScopeOff, type Scope } from '../lib/autoplan-prompts';

describe('what /autoplan loads of a review skill (plan B4)', () => {
  test('/autoplan loads a one-page review skill whole, with no sections and no checklist', () => {
    const scope: Scope = { ui: false, dx: false, ui_matches: 0, dx_matches: 0, developer_tool: false, agent_primary: false, sources: { ui: 'detected', dx: 'detected' } };
    for (const mode of ['light', 'full'] as const) {
      expect(sectionLoadFor('eng', scope, mode)).toEqual({ checklist: null, loaded: [], skipped: [], line: 'Skipped sections: none (scope: ui=no,dx=no,source=ui:detected,dx:detected)' });
    }
  });

  test('a section with no scope is never skipped, and a scoped one is skipped only when its scope is certainly off', () => {
    const detectedNoUi: Scope = { ui: false, dx: true, ui_matches: 0, dx_matches: 4, developer_tool: false, agent_primary: false, sources: { ui: 'detected', dx: 'detected' } };
    for (const mode of ['light', 'full'] as const) {
      expect(sectionLoadFor('design', detectedNoUi, mode)).toEqual({ checklist: null, loaded: ['new-look', 'mockups'], skipped: [],
        line: 'Skipped sections: none (scope: ui=no,dx=yes,source=ui:detected,dx:detected)' });
    }
    // a scoped section is skipped only when its scope is off by flags or detected with zero matches; weak detection keeps it
    expect(sectionScopeOff('ui', detectedNoUi)).toBe(true);
    expect(sectionScopeOff('ui', { ...detectedNoUi, ui_matches: 1 })).toBe(false);
    expect(sectionScopeOff('ui', { ...detectedNoUi, sources: { ui: 'flag', dx: 'detected' } })).toBe(true);
    expect(sectionScopeOff('ui', { ...detectedNoUi, sources: { ui: 'flag', dx: 'detected' }, ui: true })).toBe(false);
    expect(sectionScopeOff('ui', { ...detectedNoUi, ui_matches: 1, sources: { ui: 'marker', dx: 'detected' } })).toBe(true);
    expect(sectionScopeOff('dx', { ...detectedNoUi, dx: false, dx_matches: 2, sources: { ui: 'detected', dx: 'flag' } })).toBe(true);
    expect(sectionScopeOff('ui', { ...detectedNoUi, sources: undefined as never, source: 'flags', ui_matches: 1 })).toBe(true);
    expect(sectionScopeOff('dx', { ...detectedNoUi, dx: false, dx_matches: 0 })).toBe(true);
    expect(sectionScopeOff('dx', { ...detectedNoUi, dx: false, dx_matches: 2 })).toBe(false);
    for (const s of ['always', 'db', 'perf', 'security', 'incident'] as const) expect(sectionScopeOff(s, { ...detectedNoUi, ui: false, dx: false, dx_matches: 0 })).toBe(false);
  });
});
