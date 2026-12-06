// Arma la hoja a imprimir: un PDF del tamaño exacto del papel con la foto
// centrada y márgenes parejos.
//
// Si se le manda la foto suelta a CUPS, la ajusta al área imprimible que
// declara el driver, que no es simétrica (en las HP el margen de abajo es
// bastante más grande que el de arriba): la foto queda corrida. Acá se usa el
// mayor margen de cada lado para los dos lados opuestos (o para los cuatro), se
// centra la foto, se la gira si aprovecha mejor el papel y se respeta la
// orientación EXIF. El PDF lleva el JPEG original sin recomprimir.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MARGIN_MODES = ["even", "minimal"];
// Cambia cuando cambia cómo se arma el PDF: invalida las hojas ya guardadas.
const SHEET_FORMAT_VERSION = 3;
const POINTS_PER_MM = 72 / 25.4;
// Corrección de centrado por impresora: hasta dónde se puede correr la foto.
const MAX_OFFSET_MM = 15;

// --- PPD: tamaños de papel y área imprimible ---------------------------------

function parsePpdPageSizes(ppdText) {
  const sizes = new Map();
  let defaultPageSize = null;
  const entry = (name) => {
    if (!sizes.has(name)) sizes.set(name, {});
    return sizes.get(name);
  };
  for (const line of String(ppdText || "").split(/\r?\n/)) {
    const def = line.match(/^\*DefaultPageSize:\s*(\S+)/);
    if (def) {
      defaultPageSize = def[1];
      continue;
    }
    const dimension = line.match(/^\*PaperDimension\s+([^/:\s]+)(?:\/[^:]*)?:\s*"([^"]+)"/);
    if (dimension) {
      const [width, height] = dimension[2].trim().split(/\s+/).map(Number);
      if (width > 0 && height > 0) Object.assign(entry(dimension[1]), { width, height });
      continue;
    }
    const area = line.match(/^\*ImageableArea\s+([^/:\s]+)(?:\/[^:]*)?:\s*"([^"]+)"/);
    if (area) {
      const values = area[2].trim().split(/\s+/).map(Number);
      if (values.length === 4 && values.every(Number.isFinite)) entry(area[1]).imageable = values;
    }
  }
  const complete = new Map();
  for (const [name, size] of sizes) {
    if (size.width && size.height) {
      complete.set(name, { width: size.width, height: size.height, imageable: size.imageable || [0, 0, size.width, size.height] });
    }
  }
  return { defaultPageSize, sizes: complete };
}

// El texto del PPD: los de CUPS modernos vienen en UTF-8 aunque declaren
// ISOLatin1; si no es UTF-8 válido se lee como Latin-1.
function decodePpd(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return buffer.toString("latin1");
  }
}

function readPpdText(printerName) {
  const ppdPath = `/etc/cups/ppd/${printerName}.ppd`;
  if (!fs.existsSync(ppdPath)) return null;
  return decodePpd(fs.readFileSync(ppdPath));
}

// --- JPEG: tamaño, canales, orientación EXIF y perfil de color ----------------

