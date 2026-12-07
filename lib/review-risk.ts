/**
 * review-risk — the risk signals behind /ship's review depth (R51, docs/review-policy.md#review-depth) and the
 * targeted pass (lib/review-targeted.ts). A leaf module: callers pass only code-class paths with their added
 * and deleted lines, so it imports neither the depth nor the targeted module.
 *
 * money, auth and secret are the targeted pass's matchers (GST-257). security is a trust-boundary path or line
 * (a redaction, sanitizer, consent or trust module; a shell, eval or raw HTML sink; outbound URL handling; archive
 * extraction and path traversal; any line naming the child_process module); data is user data (a path naming personal or
 * stored data, or a line that drops or bulk-deletes it). Path and identifier signals are token-bounded: costume never
 * names cost, and a CLI's usage text never names money. A changed SVG line that can run code (a script or
 * foreignObject element, an event handler, a javascript: URL; character references decoded) is security (GST-911).
 */
import { createHash } from 'node:crypto';
import { scan } from './redact-engine';
import { PATTERNS } from './redact-patterns';

export const RISK_CLASSES = ['money', 'auth', 'secret', 'security', 'data', 'eval', 'policy'] as const;
export type RiskClass = (typeof RISK_CLASSES)[number];

/** Metering and charge words (GST-850: gbrain-evals #289 changed a metering proxy and billing clients with none of the older tokens); they also count on a line. */
export const MONEY_LINE_TOKENS = ['meter', 'meters', 'metering', 'metered', 'charge', 'charges', 'charged', 'billable', 'billed', 'credits'];
export const MONEY_PATH_TOKENS = ['cost', 'costs', 'spend', 'spending', 'budget', 'budgets', 'ledger', 'billing', 'price', 'prices', 'pricing', 'fee', 'fees', 'invoice', 'invoices', ...MONEY_LINE_TOKENS];
/** Words that name money only beside another in the same path or line: token usage, a billing proxy, a cost or charge client. */
export const MONEY_PAIRS: readonly (readonly [string, readonly string[]])[] = [
  ['usage', ['token', 'tokens', 'cost', 'costs', 'spend', 'billing', 'price', 'pricing', 'budget']], ['proxy', ['billing', 'bill']], ['client', ['cost', 'costs', 'charge', 'charges', 'billing', 'price', 'pricing', 'spend']],
];
/**
 * Spend a run reserves, binds, leases or settles against a ledger, a budget or a cap (GST-1129: gstack-evals#170 bound paid spend
 * with `bindCheck(ledger, …)`): a verb beside a spend word on one changed code line. Prose lines (PROSE_PATH) never count: skill
 * text says "binds" and "ledger" in passing (#3698 and #3798 would have read as money).
 */
