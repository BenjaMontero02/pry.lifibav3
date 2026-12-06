import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const layout = require("./photo-layout.js");

// A4 de la HP DeskJet 2130: 3 mm a los costados y arriba, 14,5 mm abajo.
const A4_HP = { width: 595.29, height: 841.89, imageable: [8.4, 41.04, 586.89, 833.49] };

function applyMatrix([a, b, c, d, e, f], [x, y]) {
  return [a * x + c * y + e, b * x + d * y + f];
}

// JPEG mínimo con SOF0 y, si se pide, orientación EXIF (big endian).
function fakeJpeg({ width, height, components = 3, orientation = null }) {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (orientation) {
    const tiff = Buffer.alloc(8 + 2 + 12 + 4);
    tiff.write("MM", 0, "latin1");
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0112, 10);
    tiff.writeUInt16BE(3, 12);
    tiff.writeUInt32BE(1, 14);
    tiff.writeUInt16BE(orientation, 18);
    const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
    const header = Buffer.from([0xff, 0xe1, 0, 0]);
    header.writeUInt16BE(body.length + 2, 2);
    parts.push(header, body);
  }
  const sof = Buffer.alloc(2 + 2 + 6 + components * 3);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(8 + components * 3, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = components;
  parts.push(sof, Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9]));
  return Buffer.concat(parts);
}

