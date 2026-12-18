declare module 'mupdf' {
  export class Matrix {
    static scale(sx: number, sy: number): unknown;
  }

  export class ColorSpace {
    static DeviceRGB: unknown;
  }

  export class Pixmap {
    asPNG(): Uint8Array;
    destroy(): void;
  }

  export class Page {
    toPixmap(
      matrix: unknown,
      colorSpace: unknown,
      alpha: boolean,
      showExtras: boolean,
    ): Pixmap;
    toStructuredText(options?: string): { asText(): string };
    destroy(): void;
  }

  export class Document {
    static openDocument(data: Buffer | Uint8Array, magic: string): Document;
    countPages(): number;
    loadPage(index: number): Page;
    destroy(): void;
  }
}
