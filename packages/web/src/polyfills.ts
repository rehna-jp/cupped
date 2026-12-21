import { Buffer } from "buffer";

// web3.js / Anchor expect Node globals in the browser bundle.
const g = globalThis as any;
if (!g.Buffer) g.Buffer = Buffer;
if (!g.global) g.global = globalThis;
