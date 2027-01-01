// Test-only minimal Node fs typing (the project intentionally avoids pulling in @types/node).
declare module 'node:fs' {
  export function readFileSync(path: string | URL): Uint8Array;
}
