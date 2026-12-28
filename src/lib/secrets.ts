// A signing secret must come from the environment. A built-in fallback would let
// anyone who reads the source mint valid sessions.
export function requireSecret(name: string): string {
  const value = process.env[name];
  if (!value || value.length < 32) {
    throw new Error(`${name} must be set in the environment (at least 32 characters)`);
  }
  return value;
}
