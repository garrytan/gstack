/**
 * env.kv read ordinary code as a secret: `owner_key: record.owner_key,` failed
 * the pregate secrets check. A field that reads the same-named field of another
 * object, a Rust call on names alone, a SQL placeholder and a dotted
 * setting name in JSON (#5765) now pass; every hold case puts a value in the same position and still reports.
 */
// Value: protects=ordinary field reads, Rust calls and SQL placeholders pass env.kv while every made-up secret main catches still reports; fails_when=`owner_key: record.owner_key,` reports again, or one of the exemptions lets a literal, a comment, a fallback or an unfinished line through; why_new=no test held the two sides of a same-named field read together; seam=none; no_claim=scanner-level only, the pregate case lives in pregate-secrets-source-context.test.ts
import { describe, expect, test } from "bun:test";
import { scan } from "../lib/redact-engine";

type Case = readonly [string, string | undefined];
const kv = (text: string, sourcePath?: string) =>
  scan(text, { repoVisibility: "private", processEnv: {}, ...(sourcePath ? { sourcePath } : {}) }).findings.some((f) => f.id === "env.kv");
const expectKv = (cases: ReadonlyArray<Case>, want: boolean) =>
  expect(cases.filter(([code, file]) => kv(code, file) !== want)).toEqual([]);

const S = ["Qx9vL2mZ", "p8Rt4Kw7", "Yn3Bh2Jd"].join("");
const SHORT = ["hunt", "er2"].join("");
const BT = "\x60";

describe("env.kv: ordinary code is not a secret", () => {
  test("a field that reads the same-named field of another object passes", () => {
    expectKv([
      ["    owner_key: record.owner_key,", "src/store/epochs.rs"],
      ['        "owner_key": record.owner_key,', "src/store/epochs.rs"],
      ['    "token": b.token,', "src/store/members.rs"],
      ['    "execution_token": self.execution_token,', "src/store/effects.rs"],
      ["+    owner_key: record.owner_key,", "src/store/epochs.rs"],
      ["    owner_key: record.owner_key,\r", "src/store/epochs.rs"],
      ["    sessionKey: params.sessionKey,", "plugin/index.js"],
      ["    targetSessionKey: params?.targetSessionKey ?? null,", "plugin/index.js"],
      ["    OPENAI_API_KEY: !!process.env.OPENAI_API_KEY,", "src/providers.ts"],
      ["    lock_token: (row.lock_token as string) || null,", "src/types.ts"],
      ["\tSessionToken: cfg.SessionToken,", "cmd/main.go"],
    ], false);
  });

  test("a Rust call on names alone passes", () => {
    expectKv([
      ['        "item_key": String::from_utf8_lossy(&k[prefix.len()..]),', "src/store/epochs.rs"],
      ["    item_key: (*item).into(),", "src/store/activations.rs"],
      ['    owner_key: format!("walk/{owner}"),', "src/store/repair.rs"],
      ['    owner_key: format!("input:{id}"),', "tests/reads.rs"],
    ], false);
  });

  test("a SQL placeholder passes", () => {
    expectKv([
      ["  execution_token=$2::uuid,claim_expires_at=now()+($3::double precision*interval '1 millisecond'),", "src/sql/journal.ts"],
      ["  execution_token=$2::uuid,claim_expires_at=now(),", "db/queries/claims.sql"],
    ], false);
  });

  test("a dotted setting name under \"key\" in JSON passes (#5765)", () => {
    expectKv([
      ['{\n  "key": "readers.brief_note"\n}\n', "policy/readers.json"],
      ['  "window_days": {\n    "key": "persistence.terminal_failures.window_days",\n    "value": 7\n  },\n', "test/goldens/doctor.json"],
      ['  "spike": {\n    "enabled": true,\n    "key": "persistence.terminal_failures.spike_factor",\n    "value": 2.5,\n    "min": null\n  },\n', "test/goldens/doctor.json"],
    ], false);
  });
});

