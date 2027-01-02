/**
 * gstack#6046: env.kv read a template made only of `${…}` slots as a secret
 * (`token: `${prefix}${suffix}`,`), so the secrets check stopped code that
 * holds none. A template passes only when nothing written in it, in its slots
 * or after it can be a key.
 */
// Value: protects=a template that only builds a value from names, reads and calls gives no secret finding, while a key written anywhere in or beside it still reports; fails_when=a slot-only template reports again, or fixed text, a slot's literal, a default value, a split key or the rest of the line hides a key; why_new=gstack#6046 had no cases; seam=none; no_claim=scanner-level only
import { describe, expect, test } from "bun:test";
import { redactFindingSpans, scan } from "../lib/redact-engine";

const j = (...parts: string[]) => parts.join("");
const BT = "\x60";
const S = j("Qx9vL2mZ", "p8Rt4Kw7", "Yn3Bh2Jd");
const HEX = j("9f8e7d6c5b4a3928", "1706f5e4d3c2b1a0");
const SK = j("sk-", "live-", "Qx9vL2mZp8", "Rt4Kw7Yn3B");
const HUMAN = j("Tr0ub4dor", "&3xyz");
const t = (body: string) => BT + body + BT;
const secrets = (text: string, sourcePath?: string) =>
  scan(text, { repoVisibility: "private", processEnv: {}, ...(sourcePath ? { sourcePath } : {}) }).findings.filter((f) => f.category === "secret").map((f) => f.id);
const PATHS = ["src/client.ts", "src/App.tsx", "src/client.js", "docs/setup.md", undefined];
const expectEach = (lines: string[], reports: boolean) => {
  for (const line of lines) for (const file of PATHS) expect({ line, file, reports: secrets(line, file).length > 0 }).toEqual({ line, file, reports });
};

