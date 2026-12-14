const BLOCKED_SUFFIXES = new Set([
  "internal", "local", "localhost", "localdomain", "lan", "home.arpa",
  "test", "invalid", "onion",
]);

// Public wildcard-DNS services can point any name at loopback, private, or
// link-local addresses. They have no legitimate use as a market evidence host.
const REBINDING_SUFFIXES = [
  "sslip.io", "nip.io", "xip.io", "localtest.me", "lvh.me", "vcap.me", "traefik.me",
];

function hasBlockedSuffix(host: string, suffix: string) {
  return host === suffix || host.endsWith("." + suffix);
}

export function isPublicHttpsUrl(value: string) {
  const match = /^https:\/\/([a-z0-9.-]+)(?:[/?][^\x00-\x20\x7f]*)?$/i.exec(value);
  if (!match || value.includes("#") || value.includes("\\")) return false;
  const host = match[1].toLowerCase();
  const labels = host.split(".");
  const suffix = labels.at(-1) ?? "";
  if (labels.length < 2 || !/^[a-z]{2,63}$/.test(suffix)) return false;
  if ([...BLOCKED_SUFFIXES].some(blocked => hasBlockedSuffix(host, blocked))) return false;
  if (labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  // Reject every IPv4 literal, including shortened and integer forms, rather
  // than trying to enumerate private, loopback, link-local, and reserved blocks.
  if (labels.every(label => /^\d+$/.test(label))) return false;
  return !REBINDING_SUFFIXES.some(blocked => hasBlockedSuffix(host, blocked));
}
