/**
 * #4909: creds.basic_auth_url must not block fixture URLs whose host is a name
 * RFC 2606 / RFC 6761 reserve and that can never resolve, nor the literal
 * documentation form user:pass@host. Every other host keeps the finding:
 * loopback and private hosts, look-alike names, and URLs a parser would send to
 * a different host than the reserved name in the text.
 *
 * URLs are assembled at runtime so this file's own added lines carry no
 * credential-shaped URL for the secrets scan.
 */
import { describe, test, expect } from "bun:test";
import { scan } from "../lib/redact-engine";

const ID = "creds.basic_auth_url";
const url = (scheme: string, userinfo: string, rest: string): string => scheme + "://" + userinfo + "@" + rest;
const fires = (text: string): boolean => scan(text, { repoVisibility: "private" }).findings.some((f) => f.id === ID);

describe("creds.basic_auth_url on reserved example hosts (#4909)", () => {
  const benign = [
    `EXTRACTION_PROXY="${url("http", "user:s3cret", "proxy.example:8080")}"`,
    `@override_settings(EXTRACTION_PROXY="${url("http", "user:s3cret", "proxy.example:8080")}")`,
    url("https", "deploy:Xk9pQ2vLm7Rt", "api.example.com/v1"),
    url("http", "user:s3cret", "svc.test"),
    url("http", "user:s3cret", "svc.test.:443"),
    url("http", "user:s3cret", "a.b.invalid"),
    url("http", "user:s3cret", "example"),
    url("http", "user:s3cret", "example.com"),
    url("http", "user:s3cret", "EXAMPLE.NET:80"),
    url("https", "user:s3cret", "Mirror.Example.Org"),
    `'${url("http", "u:hunter2", "cache.example.net:6379")}',`,
    `<${url("http", "u:hunter2", "svc.test")}>`,
    url("http", "u:hunter2", "svc.test?retry=1"),
    url("http", "user:pass", "host:port"),
    `"""Proxy URL in the form ${url("http", "user:pass", "host:port")}."""`,
    url("http", "user:pass", "host"),
    url("https", "user:pass", "host:8080/path"),
  ];
  for (const input of benign) {
    test(`clean: ${input}`, () => expect(fires(input)).toBe(false));
  }

  const controls = [
    url("http", "user:realpass", "example.com.evil.com"),
    url("http", "user:realpass", "evil-example.com"),
    url("http", "user:realpass", "myexample.org"),
    url("http", "user:realpass", "example.com@evil.com:8080"),
    url("http", "user:realpass", "example.com\\@evil.com"),
    url("http", "user:realpass", "example.com\\evil.com"),
    url("http", "user:realpass", 'example.com"@evil.com'),
    url("http", "user:realpass", "svc.test?x@evil.com"),
    url("http", "user:realpass", "evil.com/example.com"),
    url("http", "user:realpass", "evil.com?host=example.com"),
    url("http", "user:realpass", "evil.com#example.com"),
    url("http", "user:realpass", "example.com%2eevil.com"),
    url("http", "user:realpass", "example.com:8080.evil.com"),
    url("http", "user:realpass", "example.co"),
    url("http", "user:realpass", "example.com.au"),
    url("http", "user:realpass", "test"),
    url("http", "user:realpass", "invalid"),
    url("http", "user:realpass", "evil.testing"),
    url("http", "user:realpass", "localhost:5432"),
    url("http", "user:realpass", "app.localhost"),
    url("http", "user:realpass", "127.0.0.1:5432"),
    url("http", "user:realpass", "[::1]:5432"),
    url("http", "user:realpass", "10.0.0.5"),
    url("http", "user:realpass", "db.internal:5432"),
    url("https", "deploy:Xk9pQ2vLm7Rt", "ci.acme.io/hook"),
    url("http", "user:s3cret", "host:8080"),
    url("http", "admin:pass", "host"),
    url("http", "user:pass", "hostile.com"),
    url("http", "user:pass", "host.evil.com"),
    url("http", "user:pass", "host@evil.com"),
    url("http", "user:pass", "localhost"),
    `["${url("https", "ci:Fake9Zq", "svc.test")}","${url("https", "admin:Zx81Kq7vLm", "db.corp-internal.net")}"]`,
    `ES=${url("https", "ci:Fake9Zq", "proxy.example:8080")},${url("https", "admin:Zx81Kq7vLm", "es.corp-internal.net")}`,
    `${url("http", "user:pass", "host")};${url("HTTP", "admin:Zx81Kq7vLm", "es.corp-internal.net")}`,
    `${url("http", "u:p", "a.example")})(${url("http", "admin:Zx81Kq7vLm", "10.0.0.5")}`,
    url("http", "user:realpass", "svc.test?next=evil.com:8080"),
  ];
  for (const input of controls) {
    test(`blocks: ${input}`, () => expect(fires(input)).toBe(true));
  }
});