describe("a key written in or beside a template still reports", () => {
  test("fixed text beside a slot", () => {
    expectEach([
      `  token: ${t(S + "${suffix}")},`,
      `  token: ${t("${prefix}" + S)},`,
      `  token: ${t("${prefix}-" + HEX + "-${suffix}")},`,
      `  apiKey: ${t("${env}_" + SK)},`,
      `  authorization_token: ${t("Bearer " + S + "${suffix}")},`,
      `  authorization_token: ${t("Bearer ${prefix}" + S)},`,
      `  password: ${t(HUMAN + "${n}")},`,
      `  password: ${t("correct-horse-battery-${n}")},`,
      `  secret: ${t("correcthorsebattery${n}")},`,
      `  url_token: ${t("${base}/password=" + HUMAN)},`,
      `        key={${t(S + "${i}")}}`,
      `API_KEY=${t(S + "${SUFFIX}")}`,
      `+  token: ${t("${prefix}" + S)},`,
    ], true);
  });

  test("a literal inside a slot, whatever surrounds it", () => {
    expectEach([
      `  apiKey: ${t('${"' + S + '"}')},`,
      `  apiKey: ${t("${'" + S + "'}")},`,
      `  apiKey: ${t('${"' + SK + '"}')},`,
      `  apiKey: ${t('Bearer ${"' + S + '"}')},`,
      `  apiKey: ${t('${decodeKey("' + S + '")}')},`,
      `  apiKey: ${t('${process.env.API_KEY || "' + S + '"}')},`,
      `  apiKey: ${t('${process.env.API_KEY ?? "' + SK + '"}')},`,
      `  apiKey: ${t("${process.env.API_KEY || '" + HUMAN + "'}")},`,
      `  apiKey: ${t('${cfg || "' + S + '"}')},`,
      `  apiKey: ${t('${process.env.CI ? "my-test-token-abcdef" : "' + S + '"}')},`,
      `  apiKey: ${t('${live ? "' + S + '" : process.env.API_KEY}')},`,
      `  apiKey: ${t("${process.env.API_KEY || " + t(S) + "}")},`,
      `  apiKey: ${t("${process.env.API_KEY /* " + S + " */}")},`,
      `  password: ${t("${prefixed.value}${1234567890123}")},`,
      `        key={${t('${item.identifier || "' + S + '"}')}}`,
    ], true);
  });

  test("a template without a slot, and a name, number list or pattern that spells the key", () => {
    expectEach([
      `  token: ${t("somelongpassphrase")},`,
      `  token: ${t("${" + S + "}")},`,
      `  token: ${t("${String.fromCharCode(109,52,70,113,56,87,122,50)}")},`,
      `  token: ${t("${/" + S + "/.source}")},`,
    ], true);
  });

  test("a key split between slots and fixed text is read whole", () => {
    expectEach([
      `  token: ${t(j("Qx9vL2m") + "${separator}" + j("Zp8Rt4K") + "${separator}" + j("w7Yn3Bh"))},`,
      `  token: ${t('${decodePart("Qx9vL2m")}${decodePart("Zp8Rt4K")}')},`,
    ], true);
  });

  test("a shell or dotenv default inside the braces", () => {
    expectEach([
      `API_KEY=${t("${API_KEY:-" + S + "}")}`,
      `API_KEY=${t("${API_KEY:-hunter2hunter2}")}`,
      `API_KEY=${t("${API_KEY-" + S + "}")}`,
      `API_KEY=${t("${API_KEY:=" + S + "}")}`,
      `API_KEY=${t("${" + S + "}")}`,
    ], true);
  });

  test("a key after the template, on its line or joined from the next", () => {
    const head = `  token: ${t("${prefix}${suffix}")}`;
    expectEach([
      `${head} || "${S}",`,
      `${head} + "${HUMAN}",`,
      `${head}.concat("${S}"),`,
      `${head}, password: "${HUMAN}" },`,
      `${head}, password: "two ${HUMAN}" },`,
      `${head}, password: ${t(HUMAN)} },`,
      `${head}, // ${S}`,
      `${head},${" ".repeat(2500)}password: "${HUMAN}" },`,
      `${head}\n    + "${S}",`,
      `${head}\n    || "${S}",`,
      `  token: ${t("${prefix}${suffix}")}\n    .concat("${S}"),`,
      `  token: ${t("${prefixed.value}${")}`,
    ], true);
  });

  test("redacting the text takes the key out", () => {
    for (const line of [`  apiKey: ${t('${cfg || "' + S + '"}')},`, `  apiKey: ${t('Bearer ${"' + S + '"}')},`, `  token: ${t("Bearer ${prefix}" + S)},`])
      expect(redactFindingSpans(line, { repoVisibility: "private", processEnv: {} })).not.toContain(S);
  });
});

describe("a template that only builds its value gives no finding (gstack#6046)", () => {
  test("slots holding names, reads and calls", () => {
    expectEach([
      `  token: ${t("${prefix}${suffix}")},`,
      `  apiKey: ${t("${process.env.API_KEY}")},`,
      `  apiKey: ${t("${process.env.API_KEY}")}`,
      `  apiKey: ${t("${process.env['API_KEY']}")},`,
      `  secret: ${t("${config.auth?.clientSecret ?? fallbackSecret}")},`,
      `  token: ${t("${user.id}:${createToken(user, 32)}")};`,
      `  session_key: ${t("${ids[0]}-${Date.now()}")} });`,
      `+  token: ${t("${prefix}${suffix}")},`,
      `        key={${t("${item.id}-${index}")}}`,
      `        key={${t("${item.id}-${index}")}} className="row"`,
    ], false);
  });

  test("harmless fixed text around them", () => {
    expectEach([
      `  token: ${t("Bearer ${accessToken}")},`,
      `  token: ${t("${scheme} ${accessToken}")},`,
      `  token: ${t("token:${accessToken}")},`,
      `  session_key: ${t("session:${user.id}:${device.id}")},`,
      `  key: ${t("${over.day}|${over.groomerId}|over_tough|")},`,
      `  cache_key: ${t("user-profile-${user.id}")},`,
      `        key={${t("row-${item.id}-${index}")}}`,
    ], false);
  });
});
