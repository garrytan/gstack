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
/** Path/line qualifiers that identify a non-billing append-only ledger (review/round/branch/size/flaky/harness/decision) when no direct money token is also present (GST-6852). */
export const NON_MONEY_LEDGER_QUALIFIERS = ['review', 'reviews', 'round', 'rounds', 'branch', 'size', 'flaky', 'harness', 'decision', 'decisions'] as const;
const MONEY_PATH_DIRECT_TOKENS = MONEY_PATH_TOKENS.filter(w => w !== 'ledger');
/** Words that name money only beside another in the same path or line: token usage, a billing proxy, a cost or charge client. */
export const MONEY_PAIRS: readonly (readonly [string, readonly string[]])[] = [
  ['usage', ['token', 'tokens', 'cost', 'costs', 'spend', 'billing', 'price', 'pricing', 'budget']], ['proxy', ['billing', 'bill']], ['client', ['cost', 'costs', 'charge', 'charges', 'billing', 'price', 'pricing', 'spend']],
];
/**
 * Spend a run reserves, binds, leases or settles against a ledger, a budget or a cap (GST-1129: gstack-evals#170 bound paid spend
 * with `bindCheck(ledger, …)`): a verb beside a spend word on one changed code line. Non-executable prose files (PROSE_PATH)
 * never trigger money (GST-6852: policy/skill wording like --credits or spend_cap is not runtime billing code; secret, security,
 * auth, data, eval and policy rules still run on prose, and executable files stay code).
 */
