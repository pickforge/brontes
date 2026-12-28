/** Names that hold keys, logins or browser data. They never leave the machine. */
const SECRET_NAMES = new Set([
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".gcloud", "gcloud", ".password-store", ".mozilla", ".pickforge",
  ".netrc", ".npmrc", ".pypirc", ".pgpass", ".git-credentials", ".vault-token", "credentials", "credentials.json", "auth.json",
  "login data", "cookies", "cookies.sqlite", "key4.db", "logins.json", "local state", "keyrings", "key.properties",
]);
const SECRET_PATTERNS = [
  /^\.env(?:\..+)?$/,
  /\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx|age|gpg|ovpn|tfstate)$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/,
  /^(?:secrets?|service[-_]?account.*)\.(?:json|ya?ml|toml|txt|env)$/,
];
const PLAIN_ENV = /^\.env\.(?:example|sample|template)$/;
/** Hidden names that carry no secrets and that agents need. */
const PLAIN_HIDDEN = new Set([".github", ".agents", ".gitignore", ".gitattributes", ".editorconfig", ".vscode", ".nvmrc", ".fvmrc"]);

export function isSecretName(raw: string): boolean {
  const name = raw.toLowerCase();
  return SECRET_NAMES.has(name) || (!PLAIN_ENV.test(name) && SECRET_PATTERNS.some((pattern) => pattern.test(name)));
}

/** For reading by another machine: hidden names stay closed too, because tools keep logins there. */
export function isClosedName(raw: string): boolean {
  if (isSecretName(raw)) return true;
  return raw.startsWith(".") && !PLAIN_HIDDEN.has(raw.toLowerCase()) && !PLAIN_ENV.test(raw.toLowerCase());
}
