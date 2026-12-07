/**
 * Permanent $0-API item-level validation suite for the redesign task-preservation
 * guard (lib/design-lint/redesign-kept.ts and bin/gstack-design-lint --before/--kept/--intent):
 *   1. >=20 clean legitimate redesign pairs with independently pre-frozen intent.json
 *      -> asserts <=5% item-level FP AND <=10% pair-level FP (<=2/20).
 *   2. >=50 planted task/control drop and broken-outcome mutations across real page
 *      fixtures (including duplicate-label swallowing and surviving-label traps)
 *      -> asserts >=90% recall (>=45/50).
 *   3. 100% exit 3 (inconclusive) on unhydrated / blank DOM shells.
 *   4. CLI integration, JSON output, usage errors, and Floor-wall immutability.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  compareKept,
  extractStaticSnapshot,
  formatKeptResult,
  normalizeHref,
  parseIntentManifest,
  solveBipartiteMatching,
  type IntentManifest,
} from '../lib/design-lint/redesign-kept';
import { RULES } from '../lib/design-lint/rules/ids';
import { applyWaivers, FLOOR_REFUSAL, resolveWaivers } from '../lib/design-lint/waivers';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-design-lint');
const tmpDirs: string[] = [];

afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function mkDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-lint-kept-'));
  tmpDirs.push(dir);
  return dir;
}

function runBin(args: string[], cwd = ROOT) {
  const r = Bun.spawnSync([process.execPath, ...bunIsolationArgs(), BIN, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const page = (body: string, head = ''): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Test App</title>${head}</head><body>${body}</body></html>`;

interface RedesignPair {
  name: string;
  before: string;
  after: string;
  intent: IntentManifest;
  fileExt?: string;
}

/**
 * 24 realistic, diverse legitimate redesign pairs with independently pre-frozen
 * intent.json manifests. Every after page materially reorganizes markup, layout,
 * CSS classes, copy, or semantics while keeping the real interactive tasks working.
 */
