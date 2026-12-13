/**
 * Typed-language call and initializer argument precision for env.kv:
 * Swift, Kotlin, and TypeScript lines whose values are unquoted member
 * references or identifier expressions (with zero secret literals) read values
 * at runtime and hold no literal credential. Every positive control puts a
 * real literal or random token in .env, YAML, JSON, Swift/Kotlin/TS strings,
 * multi-line string blocks, or trailing arguments and must still report.
 */
// Value: protects=env.kv passes Swift/Kotlin/TS typed call arguments holding only member references while staying fail-closed on real literal secrets in .env, YAML, JSON, Swift/Kotlin/TS strings, multiline strings, and trailing arguments; fails_when=typed member-reference call args flag env.kv again or any literal/random/multiline-string secret escapes; why_new=Swift and Kotlin member-reference call arguments had no lexical-context or member-ref coverage; seam=none; no_claim=scanner-level only, the pregate end-to-end case lives in pregate-secrets-source-context.test.ts
import { describe, expect, test } from "bun:test";
import { scan } from "../lib/redact-engine";
import { LEXICAL_CONTEXT_SOURCE } from "../lib/pregate/checks/secrets";

const ids = (text: string, sourcePath?: string) =>
  scan(text, { repoVisibility: "private", processEnv: {}, ...(sourcePath ? { sourcePath } : {}) }).findings.map((f) => f.id);
const kv = (text: string, sourcePath?: string) => ids(text, sourcePath).includes("env.kv");

const j = (...parts: string[]) => parts.join("");
const S = j("8Fk2pQ9v", "Xz4wL7mN", "3rT6yB1c", "D5eG0hJ");
const S2 = j("Qx9vL2mZ", "p8Rt4Kw7", "Yn3Bh2Jd");
const SK = j("sk", "_live_", S2);
const GHP = j("ghp", "_", "Zq8Lm2Xv7Nc4Rt9W", "y1Kp6Hd3Fs5Gb0Jx8Ue2");
const HEX = j("a9f8e7d6c5b4a392", "81706f5e4d3c2b1a");
const RAND_ALPHA = j("Fk2pQ9vX", "z4wL7mN3", "rT6yB1cD", "5eG0hJx");
const RAND_DOTTED = j("Fk2pQ9vX", ".", "z4wL7mN3rT6yB1c");
const RAND_ENV = j("aB3cD4eF", "5gH6iJ7k", "L8mN9oP0");

const passes = (cases: ReadonlyArray<readonly [string, string]>) => {
  for (const [code, file] of cases) expect({ code, file, kv: kv(code, file) }).toEqual({ code, file, kv: false });
};

const holds = (cases: ReadonlyArray<readonly [string, string | undefined]>) => {
  for (const [literal, file] of cases) expect({ literal, file, kv: kv(literal, file) }).toEqual({ literal, file, kv: true });
};

