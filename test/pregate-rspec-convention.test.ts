/**
 * Rails autoloads constants, so a Ruby source names no require a test could
 * follow. The RSpec and Minitest conventions map it instead: `app/<path>.rb`
 * and `lib/<path>.rb` select `spec/<path>_spec.rb` or `test/<path>_test.rb`
 * (for lib/ also `spec/lib/` and `test/lib/`) when that test exists, at the
 * repo root or under an engine's own root.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { buildGraph, testsFor } from '../lib/pregate/import-graph';
import { cleanup, commit, makeFixtureRepo, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const fixture = () => { const r = makeFixtureRepo(); repos.push(r); return r; };
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe('import graph: RSpec specs mirror app/ and lib/', () => {
  // Value: protects=a Rails source under app/ or lib/ selects the spec at its conventional path, though no require names it;
  //   fails_when=the RSpec convention edge is removed; why_new=Ruby sources had no test lane in a Rails repo (#4211);
  //   seam=none; no_claim=running RSpec (graph only)
  test('app/, a class-named directory and lib/ files select the spec at the conventional path', () => {
    const repo = fixture();
    commit(repo, {
      'app/services/plugins/weather.rb': 'class Plugins::Weather; end\n',
      'app/services/plugins/weather/api.rb': 'class Plugins::Weather::Api; end\n',
      'app/models/user.rb': 'class User; end\n',
      'lib/parser.rb': 'class Parser; end\n',
      'spec/rails_helper.rb': '# loads the app\n',
      'spec/services/plugins/weather_spec.rb': "require 'rails_helper'\nRSpec.describe Plugins::Weather do; end\n",
      'spec/services/plugins/weather/api_spec.rb': "require 'rails_helper'\nRSpec.describe Plugins::Weather::Api do; end\n",
      'spec/models/user_spec.rb': "require 'rails_helper'\nRSpec.describe User do; end\n",
      'spec/lib/parser_spec.rb': "require 'rails_helper'\nRSpec.describe Parser do; end\n",
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'app/services/plugins/weather.rb').tests).toEqual(['spec/services/plugins/weather_spec.rb']);
    expect(testsFor(g, 'app/services/plugins/weather/api.rb').tests).toEqual(['spec/services/plugins/weather/api_spec.rb']);
    expect(testsFor(g, 'app/models/user.rb').tests).toEqual(['spec/models/user_spec.rb']);
    expect(testsFor(g, 'lib/parser.rb').tests).toEqual(['spec/lib/parser_spec.rb']);
  });

  test('a spec under an engine or package root selects the source under that root', () => {
    const repo = fixture();
    commit(repo, {
      'engines/billing/app/models/invoice.rb': 'class Invoice; end\n',
      'engines/billing/lib/billing.rb': 'module Billing; end\n',
      'engines/billing/spec/models/invoice_spec.rb': 'RSpec.describe Invoice do; end\n',
      'engines/billing/spec/lib/billing_spec.rb': 'RSpec.describe Billing do; end\n',
    });
    const g = buildGraph(repo.work);
    expect(testsFor(g, 'engines/billing/app/models/invoice.rb').tests).toEqual(['engines/billing/spec/models/invoice_spec.rb']);
    expect(testsFor(g, 'engines/billing/lib/billing.rb').tests).toEqual(['engines/billing/spec/lib/billing_spec.rb']);
  });

  test('no edge when the conventional spec does not exist', () => {
    const repo = fixture();
    commit(repo, {
      'app/models/order.rb': 'class Order; end\n',
      'spec/models/user_spec.rb': 'RSpec.describe User do; end\n',
    });
    expect(testsFor(buildGraph(repo.work), 'app/models/order.rb').tests).toEqual([]);
  });

  test('a gem spec directly under spec/ selects the lib/ file it mirrors', () => {
    const repo = fixture();
    commit(repo, {
      'lib/parser.rb': 'class Parser; end\n',
      'spec/parser_spec.rb': 'RSpec.describe Parser do; end\n',
    });
    expect(testsFor(buildGraph(repo.work), 'lib/parser.rb').tests).toEqual(['spec/parser_spec.rb']);
  });
});

describe('import graph: Minitest tests mirror app/ and lib/', () => {
  // Value: protects=a Ruby source in a Rails app, engine or gem selects the Minitest file at its conventional path;
  //   fails_when=the convention maps RSpec only; why_new=every app/**/*.rb had no test lane in a Minitest repo (#6002);
  //   seam=none; no_claim=running Minitest (graph only)
  test('Rails, engine and gem sources select their own test and no other', () => {
    const repo = fixture();
    const pairs = [
      ['app/models/user.rb', 'test/models/user_test.rb'],
      ['app/models/staging/state.rb', 'test/models/staging/state_test.rb'],
      ['lib/tasks_helper.rb', 'test/lib/tasks_helper_test.rb'],
      ['lib/parser.rb', 'test/parser_test.rb'],
      ['engines/billing/app/models/invoice.rb', 'engines/billing/test/models/invoice_test.rb'],
      ['engines/billing/lib/billing.rb', 'engines/billing/test/billing_test.rb'],
    ] as const;
    commit(repo, {
      ...Object.fromEntries(pairs.flat().map(f => [f, '# autoloaded\n'])),
      'app/models/order.rb': 'class Order; end\n',
      'test/integration/checkout_test.rb': '# names no source file\n',
    });
    const g = buildGraph(repo.work);
    for (const [source, covering] of pairs) expect(testsFor(g, source).tests, source).toEqual([covering]);
    expect(testsFor(g, 'app/models/order.rb').tests).toEqual([]);
  });
});