function readExifOrientation(segment) {
  // segment arranca en "Exif\0\0".
  const tiff = 6;
  if (segment.length < tiff + 8) return 1;
  const little = segment.toString("latin1", tiff, tiff + 2) === "II";
  const u16 = (offset) => (little ? segment.readUInt16LE(offset) : segment.readUInt16BE(offset));
  const u32 = (offset) => (little ? segment.readUInt32LE(offset) : segment.readUInt32BE(offset));
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > segment.length) return 1;
  const count = u16(ifd);
  for (let index = 0; index < count; index += 1) {
    const entryOffset = ifd + 2 + index * 12;
    if (entryOffset + 12 > segment.length) break;
    if (u16(entryOffset) === 0x0112) {
      const value = u16(entryOffset + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function readJpegInfo(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw new Error("El archivo no es un JPEG.");
  }
  const info = { width: 0, height: 0, components: 0, orientation: 1, adobe: false, icc: null };
  const iccChunks = [];
  let exifSeen = false;
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const length = buffer.readUInt16BE(offset + 2);
    const start = offset + 4;
    const end = offset + 2 + length;
    if (end > buffer.length) break;
    const segment = buffer.subarray(start, end);
    if (marker === 0xe1 && segment.toString("latin1", 0, 6) === "Exif\0\0") {
      // Vale el primer bloque EXIF, como en cualquier visor: algunos programas
      // dejan un segundo bloque viejo más adelante.
      if (!exifSeen) info.orientation = readExifOrientation(segment);
      exifSeen = true;
    } else if (marker === 0xe2 && segment.toString("latin1", 0, 12) === "ICC_PROFILE\0" && segment.length > 14) {
      iccChunks.push({ sequence: segment[12], data: segment.subarray(14) });
    } else if (marker === 0xee && segment.toString("latin1", 0, 5) === "Adobe") {
      info.adobe = true;
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      info.bits = segment[0];
      info.height = segment.readUInt16BE(1);
      info.width = segment.readUInt16BE(3);
      info.components = segment[5];
    }
    offset = end;
  }
  if (!info.width || !info.height || info.bits !== 8 || ![1, 3, 4].includes(info.components)) {
    throw new Error("No se pudo leer el tamaño de la foto.");
  }
  if (iccChunks.length > 0) {
    info.icc = Buffer.concat(iccChunks.sort((a, b) => a.sequence - b.sequence).map((chunk) => chunk.data));
  }
  return info;
}

// --- Ubicación de la foto en la hoja ------------------------------------------

// Matrices afines de PDF [a b c d e f]: x' = a·x + c·y + e, y' = b·x + d·y + f.
// Coordenadas normalizadas con y hacia arriba.
const EXIF_MATRICES = {
  1: [1, 0, 0, 1, 0, 0],
  2: [-1, 0, 0, 1, 1, 0],
  3: [-1, 0, 0, -1, 1, 1],
  4: [1, 0, 0, -1, 0, 1],
  5: [0, -1, -1, 0, 1, 1],
  6: [0, -1, 1, 0, 0, 1],
  7: [0, 1, 1, 0, 0, 0],
  8: [0, 1, -1, 0, 1, 0]
};
const ROTATE_CLOCKWISE = [0, -1, 1, 0, 0, 1];

// Aplica primero `first` y después `second`.
function compose(second, first) {
  const [a2, b2, c2, d2, e2, f2] = second;
  const [a1, b1, c1, d1, e1, f1] = first;
  return [
    a2 * a1 + c2 * b1,
    b2 * a1 + d2 * b1,
    a2 * c1 + c2 * d1,
    b2 * c1 + d2 * d1,
    a2 * e1 + c2 * f1 + e2,
    b2 * e1 + d2 * f1 + f2
  ];
}

// Corrección de centrado en milímetros ({ x: hacia la derecha, y: hacia abajo
// de la hoja impresa }) pasada a puntos de PDF, con y hacia arriba.
function offsetToPoints(offsetMm) {
  const clamp = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    return Math.max(-MAX_OFFSET_MM, Math.min(MAX_OFFSET_MM, number));
  };
  return { dx: clamp(offsetMm?.x) * POINTS_PER_MM, dy: -clamp(offsetMm?.y) * POINTS_PER_MM };
}

// Área donde va la foto: el papel menos el margen más grande de cada par de
// lados opuestos ("minimal") o el más grande de los cuatro ("even").
//
// Con corrección de centrado el área se corre entera esa distancia y, si hace
// falta, se achica para no salirse de lo que la impresora puede imprimir: así
// la foto nunca queda cortada de un lado.
function printableBox(paper, marginMode = "even", offsetMm = null) {
  const [llx, lly, urx, ury] = paper.imageable;
  const { dx, dy } = offsetToPoints(offsetMm);
  let marginX = Math.max(llx - dx, paper.width - urx + dx, 0);
  let marginY = Math.max(lly - dy, paper.height - ury + dy, 0);
  if (marginMode !== "minimal") {
    marginX = Math.max(marginX, marginY);
    marginY = marginX;
  }
  return {
    x: marginX + dx,
    y: marginY + dy,
    width: paper.width - 2 * marginX,
    height: paper.height - 2 * marginY
  };
}

function computePlacement({ paper, image, scaling = "fit", marginMode = "even", offsetMm = null }) {
  const box = printableBox(paper, marginMode, offsetMm);
  if (box.width <= 0 || box.height <= 0) throw new Error("El papel no tiene área imprimible.");

  const swapsAxes = image.orientation >= 5;
  let displayWidth = swapsAxes ? image.height : image.width;
  let displayHeight = swapsAxes ? image.width : image.height;

  // Foto apaisada en papel vertical (o al revés): se gira para aprovechar la hoja.
  const imageLandscape = displayWidth > displayHeight;
  const boxLandscape = box.width > box.height;
  const rotate = displayWidth !== displayHeight && box.width !== box.height && imageLandscape !== boxLandscape;
  if (rotate) [displayWidth, displayHeight] = [displayHeight, displayWidth];

  const scaleFor = scaling === "fill" ? Math.max : Math.min;
  const scale = scaleFor(box.width / displayWidth, box.height / displayHeight);
  const width = displayWidth * scale;
  const height = displayHeight * scale;
  const x = box.x + (box.width - width) / 2;
  const y = box.y + (box.height - height) / 2;

  let matrix = EXIF_MATRICES[image.orientation] || EXIF_MATRICES[1];
  if (rotate) matrix = compose(ROTATE_CLOCKWISE, matrix);
  matrix = compose([width, 0, 0, height, x, y], matrix);

  return { box, rotate, matrix, rect: { x, y, width, height }, clip: scaling === "fill" };
}