describe("env.kv: a value in the same position still reports", () => {
  test("the made-up secrets main catches", () => {
    const values = [["api_key", "purpleMonkeyDishwasher"], ["api_token", "purple_monkey"], ["password", "correctHorseBattery"], ["client_secret", "openSesameNow"], ["secret", "open_sesame_now"], ["api_key", S], ["password", SHORT + "Battery99"]] as const;
    const cases = values.flatMap(([name, value]): Case[] => [
      ...["src/a.ts", "src/a.rs", "src/a.py"].flatMap((file): Case[] => [[`  ${name}: "${value}",`, file], [`  ${name}: cfg.get(x, "${value}"),`, file]]),
      [`  ${name}: r.field, other_key: "${value}",`, "src/a.rs"],
      [`${name} = '${value}',`, "q.sql"],
      [`${name.toUpperCase()}=${value}`, ".env"],
      [`${name}: ${value}`, "c.yaml"],
    ]);
    expect(cases.length).toBe(70);
    expectKv(cases, true);
  });

  test("a same-named read with anything else on its line, an unfinished one, a different name and other files", () => {
    expectKv([
      [`    owner_key: record.owner_key, // ${S}`, "src/a.rs"],
      [`    owner_key: record.owner_key, api_key: "${S}",`, "src/a.rs"],
      [`    owner_key: record.owner_key, password: "${SHORT}",`, "src/a.rs"],
      [`    apiKey: config.apiKey || "${S}",`, "src/a.js"],
      [`    apiKey: config.apiKey ?? '${SHORT}',`, "src/a.js"],
      [`    apiKey: config.apiKey + ${BT}${S}${BT},`, "src/a.js"],
      [`    apiKey: config.apiKey\n      || "${S}",`, "src/a.js"],
      [`    api_key: ${S}.api_key,`, "src/a.rs"],
      [`    owner_key: record.${S},`, "src/a.rs"],
      ["    password: correct.horse.battery,", "src/a.rs"],
      ['    owner_key: "record.owner_key",', "src/a.rs"],
      ["owner_key: record.owner_key,", "deploy/values.yaml"],
      ["OWNER_KEY=record.owner_key", ".env"],
      ["    owner_key: record.owner_key,", undefined],
      ["    oauth2_key: config.key,", "src/a.js"],
      ["    'x-api-key': config.key,", "src/a.js"],
    ], true);
  });

  test("a value that goes on to the next line, where the secret is", () => {
    expectKv([
      [`    lock_token: (row.lock_token as string)\n      || "${S}",`, "src/a.ts"],
      [`    apiKey: (config.apiKey)\n      ?? "${SHORT}",`, "src/a.js"],
      [`    owner_key: (record.owner_key)\n      .unwrap_or("${S}"),`, "src/a.rs"],
      [`    owner_key: record.owner_key)\n      .unwrap_or("${S}"),`, "src/a.rs"],
      [`    api_key: Some(ApiCredential {\n      id: 7,\n      value: "${S}".into(),\n    }),`, "src/a.rs"],
      [`    api_key: env::var(k).unwrap_or_else(|_| {\n      "${S}".to_string()\n    }),`, "src/a.rs"],
      [`    api_key: record.api_key.or_else(|| {\n      Some("${SHORT}".into())\n    }),`, "src/a.rs"],
      [`  execution_token=$2::uuid,password=now()\n    || '${SHORT}',`, "q.sql"],
      [`    api_key: vault::pick(vault::open(a),\n      "${S}"),`, "src/a.rs"],
    ], true);
  });

  test("a Rust call that holds text, a number, key bytes or a comment, and the same shape in other files", () => {
    expectKv([
      [`    password: String::from("${SHORT}"),`, "src/a.rs"],
      [`    password: String::from("${S}"),`, "src/a.rs"],
      [`    api_key: vault::open("Bearer ${S}"),`, "src/a.rs"],
      [`    api_key: format!("${S}{id}"),`, "src/a.rs"],
      [`    api_key: format!("walk/{id}${S}"),`, "src/a.rs"],
      ['    password: format!("correcthorse"),', "src/a.rs"],
      ['    password: format!("correcthorse:{id}"),', "src/a.rs"],
      ["    password: Abcdefgh(ijkl{", "src/a.rs"],
      [`    api_key: (*item).into(), // ${S}`, "src/a.rs"],
      [`    api_key: vault::open(${S}),`, "src/a.rs"],
      [`    api_key: ${S}::open(),`, "src/a.rs"],
      [`    api_key: Some(Policy { token: "${S}",`, "src/a.rs"],
      ["    private_key: SecretKey::from_slice(&[12, 200, 34, 7, 91, 18, 250, 66]).unwrap(),", "src/a.rs"],
      ["    aes_key: Key::from([12, 200, 34, 7, 91, 18, 250, 66]),", "src/a.rs"],
      ["    secret: Scalar::from(83920174650192837465),", "src/a.rs"],
      ["    item_key: (*item).into(),", "deploy/values.yaml"],
      ["    item_key: (*item).into(),", undefined],
    ], true);
  });

  test("a SQL placeholder with a value beside it, and a bcrypt hash", () => {
    expectKv([
      [`  execution_token=$2::uuid,password='${SHORT}',`, "src/a.ts"],
      [`  execution_token=$2::uuid,api_key='${S}',`, "q.sql"],
      [`  execution_token=$2::uuid,api_key=${S},`, "q.sql"],
      ["  execution_token=$2::uuid,password=correcthorsebattery,", "q.sql"],
      ["  execution_token=$2::uuid,claim_expires_at=now() -- password: correctHorseBattery", "db/claims.sql"],
      ["  execution_token=$2::uuid,password=trim($$correctHorseBattery$$)", "db/claims.sql"],
      ["  execution_token=$2::uuid,aes_key=decode(83920174650192837465)", "db/claims.sql"],
      ["  password=$2b$10$" + S.slice(0, 22) + ",", "q.sql"],
      ["execution_token=$2::uuid,claim_expires_at=now(),", ".env"],
    ], true);
  });

  test("a dotted value under \"key\" with a digit or a capital, one word, and other names and files", () => {
    expectKv([
      ['  "key": "settings.x7k2m9q4",', "config/app.json"],
      ['  "key": "a1b2.c3d4.e5f6.g7h8",', "config/app.json"],
      [`  "key": "settings.${S}",`, "config/app.json"],
      ['  "key": "purplemonkeydishwasher",', "config/app.json"],
      ['  "key": "correct.horse.battery",', "config/app.json"],
      ['  "api_key": "readers.brief_note",', "config/app.json"],
      [`  "key": "readers.brief_note", "api_key": "${S}",`, "config/app.json"],
      ['  "key": "readers.brief_note",', "src/config.ts"],
    ], true);
  });

  test("a dotted name under \"key\" whose value is on another line, or is not in view", () => {
    const pair = (name: string, value: string) => `{\n  "key": "${name}",\n  "value": ${value}\n}\n`;
    expectKv([
      [pair("mail.smtp_password", `"${S}"`), "config/settings.json"],
      [pair("mail.smtp_pw", `"${SHORT}"`), "config/settings.json"],
      [pair("db.connection_string", `"Server=db;User ID=app;Password=${S};"`), "config/settings.json"],
      [pair("ops.access_code", "839201746501"), "config/settings.json"],
      [pair("ops.access_code", "4821"), "config/settings.json"],
      [pair("ops.access_code", `["${S}"]`), "config/settings.json"],
      [pair("ops.access_code", `{ "raw": "${S}" }`), "config/settings.json"],
      [pair("ops.access_code", `7 // ${SHORT}`), "config/settings.jsonc"],
      [`{\n  "value": "${S}",\n  "key": "db.connection_string"\n}\n`, "config/settings.json"],
      [`{\n  "value": { "raw": "${S}" },\n  "key": "db.connection_string"\n}\n`, "config/settings.json"],
      [`{\n  "note": "a { b",\n  "code": "${S}",\n  "key": "db.connection_string"\n}\n`, "config/settings.json"],
      [`{\n  "field": {\n    "key": "db.connection_string"\n  },\n  "value": "${S}"\n}\n`, "config/settings.json"],
      [`{\n  "value": "${S}",\n  "field": {\n    "key": "db.connection_string"\n  }\n}\n`, "config/settings.json"],
      ['  "key": "db.connection_string",\n', "config/settings.json"],
      ['{\n  "key": "db.connection_string",\n', "config/settings.json"],
    ], true);
  });

  test("a very long name is read in linear time", () => {
    const line = `${"a".repeat(120_000)}_key=${S}`;
    const started = performance.now();
    expectKv([[line, "src/a.rs"]], true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
