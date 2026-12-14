// Compile-time signature of the .mjs entry used by the offline TypeScript tests.
// It is not a separate runtime entry point.
export const issuer: string;
export const authorizationEndpoint: string;
export const tokenEndpoint: string;
export const jwksEndpoint: string;
export const callbackUri: string;
export const callbackPath: string;
export const callbackPort: number;
export const planScopes: readonly string[];
export const issuerClient: (value: unknown) => boolean;

type Handshake = { state: string; nonce: string; verifier: string };
type Callback = Readonly<{ kind: 'ignore' | 'declined' | 'uncertain' }>
  | Readonly<{ kind: 'code'; code: string; client: string }>;
type Receiver = { outcome: Promise<Callback>; close(): void };
type Proof = { issuerIdentityVerified: true; planGrantObserved: boolean };

export function isCleanRegistrationEnv(env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[], platform: string): boolean;
export function authorizationUrl(host: string, handshake: Handshake): URL;
export function classifyCallback(path: string, currentState: string): Callback;
export function createLoopbackReceiver(state: string, options?: { port?: number; deadline?: number }):
  Promise<Receiver & { port: number }>;
export const readProviderJwks: () => Promise<unknown>;
export function exchangeCode(code: string, verifier: string, client: string): Promise<unknown>;
export function validatedSubject(jwt: unknown, keys: unknown, options: { client: string; nonce: string; now?: number }): string;
export function maskedGrant(reply: unknown, keys: unknown, options: { client: string; nonce: string }): Proof;
export function clientFingerprint(client: string): string;
export function runRegistrationProbe(options: {
  store: {
    claim(): { host: string };
    beforeExchange(facts: { host: string; client: string }): void;
    note(stage: 'declined' | 'observed', facts: { host: string } | ({ host: string; client: string } & Proof)): void;
  };
  openOfficial(url: URL): Promise<void>;
  listen?: (state: string) => Promise<Receiver>;
  exchange?: (code: string, verifier: string, client: string) => Promise<unknown>;
  readKeys?: () => Promise<unknown>;
}): Promise<Readonly<{ status: 'held' | 'declined' }>
  | Readonly<{ status: 'observed'; clientFingerprint: string } & Proof>>;
