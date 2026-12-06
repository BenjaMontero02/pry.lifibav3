"use strict";

// Certificado TLS autofirmado para el servidor local de la camara del celular.
// Los navegadores moviles solo entregan la camara a paginas HTTPS, y en una red
// local no hay forma de tener un certificado de una autoridad publica: se genera
// uno propio (ECDSA P-256) y el celular lo acepta una vez desde el aviso de
// "conexion no privada". Se arma el X.509 a mano en DER para no sumar
// dependencias al proceso main.

const crypto = require("crypto");
const net = require("net");

const OID = {
  commonName: "2.5.4.3",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  serverAuth: "1.3.6.1.5.5.7.3.1"
};

// Apple rechaza certificados de servidor de mas de 825 dias aunque el usuario los acepte.
const DEFAULT_VALIDITY_DAYS = 820;
const DAY_MS = 24 * 60 * 60 * 1000;

function derLength(length) {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const sequence = (...parts) => der(0x30, ...parts);
const set = (...parts) => der(0x31, ...parts);
const octetString = (value) => der(0x04, value);
const bitString = (value, unusedBits = 0) => der(0x03, Buffer.from([unusedBits]), value);
const utf8String = (value) => der(0x0c, Buffer.from(value, "utf8"));
const booleanTrue = () => der(0x01, Buffer.from([0xff]));

// INTEGER positivo: sin ceros de mas adelante y con un 0x00 si el primer bit esta prendido.
function integer(value) {
  let bytes = Buffer.isBuffer(value) ? value : Buffer.from([value]);
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start += 1;
  }
  bytes = bytes.subarray(start);
  if (bytes[0] & 0x80) {
    bytes = Buffer.concat([Buffer.from([0]), bytes]);
  }
  return der(0x02, bytes);
}

function objectIdentifier(dotted) {
  const arcs = dotted.split(".").map(Number);
  const bytes = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const chunk = [arc & 0x7f];
    for (let rest = arc >>> 7; rest > 0; rest >>>= 7) {
      chunk.unshift((rest & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

// UTCTime hasta 2049 y GeneralizedTime despues, como pide RFC 5280.
function time(date) {
  const pad = (value) => String(value).padStart(2, "0");
  const year = date.getUTCFullYear();
  const rest =
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  if (year < 2050) {
    return der(0x17, Buffer.from(pad(year % 100) + rest, "ascii"));
  }
  return der(0x18, Buffer.from(String(year) + rest, "ascii"));
}

function name(commonName) {
  return sequence(set(sequence(objectIdentifier(OID.commonName), utf8String(commonName))));
}

function extension(oid, critical, value) {
  return sequence(objectIdentifier(oid), ...(critical ? [booleanTrue()] : []), octetString(value));
}

function ipv4Bytes(address) {
  if (!net.isIPv4(address)) {
    throw new Error(`Direccion IPv4 invalida para el certificado: ${address}`);
  }
  return Buffer.from(address.split(".").map(Number));
}

function subjectAltName({ ipAddresses, dnsNames }) {
  return sequence(
    ...dnsNames.map((dnsName) => der(0x82, Buffer.from(dnsName, "ascii"))),
    ...ipAddresses.map((address) => der(0x87, ipv4Bytes(address)))
  );
}

/**
 * Genera clave y certificado autofirmado, ambos en PEM.
 * `ipAddresses` son las IPv4 por las que el celular va a entrar al servidor.
 */
function generateSelfSignedCertificate({
  commonName = "LifibaV3",
  ipAddresses = [],
  dnsNames = ["localhost"],
  validityDays = DEFAULT_VALIDITY_DAYS,
  now = new Date()
} = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  // Un dia hacia atras: el reloj del celular puede estar apenas atrasado.
  const notBefore = new Date(now.getTime() - DAY_MS);
  const notAfter = new Date(now.getTime() + validityDays * DAY_MS);
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const signatureAlgorithm = sequence(objectIdentifier(OID.ecdsaWithSha256));
  const subject = name(commonName);

  const tbsCertificate = sequence(
    der(0xa0, integer(2)),
    integer(serial),
    signatureAlgorithm,
    subject,
    sequence(time(notBefore), time(notAfter)),
    subject,
    publicKey.export({ type: "spki", format: "der" }),
    der(
      0xa3,
      sequence(
        extension(OID.basicConstraints, true, sequence(booleanTrue())),
        // digitalSignature (bit 0) + keyCertSign (bit 5): se firma a si mismo.
        extension(OID.keyUsage, true, bitString(Buffer.from([0x84]), 2)),
        extension(OID.extKeyUsage, false, sequence(objectIdentifier(OID.serverAuth))),
        extension(OID.subjectAltName, false, subjectAltName({ ipAddresses, dnsNames }))
      )
    )
  );

  const signature = crypto.sign("sha256", tbsCertificate, privateKey);
  const certificate = sequence(tbsCertificate, signatureAlgorithm, bitString(signature));
  const base64Lines = certificate.toString("base64").match(/.{1,64}/g).join("\n");

  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${base64Lines}\n-----END CERTIFICATE-----\n`,
    notAfter: notAfter.toISOString()
  };
}

module.exports = { generateSelfSignedCertificate };