describe("env.kv: typed call arguments with member references pass (negative controls)", () => {
  test("Swift call/initializer arguments, member chains, optional/force unwraps, and type annotations pass", () => {
    passes([
      ["    session: result.session, apiCredential: result.accessToken)", "Sources/AuthClient.swift"],
      ["    session: result.session,", "Sources/AuthClient.swift"],
      ["    apiCredential: result.accessToken)", "Sources/AuthClient.swift"],
      ["    apiCredential: result.accessToken),", "Sources/AuthClient.swift"],
      ["    apiCredential: self.token,", "Sources/AuthClient.swift"],
      ["    apiCredential: result?.accessToken)", "Sources/AuthClient.swift"],
      ["    apiCredential: result.accessToken!)", "Sources/AuthClient.swift"],
      ["    apiCredential: self.auth?.session!.accessToken)", "Sources/AuthClient.swift"],
      ["    apiCredential: result.accessToken ?? fallback.token)", "Sources/AuthClient.swift"],
      ["    apiCredential: .shared.accessToken)", "Sources/AuthClient.swift"],
      ["    session: .current, apiCredential: .shared.accessToken)", "Sources/AuthClient.swift"],
      ["    apiCredential: result.tokens[0])", "Sources/AuthClient.swift"],
      ['    session: result.session, endpoint: "https://api.example.com/v2", apiCredential: result.accessToken)', "Sources/AuthClient.swift"],
      ["    session: result.session, apiCredential: result.accessToken) // pass through", "Sources/AuthClient.swift"],
      ["    session: result.session, /* inline */ " + "api" + "Credential: result.accessToken)", "Sources/AuthClient.swift"],
      ["    session: result.session, apiCredential: result.accessToken) { response in", "Sources/AuthClient.swift"],
      ["    self.session = result.session", "Sources/AuthClient.swift"],
      ["    self.apiCredential = result.accessToken", "Sources/AuthClient.swift"],
      ["    session: AuthSession, apiCredential: AccessToken)", "Sources/AuthClient.swift"],
      ["    session: Result<AuthSession, Error>,", "Sources/AuthClient.swift"],
      ["    apiCredential: currentAccessToken)", "Sources/AuthClient.swift"],
      ['    "apiCredential": result.accessToken,', "Sources/AuthClient.swift"],
      ["let client = Client(\n    session: result.session,\n    apiCredential: result.accessToken\n)", "Sources/AuthClient.swift"],
      ['let url = "https://example.com"\nlet client = Client(\n    session: result.session, apiCredential: result.accessToken)', "Sources/AuthClient.swift"],
      ['let marker = "/*"\nlet client = Client(\n    session: result.session, apiCredential: result.accessToken)', "Sources/AuthClient.swift"],
    ]);
  });

  test("Kotlin and TypeScript typed call arguments with dotted member references pass", () => {
    passes([
      ["    session: result.session, apiCredential: result.accessToken)", "src/AuthClient.kt"],
      ["    session = result.session, apiCredential = result.accessToken)", "src/AuthClient.kt"],
      ["    apiCredential = result.accessToken,", "src/AuthClient.kts"],
      ["    apiCredential = result?.accessToken)", "src/AuthClient.kt"],
      ["    apiCredential = result.accessToken!!)", "src/AuthClient.kt"],
      ["    apiCredential = result.accessToken ?: fallback.token)", "src/AuthClient.kt"],
      ["    session: AuthSession, apiCredential: AccessToken)", "src/AuthClient.kt"],
      ["val q = '\"'\n    session: result.session, apiCredential: result.accessToken)", "src/AuthClient.kt"],
      ['val raw = """hello""""\n    session = result.session, apiCredential = result.accessToken)', "src/AuthClient.kt"],
      ["    session: result.session, apiCredential: result.accessToken)", "src/AuthClient.ts"],
      ["    session: result.session,", "src/AuthClient.ts"],
      ["    apiCredential: result.accessToken)", "src/AuthClient.ts"],
      ["    apiCredential: result.accessToken!)", "src/AuthClient.ts"],
      ["    session: result.session, apiCredential: result.accessToken})", "src/AuthClient.ts"],
      ['    session: result.session, pattern: /"/,', "src/AuthClient.ts"],
      ["interface Options {\n  credentials: auth.ApiCredential[];\n}", "src/AuthClient.ts"],
      ["interface Options {\n  apiKey: Prisma.UserSession[];\n}", "src/AuthClient.ts"],
      ["function f(\n  session: SessionState, auth: Record<string, unknown>\n) {}", "src/AuthClient.ts"],
      ["function f(\n  session: SessionState, auth: Awaited<ReturnType<typeof launch>>\n) {}", "src/AuthClient.ts"],
      ["function f(\n  session: SessionState, auth: auth.ApiCredential[]\n) {}", "src/AuthClient.ts"],
      ["function f(\n  session: SessionState, credentials: string[]\n) {}", "src/AuthClient.ts"],
      ["function f(\n  session: SessionState, credentials: string[] | null\n) {}", "src/AuthClient.ts"],
      ["    session: result.session, apiCredential: result.tokens?.[0]", "src/AuthClient.ts"],
      ["    session: result.session, apiCredential: result.tokens?.[0]?.accessToken})", "src/AuthClient.ts"],
      ["    session: result.session, token: result.auth?.readToken()", "src/AuthClient.ts"],
      ["    session: result.session, token: result.auth?.readToken?.()", "src/AuthClient.ts"],
    ]);
  });
});