const SPEND_BIND = ['reserve', 'reserves', 'reserved', 'reservation', 'reservations', 'bind', 'binds', 'lease', 'leases', 'leased', 'settle', 'settles', 'settled'];
const SPEND_OF = ['ledger', 'ledgers', 'spend', 'budget', 'budgets', 'usd', 'cost', 'costs', 'credits', 'billing', 'cap', 'caps'];
export const SPEND_PAIRS: readonly (readonly [string, readonly string[]])[] = [...SPEND_BIND.map(w => [w, SPEND_OF] as const), ['cap', ['spend', 'usd', 'budget', 'cost', 'costs']]];
export const PROSE_PATH = /\.(?:md|mdx|markdown|txt|rst|adoc)(?:\.tmpl)?$/i;
/** Executable agent skill/prompt Markdown files: review-process wording never triggers money, while changed spend-cap, paid-provider or _usd lines still do (GST-6852). */
export const AGENT_SKILL_PROMPT_PATH = /(^|\/)(?:[^/]*-)?(?:SKILL|DRIVER|AGENTS|CLAUDE|ETHOS|CREW)\.md(?:\.tmpl)?$|(^|\/)(?:sections|specialists|prompts|templates|references)\/.+\.(?:md|mdx|markdown|txt)(?:\.tmpl)?$/i;
/** Identifiers ending in _usd or Usd: money unless the line only reads or reports a cost (usdMoney). */
export const MONEY_USD = [/\b[A-Za-z0-9_]*_usd\b/i, /\b[a-z][A-Za-z0-9]*Usd\b/];
const MONEY_USD_ALL = MONEY_USD.map(r => new RegExp(r.source, r.flags + 'g'));
/** The words a reported cost's name is made of (GST-962: gstack-evals#139's per-trial cost_usd); any other word, a reservation, estimate or amount, keeps the name money. */
export const REPORTED_COST_WORDS = ['cost', 'costs', 'total', 'totals', 'usd', 'per', 'trial', 'trials', 'item', 'items', 'mean', 'avg', 'average', 'median', 'sum', 'streamed', 'transcript', 'observed', 'actual', 'reported', 'recorded'];
/** A reported cost is still money on a line naming a cap, limit, budget, price, charge, reservation or estimate. */
export const MONEY_USD_WORDS = ['cap', 'caps', 'limit', 'limits', 'max', 'maximum', 'min', 'budget', 'budgets', 'ceiling', 'allowance', 'threshold', 'spend', 'spent', 'spending', 'price', 'prices', 'pricing', 'fee', 'fees', 'bill', 'billing', 'paid', 'payment', 'charge', 'refund', 'amount', 'invoice', 'reserve', 'reservation', 'estimate'];
/** A reported cost compared with `<` or `>` (never an arrow or a shift), or set to a number. */
export const USD_COMPARE = [/<>|(?<![=\-<>])[<>](?![<>])/, /(?:_usd|Usd)\b["']?\s{0,20}[:=]\s{0,20}-?\d/i];
/** A quoted literal on one line, closed or running to its end, and the statements whose quoted text is code. */
export const QUOTED_TEXT = [/"(?:\\.|[^"\\])*(?:"|$)|(?<![\w<&])'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*(?:`|$)/g, /\b(?:select|insert|update|delete|merge|call)\b[^"'`]{0,200}\b(?:from|into|set|values)\b/i];
/** A line that is only a list of quoted names, such as a record's field names. */
export const NAME_LIST = /^\s*\[?\s*(?:(?:'[\w.-]+'|"[\w.-]+")\s*,\s*){3,}(?:'[\w.-]+'|"[\w.-]+")?\s*\]?\s*[,;)]*\s*$/;
/** `line` without what its messages and patterns say: "cost" in an error text spends nothing. A short quoted name (a field or key), a SQL statement and a template's `${...}` code stay. */
export const withoutMessages = (line: string): string => NAME_LIST.test(line) ? '' : line.replace(QUOTED_TEXT[0]!, q => (/^.[\w-]*.$/.test(q) && tokens(q).length <= 2) || QUOTED_TEXT[1]!.test(q) ? q : ` ${[...q.matchAll(/\$\{([^}]*)\}?/g)].map(m => m[1]).join(' ')} `);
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
  if (!hasMoneyUsd(line)) return false;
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

/** Trust-boundary, auth/crypto, and server/daemon path tokens that always classify as security. */
const SECURITY_PATH_TOKENS = [
  'trust', 'redact', 'redaction', 'redactor', 'sanitize', 'sanitizer', 'neutralize', 'neutralizer', 'consent', 'escape', 'seal', 'sealed', 'custody', 'egress',
  'authn', 'authz', 'oauth', 'oauth2', 'jwt', 'rbac', 'acl',
  'crypto', 'cipher', 'encrypt', 'encryption', 'decrypt', 'decryption', 'hmac', 'kms', 'keystore', 'tls', 'ssl', 'mtls',
  'cors', 'csrf', 'webhook', 'webhooks', 'socket', 'sockets', 'middleware', 'daemon', 'daemons',
];
/** Auth/permission path tokens that still escalate to security even when scopeAuth is false. */
const AUTH_SECURITY_FALLBACK_TOKENS = ['auth', 'permission', 'permissions'];
/** Coarse, linear-time security rules (HTTP/server/socket, auth/session/permission, crypto, subprocess, SQL, deserialization, traversal/fs-boundary, redaction, DOM sinks); quantifiers bounded. */
export const SECURITY_LINE = [
  /\bshell\s{0,20}:\s{0,20}true\b/, /\bshell\s{0,20}=\s{0,20}True\b/, /(?<![.\w$])exec(?:Sync)?\s{0,20}\(/, /\b(?:child_process|childProcess|cp)\.(?:exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)\s{0,20}\(/, /\bos\.system\s{0,20}\(/,
  /['"`](?:node:)?child_process['"`]/,
  /\bBun\.spawn(?:Sync)?\s{0,20}\(/, /(?<![.\w$])(?:spawnSync|execFile|execFileSync)\s{0,20}\(/,
  /\bsubprocess\.(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)\s{0,20}\(/, /\b(?:import\s{1,20}subprocess|from\s{1,20}subprocess\s{1,20}import)\b/,
  /\bos\.(?:popen|execv|execve|execvp|execvpe|execl|execlp|spawnv|spawnl)\s{0,20}\(/, /\basyncio\.create_subprocess_(?:exec|shell)\s{0,20}\(/,
  /\bexec\.Command(?:Context)?\s{0,20}\(/, /\bCommand::new\s{0,20}\(/, /\b(?:Open3\.|IO\.popen|Kernel\.system)\b/,
  /(?:(?<![.\w$])|\b(?:globalThis|window|self)\.)fetch\s{0,20}\(/, /\bhttps?\.(?:request|get)\s{0,20}\(/, /\baxios\b/, /(?<![.\w$])got(?:\.[a-z]{1,10})?\s{0,20}\(/, /\bundici\b/,
  /\b(?:requests|httpx)\.[a-z]{1,10}\s{0,20}\(/, /\burllib(?:3|\.request)?\b|\burlopen\s{0,20}\(/, /\bnew\s{1,20}URL\s{0,20}\(\s{0,20}(?!['"][^'"\\]{0,2000}['"]\s{0,20}\)|import\.meta\.url\s{0,20}\))/, /\b(?:urljoin|url\.resolve)\s{0,20}\(/,
  /\bURLSession\b|\bURLRequest\s{0,20}\(|\bNWConnection\b|\bAlamofire\b|\bAF\.(?:request|download|upload|streamRequest)\s{0,20}\(/,
  /\b(?:https?|http2|net|tls|dgram)\.createServer\s{0,20}\(/, /\b(?:Bun|Deno)\.serve\s{0,20}\(/, /\bnew\s{1,20}(?:WebSocketServer|WebSocket|net\.Socket|tls\.TLSSocket)\s{0,20}\(/,
  /['"`](?:node:)?(?:https?|http2|net|tls|dgram|ws)['"`]/,
  /\b(?:app|router|server|fastify|hono)\.(?:get|post|put|patch|delete|head|options|all|route|ws)\s{0,20}\(\s{0,20}['"`]\//, /\b(?:app|router|server|fastify|hono)\.listen\s{0,20}\(/,
  /\b(?:HTTPServer|ThreadingHTTPServer|BaseHTTPRequestHandler|StreamRequestHandler|socket\.socket|asyncio\.start_server|uvicorn\.run|Flask|FastAPI)\s{0,20}\(/,
  /@(?:app|router|bp)\.(?:route|get|post|put|patch|delete)\s{0,20}\(/,
  /\bhttp\.(?:ListenAndServe(?:TLS)?|HandleFunc|Handle|Serve)\s{0,20}\(|\bnet\.Listen(?:Unix|TCP|UDP)?\s{0,20}\(/,
  /\b(?:TcpListener|UnixListener|UdpSocket)::bind\s{0,20}\(|\baxum::serve\b|\bHttpServer::new\b/,
  /\b(?:AF_INET6?|AF_UNIX|PF_INET6?|PF_UNIX|SOCK_STREAM|SOCK_DGRAM)\b/,
  /\b(?:res|response)\.(?:setHeader|writeHead|cookie|clearCookie|redirect)\s{0,20}\(/,
  /\b(?:jwt|jsonwebtoken)\.(?:sign|verify|decode)\s{0,20}\(/,
  /\b(?:verify|validate|check|require|assert|enforce)(?:Auth|Authentication|Authorization|Token|Jwt|JWT|Session|Permission|Permissions|Role|Roles|Scope|Scopes|Access|Ownership|Tenant|Signature|Hmac|HMAC|Csrf|CSRF)\s{0,20}\(/,
  /\b(?:verify|validate|check|require|assert|enforce)_(?:auth|authentication|authorization|token|jwt|session|permission|permissions|role|roles|scope|scopes|access|ownership|tenant|signature|hmac|csrf)\s{0,20}\(/,
  /['"`](?:authorization|proxy-authorization|x-api-key|x-auth-token|set-cookie|www-authenticate)['"`]/i,
  /\b(?:passport|sessionMiddleware|requireAuth|isAuthenticated|hasPermission|hasRole|canAccess|checkAccess|checkPermission)\b/,
  /\b(?:chmod|chown|fchmod|lchmod|setuid|setgid|seteuid|setegid|umask)(?:Sync)?\s{0,20}\(/,
  /['"`](?:node:)?crypto['"`]/,
  /\bcrypto\.(?:createCipheriv|createDecipheriv|createHmac|createSign|createVerify|pbkdf2|pbkdf2Sync|scrypt|scryptSync|subtle|timingSafeEqual|publicEncrypt|privateDecrypt|generateKeyPair|generateKeyPairSync|randomBytes)\s{0,20}\(/,
  /\bcrypto\.subtle\b|\bSubtleCrypto\b/,
  /\b(?:bcrypt|argon2|scrypt|pbkdf2|tweetnacl|libsodium|pycryptodome|cryptography\.fernet|cryptography\.hazmat|hashlib\.(?:pbkdf2_hmac|scrypt)|hmac\.(?:new|compare_digest))\b/,
  /\b(?:AES-(?:GCM|CBC|CTR|CCM)|ChaCha20|RSA-OAEP|ECDSA|Ed25519|HMAC-SHA|X25519)\b/,
  /\b(?:db|conn|connection|client|pool|tx|trx|cursor|sqlite|knex|sequelize|prisma)\.(?:query|execute|exec|prepare|raw|\$queryRaw|\$executeRaw|\$queryRawUnsafe|\$executeRawUnsafe)\s{0,20}\(/,
  /\bsql\.(?:raw|unsafe)\s{0,20}\(|\bsql`/,
  /['"`](?:bun:sqlite|better-sqlite3|sqlite3|pg|mysql2?|mssql|oracledb|psycopg2?|asyncpg|sqlalchemy)['"`]/,
  /\b(?:sqlite3\.connect|psycopg2?\.connect|create_engine)\s{0,20}\(/,
  /\b(?:SELECT\s{1,10}(?:\*|[A-Za-z_][\w.,()]{0,120})\s{1,10}FROM\b|INSERT\s{1,10}INTO\b|UPDATE\s{1,10}[A-Za-z_][\w."`]{0,60}\s{1,10}SET\b|DELETE\s{1,10}FROM\b|DROP\s{1,10}(?:TABLE|COLUMN|DATABASE|SCHEMA)\b|TRUNCATE\s{1,10}TABLE\b|ALTER\s{1,10}TABLE\b)/,
  /\b(?:drop\s{1,10}(?:table|column|database|schema)|truncate\s{1,10}table)\b/i,
  /\b(?:pickle|cPickle|dill|shelve|marshal)\.(?:loads?|Unpickler)\b/,
  /\b(?:import\s{1,20}(?:pickle|cPickle|dill|shelve)|from\s{1,20}(?:pickle|cPickle|dill|shelve)\s{1,20}import)\b/,
  /\byaml\.(?:unsafe_load|full_load|load)\s{0,20}\(/,
  /\bMarshal\.(?:load|restore)\s{0,20}\(|\bYAML\.(?:load|unsafe_load)\s{0,20}\(/,
  /\b(?:ObjectInputStream|XMLDecoder|BinaryFormatter|node-serialize)\b|(?<![.\w$])unserialize\s{0,20}\(/,
  /\bvm\.(?:runInNewContext|runInThisContext|runInContext|Script)\s{0,20}\(/,
  /\bredirect\s{0,20}:\s{0,20}['"](?:follow|manual)['"]|\b(?:maxRedirects|followRedirects?|follow_redirects|allow_redirects)\s{0,20}[:=]/,
  /\b(?:HTTPS?_PROXY|NO_PROXY|ALL_PROXY|https?_proxy|no_proxy)\b|\b(?:Https?)?ProxyAgent\b|\bproxy\s{0,20}(?::|=(?![=>]))/, /\b(?:allowed|trusted|blocked|denied)[_-]?(?:hosts?|domains?|origins?|urls?)|\b(?:hosts?|domains?|origins?|urls?)[_-]?(?:allow|deny|block)[_-]?list/i,
  /\btar\.(?:x|extract)\s{0,20}\(|\.(?:extractall|extractAllTo|extractEntryTo)\s{0,20}\(|\b(?:tar|tf|zf|zip|archive)\.extract\s{0,20}\(|\bshutil\.unpack_archive\s{0,20}\(|\b(?:adm-zip|AdmZip|yauzl|extract-zip|unzipper|node-stream-zip)\b/,
  /\btar\s{1,20}(?:-[A-Za-z]{0,16}x|x[A-Za-z]{0,16}\s|--extract)|\bunzip\s{1,20}[-\w"'$]/,
  /\bpath\.(?:join|resolve)\s{0,20}\([^)]{0,300}?(?:\b(?:req|request|params|query|argv|headers?|filename|fileName|filePath|file_path|inputName|inputPath|userPath|relPath|rel_path|targetPath|destPath|entryName|member|upload|untrusted|userInput)\b|\bentry\.(?:path|name|fileName)\b)/,
  /\b(?:os\.path\.(?:join|abspath|normpath|realpath)|pathlib\.Path|filepath\.(?:Join|Clean|Abs))\s{0,20}\([^)]{0,300}?(?:\b(?:req|request|params|query|argv|headers?|filename|fileName|filePath|file_path|input_?name|input_?path|user_?path|rel_?path|target_?path|dest_?path|entryName|member|upload|untrusted|user_?input)\b)/,
  /\bfs\.(?:promises\.)?(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|createWriteStream|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync)\s{0,20}\([^)]{0,300}?(?:\b(?:req|request|params|query|argv|filename|fileName|filePath|file_path|inputName|inputPath|userPath|relPath|rel_path|targetPath|destPath|upload|untrusted|userInput)\b)/,
  /\b(?:sendFile|send_file|send_from_directory|serveStatic|FileResponse)\s{0,20}\(/,
  /\b(?:os\.symlink|fs\.(?:promises\.)?symlink(?:Sync)?|chroot)\s{0,20}\(/, /\bshutil\.rmtree\s{0,20}\(/,
  /\b(?:includes|startsWith|endsWith|indexOf)\s{0,20}\(\s{0,20}['"`]\.\.[/\\]{0,2}['"`]|[!=]==?\s{0,20}['"`]\.\.['"`]|['"`]\.\.['"`]\s{0,20}[!=]==?|\\\.\\\./,
  /(?<![.\w])eval\s{0,20}\(/, /(?:^|[;&|])\s{0,20}eval\s{1,20}["'$]/, /\bnew\s{1,20}Function\s{0,20}\(/,
  /\b(?:spawn|spawnSync|execFile|execFileSync)\s{0,20}\(\s{0,20}['"](?:\/bin\/)?(?:ba|z)?sh['"]/, /\bBun\.spawn(?:Sync)?\s{0,20}\(\s{0,20}\[\s{0,20}['"](?:\/bin\/)?(?:ba|z)?sh['"]/,
  /\brmSync\s{0,20}\((?:.{0,500}?recursive\s{0,20}:\s{0,20}true|[^)]{501})/, /\brm\s{0,20}\((?:.{0,500}?recursive\s{0,20}:\s{0,20}true|[^)]{501})/, /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]*[rf]\b/,
  /\bredact\w{0,40}\s{0,20}\(/, /(?:\b(?:from|import)\s{1,20}|\b(?:require|import)\s{0,20}\(\s{0,20})['"][^'"]{0,300}(?:redact|outside-voice)[^'"]{0,300}['"]/, /\b(?:from|import)\s{1,20}[\w.]{0,200}(?:redact|outside_voice)/,
  /\b[A-Z0-9_]{0,60}(?:SECRET|CREDENTIAL)[A-Z0-9_]{0,60}\s{0,20}=\s{0,20}(?:\[\s{0,20})?(?:\/|new\s{1,20}RegExp\b)/,
  /\b(?:innerHTML|outerHTML)\s{0,20}\+?=/, /\bdangerouslySetInnerHTML\b/, /\bv-html\b/, /\{@html\b/, /\binsertAdjacentHTML\s{0,20}\(/, /\bdocument\.write\s{0,20}\(/,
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
const hasNonBillingLedgerQualifierBefore = (words: readonly string[], idx: number) =>
  idx > 0 && (NON_MONEY_LEDGER_QUALIFIERS as readonly string[]).includes(words[idx - 1]!);
/** Whether a non-prose path names a money/billing path (bare `ledger` counts unless preceded in the same path segment by a non-billing qualifier with no direct money token). */
export function isMoneyPath(p: string | readonly string[]): boolean {
  if (typeof p !== 'string') {
    if (namesMoney(p, MONEY_PATH_DIRECT_TOKENS)) return true;
    if (p.some(w => w === 'ledger' || w === 'ledgers') && namesMoney(p, FINANCIAL_WORDS)) return true;
    return p.some((w, i) => (w === 'ledger' || w === 'ledgers') && !hasNonBillingLedgerQualifierBefore(p, i));
  }
  const all = tokens(p);
  if (namesMoney(all, MONEY_PATH_DIRECT_TOKENS)) return true;
  if (all.some(w => w === 'ledger' || w === 'ledgers') && namesMoney(all, FINANCIAL_WORDS)) return true;
  for (const seg of p.split(/[\\/]/)) {
    const st = tokens(seg);
    if (st.some((w, i) => (w === 'ledger' || w === 'ledgers') && !hasNonBillingLedgerQualifierBefore(st, i))) return true;
  }
  return false;
}
export const FINANCIAL_WORDS = [
  ...MONEY_PATH_DIRECT_TOKENS, 'usd', 'dollar', 'dollars', 'paid', 'payment', 'payments', 'refund', 'refunds', 'payout', 'payouts', 'amount', 'bill',
  'order', 'orders', 'finance', 'financial', 'wallet', 'wallets', 'subscription', 'subscriptions', 'tax', 'taxes', 'merchant', 'accounting', 'treasury', 'credit', 'debit', 'debits', 'balance', 'balances', 'escrow', 'stripe',
] as const;
export const NON_BILLING_REVIEW_FILES = ['round', 'rounds', 'history', 'plan', 'scope', 'dispatch', 'exclude', 'depth', 'risk', 'targeted', 'log', 'logs', 'ledger', 'ledgers'] as const;
/** A `cap` + `ledger` line counts as money unless the line or file basename specifically names a non-billing review/round/size ledger with no financial word (GST-6852). */
function isLedgerCapMoney(p: string, lineTokens: readonly string[]): boolean {
  if (!lineTokens.some(w => w === 'cap' || w === 'caps') || !lineTokens.some(w => w === 'ledger' || w === 'ledgers')) return false;
  if (namesMoney(lineTokens, FINANCIAL_WORDS) || namesMoney(tokens(p), FINANCIAL_WORDS)) return true;
  const ledgerIndices = lineTokens.flatMap((w, i) => (w === 'ledger' || w === 'ledgers') ? [i] : []);
  if (ledgerIndices.every(i => hasNonBillingLedgerQualifierBefore(lineTokens, i))) return false;
  const baseTokens = tokens(p.split(/[\\/]/).pop() ?? p);
  const nonBillingLedgerFile = baseTokens.some((w, i) => (w === 'ledger' || w === 'ledgers') && hasNonBillingLedgerQualifierBefore(baseTokens, i));
  const reviewPlumbingFile = baseTokens.includes('review') && baseTokens.some(w => (NON_BILLING_REVIEW_FILES as readonly string[]).includes(w));
  return !(nonBillingLedgerFile || reviewPlumbingFile);
}

/** A hash of the patterns that decide the risk classes, not of this file's bytes; lib/review-depth.ts folds it into DEPTH_RULES. */
export const RISK_RULES = createHash('sha256').update(JSON.stringify({
  RISK_CLASSES, MONEY_PATH_TOKENS, NON_MONEY_LEDGER_QUALIFIERS, FINANCIAL_WORDS, NON_BILLING_REVIEW_FILES, AUTH_PATH_TOKENS, AUTH_PATH_PREFIXES, AUTH_SECURITY_FALLBACK_TOKENS, KEY_NAME, SECURITY_PATH_TOKENS, DATA_PATH_TOKENS, EVAL_PATH_TOKENS,
  MONEY_LINE_TOKENS, MONEY_PAIRS, SPEND_PAIRS, REPORTED_COST_WORDS, MONEY_USD_WORDS,
  SECRET_SCAN,
  patterns: Object.entries({ HASH_MANIFEST_LINE: [HASH_MANIFEST_LINE], PROSE_PATH: [PROSE_PATH], AGENT_SKILL_PROMPT_PATH: [AGENT_SKILL_PROMPT_PATH], DOC_SECRET_LINE, CONFIG_DATA_PATH: [CONFIG_DATA_PATH], STATS_SCRIPT: [STATS_SCRIPT], MONEY_LINE, QUOTED_TEXT, NAME_LIST: [NAME_LIST], PAID_MONEY_LINE, USD_COMPARE, RESULTS_TREE: [RESULTS_TREE], PRICE_USD_KEY: [PRICE_USD_KEY], PRICE_KEY_EXEMPT: [PRICE_KEY_EXEMPT], SECRET_LINE, SECRET_PATH: [SECRET_PATH], TOKEN_PATH: [TOKEN_PATH], TOKEN_SOURCE: [TOKEN_SOURCE], HTML_SVG_PATH: [HTML_SVG_PATH], TOKEN_SECRET_LINE, SECURITY_LINE, SECURITY_JOINED, DATA_LINE, SVG_PATH: [SVG_PATH], SVG_ACTIVE, SWIFT_PATH: [SWIFT_PATH], SWIFT_TEST_PATH: [SWIFT_TEST_PATH], SWIFT_SECURITY_LINE, SWIFT_DATA_LINE }).map(([k, v]) => [k, v.map(r => '/' + r.source + '/' + r.flags)]),
})).digest('hex').slice(0, 16);

export const tokens = (p: string) => p.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function compileAny(list: readonly RegExp[]): (s: string) => boolean {
  const byFlags = new Map<string, string[]>();
  for (const r of list) {
    let bucket = byFlags.get(r.flags);
    if (!bucket) byFlags.set(r.flags, (bucket = []));
    bucket.push(`(?:${r.source})`);
  }
  const combined = [...byFlags.entries()].map(([flags, parts]) => new RegExp(parts.join('|'), flags));
  if (combined.length === 1) { const re = combined[0]!; return s => re.test(s); }
  return s => combined.some(re => re.test(s));
}
const hasSecretLine = compileAny(SECRET_LINE);
const hasTokenSecretLine = compileAny(TOKEN_SECRET_LINE);
const hasPaidMoneyLine = compileAny(PAID_MONEY_LINE);
const hasMoneyUsd = compileAny(MONEY_USD);
const hasSecurityLine = compileAny(SECURITY_LINE);
const hasDataLine = compileAny(DATA_LINE);
const hasSwiftSecurityLine = compileAny(SWIFT_SECURITY_LINE);
const hasSwiftDataLine = compileAny(SWIFT_DATA_LINE);
const MONEY_LINE_HINT = new RegExp([...new Set([...MONEY_LINE_TOKENS, ...MONEY_PAIRS.map(([w]) => w), ...SPEND_PAIRS.map(([w]) => w), 'cap', 'caps'])].join('|'), 'i');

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
    const prose = !exe && PROSE_PATH.test(p);
    const skillPrompt = prose && AGENT_SKILL_PROMPT_PATH.test(p);
    const swift = SWIFT_PATH.test(p) && !SWIFT_TEST_PATH.test(p);
    if (i.scopeAuth && t.some(x => AUTH_PATH_TOKENS.includes(x) || AUTH_PATH_PREFIXES.some(a => x.startsWith(a)))) hit('auth', 'auth path: ' + p);
    else if (!i.scopeAuth && t.some(x => AUTH_SECURITY_FALLBACK_TOKENS.includes(x) || AUTH_PATH_PREFIXES.some(a => x.startsWith(a)))) hit('security', 'auth/permission path: ' + p);
    if (secretPath(p, exe ? [] : [...(i.added?.[p] ?? []), ...(i.removed?.[p] ?? [])])) hit('secret', 'secret path: ' + p);
    const money = !(i.dataPaths?.includes(p) && RESULTS_TREE.test(p));
    if (!prose && !stats && money && isMoneyPath(p)) hit('money', 'money path: ' + p);
    if (t.some(x => SECURITY_PATH_TOKENS.includes(x))) hit('security', 'security path: ' + p);
    if (t.some(x => DATA_PATH_TOKENS.includes(x))) hit('data', 'data path: ' + p);
    if (!config && t.some(x => EVAL_PATH_TOKENS.includes(x))) hit('eval', 'eval scorer path: ' + p);
    if (SVG_PATH.test(p) && [i.added?.[p], i.removed?.[p]].some(l => l && svgActive(l.join('\n')))) hit('security', 'active SVG lines: ' + p);
    const changed = [...(i.added?.[p] ?? []), ...(i.removed?.[p] ?? [])];
    const manifest = hashManifest(changed);
    for (const line of changed) {
      if (!why.has('secret') && hasSecretLine(line)) hit('secret', 'secret line: ' + p);
      if (manifest) continue;
      if (!why.has('secret') && !why.has('security') && hasTokenSecretLine(line)) hit('security', 'credential/auth-header line: ' + p);
      if (!why.has('money') && pathOnly && (hasPaidMoneyLine(line) || (!PRICE_KEY_EXEMPT.test(p) && hasMoneyUsd(line) && PRICE_USD_KEY.test(line)))) hit('money', 'spend cap, paid call or price key: ' + p);
      if (pathOnly) continue;
      if (!why.has('money')) {
        if (skillPrompt) {
          if (hasPaidMoneyLine(line) || (money && usdMoney(line))) hit('money', 'spend cap or paid call in skill prompt: ' + p);
        } else if (!prose) {
          const code = money && (MONEY_LINE_HINT.test(line) || usdMoney(line)) ? withoutMessages(line) : '';
          if (hasPaidMoneyLine(line) || usdMoney(code)) {
            hit('money', 'money line: ' + p);
          } else if (code) {
            const lt = tokens(code);
            if (namesMoney(lt, MONEY_LINE_TOKENS) || pairs(lt, SPEND_PAIRS) || isLedgerCapMoney(p, lt)) {
              hit('money', 'money line: ' + p);
            }
          }
        }
      }
      if (!why.has('security') && hasSecurityLine(line)) hit('security', 'security line: ' + p);
      if (!why.has('data') && hasDataLine(line)) hit('data', 'data line: ' + p);
      if (swift && !why.has('security') && hasSwiftSecurityLine(line)) hit('security', 'Swift permission request: ' + p);
      if (swift && !why.has('data') && hasSwiftDataLine(line)) hit('data', 'Swift user-data line: ' + p);
    }
    if (manifest) continue;
    if (!why.has('secret') && !why.has('security') && changed.length) {
      const text = changed.join('\n');
      if (text.length <= 262_144 && scan(text, { processEnv: {}, sourcePath: p }).findings.some(f => f.category === 'secret' && f.severity !== 'LOW')) {
        hit('security', 'secret-shaped content: ' + p);
      }
    }
    if (!why.has('security') && [i.added?.[p], i.removed?.[p]].some(l => l && SECURITY_JOINED.some(r => r.test(l.join('\n'))))) hit('security', 'security lines: ' + p);
    if (swift && !why.has('security') && [i.added?.[p], i.removed?.[p]].some(l => l && SWIFT_SECURITY_LINE.some(r => r.test(l.join('\n'))))) hit('security', 'Swift permission request lines: ' + p);
    if (swift && !why.has('data') && [i.added?.[p], i.removed?.[p]].some(l => l && SWIFT_DATA_LINE.some(r => r.test(l.join('\n'))))) hit('data', 'Swift user-data lines: ' + p);
  }
  return new Map(RISK_CLASSES.filter(c => why.has(c)).map(c => [c, why.get(c)!]));
}

/**
 * Whether a review qualifies for zero-risk light reliability / correctness briefs:
 * strictly REVIEW_CLASS=code, depth=light (and stepDepth=light when provided), zero risk hits,
 * zero depth-classifier errors, and not gate class. Any risk class, gate class, docs/tests class,
 * standard/full depth, or unknown/error metadata fails closed to the full defensive-security briefs.
 */
export function isLightReliabilityScope(scope: {
  reviewClass?: string;
  depth?: string;
  stepDepth?: string;
  risk?: readonly string[];
  errors?: readonly unknown[];
}): boolean {
  return scope.reviewClass === 'code'
    && scope.depth === 'light'
    && (scope.stepDepth === undefined || scope.stepDepth === 'light')
    && !(scope.risk?.length)
    && !(scope.errors?.length);
}
