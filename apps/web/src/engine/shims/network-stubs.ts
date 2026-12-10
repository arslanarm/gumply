// Not reachable in the spike: remote-image import and serving files from disk.

function unavailable(name: string): never {
  throw new Error(`${name} is not available in the spike worker`);
}

export const BlockList = class {
  addSubnet(): void {
    // Remote-image import is unreachable in the spike; the guard list is inert.
  }
  addAddress(): void {
    // Inert, as above.
  }
  check(): boolean {
    return false;
  }
};

export function isIP(): number {
  return 0;
}

export function lookup(): void {
  unavailable("dns.lookup");
}

export function createServer(): void {
  unavailable("http.createServer");
}

const stub = {
  request: () => unavailable("http.request"),
  get: () => unavailable("http.get"),
  createServer,
};

export default stub;
