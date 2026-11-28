/**
 * #4812 public-only mode, the pure parts: which addresses count as public,
 * the environment switch, the destination check the guard and navigation
 * share, the launch invariant, the refusal message a failed command carries,
 * and the CLI's flag parsing, refusals and daemon env.
 *
 * Value: protects=public-only refuses every non-public range and this machine's own networks, fails closed on DNS errors and mixed answers, never starts with an HTTP(S) upstream it cannot guard, with --headed, or with a bypass list or Playwright's loopback escape, and leaves the default proxy settings and config hash unchanged;
 *   fails_when=a range drops out of nonPublicAddressReason, checkDestination accepts a mixed or failed DNS answer, publicOnlyFromEnv reads a typo as off, assertPublicOnlyLaunch lets a bypass or the escape variable through, or extractGlobalFlags stops refusing an unguarded combination;
 *   why_new=the mode is new: no existing test covers public-only classification, parsing or refusals;
 *   seam=checkDestination takes a stub resolver and addressRefusalReason a stub interface list, so no DNS or network is touched; no_claim=connections through the guard are address-guard.test.ts and Chromium's traffic is public-only-e2e.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { ipBytes, nonPublicAddressReason } from '../src/url-validation';
import {
  PLAYWRIGHT_LOOPBACK_ESCAPE, PUBLIC_ONLY_CODE, PublicOnlyConfigError, addressRefusalReason, assertPublicOnlyLaunch,
  checkDestination, publicOnlyFromEnv, recordRefusal, withRefusal,
} from '../src/public-only';
import { computeConfigHash, resolveProxy } from '../src/proxy-config';
import { buildRestartEnv, extractGlobalFlags } from '../src/cli';
import { isCdpMethodAllowed } from '../src/cdp-allowlist';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserManager } from '../src/browser-manager';

describe('nonPublicAddressReason', () => {
  const refused = [
    '0.0.0.0', '0.255.255.255', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.1.2.3',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.168.1.1',
    '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
    '100.100.100.200', '2852039166', '0x7f000001', '017700000001',
    '::', '::1', '[::1]', 'fe80::1', 'febf::1', 'fec0::1', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:10.1.2.3', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b:1::1', '2002:7f00:1::1', '2002:c0a8:101::1',
    '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:2::1', '2001:db8::1', '3fff::1', '100::1', '5f00::1', '4000::1',
  ];
  for (const address of refused) {
    test(`refuses ${address}`, () => { expect(nonPublicAddressReason(address)).not.toBeNull(); });
  }
  const allowed = ['8.8.8.8', '1.1.1.1', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0',
    '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '223.255.255.255', '2606:4700::1111', '2a00:1450::1',
    '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1', '2001:200::1'];
  for (const address of allowed) {
    test(`allows ${address}`, () => { expect(nonPublicAddressReason(address)).toBeNull(); });
  }
  test('names the kind of address', () => {
    expect(nonPublicAddressReason('127.0.0.1')).toBe('loopback address');
    expect(nonPublicAddressReason('10.0.0.1')).toBe('private address');
    expect(nonPublicAddressReason('169.254.169.254')).toBe('link-local or cloud metadata address');
    expect(nonPublicAddressReason('fd00::1')).toBe('unique local (private) address');
  });
  test('a host name is not an IP literal', () => { expect(nonPublicAddressReason('example.com')).toBeNull(); });
});

describe('addressRefusalReason', () => {
  const nets = [{ bytes: ipBytes('34.1.2.3')!, bits: 20, cidr: '34.1.2.3/20' }, { bytes: ipBytes('2600:1f18::5')!, bits: 64, cidr: '2600:1f18::5/64' }];
  test("refuses public addresses on this machine's own networks", () => {
    expect(addressRefusalReason('34.1.15.200', nets)).toBe("address on this machine's own network (34.1.2.3/20)");
    expect(addressRefusalReason('2600:1f18::99', nets)).toContain("this machine's own network");
    expect(addressRefusalReason('34.1.16.1', nets)).toBeNull();
    expect(addressRefusalReason('2600:1f18:0:1::1', nets)).toBeNull();
  });
  test('non-public reasons come first and a name is never an address', () => {
    expect(addressRefusalReason('10.0.0.1', [])).toBe('private address');
    expect(addressRefusalReason('example.com', [])).toBe('not an IP address');
  });
});

describe('publicOnlyFromEnv', () => {
  test('on and off spellings', () => {
    for (const v of ['1', 'true', 'on']) expect(publicOnlyFromEnv({ BROWSE_PUBLIC_ONLY: v }).on).toBe(true);
    for (const v of ['', '0', 'false', 'off']) expect(publicOnlyFromEnv({ BROWSE_PUBLIC_ONLY: v }).on).toBe(false);
    expect(publicOnlyFromEnv({}).on).toBe(false);
    expect(publicOnlyFromEnv({}, true).on).toBe(true);
  });
  test('any other value throws instead of silently meaning off', () => {
    for (const v of ['yes', 'TRUE', 'On', '2', ' 1']) expect(() => publicOnlyFromEnv({ BROWSE_PUBLIC_ONLY: v })).toThrow(PublicOnlyConfigError);
    expect(() => publicOnlyFromEnv({ BROWSE_PUBLIC_ONLY: '1', BROWSE_PUBLIC_ONLY_UPSTREAM: 'yes' })).toThrow(PublicOnlyConfigError);
  });
  test('the trusted upstream counts only with public-only on', () => {
    expect(publicOnlyFromEnv({ BROWSE_PUBLIC_ONLY: '1', BROWSE_PUBLIC_ONLY_UPSTREAM: 'trusted' }).trustedUpstream).toBe(true);
    expect(publicOnlyFromEnv({ BROWSE_PUBLIC_ONLY_UPSTREAM: 'trusted' }).trustedUpstream).toBe(false);
  });
});

describe('checkDestination', () => {
  const resolver = (answers: Record<string, string[]>) => async (host: string) => {
    if (!(host in answers)) throw new Error('ENOTFOUND');
    return answers[host];
  };
  const dns = resolver({ 'public.test': ['8.8.8.8', '2606:4700::1111'], 'mixed.test': ['8.8.8.8', '10.0.0.5'], 'rebind.test': ['127.0.0.1'], 'empty.test': [] });
  test('a public name passes with the addresses it was checked against', async () => {
    expect(await checkDestination('public.test', 443, { resolver: dns })).toEqual({ addresses: ['8.8.8.8', '2606:4700::1111'] });
    expect(await checkDestination('8.8.8.8', 80, { resolver: dns })).toEqual({ addresses: ['8.8.8.8'] });
  });
  test('refuses when any answer is non-public, when DNS fails or answers nothing, and loopback names without DNS', async () => {
    expect(await checkDestination('mixed.test', 443, { resolver: dns })).toEqual({ reason: 'resolves to 10.0.0.5, a private address' });
    expect(await checkDestination('rebind.test', 443, { resolver: dns })).toEqual({ reason: 'resolves to 127.0.0.1, a loopback address' });
    expect(await checkDestination('missing.test', 443, { resolver: dns })).toEqual({ reason: 'DNS lookup failed' });
    expect(await checkDestination('empty.test', 443, { resolver: dns })).toEqual({ reason: 'DNS lookup returned no address' });
    for (const host of ['localhost', 'LOCALHOST.', 'app.localhost']) {
      expect(await checkDestination(host, 3000, { resolver: async () => ['8.8.8.8'] })).toEqual({ reason: 'loopback name' });
    }
    expect(await checkDestination('127.0.0.1', 80, { resolver: dns })).toEqual({ reason: 'loopback address' });
    expect(await checkDestination('[::1]', 80, { resolver: dns })).toEqual({ reason: 'loopback address' });
  });
});

describe('assertPublicOnlyLaunch', () => {
  const guard = 'socks5://127.0.0.1:4000';
  test('passes only for the pinned guard with no bypass and no loopback escape', () => {
    expect(() => assertPublicOnlyLaunch({ server: guard }, guard, {})).not.toThrow();
    expect(() => assertPublicOnlyLaunch(null, guard, {})).toThrow(/its proxy is none/);
    expect(() => assertPublicOnlyLaunch({ server: 'socks5://127.0.0.1:4001' }, guard, {})).toThrow(/not the public-only guard/);
    expect(() => assertPublicOnlyLaunch({ server: guard, bypass: 'localhost' }, guard, {})).toThrow(/bypass list is set/);
    expect(() => assertPublicOnlyLaunch({ server: guard }, guard, { [PLAYWRIGHT_LOOPBACK_ESCAPE]: '1' })).toThrow(new RegExp(PLAYWRIGHT_LOOPBACK_ESCAPE));
  });
});

describe('refusal errors', () => {
  test('a command error names the refusal recorded while it ran, with the code and fix', () => {
    const before = Date.now();
    expect(withRefusal('net::ERR_SOCKS_CONNECTION_FAILED', before)).toBe('net::ERR_SOCKS_CONNECTION_FAILED');
    recordRefusal('10.0.0.5:80', 'private address');
    expect(withRefusal('net::ERR_SOCKS_CONNECTION_FAILED at http://203.0.114.1/', before)).toBe('net::ERR_SOCKS_CONNECTION_FAILED at http://203.0.114.1/');
    expect(withRefusal('locator.click: Timeout 5000ms exceeded', before)).toBe('locator.click: Timeout 5000ms exceeded');
    const message = withRefusal('net::ERR_SOCKS_CONNECTION_FAILED at http://10.0.0.5/', before);
    expect(message).toStartWith(`public-only refused 10.0.0.5:80 (private address) [${PUBLIC_ONLY_CODE}]. fix:`);
    expect(message).toContain("run 'browse disconnect'");
    expect(message).toContain('BROWSER.md#public-only-mode');
    expect(message).toEndWith('(net::ERR_SOCKS_CONNECTION_FAILED at http://10.0.0.5/)');
    expect(withRefusal('net::ERR_FAILED', Date.now() + 1000)).toBe('net::ERR_FAILED');
  });
});

describe('proxy settings in public-only mode', () => {
  test('nothing skips the proxy: NO_PROXY and loopback leave the bypass list', () => {
    const env = { HTTPS_PROXY: 'socks5://proxy.example:1080', NO_PROXY: 'corp.example' };
    expect(resolveProxy(null, env).bypass).toContain('localhost');
    expect(resolveProxy(null, env, true)).toMatchObject({ url: 'socks5://proxy.example:1080', bypass: null, noProxyRules: null });
  });
  test('the config hash changes only when public-only is on', () => {
    const base = { proxyUrl: null, headed: false };
    expect(computeConfigHash({ ...base, publicOnly: false })).toBe(computeConfigHash(base));
    expect(computeConfigHash({ ...base, publicOnly: true })).not.toBe(computeConfigHash(base));
    expect(computeConfigHash({ ...base, publicOnly: true, trustedUpstream: true })).not.toBe(computeConfigHash({ ...base, publicOnly: true }));
  });
});

describe('CLI flags', () => {
  test('--public-only is stripped, hashed and forwarded to the daemon', () => {
    const flags = extractGlobalFlags(['goto', '--public-only', 'https://example.com'], {}, 'linux');
    expect(flags).toMatchObject({ args: ['goto', 'https://example.com'], publicOnly: true, trustedUpstream: false });
    expect(flags.configHash).not.toBe(extractGlobalFlags(['goto', 'https://example.com'], {}, 'linux').configHash);
    expect(buildRestartEnv(flags, null)).toMatchObject({ BROWSE_PUBLIC_ONLY: '1' });
    const plain = extractGlobalFlags(['goto', 'https://example.com'], {}, 'linux');
    expect(plain.publicOnly).toBe(false);
    expect(buildRestartEnv(plain, null).BROWSE_PUBLIC_ONLY).toBeUndefined();
  });
  test('refuses --headed, an unguardable HTTP(S) upstream and a typo, with exit-2 errors', () => {
    expect(() => extractGlobalFlags(['goto', 'x'], { BROWSE_PUBLIC_ONLY: 'yes' }, 'linux')).toThrow(PublicOnlyConfigError);
    expect(() => extractGlobalFlags(['--headed', 'goto', 'x'], { BROWSE_PUBLIC_ONLY: '1' }, 'linux')).toThrow(/--headed/);
    expect(() => extractGlobalFlags(['goto', 'x'], { BROWSE_PUBLIC_ONLY: '1', HTTPS_PROXY: 'http://proxy.corp:3128' }, 'linux')).toThrow(/HTTP\(S\) proxy from HTTPS_PROXY/);
    expect(() => extractGlobalFlags(['--public-only', '--proxy', 'https://proxy.corp:3128', 'goto', 'x'], {}, 'linux')).toThrow(PublicOnlyConfigError);
  });
  test('a SOCKS5 upstream is guarded, and a trusted HTTP(S) upstream is allowed with nothing bypassing it', () => {
    expect(extractGlobalFlags(['goto', 'x'], { BROWSE_PUBLIC_ONLY: '1', ALL_PROXY: 'socks5://sock.example:1080' }, 'linux')).toMatchObject({ publicOnly: true, proxyBypass: null });
    const trusted = extractGlobalFlags(['goto', 'x'], { BROWSE_PUBLIC_ONLY: '1', BROWSE_PUBLIC_ONLY_UPSTREAM: 'trusted', HTTPS_PROXY: 'http://proxy.corp:3128' }, 'linux');
    expect(trusted).toMatchObject({ publicOnly: true, trustedUpstream: true, proxyBypass: null });
    expect(buildRestartEnv(trusted, null)).toMatchObject({ BROWSE_PUBLIC_ONLY: '1', BROWSE_PUBLIC_ONLY_UPSTREAM: 'trusted' });
    expect(buildRestartEnv(trusted, null).BROWSE_PROXY_BYPASS).toBeUndefined();
  });
});

test('raw CDP cannot create a browser context with its own proxy', () => {
  expect(isCdpMethodAllowed('Target.createBrowserContext')).toBe(false);
});

describe('#4812 review fixes', () => {
  test("a mapped IPv6 address is judged against this machine's IPv4 networks", () => {
    const nets = [{ bytes: [8, 8, 8, 0], bits: 24, cidr: '8.8.8.0/24' }];
    expect(addressRefusalReason('::ffff:8.8.8.8', nets)).toBe("address on this machine's own network (8.8.8.0/24)");
    expect(addressRefusalReason('::ffff:8.8.4.4', nets)).toBeNull();
  });

  test('a refusal leads only an error that names its exact host', () => {
    const before = Date.now();
    recordRefusal('a.example:443', 'DNS lookup failed');
    expect(withRefusal('net::ERR_FAILED at https://data.a.example/', before)).not.toContain(PUBLIC_ONLY_CODE);
    expect(withRefusal('net::ERR_FAILED at https://xa.example/', before)).not.toContain(PUBLIC_ONLY_CODE);
    expect(withRefusal('net::ERR_FAILED at https://a.example/x', before)).toContain(PUBLIC_ONLY_CODE);
  });

  test('handoff is refused, and never suggested, in public-only mode', async () => {
    const saved = process.env.BROWSE_STATE_FILE;
    process.env.BROWSE_STATE_FILE = path.join(os.tmpdir(), 'browse-public-only-handoff', 'browse.json');
    try {
      const bm = new BrowserManager();
      bm.setProxyConfig({ server: 'socks5://127.0.0.1:9' });
      bm.setPublicOnly();
      await expect(bm.handoff('help')).rejects.toThrow('public-only mode cannot hand off');
      for (let i = 0; i < 3; i++) bm.incrementFailures();
      expect(bm.getFailureHint()).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.BROWSE_STATE_FILE;
      else process.env.BROWSE_STATE_FILE = saved;
    }
  });
});
