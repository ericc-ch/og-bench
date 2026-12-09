// Bun's runtime globals (Bun.spawn, Bun.serve, Bun.sleep) and import.meta.dir.
// The repository root tsconfig sets "types": [], so reference them explicitly
// from this package's own node_modules.
/// <reference types="bun" />