// --- PDF ----------------------------------------------------------------------

function formatNumber(value) {
  const rounded = Math.round(value * 10000) / 10000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function buildPhotoPdf({ jpeg, info, paper, placement }) {
  const parts = [];
  const offsets = [];
  let length = 0;
  const push = (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "latin1");
    parts.push(buffer);
    length += buffer.length;
  };
  const object = (number, header, stream) => {
    offsets[number] = length;
    push(`${number} 0 obj\n${header}\n`);
    if (stream) {
      push("stream\n");
      push(stream);
      push("\nendstream\n");
    }
    push("endobj\n");
  };

  const deviceSpace = { 1: "/DeviceGray", 3: "/DeviceRGB", 4: "/DeviceCMYK" }[info.components];
  const hasIcc = Boolean(info.icc && info.icc.length > 0);
  // El perfil de color de la foto (Display P3 en las del iPhone) va como
  // [/ICCBased ref]; con la referencia suelta macOS no dibuja la imagen.
  const colorSpace = hasIcc ? "[/ICCBased 6 0 R]" : deviceSpace;
  // Los JPEG CMYK de Adobe guardan los valores invertidos.
  const decode = info.components === 4 && info.adobe ? " /Decode [1 0 1 0 1 0 1 0]" : "";

  const { box, matrix, clip } = placement;
  const lines = ["q"];
  if (clip) lines.push(`${[box.x, box.y, box.width, box.height].map(formatNumber).join(" ")} re W n`);
  lines.push(`${matrix.map(formatNumber).join(" ")} cm`, "/Im0 Do", "Q");
  const content = `${lines.join("\n")}\n`;
  const contentBuffer = Buffer.from(content, "latin1");

  push("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  object(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${formatNumber(paper.width)} ${formatNumber(paper.height)}] ` +
      "/Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>"
  );
  object(4, `<< /Length ${contentBuffer.length} >>`, contentBuffer);
  object(
    5,
    `<< /Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} /ColorSpace ${colorSpace} ` +
      `/BitsPerComponent 8 /Filter /DCTDecode${decode} /Length ${jpeg.length} >>`,
    jpeg
  );
  const objectCount = hasIcc ? 6 : 5;
  if (hasIcc) {
    object(6, `<< /N ${info.components} /Alternate ${deviceSpace} /Length ${info.icc.length} >>`, info.icc);
  }

  const xrefOffset = length;
  push(`xref\n0 ${objectCount + 1}\n0000000000 65535 f \n`);
  for (let number = 1; number <= objectCount; number += 1) {
    push(`${String(offsets[number]).padStart(10, "0")} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(parts);
}

// --- Armado de la hoja para una impresora --------------------------------------

function resolvePaper(ppdText, pageSizeName) {
  if (!ppdText) return null;
  const { defaultPageSize, sizes } = parsePpdPageSizes(ppdText);
  const name = pageSizeName || defaultPageSize;
  return (name && sizes.get(name)) || null;
}

// Escribe en cacheDir el PDF de la hoja (uno por foto y ajustes de papel; se
// reutiliza entre copias) y devuelve su ruta.
function writePhotoSheet({ jpegPath, paper, scaling, marginMode, offsetMm = null, cacheDir }) {
  const stats = fs.statSync(jpegPath);
  const { dx, dy } = offsetToPoints(offsetMm);
  const key = JSON.stringify([
    SHEET_FORMAT_VERSION,
    jpegPath,
    stats.size,
    stats.mtimeMs,
    paper,
    scaling,
    marginMode,
    dx,
    dy
  ]);
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  const outputPath = path.join(cacheDir, `${hash}.pdf`);
  if (fs.existsSync(outputPath)) return outputPath;

  const jpeg = fs.readFileSync(jpegPath);
  const info = readJpegInfo(jpeg);
  const placement = computePlacement({ paper, image: info, scaling, marginMode, offsetMm });
  fs.mkdirSync(cacheDir, { recursive: true });
  const partialPath = `${outputPath}.${process.pid}.partial`;
  fs.writeFileSync(partialPath, buildPhotoPdf({ jpeg, info, paper, placement }));
  fs.renameSync(partialPath, outputPath);
  return outputPath;
}

module.exports = {
  MARGIN_MODES,
  MAX_OFFSET_MM,
  parsePpdPageSizes,
  decodePpd,
  readPpdText,
  readJpegInfo,
  printableBox,
  computePlacement,
  buildPhotoPdf,
  resolvePaper,
  writePhotoSheet
};