describe("env.kv: real literal secrets still flag across configs and typed source (positive controls)", () => {
  test("hold: .env, YAML, JSON, plain text, and pathless assignments still flag", () => {
    expect(ids("API_TOKEN=" + GHP, ".env")).toEqual(expect.arrayContaining(["github.pat", "env.kv"]));
    holds([
      ["SECRET_KEY=" + RAND_ENV, ".env"],
      ["SESSION=result.session", ".env"],
      ["apiCredential: " + RAND_ENV, "config/app.yaml"],
      ['apiCredential: "' + SK + '"', "config/app.yml"],
      ["session: result.session, apiCredential: result.accessToken)", "config/app.yaml"],
      ['  "apiCredential": "' + S + '"', "config/app.json"],
      ['  "apiCredential": "' + SK + '"', "config/app.json"],
      ["session: result.session, apiCredential: result.accessToken)", "notes.txt"],
      ["session: result.session, apiCredential: result.accessToken)", undefined],
    ]);
  });

  test("hold: Swift, Kotlin, and TS string literals and trailing-argument secrets still flag", () => {
    expect(ids('    apiCredential: "' + SK + '")', "Sources/AuthClient.swift")).toEqual(
      expect.arrayContaining(["env.kv", "stripe.secret"]),
    );
    expect(ids('    session: result.session, apiCredential: "' + SK + '")', "Sources/AuthClient.swift")).toEqual(
      expect.arrayContaining(["env.kv", "stripe.secret"]),
    );
    holds([
      ['    apiCredential: "' + S + '")', "Sources/AuthClient.swift"],
      ['    apiCredential: "result.accessToken")', "Sources/AuthClient.swift"],
      ['    session: result.session, apiCredential: "' + S + '")', "Sources/AuthClient.swift"],
      ['    session: result.session, apiCredential: "orange_monkey_pass")', "Sources/AuthClient.swift"],
      ['    session: result.session, password: "Tr0ub4dor & 3!xyz")', "Sources/AuthClient.swift"],
      ['    session: result.session, "apiCredential": "orange_monkey_pass")', "Sources/AuthClient.swift"],
      ['    session: result.session, apiCredential: result.accessToken ?? "orange_monkey_pass")', "Sources/AuthClient.swift"],
      ['    session: result.session, apiCredential: decrypt("orange_monkey_pass"))', "Sources/AuthClient.swift"],
      ['    session: result.session, apiCredential: "Qx9vL2m" + "Zp8Rt4K" + "w7Yn3Bh")', "Sources/AuthClient.swift"],
      ['    apiKey: cfg.key, password: "Xk9m" + "Pq2vL8zRtY")', "Sources/AuthClient.swift"],
      ['    apiKey = cfg.key, password = "Xk9m" + "Pq2vL8zRtY")', "src/AuthClient.kt"],
      ['    session: result.session, apiCredential: #"' + S + '"#)', "Sources/AuthClient.swift"],
      ['    session: result.session, other: "' + S + '")', "Sources/AuthClient.swift"],
      ["    session: result.session, apiCredential: " + S + ")", "Sources/AuthClient.swift"],
      ['    apiCredential: result.accessToken ?? "' + S + '")', "Sources/AuthClient.swift"],
      ['    apiCredential: result.accessToken + "' + S + '")', "Sources/AuthClient.swift"],
      ['    apiCredential: result.accessToken ??\n        "' + S + '")', "Sources/AuthClient.swift"],
      ["    session: result.session, apiCredential: result.accessToken) // token: " + S, "Sources/AuthClient.swift"],
      ['    session: result.session, apiCredential: "' + S + '")', "src/AuthClient.kt"],
      ['    session = result.session, apiCredential = "' + S + '")', "src/AuthClient.kt"],
      ['    apiCredential = result.accessToken ?:\n        "' + S + '")', "src/AuthClient.kt"],
      ['    session: result.session, apiCredential: "' + S + '")', "src/AuthClient.ts"],
      ['    session: result.session, apiCredential: "orange_monkey_pass")', "src/AuthClient.ts"],
      ["    password: Tr0ub4dor!", "src/AuthClient.ts"],
      ["    apiKey: " + RAND_ALPHA + "}", "src/AuthClient.ts"],
      ["    apiKey: " + RAND_ALPHA + "]", "src/AuthClient.ts"],
      ['function f(\n  session: SessionState, auth: Record<string, unknown>, apiKey: "' + S + '"\n) {}', "src/AuthClient.ts"],
      ["function f(\n  session: SessionState, auth: " + RAND_ALPHA + "[]\n) {}", "src/AuthClient.ts"],
      ['    session: result.session, apiCredential: result.tokens?.[0] ?? "orange_monkey_pass")', "src/AuthClient.ts"],
      ['    session: result.session, token: result.auth?.readToken("orange_monkey_pass")', "src/AuthClient.ts"],
    ]);
  });

  test("hold: lines inside Swift/Kotlin multiline strings, raw strings, and block comments still flag", () => {
    holds([
      ['let cfg = """\n    session: result.session, apiCredential: result.accessToken)\n"""', "Sources/Config.swift"],
      ['let cfg = #"""\n"""\n    session: result.session\n"""#', "Sources/Config.swift"],
      ['let cfg = """\n\\(x.replacing("\\"\\"\\"", with: ""))\n    session: result.session\n"""', "Sources/Config.swift"],
      ['let cfg = """\n\\(x // ) """\n)\n    session: result.session\n"""', "Sources/Config.swift"],
      ["/* outer /* inner */ still comment\n    session: result.session\n*/", "Sources/Config.swift"],
      ["/* outer /* inline */ " + "api" + "Credential: result.accessToken */", "Sources/Config.swift"],
      ["// see *" + "/ " + "pass" + "word: Hunter2Pass.wordXy\n", "Sources/Config.swift"],
      ['let r = /"""/\nlet cfg = """\npassword: CorrectHorseBatteryStaple\n"""\n', "Sources/Config.swift"],
      ['let r = #/"""/#\nlet cfg = """\npassword: CorrectHorseBatteryStaple\n"""\n', "Sources/Config.swift"],
      ['fun `parses """ blocks`() {}\nval cfg = """\npassword: CorrectHorseBatteryStaple\n"""\n', "src/Config.kt"],
      ['fun `it\'s a test`() {}\nval cfg = """\npassword: CorrectHorseBatteryStaple\n"""\n', "src/Config.kt"],
      ["    a/" + "token=result.session", "Sources/Config.swift"],
      ['val cfg = """\n    session = result.session\n"""', "src/Config.kt"],
      ['val cfg = """\n    session: result.session, apiCredential: result.accessToken)\n"""', "src/Config.kt"],
      ['val cfg = $$"""\n${notInterp}\n    session: result.session\n"""', "src/Config.kt"],
      ['val cfg = """\n${x.replace("""a""", "b")}\n    session: result.session\n"""', "src/Config.kt"],
      ["/* outer /* inner */ still comment\n    session = result.session\n*/", "src/Config.kt"],
    ]);
  });

  test("hold: unquoted random tokens, hex digests, provider prefixes, ALL-CAPS names, and export lines still flag", () => {
    holds([
      ["    apiCredential: " + RAND_ALPHA, "Sources/AuthClient.swift"],
      ["    apiCredential: " + RAND_DOTTED, "Sources/AuthClient.swift"],
      ["    apiCredential: " + HEX, "Sources/AuthClient.swift"],
      ["    apiCredential: qxvlmzprtkwynbhjdtwa,", "Sources/AuthClient.swift"],
      ["    apiCredential: GITHUB_TOKEN", "Sources/AuthClient.swift"],
      ["    export session = result.session", "Sources/AuthClient.swift"],
      ["    apiCredential = currentAccessToken", "src/AuthClient.kt"],
      ["    apiCredential = " + RAND_DOTTED, "src/AuthClient.kt"],
      ["    apiCredential = " + HEX, "src/AuthClient.kt"],
    ]);
  });

  test("Swift and Kotlin lexical scans stay linear on match-dense and delimiter-heavy input", () => {
    const swiftDense = "    session: result.session, apiCredential: result.accessToken)\n".repeat(400);
    const ktDense = "    session = result.session, apiCredential = result.accessToken)\n".repeat(400);
    const hashRun = "#".repeat(40_000) + "\n    session: result.session\n";
    const hashRegexRun = "#/".repeat(20_000) + "\n    session: result.session\n";
    const bareSlashRun = "= /" + "a".repeat(40_000) + "\n    session: result.session\n";
    const dollarRun = "$".repeat(40_000) + "\n    session = result.session\n";
    for (const [text, file] of [
      [swiftDense, "Sources/Dense.swift"],
      [ktDense, "src/Dense.kt"],
      [hashRun, "Sources/Hashes.swift"],
      [hashRegexRun, "Sources/HashRegex.swift"],
      [bareSlashRun, "Sources/BareSlash.swift"],
      [dollarRun, "src/Dollars.kt"],
    ] as const) {
      const started = performance.now();
      expect(kv(text, file)).toBe(false);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });

  test("LEXICAL_CONTEXT_SOURCE covers Swift, Kotlin, Dart, and Python whole-file scans only", () => {
    for (const p of ["Sources/Auth.swift", "src/Auth.kt", "build.gradle.kts", "lib/a.dart", "app.py", "types.pyi"]) {
      expect(LEXICAL_CONTEXT_SOURCE.test(p)).toBe(true);
    }
    for (const p of [".env", "config.yaml", "config.json", "src/Auth.ts", "notes.txt"]) {
      expect(LEXICAL_CONTEXT_SOURCE.test(p)).toBe(false);
    }
  });
});
