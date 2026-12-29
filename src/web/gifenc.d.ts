declare module "gifenc" {
  type Palette = number[][];
  export function quantize(data: Uint8ClampedArray, colors: number): Palette;
  export function nearestColorIndex(palette: Palette, pixel: number[]): number;
  export function applyPalette(data: Uint8ClampedArray, palette: Palette): Uint8Array;
  export function GIFEncoder(): {
    writeFrame(
      pixels: Uint8Array,
      width: number,
      height: number,
      options: { palette?: Palette; delay: number; transparent?: boolean; transparentIndex?: number; dispose?: number },
    ): void;
    finish(): void;
    bytes(): Uint8Array<ArrayBuffer>;
  };
}
