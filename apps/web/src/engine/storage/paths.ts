// The root the engine's virtual file system is mounted at. Every record the
// backends persist uses vault-absolute paths (`/vault/...`); a backend strips
// this prefix before touching OPFS or IndexedDB, so a browser vault has the same
// layout as a desktop vault (the plan's §2).
export const ROOT = "/vault";
