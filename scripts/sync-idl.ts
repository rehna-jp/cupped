// Copies the production IDL built by Anchor into the web/server SDK package.
// Run after `anchor build`.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const src = path.join(root, "target/idl/cupped.json");
const dst = path.join(root, "packages/sdk/src/idl/cupped.json");
const idl = JSON.parse(fs.readFileSync(src, "utf8"));
for (const forbidden of ["test_finish_match", "test_set_round"]) {
  if (idl.instructions.some((ix: any) => ix.name === forbidden)) {
    throw new Error(`refusing to sync test-only instruction ${forbidden}`);
  }
}
fs.writeFileSync(dst, JSON.stringify(idl, null, 2));
console.log(`synced IDL (${idl.instructions.length} instructions) -> ${path.relative(root, dst)}`);