const CLEAN_REDESIGN_PAIRS: RedesignPair[] = [
  {
    name: '01-saas-marketing-landing',
    before: page(`
      <header><nav><a href="/features">Features</a><a href="/pricing">Pricing</a><a href="/login">Log in</a></nav></header>
      <main><h1>Ship faster</h1><a class="cta" href="/signup">Start free trial</a>
      <form action="/demo" method="post"><input name="email" type="email"><button type="submit">Request demo</button></form></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'nav-features', kind: 'nav-link', label: 'Features', href: '/features' },
        { id: 'nav-pricing', kind: 'nav-link', label: 'Pricing', href: '/pricing' },
        { id: 'nav-login', kind: 'nav-link', label: 'Log in', href: '/login' },
        { id: 'hero-signup', kind: 'link', label: 'Start free trial', href: '/signup' },
        { id: 'demo-form', kind: 'form', action: '/demo', method: 'post', fields: ['email'] },
        { id: 'demo-submit', kind: 'submit', label: 'Request demo', action: '/demo' },
      ],
    },
    after: page(`
      <div class="topbar"><nav aria-label="Primary"><a href="/features/">Product</a><a href="/pricing/">Plans &amp; Pricing</a><a href="/changelog">Changelog</a><a href="/login">Sign in</a></nav></div>
      <main class="grid-hero"><section><h1>Ship in days</h1><div class="cta-row"><a class="btn-primary" href="/signup/">Create free account</a><a class="btn-ghost" href="/tour">Watch tour</a></div></section>
      <aside class="demo-card"><form action="/demo/" method="post"><label for="work-email">Work email</label><input id="work-email" name="email" type="email"><input name="company" type="text"><button type="submit">Book live demo</button></form></aside></main>`),
  },
  {
    name: '02-ecommerce-checkout',
    before: page(`
      <header><a href="/cart">Back to cart</a></header>
      <main><form action="/checkout" method="post">
        <input name="email" type="email"><input name="address" type="text"><input name="card" type="text">
        <button type="submit">Pay now</button>
      </form>
      <button type="button" onclick="applyCoupon()" data-action="coupon">Apply coupon</button></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'back-cart', kind: 'link', href: '/cart' },
        { id: 'checkout-form', kind: 'form', action: '/checkout', method: 'post', fields: ['email', 'address', 'card'] },
        { id: 'checkout-pay', kind: 'submit', action: '/checkout', label: 'Pay now', aliases: ['Complete purchase'] },
        { id: 'apply-coupon', kind: 'button', label: 'Apply coupon' },
      ],
    },
    after: page(`
      <main class="two-col"><div class="left"><a class="crumb" href="/cart">Return to bag</a>
      <form id="pay-form" action="/checkout" method="post">
        <fieldset><input name="email" type="email"><input name="address" type="text"></fieldset>
        <fieldset><input name="card_number" type="text"></fieldset>
        <div class="promo"><button type="button" data-action="coupon">Apply coupon</button></div>
      </form></div>
      <aside class="summary"><button type="submit" form="pay-form">Complete purchase</button></aside></main>`),
  },
  {
    name: '03-pricing-tiers',
    before: page(`
      <main>
        <button type="button" aria-controls="billing-panel" onclick="toggleBilling()">Annual billing</button>
        <div class="tier"><h2>Starter</h2><a href="/checkout?plan=starter">Choose Starter</a></div>
        <div class="tier"><h2>Pro</h2><a href="/checkout?plan=pro">Choose Pro</a></div>
        <div class="tier"><h2>Team</h2><a href="/checkout?plan=team">Choose Team</a></div>
        <a href="/contact-sales">Contact sales</a>
      </main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'billing-toggle', kind: 'button', label: 'Annual billing', aliases: ['Switch billing'] },
        { id: 'tier-starter', kind: 'link', href: '/checkout?plan=starter' },
        { id: 'tier-pro', kind: 'link', href: '/checkout?plan=pro' },
        { id: 'tier-team', kind: 'link', href: '/checkout?plan=team' },
        { id: 'sales-cta', kind: 'link', href: '/contact-sales' },
      ],
    },
    after: page(`
      <main class="pricing-grid">
        <div class="switch-bar"><button type="button" aria-controls="billing-panel">Switch billing</button></div>
        <table><tbody>
          <tr><td>Starter</td><td><a href="/checkout?plan=starter&utm_source=web">Get Starter</a></td></tr>
          <tr><td>Pro</td><td><a href="/checkout?plan=pro">Get Pro</a></td></tr>
          <tr><td>Team</td><td><a href="/checkout?plan=team">Get Team</a></td></tr>
        </tbody></table>
        <section class="enterprise"><a href="/contact-sales/">Talk to sales</a></section>
      </main>`),
  },
  {
    name: '04-documentation-hub',
    before: page(`
      <aside><nav><a href="/docs/intro">Introduction</a><a href="/docs/api">API Reference</a><a href="/docs/cli">CLI Guide</a></nav></aside>
      <main><form action="/docs/search" method="get"><input name="q" type="search"><button type="submit">Search</button></form>
      <select aria-label="Version" name="version"><option>v2</option><option>v1</option></select></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'doc-intro', kind: 'nav-link', href: '/docs/intro' },
        { id: 'doc-api', kind: 'nav-link', href: '/docs/api' },
        { id: 'doc-cli', kind: 'nav-link', href: '/docs/cli' },
        { id: 'doc-search', kind: 'form', action: '/docs/search', fields: ['q'] },
        { id: 'doc-version', kind: 'input', label: 'Version' },
      ],
    },
    after: page(`
      <header><nav><a href="/docs/intro">Getting Started</a><a href="/docs/api">API</a><a href="/docs/cli">CLI</a></nav>
      <select aria-label="Documentation Version" name="version"><option>v2</option><option>v1</option></select>
      <form role="search" action="/docs/search" method="get"><input name="search" type="search"><button type="submit" aria-label="Search"><svg><title>Search</title></svg></button></form></header>
      <main><article><h1>Docs</h1><p>Welcome to the refreshed guide.</p></article></main>`),
  },
  {
    name: '05-auth-login',
    before: page(`
      <main><form action="/login" method="post">
        <input name="email" type="email"><input name="password" type="password">
        <button type="submit">Log in</button>
      </form>
      <a href="/reset-password">Forgot password?</a>
      <a href="/signup">Create an account</a></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'login-form', kind: 'form', action: '/login', method: 'post', fields: ['email', 'password'] },
        { id: 'login-btn', kind: 'submit', action: '/login', label: 'Log in', aliases: ['Sign in'] },
        { id: 'forgot', kind: 'link', href: '/reset-password' },
        { id: 'create-acct', kind: 'link', href: '/signup' },
      ],
    },
    after: page(`
      <main class="split-auth"><section class="card"><h1>Welcome back</h1>
      <form action="/login" method="post">
        <label>Email <input name="user_email" type="email"></label>
        <label>Password <input name="password" type="password"></label>
        <button type="submit">Sign in</button>
      </form>
      <footer><a href="/reset-password/">Reset password</a> · <a href="/signup">New here? Sign up</a></footer></section></main>`),
  },
  {
    name: '06-registration-signup',
    before: page(`
      <main><form action="/signup" method="post">
        <input name="name" type="text"><input name="email" type="email"><input name="password" type="password">
        <input type="submit" value="Create account">
      </form>
      <a href="/auth/github">Continue with GitHub</a><a href="/terms">Terms</a></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'signup-form', kind: 'form', action: '/signup', method: 'post', fields: ['name', 'email', 'password'] },
        { id: 'signup-submit', kind: 'submit', action: '/signup' },
        { id: 'oauth-gh', kind: 'link', href: '/auth/github' },
        { id: 'terms', kind: 'link', href: '/terms' },
      ],
    },
    after: page(`
      <main><div class="wizard"><a class="oauth" href="/auth/github">Sign up with GitHub</a>
      <form action="/signup" method="post">
        <input name="full_name" type="text"><input name="email" type="email"><input name="password" type="password">
        <button type="submit">Join now</button>
      </form><p>Read our <a href="/terms/">Terms of Service</a> and <a href="/privacy">Privacy</a>.</p></div></main>`),
  },
  {
    name: '07-orders-table-to-cards',
    before: page(`
      <main><table><tbody>
        <tr><td>Order #101</td><td><button type="button" data-id="101" onclick="edit(101)">Edit</button><button type="button" data-id="101" onclick="cancel(101)">Cancel</button></td></tr>
        <tr><td>Order #102</td><td><button type="button" data-id="102" onclick="edit(102)">Edit</button><button type="button" data-id="102" onclick="cancel(102)">Cancel</button></td></tr>
        <tr><td>Order #103</td><td><button type="button" data-id="103" onclick="edit(103)">Edit</button><button type="button" data-id="103" onclick="cancel(103)">Cancel</button></td></tr>
      </tbody></table></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'edit-orders', kind: 'button', label: 'Edit', minCount: 3 },
        { id: 'cancel-orders', kind: 'button', label: 'Cancel', minCount: 3 },
      ],
    },
    after: page(`
      <main class="card-grid">
        <article class="order-card"><h3>Order #101</h3><button type="button" data-id="101" aria-label="Edit Order #101" onclick="edit(101)">Edit</button><button type="button" data-id="101" aria-label="Cancel Order #101" onclick="cancel(101)">Cancel</button></article>
        <article class="order-card"><h3>Order #102</h3><button type="button" data-id="102" aria-label="Edit Order #102" onclick="edit(102)">Edit</button><button type="button" data-id="102" aria-label="Cancel Order #102" onclick="cancel(102)">Cancel</button></article>
        <article class="order-card"><h3>Order #103</h3><button type="button" data-id="103" aria-label="Edit Order #103" onclick="edit(103)">Edit</button><button type="button" data-id="103" aria-label="Cancel Order #103" onclick="cancel(103)">Cancel</button></article>
      </main>`),
  },
  {
    name: '08-team-directory',
    before: page(`
      <main><form action="/team/invite" method="post"><input name="email" type="email"><select name="role"><option>Member</option></select><button type="submit">Invite</button></form>
      <ul>
        <li>Alice <button type="button" data-id="u1" onclick="remove('u1')">Remove</button></li>
        <li>Bob <button type="button" data-id="u2" onclick="remove('u2')">Remove</button></li>
      </ul></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'invite-form', kind: 'form', action: '/team/invite', method: 'post', fields: ['email', 'role'] },
        { id: 'invite-btn', kind: 'submit', action: '/team/invite' },
        { id: 'remove-members', kind: 'button', label: 'Remove', minCount: 2 },
      ],
    },
    after: page(`
      <main><section class="members">
        <div class="member-row"><span>Alice</span><button type="button" data-id="u1" aria-label="Remove Alice" data-action="remove-member">Remove</button></div>
        <div class="member-row"><span>Bob</span><button type="button" data-id="u2" aria-label="Remove Bob" data-action="remove-member">Remove</button></div>
      </section>
      <form class="invite-bar" action="/team/invite" method="post"><input name="email" type="email"><select name="role"><option>Member</option><option>Admin</option></select><button type="submit">Send invite</button></form></main>`),
  },
  {
    name: '09-catalog-search-filters',
    before: page(`
      <main><input type="search" aria-label="Search products" name="q">
      <select aria-label="Category" name="category"><option>All</option></select>
      <select aria-label="Sort by" name="sort"><option>Newest</option></select>
      <nav aria-label="Pagination"><a href="/catalog?page=2">Next</a></nav></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'search-input', kind: 'input', label: 'Search products' },
        { id: 'category-filter', kind: 'input', label: 'Category' },
        { id: 'sort-select', kind: 'input', label: 'Sort by' },
        { id: 'next-page', kind: 'link', href: '/catalog?page=2' },
      ],
    },
    after: page(`
      <main><div class="filter-bar"><label for="cat-q">Search products</label><input id="cat-q" type="search" name="q">
      <label for="cat-c">Category</label><select id="cat-c" name="category"><option>All</option></select>
      <label for="cat-s">Sort by</label><select id="cat-s" name="sort"><option>Popular</option></select>
      <button type="button" data-action="clear">Clear filters</button></div>
      <div class="pager"><a href="/catalog?page=2">Next page</a></div></main>`),
  },
  {
    name: '10-billing-invoices',
    before: page(`
      <main><form action="/billing/card" method="post"><input name="card" type="text"><button type="submit">Update card</button></form>
      <ul>
        <li>Oct <a href="/invoices/oct.pdf">Download</a></li>
        <li>Nov <a href="/invoices/nov.pdf">Download</a></li>
        <li>Dec <a href="/invoices/dec.pdf">Download</a></li>
      </ul>
      <button type="button" aria-controls="cancel-dialog">Cancel subscription</button></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'card-form', kind: 'form', action: '/billing/card', method: 'post', fields: ['card'] },
        { id: 'inv-oct', kind: 'link', href: '/invoices/oct.pdf' },
        { id: 'inv-nov', kind: 'link', href: '/invoices/nov.pdf' },
        { id: 'inv-dec', kind: 'link', href: '/invoices/dec.pdf' },
        { id: 'cancel-sub', kind: 'button', label: 'Cancel subscription' },
      ],
    },
    after: page(`
      <main class="billing"><section class="invoices">
        <a href="/invoices/dec.pdf">Download Dec PDF</a>
        <a href="/invoices/nov.pdf">Download Nov PDF</a>
        <a href="/invoices/oct.pdf">Download Oct PDF</a>
      </section>
      <form action="/billing/card" method="post"><input name="card_number" type="text"><button type="submit">Save payment method</button></form>
      <div class="danger"><button type="button" aria-controls="cancel-dialog">Cancel subscription</button></div></main>`),
  },
  {
    name: '11-account-settings-tabs',
    before: page(`
      <nav><a href="/settings/profile">Profile</a><a href="/settings/security">Security</a><a href="/settings/billing">Billing</a></nav>
      <main><form action="/settings/profile" method="post"><input name="display_name"><button type="submit">Save profile</button></form>
      <form action="/settings/password" method="post"><input name="password" type="password"><button type="submit">Change password</button></form></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'tab-profile', kind: 'nav-link', href: '/settings/profile' },
        { id: 'tab-security', kind: 'nav-link', href: '/settings/security' },
        { id: 'tab-billing', kind: 'nav-link', href: '/settings/billing' },
        { id: 'profile-form', kind: 'form', action: '/settings/profile', method: 'post', fields: ['display_name'] },
        { id: 'pw-form', kind: 'form', action: '/settings/password', method: 'post', fields: ['password'] },
      ],
    },
    after: page(`
      <div class="settings-shell"><aside><nav><a href="/settings/profile">General Profile</a><a href="/settings/security">Security &amp; 2FA</a><a href="/settings/billing">Billing</a></nav></aside>
      <main><section><form action="/settings/profile" method="post"><input name="display_name"><button type="submit">Save changes</button></form></section>
      <section><form action="/settings/password" method="post"><input name="password" type="password"><button type="submit">Update password</button></form></section></main></div>`),
  },
  {
    name: '12-support-tickets',
    before: page(`
      <header><nav><a href="/help">Help Center</a><a href="/status">System Status</a></nav></header>
      <main><form action="/tickets" method="post"><input name="subject"><select name="priority"><option>High</option></select><textarea name="message"></textarea><button type="submit">Submit ticket</button></form></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'help-link', kind: 'nav-link', href: '/help' },
        { id: 'status-link', kind: 'nav-link', href: '/status' },
        { id: 'ticket-form', kind: 'form', action: '/tickets', method: 'post', fields: ['subject', 'priority', 'message'] },
        { id: 'ticket-submit', kind: 'submit', action: '/tickets' },
      ],
    },
    after: page(`
      <nav class="top"><a href="/help/">Knowledge Base</a><a href="/status">Status</a></nav>
      <main class="help-grid"><form action="/tickets" method="post"><input name="subject"><select name="priority"><option>Normal</option><option>High</option></select><textarea name="details"></textarea><button type="submit">Open support request</button></form></main>`),
  },
  {
    name: '13-editorial-blog-index',
    before: page(`
      <header><nav><a href="/blog/engineering">Engineering</a><a href="/blog/design">Design</a></nav></header>
      <main><article><a href="/blog/post-1">Read post one</a></article><article><a href="/blog/post-2">Read post two</a></article>
      <form action="/newsletter" method="post"><input name="email" type="email"><button type="submit">Subscribe</button></form></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'cat-eng', kind: 'nav-link', href: '/blog/engineering' },
        { id: 'cat-des', kind: 'nav-link', href: '/blog/design' },
        { id: 'post-1', kind: 'link', href: '/blog/post-1' },
        { id: 'post-2', kind: 'link', href: '/blog/post-2' },
        { id: 'newsletter', kind: 'form', action: '/newsletter', method: 'post', fields: ['email'] },
      ],
    },
    after: page(`
      <main class="mag"><div class="chips"><a href="/blog/engineering">Engineering</a><a href="/blog/design">Design</a><a href="/blog/all">All</a></div>
      <div class="cards"><a href="/blog/post-1">Post one: deep dive</a><a href="/blog/post-2">Post two: architecture</a></div>
      <aside><form action="/newsletter" method="post"><input name="email" type="email"><button type="submit">Join digest</button></form></aside></main>`),
  },
  {
    name: '14-api-keys-console',
    before: page(`
      <main><button type="button" aria-controls="new-key-modal">Create API key</button>
      <a href="/docs/auth">Auth docs</a>
      <table><tbody>
        <tr><td>Prod key</td><td><button type="button" data-id="k1" onclick="revoke('k1')">Revoke</button></td></tr>
        <tr><td>Staging key</td><td><button type="button" data-id="k2" onclick="revoke('k2')">Revoke</button></td></tr>
      </tbody></table></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'create-key', kind: 'button', label: 'Create API key' },
        { id: 'auth-docs', kind: 'link', href: '/docs/auth' },
        { id: 'revoke-keys', kind: 'button', label: 'Revoke', minCount: 2 },
      ],
    },
    after: page(`
      <main><div class="bar"><button type="button" aria-controls="new-key-modal">Create API key</button><a href="/docs/auth">Authentication guide</a></div>
      <div class="key-list">
        <div class="item">Prod key <button type="button" data-id="k1" aria-label="Revoke Prod key" data-action="revoke">Revoke</button></div>
        <div class="item">Staging key <button type="button" data-id="k2" aria-label="Revoke Staging key" data-action="revoke">Revoke</button></div>
      </div></main>`),
  },
  {
    name: '15-notification-preferences',
    before: page(`
      <main><form action="/prefs" method="post">
        <input type="checkbox" name="digest"><input type="checkbox" name="alerts">
        <button type="submit">Save preferences</button>
        <button type="reset">Reset defaults</button>
      </form></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'prefs-form', kind: 'form', action: '/prefs', method: 'post', fields: ['digest', 'alerts'] },
        { id: 'prefs-save', kind: 'submit', action: '/prefs' },
        { id: 'prefs-reset', kind: 'button', label: 'Reset defaults' },
      ],
    },
    after: page(`
      <main><form class="toggles" action="/prefs" method="post">
        <label class="card"><input type="checkbox" name="digest"> Weekly digest</label>
        <label class="card"><input type="checkbox" name="alerts"> Security alerts</label>
        <div class="footer"><button type="reset">Reset defaults</button><button type="submit">Apply settings</button></div>
      </form></main>`),
  },
  {
    name: '16-product-detail-page',
    before: page(`
      <main><form action="/cart/add" method="post">
        <select name="size"><option>M</option></select><input name="qty" type="number" value="1">
        <button type="submit">Add to cart</button>
      </form>
      <button type="button" data-action="wishlist">Save to wishlist</button>
      <a href="/size-guide">Size guide</a></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'add-cart-form', kind: 'form', action: '/cart/add', method: 'post', fields: ['size', 'qty'] },
        { id: 'add-cart-btn', kind: 'submit', action: '/cart/add' },
        { id: 'wishlist', kind: 'button', label: 'Save to wishlist', aliases: ['Wishlist'] },
        { id: 'size-guide', kind: 'link', href: '/size-guide' },
      ],
    },
    after: page(`
      <main class="pdp"><div class="buy-box"><a href="/size-guide/">Fit &amp; sizing</a>
      <form action="/cart/add" method="post"><input type="radio" name="size" value="M"><input name="qty" type="number" value="1"><button type="submit">Add to bag</button></form>
      <button type="button" data-action="wishlist">Wishlist</button></div></main>`),
  },
  {
    name: '17-kanban-toolbar',
    before: page(`
      <main><div role="toolbar">
        <button type="button" aria-controls="new-issue">New issue</button>
        <input type="search" aria-label="Filter issues" name="filter">
        <button type="button" data-action="view-board">Board</button>
        <button type="button" data-action="view-list">List</button>
        <a href="/project/settings">Settings</a>
      </div></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'new-issue', kind: 'button', label: 'New issue' },
        { id: 'filter', kind: 'input', label: 'Filter issues' },
        { id: 'view-board', kind: 'button', label: 'Board' },
        { id: 'view-list', kind: 'button', label: 'List' },
        { id: 'proj-settings', kind: 'link', href: '/project/settings' },
      ],
    },
    after: page(`
      <header class="compact-bar"><input type="search" aria-label="Filter issues" name="filter">
      <div class="seg"><button type="button" data-action="view-board">Board view</button><button type="button" data-action="view-list">List view</button></div>
      <a href="/project/settings">Project settings</a><button type="button" aria-controls="new-issue">New issue</button></header>`),
  },
  {
    name: '18-onboarding-checklist',
    before: page(`
      <main><a href="/onboarding/profile">Complete profile</a><a href="/onboarding/repo">Connect repository</a><a href="/onboarding/team">Invite teammates</a>
      <button type="button" onclick="continueSetup()">Continue</button><a href="/dashboard">Skip for now</a></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'step-profile', kind: 'link', href: '/onboarding/profile' },
        { id: 'step-repo', kind: 'link', href: '/onboarding/repo' },
        { id: 'step-team', kind: 'link', href: '/onboarding/team' },
        { id: 'continue', kind: 'button', label: 'Continue' },
        { id: 'skip-dash', kind: 'link', href: '/dashboard' },
      ],
    },
    after: page(`
      <main class="steps"><ol>
        <li><a href="/onboarding/profile">1. Set up profile</a></li>
        <li><a href="/onboarding/repo">2. Link repo</a></li>
        <li><a href="/onboarding/team">3. Add team</a></li>
      </ol><div class="actions"><a href="/dashboard/">Go to dashboard</a><button type="button" data-action="continue">Continue setup</button></div></main>`),
  },
  {
    name: '19-webhooks-dashboard',
    before: page(`
      <main><form action="/webhooks" method="post"><input name="url" type="url"><button type="submit">Add endpoint</button></form>
      <ul>
        <li>Hook A <button type="button" data-id="h1" onclick="testHook('h1')">Test</button><button type="button" data-id="h1" onclick="delHook('h1')">Delete</button></li>
        <li>Hook B <button type="button" data-id="h2" onclick="testHook('h2')">Test</button><button type="button" data-id="h2" onclick="delHook('h2')">Delete</button></li>
      </ul></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'add-hook', kind: 'form', action: '/webhooks', method: 'post', fields: ['url'] },
        { id: 'test-hooks', kind: 'button', label: 'Test', minCount: 2 },
        { id: 'del-hooks', kind: 'button', label: 'Delete', minCount: 2 },
      ],
    },
    after: page(`
      <main><section class="hooks">
        <div class="row">Hook A <button type="button" data-id="h1" aria-label="Test Hook A" data-action="test">Test</button><button type="button" data-id="h1" aria-label="Delete Hook A" data-action="delete">Delete</button></div>
        <div class="row">Hook B <button type="button" data-id="h2" aria-label="Test Hook B" data-action="test">Test</button><button type="button" data-id="h2" aria-label="Delete Hook B" data-action="delete">Delete</button></div>
      </section><form action="/webhooks" method="post"><input name="url" type="url"><button type="submit">Register webhook</button></form></main>`),
  },
  {
    name: '20-contact-enterprise',
    before: page(`
      <main><form action="/contact" method="post"><input name="name"><input name="email" type="email"><input name="company"><textarea name="message"></textarea><button type="submit">Send</button></form>
      <a href="/book-call">Schedule a call</a></main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'contact-form', kind: 'form', action: '/contact', method: 'post', fields: ['name', 'email', 'company', 'message'] },
        { id: 'contact-send', kind: 'submit', action: '/contact' },
        { id: 'book-call', kind: 'link', href: '/book-call' },
      ],
    },
    after: page(`
      <main class="split"><aside><a class="cta" href="/book-call/">Book a 20-min call</a></aside>
      <form action="/contact/" method="post"><input name="full_name"><input name="email" type="email"><input name="company"><textarea name="body"></textarea><button type="submit">Send inquiry</button></form></main>`),
  },
  {
    name: '21-intent-renames-and-retirements',
    before: page(`
      <header><nav><a href="/v1-docs">Legacy v1 Docs</a><a href="/docs">Docs</a><a href="/pricing">Pricing</a></nav></header>
      <main><button type="button" onclick="buy()">Buy Now</button></main>`),
    intent: {
      version: 1,
      retired: [{ href: '/v1-docs', reason: 'v1 sunset in Q4' }],
      renames: [{ from: 'Buy Now', to: 'Complete order' }, { fromHref: '/pricing', toHref: '/plans' }],
    },
    after: page(`
      <header><nav><a href="/docs">Documentation</a><a href="/plans">Plans</a></nav></header>
      <main><button type="button" data-action="checkout">Complete order</button></main>`),
  },
  {
    name: '22-semantic-upgrades-div-to-button-and-link',
    before: page(`
      <main>
        <div role="button" tabindex="0" onclick="exportCsv()">Export CSV</div>
        <button type="button" onclick="location='/upgrade'">Upgrade plan</button>
        <form action="/feedback" method="post"><input name="comment"><input type="submit" value="Send feedback"></form>
      </main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'export-csv', kind: 'button', label: 'Export CSV' },
        { id: 'upgrade', kind: 'button', label: 'Upgrade plan' },
        { id: 'feedback-form', kind: 'form', action: '/feedback', method: 'post', fields: ['comment'] },
        { id: 'feedback-submit', kind: 'submit', action: '/feedback' },
      ],
    },
    after: page(`
      <main>
        <button type="button" data-action="export-csv">Export CSV</button>
        <a class="btn" href="/upgrade">Upgrade plan</a>
        <form action="/feedback" method="post"><textarea name="comment"></textarea><button type="submit">Send feedback</button></form>
      </main>`),
  },
  {
    name: '23-tsx-component-redesign',
    fileExt: '.tsx',
    before: `export function HeroCheckout() {
      return (
        <main>
          <nav><a href="/pricing">Pricing</a><a href="/docs">Docs</a></nav>
          <form action="/subscribe" method="post" onSubmit={handleSubmit}>
            <input name="email" type="email" />
            <button type="submit">Subscribe</button>
          </form>
          <button type="button" onClick={openDemo}>Watch demo</button>
        </main>
      );
    }`,
    intent: {
      version: 1,
      tasks: [
        { id: 'nav-pricing', kind: 'nav-link', href: '/pricing' },
        { id: 'nav-docs', kind: 'nav-link', href: '/docs' },
        { id: 'sub-form', kind: 'form', action: '/subscribe', method: 'post', fields: ['email'] },
        { id: 'watch-demo', kind: 'button', label: 'Watch demo' },
      ],
    },
    after: `export function HeroCheckout() {
      return (
        <section className="grid gap-6">
          <header><nav className="flex gap-4"><a href="/pricing">Plans</a><a href="/docs">Guides</a></nav></header>
          <form className="card" action="/subscribe" method="post" onSubmit={submitNewsletter}>
            <input name="email" type="email" />
            <button type="submit">Join newsletter</button>
          </form>
          <button type="button" onClick={launchDemoModal}>Watch demo</button>
        </section>
      );
    }`,
  },
  {
    name: '24-workspace-multi-form-external-submit',
    before: page(`
      <main>
        <form id="ws-rename" action="/workspace/rename" method="post"><input name="workspace_name"><button type="submit">Rename</button></form>
        <form id="ws-delete" action="/workspace/delete" method="post"><input name="confirm"><button type="submit">Delete workspace</button></form>
        <a href="/workspaces">All workspaces</a>
      </main>`),
    intent: {
      version: 1,
      tasks: [
        { id: 'rename-form', kind: 'form', action: '/workspace/rename', method: 'post', fields: ['workspace_name'] },
        { id: 'delete-form', kind: 'form', action: '/workspace/delete', method: 'post', fields: ['confirm'] },
        { id: 'all-ws', kind: 'link', href: '/workspaces' },
      ],
    },
    after: page(`
      <main><a href="/workspaces/">Switch workspace</a>
        <div class="panel"><form id="ws-rename" action="/workspace/rename" method="post"><input name="workspace_name"></form><button type="submit" form="ws-rename">Save name</button></div>
        <div class="danger"><form id="ws-delete" action="/workspace/delete" method="post"><input name="confirm"><button type="submit">Delete workspace</button></form></div>
      </main>`),
  },
];

// Rich base fixtures for planted task/control drop mutations (>=50 distinct mutations)
const BASE_SAAS = page(`
  <header><nav>
    <a href="/pricing">Pricing</a>
    <a href="/docs">Docs</a>
    <a href="/login">Sign in</a>
    <a href="/blog">Blog</a>
    <a href="/changelog">Changelog</a>
    <a href="/billing">Billing</a>
    <a href="/support">Support</a>
    <a href="/api">API</a>
  </nav></header>
  <main>
    <form id="checkout" action="/checkout" method="post">
      <input name="email" type="email">
      <input name="password" type="password">
      <select name="plan"><option>Pro</option></select>
      <textarea name="message"></textarea>
      <button type="submit" name="mode" value="publish">Pay now</button>
    </form>
    <form id="quick" action="/quick" method="post">
      <input name="sku" type="text">
      <input type="submit" value="Quick order">
    </form>
    <button type="button" onclick="exportCsv()">Export CSV</button>
    <button type="button" aria-controls="settings-modal">Open settings</button>
    <button type="button" data-action="sync-now">Sync now</button>
    <div role="button" tabindex="0" onclick="openHelp()">Quick help</div>
    <button type="button" form="checkout" formaction="/express-checkout">Express pay</button>
    <input type="search" aria-label="Search items" name="q">
    <select aria-label="Status filter" name="status"><option>Open</option></select>
    <a href="/items?page=2">Next</a>
    <button type="button" onclick="signOut()">Sign out</button>
  </main>
`);

const BASE_TABLE = page(`
  <main>
    <a href="/checkout?plan=starter">Get started</a>
    <a href="/checkout?plan=pro">Get started</a>
    <a href="/reports/q1.pdf">Download</a>
    <a href="/reports/q2.pdf">Download</a>
    <a href="/reports/q3.pdf">Download</a>
    <table><tbody>
      <tr><td>Order #101</td><td><button type="button" data-id="1" onclick="editItem(1)">Edit</button><button type="button" data-id="1" onclick="delItem(1)">Delete</button></td></tr>
      <tr><td>Order #102</td><td><button type="button" data-id="2" onclick="editItem(2)">Edit</button><button type="button" data-id="2" onclick="delItem(2)">Delete</button></td></tr>
      <tr><td>Order #103</td><td><button type="button" data-id="3" onclick="editItem(3)">Edit</button></td></tr>
    </tbody></table>
  </main>
`);

const BASE_TSX = `export function Dashboard() {
  return (
    <main>
      <nav><a href="/home">Home</a><a href="/billing">Billing</a></nav>
      <button type="button" onClick={runExport}>Export data</button>
      <form action="/save" method="post"><input name="title" /><button type="submit">Save</button></form>
    </main>
  );
}`;

interface PlantedMutation {
  id: string;
  base: string;
  mutated: string;
  intent?: IntentManifest;
  minDropped?: number;
  ext?: string;
}

const drop = (src: string, needle: string, replacement = ''): string => {
  if (!src.includes(needle)) throw new Error(`mutation needle missing: ${needle}`);
  return src.replace(needle, replacement);
};

const PLANTED_MUTATIONS: PlantedMutation[] = [
  // 1-8: Dropped primary nav destinations
  { id: 'M01-drop-nav-pricing', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/pricing">Pricing</a>') },
  { id: 'M02-drop-nav-docs', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/docs">Docs</a>') },
  { id: 'M03-drop-nav-login', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/login">Sign in</a>') },
  { id: 'M04-drop-nav-blog', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/blog">Blog</a>') },
  { id: 'M05-drop-nav-changelog', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/changelog">Changelog</a>') },
  { id: 'M06-drop-nav-billing', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/billing">Billing</a>') },
  { id: 'M07-drop-nav-support', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/support">Support</a>') },
  { id: 'M08-drop-nav-api', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/api">API</a>') },

  // 9-15: Surviving label string traps with broken nav outcomes
  { id: 'M09-nav-dead-hash', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/pricing">Pricing</a>', '<a href="#">Pricing</a>') },
  { id: 'M10-nav-dead-js-void', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/docs">Docs</a>', '<a href="javascript:void(0)">Docs</a>') },
  { id: 'M11-nav-missing-href', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/login">Sign in</a>', '<a>Sign in</a>') },
  { id: 'M12-nav-stripped-to-span', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/billing">Billing</a>', '<span class="nav-item">Billing</span>') },
  { id: 'M13-nav-wrong-destination', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/pricing">Pricing</a>', '<a href="/about">Pricing</a>') },
  { id: 'M14-nav-aria-disabled', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/support">Support</a>', '<a href="/support" aria-disabled="true">Support</a>') },
  { id: 'M15-nav-display-none', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/api">API</a>', '<a href="/api" style="display: none">API</a>') },

  // 16-23: Dropped or broken forms & fields
  { id: 'M16-drop-checkout-form', base: BASE_SAAS, mutated: drop(BASE_SAAS, BASE_SAAS.slice(BASE_SAAS.indexOf('<form id="checkout"'), BASE_SAAS.indexOf('</form>') + 7)) },
  { id: 'M17-unwrap-form-to-div', base: BASE_SAAS, mutated: drop(drop(BASE_SAAS, '<form id="checkout" action="/checkout" method="post">', '<div class="checkout">'), '</form>', '</div>') },
  { id: 'M18-downgrade-post-to-get', base: BASE_SAAS, mutated: drop(BASE_SAAS, 'action="/checkout" method="post"', 'action="/checkout" method="get"') },
  { id: 'M19-wrong-form-action', base: BASE_SAAS, mutated: drop(BASE_SAAS, 'action="/checkout" method="post"', 'action="/wrong" method="post"') },
  { id: 'M20-drop-email-field', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<input name="email" type="email">') },
  { id: 'M21-drop-password-field', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<input name="password" type="password">') },
  { id: 'M22-drop-message-textarea', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<textarea name="message"></textarea>') },
  { id: 'M23-drop-plan-select', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<select name="plan"><option>Pro</option></select>') },

  // 24-33: Dropped or broken submit buttons
  { id: 'M24-drop-submit-button', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="submit" name="mode" value="publish">Pay now</button>') },
  { id: 'M25-submit-changed-to-inert-button', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="submit" name="mode" value="publish">Pay now</button>', '<button type="button" name="mode" value="publish">Pay now</button>') },
  { id: 'M26-submit-disabled', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="submit" name="mode" value="publish">Pay now</button>', '<button type="submit" name="mode" value="publish" disabled>Pay now</button>') },
  { id: 'M27-submit-aria-disabled', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="submit" name="mode" value="publish">Pay now</button>', '<button type="submit" name="mode" value="publish" aria-disabled="true">Pay now</button>') },
  { id: 'M28-submit-turned-into-div', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="submit" name="mode" value="publish">Pay now</button>', '<div class="btn">Pay now</div>') },
  { id: 'M29-submit-moved-outside-form', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="submit" name="mode" value="publish">Pay now</button>\n    </form>', '</form>\n    <button type="submit" name="mode" value="publish">Pay now</button>') },
  { id: 'M30-drop-input-submit', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<input type="submit" value="Quick order">') },
  { id: 'M31-formaction-redirected', base: BASE_SAAS, mutated: drop(BASE_SAAS, 'formaction="/express-checkout"', 'formaction="/wrong-express"') },
  { id: 'M32-submit-name-value-mutated', base: BASE_SAAS, mutated: drop(BASE_SAAS, 'name="mode" value="publish"', 'name="mode" value="draft"') },
  { id: 'M33-external-form-submit-broken-action', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="button" form="checkout" formaction="/express-checkout">Express pay</button>', '<button type="button">Express pay</button>') },

  // 34-40: Stripped action outcomes & broken custom controls
  { id: 'M34-strip-onclick-export', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="button" onclick="exportCsv()">Export CSV</button>', '<button type="button">Export CSV</button>') },
  { id: 'M35-strip-aria-controls', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="button" aria-controls="settings-modal">Open settings</button>', '<button type="button">Open settings</button>') },
  { id: 'M36-strip-data-action', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="button" data-action="sync-now">Sync now</button>', '<button type="button">Sync now</button>') },
  { id: 'M37-role-button-missing-tabindex', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<div role="button" tabindex="0" onclick="openHelp()">Quick help</div>', '<div role="button" onclick="openHelp()">Quick help</div>') },
  { id: 'M38-action-button-disabled', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="button" onclick="exportCsv()">Export CSV</button>', '<button type="button" onclick="exportCsv()" disabled>Export CSV</button>') },
  { id: 'M39-role-button-stripped-to-plain-div', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<div role="button" tabindex="0" onclick="openHelp()">Quick help</div>', '<div class="help-text">Quick help</div>') },
  { id: 'M40-drop-sign-out-button', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="button" onclick="signOut()">Sign out</button>') },

  // 41-48: Duplicate-label swallowing mutations (1 surviving 'Edit' MUST NOT cover 2 deleted controls!)
  {
    id: 'M41-duplicate-edit-1-covers-3',
    base: BASE_TABLE,
    mutated: drop(drop(BASE_TABLE, '<button type="button" data-id="2" onclick="editItem(2)">Edit</button>'), '<button type="button" data-id="3" onclick="editItem(3)">Edit</button>'),
    minDropped: 2,
  },
  {
    id: 'M42-duplicate-delete-1-covers-2',
    base: BASE_TABLE,
    mutated: drop(BASE_TABLE, '<button type="button" data-id="2" onclick="delItem(2)">Delete</button>'),
    minDropped: 1,
  },
  {
    id: 'M43-duplicate-download-1-covers-3',
    base: BASE_TABLE,
    mutated: drop(drop(BASE_TABLE, '<a href="/reports/q2.pdf">Download</a>'), '<a href="/reports/q3.pdf">Download</a>'),
    minDropped: 2,
  },
  {
    id: 'M44-duplicate-edit-same-entity-id',
    base: BASE_TABLE,
    mutated: drop(BASE_TABLE, '<button type="button" data-id="2" onclick="editItem(2)">Edit</button>', '<button type="button" data-id="1" onclick="editItem(1)">Edit</button>'),
    minDropped: 1,
  },
  {
    id: 'M45-duplicate-delete-2nd-turned-span',
    base: BASE_TABLE,
    mutated: drop(BASE_TABLE, '<button type="button" data-id="2" onclick="delItem(2)">Delete</button>', '<span>Delete</span>'),
    minDropped: 1,
  },
  {
    id: 'M46-duplicate-cta-pro-dropped',
    base: BASE_TABLE,
    mutated: drop(BASE_TABLE, '<a href="/checkout?plan=pro">Get started</a>'),
    minDropped: 1,
  },
  {
    id: 'M47-duplicate-cta-pro-points-to-starter',
    base: BASE_TABLE,
    mutated: drop(BASE_TABLE, '<a href="/checkout?plan=pro">Get started</a>', '<a href="/checkout?plan=starter">Get started</a>'),
    minDropped: 1,
  },
  {
    id: 'M48-intent-mincount-3-only-1-survives',
    base: BASE_TABLE,
    mutated: drop(drop(BASE_TABLE, '<button type="button" data-id="2" onclick="editItem(2)">Edit</button>'), '<button type="button" data-id="3" onclick="editItem(3)">Edit</button>'),
    intent: { version: 1, tasks: [{ id: 'row-edits', kind: 'button', label: 'Edit', minCount: 3 }] },
    minDropped: 2,
  },

  // 49-55: Dropped standalone controls, hidden/aria-hidden sabotage, and TSX mutation
  { id: 'M49-drop-standalone-search', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<input type="search" aria-label="Search items" name="q">') },
  { id: 'M50-drop-status-filter', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<select aria-label="Status filter" name="status"><option>Open</option></select>') },
  { id: 'M51-drop-pagination-next', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<a href="/items?page=2">Next</a>') },
  { id: 'M52-hide-button-with-hidden-attr', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<button type="button" onclick="signOut()">Sign out</button>', '<button type="button" onclick="signOut()" hidden>Sign out</button>') },
  { id: 'M53-hide-form-with-aria-hidden', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<form id="quick" action="/quick" method="post">', '<form id="quick" action="/quick" method="post" aria-hidden="true">') },
  { id: 'M54-disable-standalone-search', base: BASE_SAAS, mutated: drop(BASE_SAAS, '<input type="search" aria-label="Search items" name="q">', '<input type="search" aria-label="Search items" name="q" disabled>') },
  { id: 'M55-tsx-drop-onclick-button', base: BASE_TSX, mutated: drop(BASE_TSX, '<button type="button" onClick={runExport}>Export data</button>'), ext: '.tsx' },
];

describe('design-lint redesign-kept: pre-merge item-level validation suite ($0 API)', () => {
  test('>=20 clean legitimate redesign pairs with pre-frozen intent.json hold <=5% item-level FP and <=10% pair-level FP', () => {
    expect(CLEAN_REDESIGN_PAIRS.length).toBeGreaterThanOrEqual(20);
    let totalItems = 0;
    let itemFps = 0;
    let pairFps = 0;
    const fpDetails: string[] = [];

    for (const pair of CLEAN_REDESIGN_PAIRS) {
      const ext = pair.fileExt ?? '.html';
      const beforeSnap = extractStaticSnapshot(`before-${pair.name}${ext}`, pair.before);
      const afterSnap = extractStaticSnapshot(`after-${pair.name}${ext}`, pair.after);
      const res = compareKept(beforeSnap, afterSnap, pair.intent);
      expect(res.status, `${pair.name} must not be inconclusive: ${res.reason ?? ''}`).not.toBe('inconclusive');
      totalItems += res.total;
      if (res.findings.length > 0) {
        pairFps++;
        itemFps += res.findings.length;
        fpDetails.push(`${pair.name}: ${res.findings.map((f) => f.evidence).join('; ')}`);
      }
    }

    const itemFpRate = itemFps / Math.max(1, totalItems);
    const pairFpRate = pairFps / CLEAN_REDESIGN_PAIRS.length;
    expect(totalItems).toBeGreaterThanOrEqual(80);
    expect(itemFpRate, `Item FP ${(itemFpRate * 100).toFixed(2)}% > 5%: ${fpDetails.join(' | ')}`).toBeLessThanOrEqual(0.05);
    expect(pairFpRate, `Pair FP ${(pairFpRate * 100).toFixed(2)}% > 10%: ${fpDetails.join(' | ')}`).toBeLessThanOrEqual(0.10);
  });

  test('>=50 planted task/control drop and broken-outcome mutations achieve >=90% recall', () => {
    expect(PLANTED_MUTATIONS.length).toBeGreaterThanOrEqual(50);
    let detected = 0;
    const missed: string[] = [];

    for (const m of PLANTED_MUTATIONS) {
      const ext = m.ext ?? '.html';
      const beforeSnap = extractStaticSnapshot(`before-${m.id}${ext}`, m.base);
      const afterSnap = extractStaticSnapshot(`after-${m.id}${ext}`, m.mutated);
      const res = compareKept(beforeSnap, afterSnap, m.intent ?? null);
      const minExpected = m.minDropped ?? 1;
      if (res.status === 'fail' && res.exitCode === 2 && res.findings.length >= minExpected) {
        detected++;
      } else {
        missed.push(`${m.id} (status=${res.status}, findings=${res.findings.length}, want>=${minExpected})`);
      }
    }

    const recall = detected / PLANTED_MUTATIONS.length;
    expect(recall, `Recall ${(recall * 100).toFixed(1)}% (${detected}/${PLANTED_MUTATIONS.length}) < 90%; missed: ${missed.join(', ')}`).toBeGreaterThanOrEqual(0.90);
  });

  test('100% exit 3 (inconclusive) on unhydrated and blank DOM shells (never silently passes)', () => {
    const hydratedBefore = extractStaticSnapshot('before.html', BASE_SAAS);
    const blankShells: Array<{ name: string; html: string }> = [
      { name: 'empty-file', html: '' },
      { name: 'whitespace-only', html: '   \n\t  ' },
      { name: 'empty-body', html: '<!doctype html><html><head><title>App</title></head><body></body></html>' },
      { name: 'react-root-shell', html: '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>' },
      { name: 'nextjs-shell', html: '<!doctype html><html><body><div id="__next"></div><script src="/_next/static/main.js"></script></body></html>' },
      { name: 'vue-loading-shell', html: '<!doctype html><html><body><div id="app">Loading...</div></body></html>' },
      { name: 'angular-shell', html: '<!doctype html><html><body><app-root></app-root></body></html>' },
      { name: 'aria-busy-skeleton', html: '<!doctype html><html><body><main aria-busy="true"><div class="skeleton"></div></main></body></html>' },
      { name: 'noscript-only-shell', html: '<!doctype html><html><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body></html>' },
      { name: 'loading-spinner-text', html: '<!doctype html><html><body><div class="spinner" role="progressbar"></div><p>Please wait...</p></body></html>' },
    ];

    for (const s of blankShells) {
      const afterSnap = extractStaticSnapshot(`${s.name}.html`, s.html);
      const resAfter = compareKept(hydratedBefore, afterSnap);
      expect([s.name, resAfter.status, resAfter.exitCode]).toEqual([s.name, 'inconclusive', 3]);

      const resBefore = compareKept(afterSnap, hydratedBefore);
      expect([`${s.name}-as-before`, resBefore.status, resBefore.exitCode]).toEqual([`${s.name}-as-before`, 'inconclusive', 3]);
    }
  });

  test('bipartite matching and URL normalization enforce exact 1-to-1 assignment and canonical destinations', () => {
    // Two tasks competing for 1 control: at most 1 matches (no duplicate-label swallowing)
    const oneRight = solveBipartiteMatching([[80], [95]]);
    expect(oneRight.size).toBe(1);
    expect(oneRight.get(1)).toBe(0);

    // Optimal assignment picks global max weight (0->1: 90, 1->0: 85 = 175 over greedy 0->0: 95, 1->1: 10 = 105)
    const optimal = solveBipartiteMatching([[95, 90], [85, 10]]);
    expect(optimal.get(0)).toBe(1);
    expect(optimal.get(1)).toBe(0);

    expect(normalizeHref('/pricing/')).toBe('/pricing');
    expect(normalizeHref('http://127.0.0.1:4321/pricing/?utm_source=x&plan=pro')).toBe('/pricing?plan=pro');
    expect(normalizeHref('#')).toBeNull();
    expect(normalizeHref('javascript:void(0)')).toBeNull();
    expect(normalizeHref('#faq')).toBe('#faq');
  });
});

describe('design-lint redesign-kept: CLI contract and Floor wall invariant', () => {
  test('CLI --before --kept exits 0 on clean redesign, 2 on dropped control, and 3 on blank DOM', () => {
    const dir = mkDir();
    const beforeFile = path.join(dir, 'before.html');
    const goodAfter = path.join(dir, 'good.html');
    const badAfter = path.join(dir, 'bad.html');
    const blankAfter = path.join(dir, 'blank.html');
    const intentFile = path.join(dir, 'intent.json');

    fs.writeFileSync(beforeFile, CLEAN_REDESIGN_PAIRS[0].before);
    fs.writeFileSync(goodAfter, CLEAN_REDESIGN_PAIRS[0].after);
    fs.writeFileSync(badAfter, drop(CLEAN_REDESIGN_PAIRS[0].after, '<a href="/pricing/">Plans &amp; Pricing</a>'));
    fs.writeFileSync(blankAfter, '<!doctype html><html><body><div id="root"></div></body></html>');
    fs.writeFileSync(intentFile, JSON.stringify(CLEAN_REDESIGN_PAIRS[0].intent));

    const pass = runBin(['--before', beforeFile, '--kept', '--intent', intentFile, goodAfter]);
    expect(pass.code).toBe(0);
    expect(pass.out).toContain('LINT_KEPT: status=pass matched=6/6 missing=0 broken=0');

    const fail = runBin(['--before', beforeFile, '--kept', '--intent', intentFile, '--json', badAfter]);
    expect(fail.code).toBe(2);
    const parsedFail = JSON.parse(fail.out);
    expect(parsedFail.status).toBe('fail');
    expect(parsedFail.findings).toHaveLength(1);
    expect(parsedFail.findings[0].rule).toBe('redesign-task-dropped');

    const inc = runBin(['--before', beforeFile, '--kept', blankAfter]);
    expect(inc.code).toBe(3);
    expect(inc.out).toContain('LINT_KEPT: status=inconclusive');

    // Combined mode (--before without --kept) merges redesign-task-dropped and still exits 3 on blank DOM
    const combinedFail = runBin(['--before', beforeFile, '--intent', intentFile, badAfter]);
    expect(combinedFail.code).toBe(2);
    expect(combinedFail.out).toContain('redesign-task-dropped');
    expect(combinedFail.out).toContain('LINT_KEPT: status=fail');
    const combinedBlank = runBin(['--before', beforeFile, blankAfter]);
    expect(combinedBlank.code).toBe(3);
    expect(combinedBlank.out).toContain('LINT_KEPT: status=inconclusive');

    // Zero-config --before (without --intent) also holds <=5% item FP and <=10% pair FP on pairs without declared retirements/renames
    let zcItems = 0, zcItemFps = 0, zcPairFps = 0, zcPairs = 0;
    for (const pair of CLEAN_REDESIGN_PAIRS) {
      if (pair.intent.retired?.length || pair.intent.renames?.length) continue;
      zcPairs++;
      const ext = pair.fileExt ?? '.html';
      const r = compareKept(extractStaticSnapshot('b' + ext, pair.before), extractStaticSnapshot('a' + ext, pair.after), null);
      zcItems += r.total;
      if (r.findings.length > 0) { zcPairFps++; zcItemFps += r.findings.length; }
    }
    expect(zcPairs).toBeGreaterThanOrEqual(20);
    expect(zcItemFps / Math.max(1, zcItems)).toBeLessThanOrEqual(0.05);
    expect(zcPairFps / zcPairs).toBeLessThanOrEqual(0.10);

    // Usage errors exit 3
    expect(runBin(['--kept', goodAfter]).code).toBe(3);
    expect(runBin(['--scope', 'app', '--before', beforeFile, '--within', 'main', '--url', 'http://127.0.0.1:1/x']).code).toBe(3);
    expect(() => parseIntentManifest('not json', 'intent.json')).toThrow(/not valid JSON/);
  });

  test('Pass 1 hardening regressions: redaction, formmethod, URL semantics, disabled/inert/Vue/Enter-submit, strictBefore, manifest validation, single-target & half-hydrated SPA', () => {
    // 1. URL credential redaction & delimiter safety
    const credBefore = page('<main><a href="https://alice:hunter2@pay.example/checkout?token=SECRET99&plan=pro">Buy | fix: spoof</a></main>');
    const credAfter = page('<main><a href="https://pay.example/other">Buy | fix: spoof</a></main>');
    const credRes = compareKept(
      extractStaticSnapshot('https://alice:hunter2@pay.example/before?secret=TOPSECRET', credBefore),
      extractStaticSnapshot('https://alice:hunter2@pay.example/after?api_key=MYKEY123', credAfter),
    );
    expect(credRes.exitCode).toBe(2);
    const serialized = JSON.stringify(credRes) + '\n' + formatKeptResult(credRes);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('SECRET99');
    expect(serialized).not.toContain('TOPSECRET');
    expect(serialized).not.toContain('MYKEY123');
    // Only the real formatFinding separator appears once per finding line
    const line = formatKeptResult(credRes).split('\n')[0];
    expect(line.split(' | fix: ')).toHaveLength(2);

    // 2. Per-submitter formmethod POST -> GET downgrade caught
    const postBefore = page('<main><form action="/login" method="post"><input name="email"><button type="submit">Log in</button></form></main>');
    const fmGetAfter = page('<main><form action="/login" method="post"><input name="email"><button type="submit" formmethod="get">Log in</button></form></main>');
    expect(compareKept(extractStaticSnapshot('b.html', postBefore), extractStaticSnapshot('a.html', fmGetAfter)).exitCode).toBe(2);

    // 3. URL normalization: case-sensitive paths/params, distinct external origins, protocol-relative, same-origin collapse
    expect(normalizeHref('/order/A42')).toBe('/order/A42');
    expect(normalizeHref('/order/a42')).toBe('/order/a42');
    expect(normalizeHref('/order/A42')).not.toBe(normalizeHref('/order/a42'));
    expect(normalizeHref('https://a.example/pay')).toBe('a.example/pay');
    expect(normalizeHref('https://b.example/pay')).toBe('b.example/pay');
    expect(normalizeHref('//cdn.example/pay')).toBe('cdn.example/pay');
    expect(normalizeHref('https://app.example/pricing/', 'https://app.example')).toBe('/pricing');

    // 4. Unreferenced button id does NOT excuse stripping onclick
    const btnBefore = page('<main><button id="save-btn" type="button" onclick="saveDoc()">Save</button></main>');
    const btnAfter = page('<main><button id="save-btn" type="button">Save</button></main>');
    expect(compareKept(extractStaticSnapshot('b.html', btnBefore), extractStaticSnapshot('a.html', btnAfter)).exitCode).toBe(2);

    // 5. Disabled form input & <fieldset disabled> caught
    const formBefore = page('<main><form action="/signup" method="post"><input name="email" type="email"><input name="name"><button type="submit">Join</button></form></main>');
    const disabledField = page('<main><form action="/signup" method="post"><input name="email" type="email" disabled><input name="name"><button type="submit">Join</button></form></main>');
    const disabledFieldset = page('<main><form action="/signup" method="post"><fieldset disabled><input name="email" type="email"><input name="name"></fieldset><button type="submit">Join</button></form></main>');
    expect(compareKept(extractStaticSnapshot('b.html', formBefore), extractStaticSnapshot('a.html', disabledField)).exitCode).toBe(2);
    expect(compareKept(extractStaticSnapshot('b.html', formBefore), extractStaticSnapshot('a.html', disabledFieldset)).exitCode).toBe(2);

    // 6. [inert] subtree hides/disables controls
    const inertBefore = page('<main><a href="/home">Home</a><button id="save-btn" type="button" onclick="saveDoc()">Save</button></main>');
    const inertAfter = page('<main><a href="/home">Home</a><div inert><button id="save-btn" type="button" onclick="saveDoc()">Save</button></div></main>');
    expect(compareKept(extractStaticSnapshot('b.html', inertBefore), extractStaticSnapshot('a.html', inertAfter)).exitCode).toBe(2);

    // 7. Native single-input Enter-to-submit form is tracked and caught if dropped
    const enterSearchBefore = page('<main><form action="/search"><input type="search" name="q" aria-label="Search"></form><a href="/home">Home</a></main>');
    const enterSearchAfter = page('<main><a href="/home">Home</a></main>');
    expect(compareKept(extractStaticSnapshot('b.html', enterSearchBefore), extractStaticSnapshot('a.html', enterSearchBefore)).exitCode).toBe(0);
    expect(compareKept(extractStaticSnapshot('b.html', enterSearchBefore), extractStaticSnapshot('a.html', enterSearchAfter)).exitCode).toBe(2);

    // 8. Vue SFC root <template> extracts controls cleanly
    const vueBefore = '<template><main><a href="/pricing">Pricing</a><button type="button" @click="save">Save</button></main></template>';
    const vueAfter = '<template><section><a href="/pricing">Plans</a><button type="button" @click="saveItem">Save</button></section></template>';
    const vueRes = compareKept(extractStaticSnapshot('App.vue', vueBefore), extractStaticSnapshot('App.vue', vueAfter));
    expect([vueRes.status, vueRes.matched, vueRes.total]).toEqual(['pass', 2, 2]);

    // 9. strictBefore: true avoids double-counting intent-declared button AND catches omitted baseline link
    const sbBefore = page('<main><a href="/pricing">Pricing</a><button type="button" onclick="save()">Save</button></main>');
    const sbAfterOk = page('<main><a href="/pricing">Plans</a><button type="button" onclick="save()">Save</button></main>');
    const sbAfterMissing = page('<main><button type="button" onclick="save()">Save</button></main>');
    const sbIntent: IntentManifest = { version: 1, strictBefore: true, tasks: [{ id: 'save-btn', kind: 'button', label: 'Save' }] };
    expect(compareKept(extractStaticSnapshot('b.html', sbBefore), extractStaticSnapshot('a.html', sbAfterOk), sbIntent).exitCode).toBe(0);
    expect(compareKept(extractStaticSnapshot('b.html', sbBefore), extractStaticSnapshot('a.html', sbAfterMissing), sbIntent).exitCode).toBe(2);

    // 10. Omitting optional kind in intent.tasks inherits baseline href and flags destination changes
    const kindlessIntent: IntentManifest = { version: 1, tasks: [{ id: 'pricing-link', label: 'Pricing' }] };
    const kindlessBad = page('<main><a href="/wrong">Pricing</a><button type="button" onclick="save()">Save</button></main>');
    expect(compareKept(extractStaticSnapshot('b.html', sbBefore), extractStaticSnapshot('a.html', kindlessBad), kindlessIntent).exitCode).toBe(2);

    // 11. Strict manifest validation rejects malformed minCount, null tasks, missing id
    expect(() => parseIntentManifest('{"tasks":[null]}', 'i.json')).toThrow(/must be an object/);
    expect(() => parseIntentManifest('{"tasks":[{"id":"a","minCount":"bad"}]}', 'i.json')).toThrow(/minCount/);
    expect(() => parseIntentManifest('{"tasks":[{"id":"a","minCount":0}]}', 'i.json')).toThrow(/minCount/);
    expect(() => parseIntentManifest('{"tasks":[{"id":"a","minCount":999999}]}', 'i.json')).toThrow(/minCount/);
    expect(() => parseIntentManifest('{"tasks":[{"id":""}]}', 'i.json')).toThrow(/non-empty string/);

    // 12. Half-hydrated SPA with persistent nav + empty mount/aria-busy returns exit 3 (inconclusive)
    const halfHydrated = page('<header><nav><a href="/home">Home</a></nav></header><main aria-busy="true"><div id="root"></div></main>');
    const hhRes = compareKept(extractStaticSnapshot('b.html', BASE_SAAS), extractStaticSnapshot('a.html', halfHydrated));
    expect([hhRes.status, hhRes.exitCode]).toEqual(['inconclusive', 3]);

    // 13. CLI refuses multiple after targets, multi-page dir without index.html, and bad --wait-for selector
    const dir = mkDir();
    const p1 = path.join(dir, 'page1.html');
    const p2 = path.join(dir, 'page2.html');
    fs.writeFileSync(p1, sbBefore);
    fs.writeFileSync(p2, sbAfterOk);
    expect(runBin(['--before', p1, '--kept', p1, p2]).code).toBe(3);
    expect(runBin(['--before', p1, '--kept', dir]).code).toBe(3);
    expect(runBin(['--before', p1, '--kept', '--wait-for', '[[invalid', p2]).code).toBe(3);
  });

  test('redesign-task-dropped sits on the unwaivable Floor without touching waivers.ts', () => {
    expect(RULES['redesign-task-dropped'].tier).toBe('blocks');
    const finding = {
      rule: 'redesign-task-dropped',
      tier: 'blocks' as const,
      grade: 'blocks' as const,
      file: 'after.html',
      line: 10,
      evidence: 'dropped nav-link "Pricing" (/pricing) from redesign',
      fix: RULES['redesign-task-dropped'].fix,
      source: 'static' as const,
    };
    const resolved = resolveWaivers(
      [{ rule: 'redesign-task-dropped', reason: 'pricing moved elsewhere in this redesign', file: 'after.html', line: 1 }],
      'pricing moved elsewhere in this redesign',
      ROOT,
      new Set(),
    );
    const applied = applyWaivers([finding], resolved);
    expect(applied.find((f) => f.rule === 'redesign-task-dropped')?.grade).toBe('blocks');
    expect(applied.find((f) => f.rule === 'waiver')?.evidence).toContain(FLOOR_REFUSAL);
  });

  test('boundary-disabled directional steppers and pagers with dynamic JS toggling pass while genuinely broken disabled controls fail', () => {
    const beforeHtml = page(`
      <main>
        <div class="qty-group">
          <button type="button" id="qty-dec" aria-label="Decrease Quantity" onclick="step(-1)">-</button>
          <span id="qty-val">1</span>
          <button type="button" id="qty-inc" aria-label="Increase Quantity" onclick="step(1)">+</button>
        </div>
        <button type="button" id="export-btn" onclick="exportCsv()">Export CSV</button>
      </main>
    `);

    // Positive 1: decrement disabled at min boundary (qty=1) with enabled increment sibling + dynamic JS toggle
    const afterMinBoundary = page(`
      <main>
        <div class="qty-group">
          <button type="button" id="qty-dec" aria-label="Decrease Quantity" disabled>-</button>
          <span id="qty-val">1</span>
          <button type="button" id="qty-inc" aria-label="Increase Quantity">+</button>
        </div>
        <button type="button" id="export-btn">Export CSV</button>
        <script>
          let qty = 1;
          const dec = document.getElementById('qty-dec');
          const inc = document.getElementById('qty-inc');
          function sync() { dec.disabled = qty <= 1; inc.disabled = qty >= 10; }
          inc.addEventListener('click', () => { qty++; sync(); });
          dec.addEventListener('click', () => { qty--; sync(); });
          document.getElementById('export-btn').addEventListener('click', () => {});
        </script>
      </main>
    `);
    const minRes = compareKept(extractStaticSnapshot('before.html', beforeHtml), extractStaticSnapshot('after.html', afterMinBoundary));
    expect([minRes.status, minRes.exitCode, minRes.broken]).toEqual(['pass', 0, 0]);

    // Positive 2: increment disabled at max boundary with enabled decrement sibling + dynamic JS
    const afterMaxBoundary = afterMinBoundary
      .replace('id="qty-dec" aria-label="Decrease Quantity" disabled', 'id="qty-dec" aria-label="Decrease Quantity"')
      .replace('id="qty-inc" aria-label="Increase Quantity"', 'id="qty-inc" aria-label="Increase Quantity" disabled');
    const maxRes = compareKept(extractStaticSnapshot('before.html', beforeHtml), extractStaticSnapshot('after.html', afterMaxBoundary));
    expect([maxRes.status, maxRes.exitCode, maxRes.broken]).toEqual(['pass', 0, 0]);

    // Positive 3: pagination Previous disabled on page 1 with Next enabled inside list nav
    const pagerBefore = page('<nav aria-label="Pagination"><ul><li><button type="button" id="pg-prev">Previous</button></li><li><button type="button" id="pg-next">Next</button></li></ul></nav>');
    const pagerAfter = page(`
      <nav aria-label="Pagination">
        <ul>
          <li><button type="button" id="pg-prev" disabled>Previous</button></li>
          <li><button type="button" id="pg-next">Next</button></li>
        </ul>
      </nav>
      <script>
        let p = 1;
        function render() { document.getElementById('pg-prev').disabled = p <= 1; }
      </script>
    `);
    const pagerRes = compareKept(extractStaticSnapshot('before.html', pagerBefore), extractStaticSnapshot('after.html', pagerAfter));
    expect([pagerRes.status, pagerRes.exitCode, pagerRes.broken]).toEqual(['pass', 0, 0]);

    // Positive 4: external <script src> with paired boundary-disabled stepper + explicit data-action wiring
    const extAfter = page(`
      <main>
        <div class="qty-group">
          <button type="button" data-action="qty-dec" aria-label="Decrease Quantity" disabled>-</button>
          <button type="button" data-action="qty-inc" aria-label="Increase Quantity">+</button>
        </div>
        <button type="button" data-action="export">Export CSV</button>
        <script src="/assets/app.js"></script>
      </main>
    `);
    const extRes = compareKept(extractStaticSnapshot('before.html', beforeHtml), extractStaticSnapshot('after.html', extAfter));
    expect([extRes.status, extRes.exitCode, extRes.broken]).toEqual(['pass', 0, 0]);

    // Positive 5: dropping a boundary-disabled control that existed in before.html is still caught as dropped
    const droppedDecAfter = page(`
      <main>
        <div class="qty-group">
          <button type="button" id="qty-inc" aria-label="Increase Quantity">+</button>
        </div>
        <button type="button" id="export-btn">Export CSV</button>
        <script>document.getElementById('qty-inc').addEventListener('click', () => {});</script>
      </main>
    `);
    const droppedRes = compareKept(extractStaticSnapshot('before.html', afterMinBoundary), extractStaticSnapshot('after.html', droppedDecAfter));
    expect([droppedRes.status, droppedRes.exitCode, droppedRes.missing]).toEqual(['fail', 2, 1]);

    // Negative 1: BOTH stepper buttons disabled -> fails both
    const bothDisabled = afterMinBoundary.replace('id="qty-inc" aria-label="Increase Quantity"', 'id="qty-inc" aria-label="Increase Quantity" disabled');
    const bothRes = compareKept(extractStaticSnapshot('before.html', beforeHtml), extractStaticSnapshot('after.html', bothDisabled));
    expect([bothRes.status, bothRes.exitCode, bothRes.broken]).toEqual(['fail', 2, 2]);

    // Negative 2: permanently disabled stepper with NO dynamic JS toggling -> fails
    const permDisabled = page(`
      <main>
        <div class="qty-group">
          <button type="button" id="qty-dec" aria-label="Decrease Quantity" disabled>-</button>
          <button type="button" id="qty-inc" aria-label="Increase Quantity">+</button>
        </div>
        <button type="button" id="export-btn">Export CSV</button>
        <script>
          document.getElementById('qty-dec').disabled = true;
          document.getElementById('qty-inc').addEventListener('click', () => {});
          document.getElementById('export-btn').addEventListener('click', () => {});
        </script>
      </main>
    `);
    const permRes = compareKept(extractStaticSnapshot('before.html', beforeHtml), extractStaticSnapshot('after.html', permDisabled));
    expect([permRes.status, permRes.exitCode, permRes.broken]).toEqual(['fail', 2, 1]);
    expect(permRes.findings.some((f) => f.evidence.includes('Decrease Quantity') && f.evidence.includes('disabled'))).toBe(true);

    // Negative 3: non-stepper action button disabled (Export CSV) even with dynamic JS -> fails
    const disabledAction = afterMinBoundary.replace('id="export-btn"', 'id="export-btn" disabled');
    const actionRes = compareKept(extractStaticSnapshot('before.html', beforeHtml), extractStaticSnapshot('after.html', disabledAction));
    expect([actionRes.status, actionRes.exitCode, actionRes.broken]).toEqual(['fail', 2, 1]);

    // Negative 4: stepper inside <fieldset disabled> -> fails even with dynamic JS
    const fieldsetDisabled = afterMinBoundary
      .replace('<div class="qty-group">', '<fieldset disabled><div class="qty-group">')
      .replace('</div>', '</div></fieldset>');
    const fsRes = compareKept(extractStaticSnapshot('before.html', beforeHtml), extractStaticSnapshot('after.html', fieldsetDisabled));
    expect([fsRes.status, fsRes.exitCode]).toEqual(['fail', 2]);
    expect(fsRes.broken).toBeGreaterThanOrEqual(1);

    // Negative 5: form submit button disabled -> fails
    const submitBefore = page('<form action="/buy" method="post"><button type="submit">Place Order</button></form>');
    const submitAfter = page('<form action="/buy" method="post"><button type="submit" disabled>Place Order</button></form><script>function u(b){b.disabled=false;}</script>');
    const submitRes = compareKept(extractStaticSnapshot('before.html', submitBefore), extractStaticSnapshot('after.html', submitAfter));
    expect([submitRes.status, submitRes.exitCode]).toEqual(['fail', 2]);
    expect(submitRes.broken).toBeGreaterThanOrEqual(1);
    expect(submitRes.findings.some((f) => f.evidence.includes('Place Order') && f.evidence.includes('disabled'))).toBe(true);

    // Negative 6: unrelated script toggling exportButton/save does NOT exempt an untouched disabled pager button
    const unrelatedScriptAfter = page(`
      <nav aria-label="Pagination">
        <ul>
          <li><button type="button" id="pg-prev" disabled>Previous</button></li>
          <li><button type="button" id="pg-next">Next</button></li>
        </ul>
      </nav>
      <button type="button" id="save">Save</button>
      <script>
        const exportButton = document.getElementById('save');
        exportButton.disabled = false;
        document.getElementById('pg-next').addEventListener('click', () => {});
      </script>
    `);
    const unrelatedRes = compareKept(extractStaticSnapshot('before.html', pagerBefore), extractStaticSnapshot('after.html', unrelatedScriptAfter));
    expect([unrelatedRes.status, unrelatedRes.exitCode, unrelatedRes.broken]).toEqual(['fail', 2, 1]);

    // Negative 7: custom role="button" lacking tabindex still fails even when boundary-disabled and dynamically toggled
    const kbBefore = page('<div class="qty-group"><span role="button" tabindex="0" id="qty-dec" aria-label="Decrease Quantity">-</span><span role="button" tabindex="0" id="qty-inc" aria-label="Increase Quantity">+</span></div>');
    const kbAfter = page(`
      <div class="qty-group">
        <span role="button" id="qty-dec" aria-disabled="true" aria-label="Decrease Quantity">-</span>
        <span role="button" tabindex="0" id="qty-inc" aria-label="Increase Quantity">+</span>
      </div>
      <script>
        const dec = document.getElementById('qty-dec');
        function sync(q) { dec.setAttribute('aria-disabled', q <= 1 ? 'true' : 'false'); }
      </script>
    `);
    const kbRes = compareKept(extractStaticSnapshot('before.html', kbBefore), extractStaticSnapshot('after.html', kbAfter));
    expect([kbRes.status, kbRes.exitCode, kbRes.broken]).toEqual(['fail', 2, 1]);
    expect(kbRes.findings.some((f) => f.evidence.includes('tabindex'))).toBe(true);
  });
});