const SPEND_BIND = ['reserve', 'reserves', 'reserved', 'reservation', 'reservations', 'bind', 'binds', 'lease', 'leases', 'leased', 'settle', 'settles', 'settled'];
const SPEND_OF = ['ledger', 'ledgers', 'spend', 'budget', 'budgets', 'usd', 'cost', 'costs', 'credits', 'billing', 'cap', 'caps'];
export const SPEND_PAIRS: readonly (readonly [string, readonly string[]])[] = [...SPEND_BIND.map(w => [w, SPEND_OF] as const), ['cap', ['spend', 'usd', 'budget', 'ledger']]];
export const PROSE_PATH = /\.(md|mdx|markdown|txt|rst|adoc|tmpl)$/i;
/** Identifiers ending in _usd or Usd: money unless the line only reads or reports a cost (usdMoney). */
export const MONEY_USD = [/\b[A-Za-z0-9_]*_usd\b/i, /\b[a-z][A-Za-z0-9]*Usd\b/];
const MONEY_USD_ALL = MONEY_USD.map(r => new RegExp(r.source, r.flags + 'g'));
/** The words a reported cost's name is made of (GST-962: gstack-evals#139's per-trial cost_usd); any other word, a reservation, estimate or amount, keeps the name money. */
export const REPORTED_COST_WORDS = ['cost', 'costs', 'total', 'totals', 'usd', 'per', 'trial', 'trials', 'item', 'items', 'mean', 'avg', 'average', 'median', 'sum', 'streamed', 'transcript', 'observed', 'actual', 'reported', 'recorded'];
/** A reported cost is still money on a line naming a cap, limit, budget, price, charge, reservation or estimate. */
export const MONEY_USD_WORDS = ['cap', 'caps', 'limit', 'limits', 'max', 'maximum', 'min', 'budget', 'budgets', 'ceiling', 'allowance', 'threshold', 'spend', 'spent', 'spending', 'price', 'prices', 'pricing', 'fee', 'fees', 'bill', 'billing', 'paid', 'payment', 'charge', 'refund', 'amount', 'invoice', 'reserve', 'reservation', 'estimate'];
/** A reported cost compared with `<` or `>` (never an arrow or a shift), or set to a number. */
export const USD_COMPARE = [/<>|(?<![=\-<>])[<>](?![<>])/, /(?:_usd|Usd)\b["']?\s{0,20}[:=]\s{0,20}-?\d/i];
/** Docs and results trees: an unread data file there names no money by its path or a reported cost (GST-961). */
export const RESULTS_TREE = /(^|\/)(?:docs?|wiki|results|reports)\//i;
/** Any spend_cap spelling and paid-provider call sites (the providers lib/pricing.ts prices). */
export const PAID_MONEY_LINE = [
  /\bspend[_-]?cap\b/i,
  /\bapi\.(?:anthropic|openai|voyageai)\.com\b/, /\bgenerativelanguage\.googleapis\.com\b/, /\bopenrouter\.ai\b/,
  /\bnew\s+(?:Anthropic|OpenAI|AnthropicBedrock|AnthropicVertex)\s*\(/, /\.(?:messages|chat\.completions|responses|embeddings)\.create\s*\(/,
];
export const MONEY_LINE = [...MONEY_USD, ...PAID_MONEY_LINE];
/** A config file's price or rate key (input_price_usd, cost_per_1k_usd): money outside a results or receipts tree (PRICE_KEY_EXEMPT), where #3920's path-only rule otherwise keeps config values out (GST-961+962). */
export const PRICE_KEY_EXEMPT = /(^|\/)(?:docs?|wiki|results|reports|receipts)\//i;
export const PRICE_USD_KEY = /(?:^|[^a-z])(?:price|prices|pricing|rate|rates)_[a-z0-9_]*usd\b|cost_?per|per_?token|per_?1[km]\b/i;
/** A _usd or Usd name is money unless every one on the line is a reported cost the line only reads: no cap word, comparison or number set. */
export const usdMoney = (line: string) => {
  if (!/usd/i.test(line)) return false;
  const names = MONEY_USD_ALL.flatMap(r => [...line.matchAll(r)].map(m => m[0]));
  if (!names.length) return false;
  return names.some(n => tokens(n).some(x => !REPORTED_COST_WORDS.includes(x))) || tokens(line).some(x => MONEY_USD_WORDS.includes(x)) || USD_COMPARE.some(r => r.test(line));
};
export const AUTH_PATH_TOKENS = ['auth', 'authn', 'authz', 'oauth', 'oauth2', 'jwt', 'session', 'sessions', 'permission', 'permissions', 'role', 'roles'];
export const AUTH_PATH_PREFIXES = ['authenticat', 'authoriz'];
/** A secret path by name alone: a secrets, credentials or keychain name, a dotenv file (not a template), an SSH private key or a key-store extension. */
export const SECRET_PATH = /(^|\/)(secrets?|credentials?|keychain)([._/-]|$)|(^|\/)(\.env(\.(?!(example|sample|template)$)[^/]+)?|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.pgpass|\.htpasswd)$|\.(pem|key|p12|pfx|jks|keystore|ppk)$/i;
/** A token name (design, lexer and LLM tokens as well as auth tokens, GST-1350: founderstar's scripts/ui/token.gd): a secret path by name unless it is a TOKEN_SOURCE file, which its changed lines decide. */
export const TOKEN_PATH = /(^|\/)tokens?([._/-]|$)/i;
/** Style, engine, static markup, vector and structured-doc extensions: a token-named file of one of these holds design tokens or their docs, so its changed lines decide. Any other token file (code, json, yaml, txt, no extension, binary) stays a secret path by name. */
export const TOKEN_SOURCE = /\.(gd|css|scss|sass|less|styl|html?|svg|md|mdx|markdown|rst|adoc)$/i;
export const HTML_SVG_PATH = /\.(html?|svg)$/i;
/** An environment name whose underscore-separated segments include a key word: OPENAI_API_KEY, GH_TOKEN; never MAX_TOKENS. */
export const KEY_NAME = String.raw`(?:[A-Z0-9]+_)*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)(?:_[A-Z0-9]+)*\b`;
export const SECRET_LINE = [
  new RegExp(String.raw`\b(?:process\.env|Bun\.env|import\.meta\.env)(?:\.|\[\s*['"\x60])${KEY_NAME}`),
  new RegExp(String.raw`\b(?:os\.environ(?:\.get\(|\[)|os\.getenv\(|ENV(?:\.fetch\(|\[))\s*['"]${KEY_NAME}`),
  new RegExp(String.raw`\$\{?${KEY_NAME}`),
  /\b(?:keychain|keytar|find-generic-password|find-internet-password|secret-tool|git-credential|credential\.helper)\b/i, /\bgh auth token\b/, /(?:^|[\s'"/])\.netrc\b/,
];
const TOKEN_FIELD = String.raw`(?:access|refresh|id|auth|oauth|api|bearer|session)_token|oauth_token_secret|client_secret|private_key|api_secret|secret_key|api_key|password|passwd`;
/** OAuth tokens, JSON/URL/HTML form-post credential fields and auth headers in TOKEN_SOURCE files that the generic scanner may miss; bounded quantifiers keep every pattern linear-time. */
export const TOKEN_SECRET_LINE = [
  /\bya29\.[A-Za-z0-9._-]{20,}/,
  /(?:^|[^\w/])1\/\/[A-Za-z0-9._-]{20,}/,
  new RegExp(String.raw`["']?(?:${TOKEN_FIELD})["']?\s{0,10}[:=]\s{0,10}["'][^\s"'$<{]{8,}["']`, 'i'),
  new RegExp(String.raw`(?:^|[\s?&#;])(?:${TOKEN_FIELD})=[^\s"'&<>{}$]{8,}`, 'i'),
  new RegExp(String.raw`\bname[ \t]{0,4}=[ \t]{0,4}["']?(?:${TOKEN_FIELD})["']?[^<>]{1,400}\b(?:value|content)[ \t]{0,4}=[ \t]{0,4}(?:["'][^\s"'$<{]{8,}["']|[^\s"'<>=$<{]{8,})`, 'i'),
  new RegExp(String.raw`\b(?:value|content)[ \t]{0,4}=[ \t]{0,4}(?:["'][^\s"'$<{]{8,}["']|[^\s"'<>=$<{]{8,})[^<>]{1,400}\bname[ \t]{0,4}=[ \t]{0,4}["']?(?:${TOKEN_FIELD})["']?(?:[\s"'/>]|$)`, 'i'),
  /\bAuthorization[ \t]{0,10}:[ \t]{0,10}\S/i,
  /\bBearer[ \t]{1,10}[A-Za-z0-9._~+\/=-]{8,}/,
];
/** The secret-category patterns of the credential scanner pregate's secrets check runs (lib/redact-engine.ts): RISK_RULES and TARGETED_RULES hash them. */
export const SECRET_SCAN = PATTERNS.filter(r => r.category === 'secret').map(r => [r.id, r.tier, '/' + r.regex.source + '/' + r.regex.flags]);
const secretShaped = (p: string, lines: readonly string[]) => {
  const text = lines.join('\n');
  return (HTML_SVG_PATH.test(p) && svgActive(text)) || scan(text, { processEnv: {}, sourcePath: p }).findings.some(f => f.category === 'secret' && f.severity !== 'LOW') || TOKEN_SECRET_LINE.some(r => r.test(text)) || lines.some(l => SECRET_LINE.some(r => r.test(l)));
};
/** Whether a changed path is a secret path: by name, or a token-named TOKEN_SOURCE file whose added or deleted lines hold a secret-shaped value, OAuth/credential indicator or cannot be read (no text lines fails closed). */
export const secretPath = (p: string, lines: readonly string[] = []) => SECRET_PATH.test(p) || (TOKEN_PATH.test(p) && (!TOKEN_SOURCE.test(p) || !lines.length || secretShaped(p, lines)));

/** Sealed custody (harness-evals#237: scripts/sealed/seal.ts) and egress code are trust boundaries too (GST-1177). */
const SECURITY_PATH_TOKENS = ['trust', 'redact', 'redaction', 'redactor', 'sanitize', 'sanitizer', 'neutralize', 'neutralizer', 'consent', 'escape', 'seal', 'sealed', 'custody', 'egress'];
/** Coarse, linear-time rules (GST-850 B+): any changed line naming the child_process module, any outbound HTTP client call; quantifiers bounded. */
export const SECURITY_LINE = [
  /\bshell\s*:\s*true\b/, /\bshell\s*=\s*True\b/, /(?<![.\w$])exec(?:Sync)?\s*\(/, /\b(?:child_process|childProcess|cp)\.exec(?:Sync)?\s*\(/, /\bos\.system\s*\(/,
  /['"`](?:node:)?child_process['"`]/,
  /(?:(?<![.\w$])|\b(?:globalThis|window|self)\.)fetch\s{0,20}\(/, /\bhttps?\.(?:request|get)\s{0,20}\(/, /\baxios\b/, /(?<![.\w$])got(?:\.[a-z]{1,10})?\s{0,20}\(/, /\bundici\b/,
  /\b(?:requests|httpx)\.[a-z]{1,10}\s{0,20}\(/, /\burllib(?:3|\.request)?\b|\burlopen\s{0,20}\(/, /\bnew\s{1,20}URL\s{0,20}\(\s{0,20}(?!['"][^'"\\]{0,2000}['"]\s{0,20}\)|import\.meta\.url\s{0,20}\))/, /\b(?:urljoin|url\.resolve)\s{0,20}\(/,
  /\bURLSession\b|\bURLRequest\s{0,20}\(|\bNWConnection\b|\bAlamofire\b|\bAF\.(?:request|download|upload|streamRequest)\s{0,20}\(/,
  /\bredirect\s*:\s*['"](?:follow|manual)['"]|\b(?:maxRedirects|followRedirects?|follow_redirects|allow_redirects)\s*[:=]/,
  /\b(?:HTTPS?_PROXY|NO_PROXY|ALL_PROXY|https?_proxy|no_proxy)\b|\b(?:Https?)?ProxyAgent\b|\bproxy\s*(?::|=(?![=>]))/, /\b(?:allowed|trusted|blocked|denied)[_-]?(?:hosts?|domains?|origins?|urls?)|\b(?:hosts?|domains?|origins?|urls?)[_-]?(?:allow|deny|block)[_-]?list/i,
  /\btar\.(?:x|extract)\s*\(|\.(?:extractall|extractAllTo|extractEntryTo)\s*\(|\b(?:tar|tf|zf|zip|archive)\.extract\s*\(|\bshutil\.unpack_archive\s*\(|\b(?:adm-zip|AdmZip|yauzl|extract-zip|unzipper|node-stream-zip)\b/,
  /\btar\s+(?:-[A-Za-z]*x|x[A-Za-z]*\s|--extract)|\bunzip\s+[-\w"'$]/,
  /\bpath\.(?:join|resolve)\s*\([^)]{0,300}?(?:\b(?:req|request|params|query|argv|headers?|filename|fileName|entryName|member|upload|untrusted|userInput)\b|\bentry\.(?:path|name|fileName)\b)/,
  /\b(?:includes|startsWith|endsWith|indexOf)\s*\(\s*['"`]\.\.[/\\]{0,2}['"`]|[!=]==?\s*['"`]\.\.['"`]|['"`]\.\.['"`]\s*[!=]==?|\\\.\\\./,
  /(?<![.\w])eval\s*\(/, /(?:^|[;&|])\s*eval\s+["'$]/, /\bnew\s+Function\s*\(/,
  /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"](?:\/bin\/)?(?:ba|z)?sh['"]/, /\bBun\.spawn(?:Sync)?\s*\(\s*\[\s*['"](?:\/bin\/)?(?:ba|z)?sh['"]/,
  /\brmSync\s*\((?:.{0,500}?recursive\s*:\s*true|[^)]{501})/, /\brm\s*\((?:.{0,500}?recursive\s*:\s*true|[^)]{501})/, /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]*[rf]\b/,
  /\bredact\w{0,40}\s{0,20}\(/, /(?:\b(?:from|import)\s{1,20}|\b(?:require|import)\s{0,20}\(\s{0,20})['"][^'"]{0,300}(?:redact|outside-voice)[^'"]{0,300}['"]/, /\b(?:from|import)\s{1,20}[\w.]{0,200}(?:redact|outside_voice)/,
  /\b[A-Z0-9_]{0,60}(?:SECRET|CREDENTIAL)[A-Z0-9_]{0,60}\s{0,20}=\s{0,20}(?:\[\s{0,20})?(?:\/|new\s{1,20}RegExp\b)/,
  /\b(?:innerHTML|outerHTML)\s*\+?=/, /\bdangerouslySetInnerHTML\b/, /\bv-html\b/, /\{@html\b/, /\binsertAdjacentHTML\s*\(/, /\bdocument\.write\s*\(/,
];
/** A recursive delete split across lines (a formatter puts `recursive: true` on its own line), read over a file's changed lines joined. */
export const SECURITY_JOINED = [/\brm(?:Sync)?\s*\((?:[\s\S]{0,500}?recursive\s*:\s*true|[^)]{501})/];
export const SVG_PATH = /\.svg$/i;
/** SVG text that can run code, read decoded and again with whitespace removed (java&#9;script: is javascript:); a file's changed lines are read joined, so a split attribute still counts. */
export const SVG_ACTIVE = [/<(?:[\w.-]+:)?(?:script|foreignObject)\b/i, /(?:^|[\s"'/])on[a-z]+\s*=/i, /(?:java|vb)script:|data:text\/html/i];
/** XML character references decoded, leading zeros included (&#106;, &#x6a; and &#0000000106; are j); an out-of-range one decodes to nothing. */
export const decodeCharRefs = (s: string) => s.replace(/&#(?:[xX]0*([0-9a-fA-F]+)|0*(\d+));?/g, (_, hex: string | undefined, dec: string | undefined) => {
  const digits = hex ?? dec!;
  const c = digits.length > 8 ? Infinity : hex !== undefined ? parseInt(hex, 16) : Number(dec);
  return c <= 0x10ffff ? String.fromCodePoint(c) : '';
});
export const svgActive = (text: string) => { const d = decodeCharRefs(text); const squeezed = d.replace(/[\s\0-\x1f]+/g, ''); return SVG_ACTIVE.some(r => r.test(d) || r.test(squeezed)); };
/** Eval scorers, judges and graders (FOUN-32 §4): code that decides a published result is risk class eval, by path. */
const EVAL_PATH_TOKENS = ['scorer', 'scorers', 'scoring', 'judge', 'judges', 'grader', 'graders', 'grade', 'grading', 'rubric', 'rubrics'];
const DATA_PATH_TOKENS = ['pii', 'gdpr', 'ccpa', 'privacy', 'personal', 'account', 'accounts', 'customer', 'customers', 'cookie', 'cookies', 'persistence', 'storage', 'database'];
export const DATA_LINE = [
  /\bDELETE\s+FROM\b/, /\b(?:drop\s+(?:table|column|database|schema)|truncate\s+table)\b/i, /\bdelete\s+from\s+[\w."`]+\s*(?:where\b|;|$|["'`)])/i,
  /\.(?:deleteMany|destroyAll|bulkDelete)\s*\(/, /\b(?:destroy_all|delete_all)\b/,
];

/**
 * Swift code that reaches private user data (GST-3052: ghome#10, #14 and #31 planned light once .swift stopped failing closed).
 * Read on .swift paths only, so this module and TypeScript never match. A privacy permission request is security, as a consent
 * path is; HealthKit and EventKit reads, on-device file writes, deletes, protection classes, app group containers, backup
 * exclusion and a declared retention period are data. UserDefaults, SwiftUI, file reads and EventKit type names are not.
 * A call split across lines (`removeItem(` then `at: url)`) is read over the file's changed lines joined, as SECURITY_JOINED is.
 * XCTest files (a Tests/ or *Tests/ target directory, a *Tests.swift file) read as code to the classifier but are skipped here:
 * their temp-file setup and cleanup is not user data (GSTA-604 replay: ghome#17 gained data from test cleanup alone).
 */
export const SWIFT_PATH = /\.swift$/i;
export const SWIFT_TEST_PATH = /(^|\/)\w{0,80}Tests\/|Tests\.swift$/;
export const SWIFT_SECURITY_LINE = [
  /\brequest\w{0,40}Authorization\b/, /\brequest(?:Full|WriteOnly)?Access(?:To(?:Events|Reminders))?\b/, /\brequestRecordPermission\b/,
];
export const SWIFT_DATA_LINE = [
  /^\s{0,40}import\s{1,20}(?:HealthKit|EventKit|Contacts)\b/, /\b(?:HKHealthStore|EKEventStore|CNContactStore)\b/, /\bHK[A-Z]\w{0,40}Query\b/,
  /\.(?:events|calendars|calendarItems)\s{0,20}\(\s{0,20}(?:matching|for)\s{0,20}:/, /\bpredicateFor(?:Events|Reminders|IncompleteReminders|CompletedReminders)\w{0,40}\s{0,20}\(/, /\.fetchReminders\s{0,20}\(/,
  /\.write\s{0,20}\(\s{0,20}(?:to(?:File)?\s{0,20}:\s{0,20}(?![\s&])|contentsOf\s{0,20}:)/, /\.(?:removeItem|trashItem)\s{0,20}\(\s{0,20}at(?:Path)?\s{0,20}:/, /\.createFile\s{0,20}\(\s{0,20}atPath\s{0,20}:/, /\.replaceItem(?:At)?\s{0,20}\(/,
  /\bFileHandle\s{0,20}\(\s{0,20}for(?:WritingTo|WritingAtPath|Updating|UpdatingAtPath)\s{0,20}:/, /\bOutputStream\s{0,20}\(\s{0,20}(?:url|toFileAtPath)\s{0,20}:/,
  /\bNSFileProtection\w{0,60}|\bFileProtectionType\b|\.(?:complete|no)FileProtection\w{0,60}|\.protectionKey\b/,
  /\bforSecurityApplicationGroupIdentifier\b|\bUserDefaults\s{0,20}\(\s{0,20}suiteName\s{0,20}:\s{0,20}"group\./, /\bisExcludedFromBackup\w{0,20}/,
  /\b(?:let|var)\s{1,20}(?:\w{0,60}(?:Retention|RetainFor|RetainDays|RetainUntil|Purge|MaxAge|KeepFor|KeepDays|KeepUntil|DeleteAfter|TTL|Ttl)|(?:retention|retain(?:For|Days|Until)|purge|maxAge|keep(?:For|Days|Until)|deleteAfter|ttl))\w{0,60}\b/,
  /\b(?:olderThan|purgeBefore|deleteBefore|deleteAfter)\s{0,20}:/,
];

/**
 * Data and config files (HARN-1, harness-evals#231): judged by their path only, so a lease_usd value in a VM record never names money.
 * A key in a config file still names a secret.
 */
export const CONFIG_DATA_PATH = /\.(json|jsonl|ndjson|csv|tsv|ya?ml|toml|ini|cfg|conf|env|properties|xml|plist)$/i;
/**
 * Analysis scripts that live with their results (docs/benchmarks/.../results/cost-intervals.py): their path tokens and generic
 * lines name no risk class, but a secret, a spend cap or a paid-provider call in one still does (PAID_MONEY_LINE).
 */
export const STATS_SCRIPT = /(^|\/)results\/(?:[^/]+\/)*[^/]+\.(py|r|jl|ipynb)$/i;

/**
 * Docs that can print a credential (gbrain#8417: `mcp get gbrain` shows a stored bearer token): an Authorization header, a
 * bearer value, a key-shaped literal, an environment key set to a value, or a get/show command for auth config. Read on the
 * added lines of docs paths, which matchRisk never sees, and counted as security (FOUN-64 item 4).
 */
export const DOC_SECRET_LINE = [
  /\bAuthorization\s*:\s*\S/i, /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/, /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abposr]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b/,
  new RegExp(String.raw`\b${KEY_NAME}\s*[=:]\s*['"]?[^\s'"$<{]{8,}`),
  /\b(?:mcp|auth|config|credentials?|tokens?|secrets?|keys?|login)\s+(?:get|show|print|view|cat|token)\b/i, /\b(?:get|show|print|cat)\s+(?:\S+[ ./-])?(?:tokens?|auth|credentials?|secrets?|api[_-]?keys?|bearer)\b/i,
];

/**
 * One line of a hash or pin manifest as sha256sum writes it (HARN-64: a preregistration's pins.sha256): an md5 to sha512 hex
 * digest, one or two spaces, an optional binary-mode star and a path made only of letters, digits and . / _ - + @ ~ (no
 * quote, =, $, bracket or semicolon, so no call or assignment fits). A file whose changed lines are all this names files and
 * nothing else, so its lines carry no money, security, data or eval class (the secret line check still reads them); any other
 * line keeps the whole file read as before.
 */
export const HASH_MANIFEST_LINE = /^[0-9a-f]{32,128} {1,2}\*?[\w./+@~-]+$/i;
export const hashManifest = (lines: readonly string[]) => lines.some(l => l.trim()) && lines.every(l => !l.trim() || HASH_MANIFEST_LINE.test(l.trim()));

/** Whether a path or line's tokens name money: a metering or charge word (a cost word too, for a path), or a pair. */
const pairs = (t: readonly string[], list: typeof MONEY_PAIRS) => list.some(([w, beside]) => t.includes(w) && t.some(x => beside.includes(x)));
const namesMoney = (t: readonly string[], words: readonly string[]) => t.some(x => words.includes(x)) || pairs(t, MONEY_PAIRS);

/** A hash of the patterns that decide the risk classes, not of this file's bytes; lib/review-depth.ts folds it into DEPTH_RULES. */
export const RISK_RULES = createHash('sha256').update(JSON.stringify({
  RISK_CLASSES, MONEY_PATH_TOKENS, AUTH_PATH_TOKENS, AUTH_PATH_PREFIXES, KEY_NAME, SECURITY_PATH_TOKENS, DATA_PATH_TOKENS, EVAL_PATH_TOKENS,
  MONEY_LINE_TOKENS, MONEY_PAIRS, SPEND_PAIRS, REPORTED_COST_WORDS, MONEY_USD_WORDS,
  SECRET_SCAN,
  patterns: Object.entries({ HASH_MANIFEST_LINE: [HASH_MANIFEST_LINE], PROSE_PATH: [PROSE_PATH], DOC_SECRET_LINE, CONFIG_DATA_PATH: [CONFIG_DATA_PATH], STATS_SCRIPT: [STATS_SCRIPT], MONEY_LINE, PAID_MONEY_LINE, USD_COMPARE, RESULTS_TREE: [RESULTS_TREE], PRICE_USD_KEY: [PRICE_USD_KEY], PRICE_KEY_EXEMPT: [PRICE_KEY_EXEMPT], SECRET_LINE, SECRET_PATH: [SECRET_PATH], TOKEN_PATH: [TOKEN_PATH], TOKEN_SOURCE: [TOKEN_SOURCE], HTML_SVG_PATH: [HTML_SVG_PATH], TOKEN_SECRET_LINE, SECURITY_LINE, SECURITY_JOINED, DATA_LINE, SVG_PATH: [SVG_PATH], SVG_ACTIVE, SWIFT_PATH: [SWIFT_PATH], SWIFT_TEST_PATH: [SWIFT_TEST_PATH], SWIFT_SECURITY_LINE, SWIFT_DATA_LINE }).map(([k, v]) => [k, v.map(r => '/' + r.source + '/' + r.flags)]),
})).digest('hex').slice(0, 16);

export const tokens = (p: string) => p.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export interface RiskInput {
  /** Code-class paths only: the caller drops docs, tests and data its own classifier set aside. */
  codePaths: readonly string[];
  added?: Record<string, readonly string[]>;
  removed?: Record<string, readonly string[]>;
  /** gstack-diff-scope's SCOPE_AUTH: the auth class needs it and an auth token in the path. */
  scopeAuth: boolean;
  /** Executables (lib/review-collect.ts): never a config file or results script, so their lines are always read. */
  executables?: readonly string[];
  /** Code paths no code reads (an unconsumed data file or drawing): under RESULTS_TREE their name and reported costs name no money; a spend cap or paid call in them still does (GST-961). */
  dataPaths?: readonly string[];
  /** The base policy's review.risk_paths matcher: a code path it matches is risk class `policy`. */
  isRiskPath?: (p: string) => boolean;
}

function compileAny(patterns: readonly RegExp[]): readonly RegExp[] {
  const byFlags = new Map<string, string[]>();
  const standalone: RegExp[] = [];
  for (const r of patterns) {
    if (/[gy]/.test(r.flags) || /\\[1-9]/.test(r.source)) {
      standalone.push(r);
      continue;
    }
    const parts = byFlags.get(r.flags) ?? [];
    parts.push('(?:' + r.source + ')');
    byFlags.set(r.flags, parts);
  }
  return [
    ...[...byFlags.entries()].map(([flags, parts]) => new RegExp(parts.join('|'), flags)),
    ...standalone,
  ];
}
const testAny = (patterns: readonly RegExp[], line: string) => {
  for (let idx = 0; idx < patterns.length; idx++) if (patterns[idx]!.test(line)) return true;
  return false;
};
const SECRET_LINE_ANY = compileAny(SECRET_LINE);
const PAID_MONEY_LINE_ANY = compileAny(PAID_MONEY_LINE);
const SECURITY_LINE_ANY = compileAny(SECURITY_LINE);
const DATA_LINE_ANY = compileAny(DATA_LINE);
const SWIFT_SECURITY_LINE_ANY = compileAny(SWIFT_SECURITY_LINE);
const SWIFT_DATA_LINE_ANY = compileAny(SWIFT_DATA_LINE);
const MONEY_LINE_TRIGGER = new RegExp(
  [...new Set([...MONEY_LINE_TOKENS, ...MONEY_PAIRS.map(p => p[0]), ...SPEND_PAIRS.map(p => p[0])])].join('|'),
  'i',
);

/** The risk classes the code paths touch, the first reason per class, in RISK_CLASSES order. Nothing fails closed here: input errors are the caller's. */
export function matchRisk(i: RiskInput): Map<RiskClass, string> {
  const why = new Map<RiskClass, string>();
  const hit = (c: RiskClass, reason: string) => { if (!why.has(c)) why.set(c, reason); };
  for (const p of i.codePaths) {
    if (i.isRiskPath?.(p)) hit('policy', 'risk_paths: ' + p);
    const exe = !!i.executables?.includes(p);
    const stats = !exe && STATS_SCRIPT.test(p);
    const t = stats ? [] : tokens(p);
    const config = !exe && CONFIG_DATA_PATH.test(p);
    const pathOnly = config || stats;
    const prose = PROSE_PATH.test(p);
    const swift = SWIFT_PATH.test(p) && !SWIFT_TEST_PATH.test(p);
    const added = i.added?.[p] ?? [];
    const removed = i.removed?.[p] ?? [];
    const allLines = added.length && removed.length ? [...added, ...removed] : added.length ? added : removed;
    if (i.scopeAuth && t.some(x => AUTH_PATH_TOKENS.includes(x) || AUTH_PATH_PREFIXES.some(a => x.startsWith(a)))) hit('auth', 'auth path: ' + p);
    if (secretPath(p, exe ? [] : allLines)) hit('secret', 'secret path: ' + p);
    const money = !(i.dataPaths?.includes(p) && RESULTS_TREE.test(p));
    if (money && namesMoney(t, MONEY_PATH_TOKENS)) hit('money', 'money path: ' + p);
    if (t.some(x => SECURITY_PATH_TOKENS.includes(x))) hit('security', 'security path: ' + p);
    if (t.some(x => DATA_PATH_TOKENS.includes(x))) hit('data', 'data path: ' + p);
    if (!config && t.some(x => EVAL_PATH_TOKENS.includes(x))) hit('eval', 'eval scorer path: ' + p);
    if (SVG_PATH.test(p) && [i.added?.[p], i.removed?.[p]].some(l => l && svgActive(l.join('\n')))) hit('security', 'active SVG lines: ' + p);
    const manifest = hashManifest(allLines);
    const priceKeyExempt = PRICE_KEY_EXEMPT.test(p);
    for (let k = 0; k < allLines.length; k++) {
      const line = allLines[k]!;
      if (!why.has('secret') && testAny(SECRET_LINE_ANY, line)) hit('secret', 'secret line: ' + p);
      if (manifest) continue;
      if (!why.has('money') && pathOnly && (testAny(PAID_MONEY_LINE_ANY, line) || (!priceKeyExempt && MONEY_USD.some(r => r.test(line)) && PRICE_USD_KEY.test(line)))) hit('money', 'spend cap, paid call or price key: ' + p);
      if (pathOnly) continue;
      if (!why.has('money')) {
        if (testAny(PAID_MONEY_LINE_ANY, line) || (money && usdMoney(line))) {
          hit('money', 'money line: ' + p);
        } else if (money && MONEY_LINE_TRIGGER.test(line)) {
          const lt = tokens(line);
          if (namesMoney(lt, MONEY_LINE_TOKENS) || (!prose && pairs(lt, SPEND_PAIRS))) hit('money', 'money line: ' + p);
        }
      }
      if (!why.has('security') && testAny(SECURITY_LINE_ANY, line)) hit('security', 'security line: ' + p);
      if (!why.has('data') && testAny(DATA_LINE_ANY, line)) hit('data', 'data line: ' + p);
      if (swift && !why.has('security') && testAny(SWIFT_SECURITY_LINE_ANY, line)) hit('security', 'Swift permission request: ' + p);
      if (swift && !why.has('data') && testAny(SWIFT_DATA_LINE_ANY, line)) hit('data', 'Swift user-data line: ' + p);
    }
    if (manifest) continue;
    if (!why.has('security') && [i.added?.[p], i.removed?.[p]].some(l => l && SECURITY_JOINED.some(r => r.test(l.join('\n'))))) hit('security', 'security lines: ' + p);
    if (swift && !why.has('security') && [i.added?.[p], i.removed?.[p]].some(l => l && testAny(SWIFT_SECURITY_LINE_ANY, l.join('\n')))) hit('security', 'Swift permission request lines: ' + p);
    if (swift && !why.has('data') && [i.added?.[p], i.removed?.[p]].some(l => l && testAny(SWIFT_DATA_LINE_ANY, l.join('\n')))) hit('data', 'Swift user-data lines: ' + p);
  }
  return new Map(RISK_CLASSES.filter(c => why.has(c)).map(c => [c, why.get(c)!]));
}
