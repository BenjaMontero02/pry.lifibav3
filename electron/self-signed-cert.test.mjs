import crypto from "node:crypto";
import https from "node:https";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { generateSelfSignedCertificate } = require("./self-signed-cert.js");

function requestWithCa({ port, ca, host }) {
  return new Promise((resolve, reject) => {
    const request = https.get({ host, port, path: "/", ca, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => resolve(body));
    });
    request.on("error", reject);
  });
}

describe("generateSelfSignedCertificate", () => {
  it("genera un X.509 valido, autofirmado y con las IP en el SAN", () => {
    const now = new Date("2026-12-03T12:00:00Z");
    const { cert, key, notAfter } = generateSelfSignedCertificate({
      ipAddresses: ["192.168.1.20", "172.20.10.2"],
      now
    });
    const parsed = new crypto.X509Certificate(cert);

    expect(parsed.subject).toBe("CN=LifibaV3");
    expect(parsed.issuer).toBe("CN=LifibaV3");
    expect(parsed.subjectAltName).toBe("DNS:localhost, IP Address:192.168.1.20, IP Address:172.20.10.2");
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(parsed.checkPrivateKey(crypto.createPrivateKey(key))).toBe(true);
    expect(parsed.checkIP("172.20.10.2")).toBe("172.20.10.2");
    expect(parsed.checkIP("10.0.0.1")).toBeUndefined();
    expect(new Date(parsed.validFrom).toISOString()).toBe("2026-12-02T12:00:00.000Z");
    expect(new Date(parsed.validTo).toISOString()).toBe(notAfter);
    // Menos de 825 dias: el tope que Apple acepta en certificados de servidor.
    expect((new Date(notAfter) - now) / 86_400_000).toBeLessThan(825);
  });

  it("usa GeneralizedTime cuando el vencimiento pasa de 2049", () => {
    const { cert } = generateSelfSignedCertificate({ now: new Date("2049-06-01T00:00:00Z") });
    const parsed = new crypto.X509Certificate(cert);
    expect(new Date(parsed.validTo).getUTCFullYear()).toBe(2051);
  });

  it("rechaza direcciones que no son IPv4", () => {
    expect(() => generateSelfSignedCertificate({ ipAddresses: ["fe80::1"] })).toThrow(/IPv4/);
  });

  it("sirve HTTPS y un cliente que confia en el certificado valida la IP", async () => {
    const { cert, key } = generateSelfSignedCertificate({ ipAddresses: ["127.0.0.1"] });
    const server = https.createServer({ cert, key }, (_request, response) => response.end("ok"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address();
      await expect(requestWithCa({ port, ca: cert, host: "127.0.0.1" })).resolves.toBe("ok");
    } finally {
      server.close();
    }
  });
});
