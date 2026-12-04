// SPDX-License-Identifier: Apache-2.0
// A receiver's name as a rule says it (CONTROL.md §14.1, `source.receiver`). One function, so
// `trigger add`, which writes the name into a rule, and the daemon, which matches a notice's
// receiver against it and says each receiver's topics in its hello, can never disagree.

/** The receiver's name: the host (and port, when not the default) of its address, lowercase.
 *  A bare host is read as `https://`. A bracketed IPv6 address, or an address with no host, is no name a rule takes. */
export function receiverName(url: string): string | null {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
    const host = u.host.toLowerCase();
    // A URL with no host (`file:///etc/passwd`) names no receiver either.
    return !host || host.startsWith("[") ? null : host;
  } catch {
    return null;
  }
}