describe("photo layout", () => {
  it("lee tamaños de papel y área imprimible del PPD", () => {
    const { defaultPageSize, sizes } = layout.parsePpdPageSizes(
      [
        "*DefaultPageSize: A4",
        '*ImageableArea A4/A4: "8.40 41.04 586.89 833.49"',
        '*es.ImageableArea A4/A4: ""',
        '*PaperDimension A4/A4: "595.29 841.89"',
        '*PaperDimension 4x6.Photo/4x6 in./10x15 cm: "288.00 432.00"'
      ].join("\n")
    );
    expect(defaultPageSize).toBe("A4");
    expect(sizes.get("A4")).toEqual(A4_HP);
    expect(sizes.get("4x6.Photo")).toEqual({ width: 288, height: 432, imageable: [0, 0, 288, 432] });
  });

  it("decodifica PPD en UTF-8 aunque declaren Latin-1", () => {
    expect(layout.decodePpd(Buffer.from("*es.OutputMode best/Óptima: \"\"", "utf8"))).toContain("Óptima");
    expect(layout.decodePpd(Buffer.from("Máximo", "latin1"))).toBe("Máximo");
  });

  it("deja márgenes iguales en los cuatro lados", () => {
    expect(layout.printableBox(A4_HP, "even")).toMatchObject({ x: 41.04, y: 41.04 });
    const minimal = layout.printableBox(A4_HP, "minimal");
    expect(minimal.x).toBeCloseTo(8.4);
    expect(minimal.y).toBeCloseTo(41.04);
  });

  it("centra la foto entera y la gira si es apaisada en papel vertical", () => {
    const placement = layout.computePlacement({
      paper: A4_HP,
      image: { width: 3000, height: 2000, orientation: 1 },
      scaling: "fit"
    });
    expect(placement.rotate).toBe(true);
    const { x, y, width, height } = placement.rect;
    // Márgenes simétricos en la hoja.
    expect(x).toBeCloseTo(A4_HP.width - (x + width));
    expect(y).toBeCloseTo(A4_HP.height - (y + height));
    expect(x).toBeGreaterThanOrEqual(41.04 - 1e-9);
    expect(y).toBeGreaterThanOrEqual(41.04 - 1e-9);
    // El borde de arriba de la foto (v = 1) queda a la derecha de la hoja.
    const [topLeftX] = applyMatrix(placement.matrix, [0, 1]);
    const [topRightX] = applyMatrix(placement.matrix, [1, 1]);
    expect(topLeftX).toBeCloseTo(x + width);
    expect(topRightX).toBeCloseTo(x + width);
  });

  it("llenar cubre toda el área y recorta lo que sobra", () => {
    const placement = layout.computePlacement({
      paper: A4_HP,
      image: { width: 2000, height: 3000, orientation: 1 },
      scaling: "fill"
    });
    expect(placement.clip).toBe(true);
    expect(placement.rect.width).toBeGreaterThanOrEqual(placement.box.width - 1e-9);
    expect(placement.rect.height).toBeGreaterThanOrEqual(placement.box.height - 1e-9);
  });

  it("respeta la orientación EXIF de la cámara", () => {
    const info = layout.readJpegInfo(fakeJpeg({ width: 4000, height: 3000, orientation: 6 }));
    expect(info).toMatchObject({ width: 4000, height: 3000, components: 3, orientation: 6 });
    // Orientación 6: la foto se ve vertical, entra en A4 sin girar la hoja.
    const placement = layout.computePlacement({ paper: A4_HP, image: info, scaling: "fit" });
    expect(placement.rotate).toBe(false);
    // Los cuatro vértices de la imagen caen sobre el rectángulo calculado.
    const corners = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1]
    ].map((point) => applyMatrix(placement.matrix, point));
    const xs = corners.map(([px]) => px);
    const ys = corners.map(([, py]) => py);
    expect(Math.min(...xs)).toBeCloseTo(placement.rect.x);
    expect(Math.max(...ys)).toBeCloseTo(placement.rect.y + placement.rect.height);
    // La fila de arriba del archivo (v = 1) queda a la derecha al rotar 90° horario.
    expect(applyMatrix(placement.matrix, [0.5, 1])[0]).toBeCloseTo(placement.rect.x + placement.rect.width);
  });

  it("declara el perfil de color de la foto como ICCBased", () => {
    const jpeg = fakeJpeg({ width: 30, height: 20 });
    const info = { ...layout.readJpegInfo(jpeg), icc: Buffer.from("perfil") };
    const placement = layout.computePlacement({ paper: A4_HP, image: info, scaling: "fit" });
    const text = layout.buildPhotoPdf({ jpeg, info, paper: A4_HP, placement }).toString("latin1");
    expect(text).toContain("/ColorSpace [/ICCBased 6 0 R]");
    expect(text).toContain("<< /N 3 /Alternate /DeviceRGB /Length 6 >>");
  });

  it("arma un PDF válido con el JPEG adentro", () => {
    const jpeg = fakeJpeg({ width: 30, height: 20 });
    const info = layout.readJpegInfo(jpeg);
    const placement = layout.computePlacement({ paper: A4_HP, image: info, scaling: "fit" });
    const pdf = layout.buildPhotoPdf({ jpeg, info, paper: A4_HP, placement });
    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("/MediaBox [0 0 595.29 841.89]");
    expect(text).toContain("/Filter /DCTDecode");
    const startxref = Number(text.match(/startxref\n(\d+)/)[1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
    // Cada entrada del xref apunta a su objeto.
    const offsets = [...text.matchAll(/^(\d{10}) 00000 n $/gm)].map((match) => Number(match[1]));
    offsets.forEach((offset, index) => expect(text.slice(offset).startsWith(`${index + 1} 0 obj`)).toBe(true));
  });

  it("la corrección de centrado corre la foto sin sacarla del área imprimible", () => {
    const image = { width: 3000, height: 4000, orientation: 1 };
    const base = layout.computePlacement({ paper: A4_HP, image, scaling: "fit", marginMode: "minimal" });
    const mm = 72 / 25.4;

    // 2 mm a la derecha y 3 mm hacia arriba de la hoja (y negativo).
    const moved = layout.computePlacement({
      paper: A4_HP,
      image,
      scaling: "fit",
      marginMode: "minimal",
      offsetMm: { x: 2, y: -3 }
    });
    const center = (rect) => [rect.x + rect.width / 2, rect.y + rect.height / 2];
    expect(center(moved.rect)[0] - center(base.rect)[0]).toBeCloseTo(2 * mm);
    expect(center(moved.rect)[1] - center(base.rect)[1]).toBeCloseTo(3 * mm);

    // Hacia abajo la HP no tiene lugar (14,5 mm sin imprimir): la foto se achica, no se corta.
    for (const offsetMm of [{ x: 0, y: 5 }, { x: -10, y: 0 }, { x: 15, y: 15 }]) {
      for (const marginMode of ["minimal", "even"]) {
        const { rect, box } = layout.computePlacement({ paper: A4_HP, image, scaling: "fit", marginMode, offsetMm });
        const [llx, lly, urx, ury] = A4_HP.imageable;
        expect(box.x).toBeGreaterThanOrEqual(llx - 1e-6);
        expect(box.y).toBeGreaterThanOrEqual(lly - 1e-6);
        expect(box.x + box.width).toBeLessThanOrEqual(urx + 1e-6);
        expect(box.y + box.height).toBeLessThanOrEqual(ury + 1e-6);
        expect(rect.width).toBeGreaterThan(0);
      }
    }

    // Sin corrección (o con basura) queda igual que siempre.
    expect(layout.printableBox(A4_HP, "minimal", { x: "abc" })).toEqual(layout.printableBox(A4_HP, "minimal"));
  });

  it("usa la primera orientación EXIF si el archivo trae más de un bloque", () => {
    const first = fakeJpeg({ width: 4000, height: 3000, orientation: 6 });
    const second = fakeJpeg({ width: 4000, height: 3000, orientation: 3 });
    // SOI + EXIF(6) seguido del EXIF(3) y el resto del segundo archivo.
    const exifEnd = 4 + first.readUInt16BE(4);
    const merged = Buffer.concat([first.subarray(0, exifEnd), second.subarray(2)]);
    expect(layout.readJpegInfo(merged).orientation).toBe(6);
  });
});
