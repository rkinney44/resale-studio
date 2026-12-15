// Minimal types for the two pure JavaScript/WASM packages used to make JPEG display copies of HEIC photos on the server.
declare module "heic-decode" {
  type Decoded = { width: number; height: number; data: Uint8ClampedArray | Uint8Array };
  function decode(input: { buffer: ArrayBufferLike | Uint8Array }): Promise<Decoded>;
  export default decode;
}
declare module "jpeg-js" {
  export function encode(img: { data: Uint8Array | Buffer; width: number; height: number }, quality?: number): { data: Buffer; width: number; height: number };
}
