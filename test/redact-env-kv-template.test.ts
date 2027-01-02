/**
 * gstack#6046: env.kv read a template made only of `${…}` slots as a secret
 * (`token: `${prefix}${suffix}`,`), so the secrets check stopped code that
 * holds none. A template passes only when it is the whole value and nothing
 * written in it or in its slots can be a key.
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

  test("a short key written half as text and half as digits, or half after the template, is read whole", () => {
    expectEach([
      `  password: ${t(j("R7!", "vQt") + "${202603}")},`,
      `  password: ${t(j("Qx9", "vL2m") + "${region}")} + "${j("Zp8", "Rt4K")}",`,
      `  password: ${t("${p}" + j("Tr0", "ub4d"))} + "${j("or&", "3xyz")}",`,
      `  token: ${t("${prefix}" + j("Qx9", "vL2m"))} + "${j("Zp8", "Rt4K")}",`,
      `  password: ${t("${p}" + j("Qx9", "vL2m") + "${1234567}")} + "${j("Zp8", "Rt4K")}" + 8901234,`,
      `  auth: ${t("${user}:" + j("Otter&", "Quartz=", "Maple"))},`,
      `  token: ${t("${cfg.user}:" + j("Otter&", "Quartz=", "Maple"))},`,
    ], true);
  });

  test("a value that goes on past its line", () => {
    const head = `  token: ${t("${prefix}${suffix}")}`;
    expectEach([
      `${head}.concat(part,\n    "${S}"\n  ),`,
      `${head}.replace(placeholder,\n    "${S}"\n  ),`,
      `  password: ${t("${prefix}${suffix}")} || buildAuth(env,\n    "${S}"\n  ),`,
      `${head} || [part,\n    "${S}"\n  ].join(""),`,
      `${head}\n    // prod fallback\n    || "${S}",`,
      `${head}\n    /* prod fallback */ || "${S}",`,
      `${head}\n\n    // one\n    // two\n\n    + "${S}",`,
      `${head}\n    ["concat"]("${S}"),`,
      `${head} // prod fallback\n    || "${S}",`,
      `${head} + "a,//" + (\n    "${S}"\n  ),`,
      `${head} as string\n    || "${S}",`,
      `${head}\n    as string || "${S}",`,
      `+${head}\n+    // prod fallback\n+    || "${S}",`,
    ], true);
  });

  test("letters that only look like words", () => {
    const groups = ["JBSW", "YPDF", "HPKP", "KXPQ"].join("-");
    const camel = ["AbCdEfGhIj", "KlMnOpQrSt", "UvWxYzAbCd"].join("-");
    const lower = ["qxvlmzprtkwynbh", "jdgfcasuehkwzrm"].join("_");
    expectEach([groups, camel, lower, groups.toLowerCase()].flatMap((key) => [
      `  apiKey: ${t("${env}-" + key)},`,
      `  apiKey: ${t('${process.env.API_KEY || "' + key + '"}')},`,
    ]), true);
  });

  test("a bare key in a slot, or a second credential later on the line", () => {
    const head = `TOKEN=${t("${prefix}${suffix}")}`;
    expectEach([
      `${head} API_KEY=${j("Qx9vL2m", "Zp8Rt4Kw")}`,
      `${head} API_KEY=${j("aB3x9K2mPq7", "rS5t.vW8yZ1nJ", "k4L6mN8")}`,
      `${head} API_KEY=${j("aB3x9K2_mPq7", "rS5_tUv8wX1", "_yZ9nJ4k")}`,
      `${head} API_KEY=${j("QxVmLpRtKwYn", "BhJdCxVzNmPq")}`,
      `API_KEY=${t("${" + j("Qx9vL2m", "Zp8Rt4Kw") + "}")}`,
      `API_KEY=${t("${" + j("aB3x9K2_mPq7", "rS5_tUv8wX1", "_yZ9nJ4k") + "}")}`,
      `API_KEY=${t("${" + j("QxVmLpRtKwYn", "BhJdCxVzNmPq") + "}")}`,
      `token: ${t("${prefix}${suffix}")}, password: ${j("MySuperSecret", "Pass98765432")}`,
      `token: ${t("${prefix}${suffix}")}, password: ${j("MySuper", "SecretPass")}`,
    ], true);
  });

  test("a template inside quotes, and a credential in a comment inside the template", () => {
    const key = j("aB3x9K2_mPq7", "rS5_tUv8wX1", "_yZ9nJ4k");
    expectEach([
      `  token: '${t("${prefix}${suffix}")}' ?? '${key}', // it's`,
      `token: ${t("Bearer ${x} <!-- password: " + j("MySecret", "Pass2026"))}`,
      `token: ${t("a ${x} <!-- secret: " + key)}`,
      `token: ${t("a ${x} <!-- password: " + HEX)}`,
      `token: ${t("Bearer ${x}" + HEX)},`,
    ], true);
  });

  test("a name of its own after a slash, a bracket that closes into a chain, and the other side of a diff", () => {
    const key = j("aB3x9K2_mPq7", "rS5_tUv8wX1", "_yZ9nJ4k");
    const head = `  token: ${t("${prefix}${suffix}")}`;
    expectEach([
      `token: ${t("a ${x} api.production.io/password = " + j("MySecret", "Pass2026"))}`,
      `token: ${t('a ${x} api.production.io/"secret":' + key)}`,
      `token: ${t("a ${x} api.production.io/export secret=" + key)}`,
      `${head} as\n    string || "${S}",`,
      `${head} satisfies\n    string || "${S}",`,
      `${head} >\n    minLen ? "${S}" : "",`,
      `+${head}\n-  oldToken: prev,\n+    || "${S}",`,
      `++${head}\n- oldLine\n++    || "${S}"`,
      `const auth = (\n  token = ${t("${prefix}${suffix}")}\n) || "${S}";`,
      `const auth = [\n  token = ${t("${prefix}${suffix}")}\n].concat("${S}");`,
      `const x = (\n  password = ${t("${p}" + j("Qx9", "vL2m"))}) + "${j("Zp8", "Rt4K")}";`,
      `  password={${t("${p}" + j("Qx9", "vL2m"))}} salt="${j("Zp8", "Rt4K")}"`,
      `PASSWORD=${t("${p}" + j("Qx9", "vL2m"))},${j("Zp8", "Rt4K")}`,
      `        key={${t("${item.id}-${index}")}} title="${S}"`,
    ], true);
  });

  test("letters in groups, and a dotenv or shell line", () => {
    const fours = ["AbCd", "EfGh", "IjKl", "MnOp", "QrSt"];
    const head = `TOKEN=${t("${prefix}${suffix}")}`;
    expectEach([
      `  apiKey: ${t("${env}-" + fours.join("-"))},`,
      `  apiKey: ${t('${process.env.API_KEY ?? "' + fours.join("-") + '"}')},`,
      `  apiKey: ${t(fours[0] + "${x}" + fours[1] + "${y}" + fours[2] + "${z}" + fours[3])},`,
      `  apiKey: ${t("${env}-" + ["kaxbmeycpizdqou", "erawbtiycdufego"].join("_"))},`,
      `  apiKey: ${t("${env}-" + ["qazw", "sxed", "crfv", "tgby", "hnuj"].join("-"))},`,
      `  apiKey: ${t("${env}-" + fours[0] + "${9482}" + fours[1] + "${716}")},`,
      `API_KEY=${t("${" + ["aB3x9K2", "mPq7rS5", "tUv8wX1", "yZ9nJ4k"].join(".") + "}")}`,
      `API_KEY=${t("${" + ["aB3x9K2", "mPq7rS5", "tUv8wX1", "yZ9nJ4k"].join(":") + "}")}`,
      `TOTP_SECRET=${t("${" + j("JBSWY3DP", "EHPK3PXP") + "}")}`,
      `API_KEY=${t("${" + j("Qx9vL2", "mZpK") + "}")}`,
      `API_KEY=${t("${" + ["aB3", "cD5", "eF7", "gHj", "kLm", "nPq"].join("_") + "}")}`,
      `${head}; API_KEY_PROD=${["aB3x9K2", "mPq7rS5", "tUv8wX1"].join(".")}`,
      `${head}; PASS=${j("MySuper", "Secret123")}`,
    ], true);
  });

  test("a key in groups behind words, a chain after the closing bracket, and a diff's own signs", () => {
    const url = "https://accounts.example.com/service/client/tokens/";
    const groups = ["JBSW", "YPDF", "HPKP", "KXPQ"].join("-");
    const body = t("${prefix}${suffix}");
    expectEach([
      `  apiKey: ${t(url + '${cfg.apiKey ?? "' + groups + '"}')},`,
      `  apiKey: ${t(url + "${env}-" + groups)},`,
      `  apiKey: ${t('production-service-authentication-client:${process.env.API_KEY ?? "' + ["QxVm", "LpRt", "KwYn", "BhJd"].join("-") + '"}')},`,
      `  apiKey: ${t("production-service-client-${env}-" + j("EnTeRaSt", "InOrAlEn"))},`,
      `  apiKey: ${t("${env}-" + ["JATE", "RINO", "NSTL", "EORE"].join("-"))},`,
      `const auth = [\n  token = ${body},\n].concat("${S}");`,
      `const auth = ({\n  token: ${body},\n}).token + "${S}";`,
      `const auth = [\n  token = ${body}, ]\n  .concat("${S}");`,
      `const auth = {\n  token: ${body}, }\n  .token || "${S}";`,
      `const auth = [\n  token = ${body},\n].concat(\n  "${S}",\n);`,
      `-  token: ${body}\n  + "${S}",\n  other: 1,`,
      `-  token: ${body}\n- + "${S}",\n-  other: 1,`,
      `+  token = ${body}\n + Buffer.from("${S}").toString("utf8")`,
      `+token = ${body}\n++ String("${S}")`,
      `  authToken: ${t('${Buffer.from(' + t("${userId}:correct-horse-battery-staple") + ').toString("base64")}')},`,
      `  authToken: ${t("${encodeURIComponent(user)}:" + j("Otter", "Quartz", "Maple"))},`,
      `  auth_token: ${t("${account}:" + j("Otter=", "Quartz#", "Maple"))},`,
      `  authKey: ${t("${clientId}:" + j("Otter", "Quartz", "Maple"))},`,
    ], true);
  });

  test("letters in any grouping, a passphrase, and every way past a closing bracket", () => {
    const url = "https://accounts.example.com/service/client/tokens/";
    const body = t("${prefix}${suffix}");
    const pairs = ["QX", "VM", "LP", "RT", "KW", "YN", "BH", "JD"].join("-");
    const phrase = ["correct", "horse", "battery", "staple"].join("-");
    const words = j("Otter", "Quartz", "Maple");
    expectEach([
      `const auth = ({\n  token: ${body},\n}) as any || "${S}";`,
      `const auth = ({\n  token: ${body},\n}) satisfies Auth || "${S}";`,
      `const auth = [\n  token = ${body},\n].concat(\n  region,\n  "${S}",\n);`,
      `const auth = ({\n  token: ${body},\n}).token ??\n  process.env.FALLBACK_TOKEN ??\n  "${S}";`,
      `const auth = ({\n  password: ${body},\n}).password || "${HUMAN}";`,
      `const auth = ({\n  password: ${body},\n}).password || "${j("MySuper", "SecretPass2026")}";`,
      `const auth = ({\n  token: ${body},\n}).token + "${j("Qx9vL2", "mZp8Rt")}" + "${j("4Kw7Yn", "3Bh2Jd")}";`,
      `const auth = ({\n  apiKey: ${body},\n}).apiKey || "${["JBSW", "YPDF", "HPKP", "KXPQ"].join("-")}";`,
      `const auth = ({\n  token: ${body},\n  // ${"note ".repeat(210)}\n}).token || "${S}";`,
      `const auth = [\n  token = ${body}\n  , "${S}"\n].join("");`,
      `const auth = [\n  token = ${body},\n  "${S}",\n].join("");`,
      `  authorization_token: ${t("${env}-" + phrase)},`,
      `  "authorization-token": ${t("${env}-" + phrase)},`,
      `  token: ${t("${user.id}:" + words)},`,
      `  token: ${t("${user.trim()}:" + words)},`,
      `  token: ${t("${user}:_" + ["Otter", "Quartz", "Maple"].join("-"))},`,
      `  token: ${t('${Buffer.from(' + t("${user.id}:" + phrase) + ').toString("base64")}')},`,
      `  apiKey: ${t(url + "${env}-" + pairs)},`,
      `  apiKey: ${t(url + '${cfg.apiKey ?? "' + pairs + '"}')},`,
      `  apiKey: ${t("${env}-" + j("OLDYVEPH", "EERKEMNM"))},`,
      `  apiKey: ${t("${env}-" + ["JATera", "RINOst", "NSTLer", "EOREin"].join("-"))},`,
    ], true);
  });

  test("a statement that goes on after a nested object, an array or a call", () => {
    const body = t("${prefix}${suffix}");
    expectEach([
      `const auth = ({\n  nested: {\n    token: ${body},\n  },\n}).nested.token ?? "${S}";`,
      `const auth = [\n  {\n    token: ${body},\n  },\n][0].token ?? "${S}";`,
      `const auth = build(\n  {\n    token: ${body},\n  },\n) ?? "${S}";`,
      `const auth = concat(\n  (\n    token = ${body}\n  ),\n  // prod fallback\n  "${S}",\n);`,
      `const auth = ({\n  nested: {\n    token: ${body},\n  }, // prod\n}).nested.token ?? "${S}";`,
      `+    token: ${body},\n   },\n }).nested.token ?? "${S}";`,
      `const auth = ({\n  token: ${body}, })\n  as any ?? "${S}";`,
      `const auth = ({\n  token: ${body}, })\n  satisfies Auth ?? "${S}";`,
      `const auth = ({\n  token: ${body},\n  // the old one;\n}) as any ?? "${S}";`,
      `const auth = ({\n  token: ${body},\n  load() {\n    run();\n  },\n}).token ?? "${S}";`,
      `const auth = (() => {\n  return {\n    token: ${body},\n  };\n})().token ?? "${S}";`,
      `const auth = [\n  token = ${body},\n  ...["${S}"],\n].join("");`,
      `const auth = cond ? ({\n  token: ${body}, })\n  [key]: "${S}";`,
    ], true);
  });

  test("a password or key made of common words", () => {
    const year = j("20", "26");
    const phrase = ["ghost", "clock", "ring", "light"].join("-");
    expectEach([
      `  auth: ${t("${user}:" + j("Admin", "Prod", year, "!"))},`,
      `  basic_auth: ${t("${user}:" + j("Secure#", "Admin-", year, "?9xK"))},`,
      `  redis_auth: ${t("${env}:" + j("Prod", "Billing", "Admin#99"))},`,
      `  auth_token: ${t("${user.id}:" + j("System", "Admin#", "9x2K"))},`,
      `  authorization_token: ${t("${env}-" + ["Prod", "Billing", "Admin", year].join("-") + "!")},`,
      `  token: ${t("${user.id}:" + j("Staging", "Server!99"))},`,
      `  token: ${t("${Buffer.from(" + t("${user}:" + j("Prod", "Admin", "Billing", year, "!")) + ').toString("base64")}')},`,
      `  auth: ${t("${user}:" + phrase)},`,
      `  authToken: ${t("${Buffer.from(" + t("${userId}:" + phrase) + ').toString("base64")}')},`,
      `  apiKey: ${t('${cfg.apiKey ?? "' + j("prod_admin_", "9x2Km7P") + '"}')},`,
      `  apiKey: ${t('${process.env.API_KEY ?? "' + ["Prod", "Admin", "Token", year].join("-") + '!"}')},`,
      `  apiKey: ${t("${env}-" + j("Api9", "New2", "Key4", "Use8"))},`,
      `  token: ${t("${env}-" + j("xAdmin9", "yProd4", "zKey2"))},`,
      `  apiKey: ${t("${env}-" + ["AUTH", "NODE", "WIRE", "9X2K"].join("-"))},`,
      `  webhook_key: ${t("whsec_${env}" + j("9x2", "Km7P"))},`,
      `  cookie: ${t("session=${id}; token=" + j("Prod", "Admin", "Billing", year, "!"))};`,
    ], true);
  });

  test("fixed text of 8 characters or more, harmless or not, and a value that does not end on its line", () => {
    expectEach([
      `  cache_key: ${t("user-profile-${user.id}")},`,
      `  key: ${t("${over.day}|${over.groomerId}|over_tough|")},`,
      `  session_key: ${t("session:${user.id}:${device.id}")},`,
      `  apiKey: ${t("${process.env.API_KEY}")}`,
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
      `  token: ${t("${prefix}${suffix}")};`,
      `  apiKey: ${t("${process.env.API_KEY}")},`,
      `  apiKey: ${t("${process.env['API_KEY']}")},`,
      `  apiToken: ${t("${process.env.QASE_API_TOKEN}")},`,
      `  secret: ${t("${config.auth?.clientSecret ?? fallbackSecret}")},`,
      `  token: ${t("${user.id}:${createToken(user, 32)}")};`,
      `  session_key: ${t("${ids[0]}-${Date.now()}")};`,
      `+  token: ${t("${prefix}${suffix}")},`,
      `+  token: ${t("${prefix}${suffix}")},\n+});\n+\n+export default client;`,
      `await send({\n  token: ${t("${prefix}${suffix}")},\n});\nawait done().then(next);`,
      `await send({\n  token: ${t("${prefix}${suffix}")},\n  "x-id": id,\n});`,
      `await send({\n  auth: {\n    token: ${t("${prefix}${suffix}")},\n  },\n  id,\n});`,
      `        key={${t("${item.id}-${index}")}}`,
      `        key={${t("${item.id}-${index}")}}>`,
      `        key={${t("${item.id}-${index}")}}\n        className="row"`,
      `        key={${t("row-${index}")}}\n      />`,
      `        key={${t("row-${index}")}}\n      >\n        {row}`,
    ], false);
  });

  test("under 8 characters of fixed text around them", () => {
    expectEach([
      `  token: ${t("Bearer ${accessToken}")},`,
      `  token: ${t("${scheme} ${accessToken}")},`,
      `  token: ${t("token:${accessToken}")},`,
      `  apiKey: ${t("tr_dev_${slug}")},`,
      `        key={${t("row-${item.id}-${index}")}}`,
    ], false);
  });
});
