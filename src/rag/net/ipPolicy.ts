import ipaddr from 'ipaddr.js'

/**
 * Which IP addresses the platform may connect to on a client's behalf. Only globally routable unicast addresses pass:
 * loopback, private, link-local (incl. 169.254.169.254 cloud metadata), carrier-grade NAT (incl. 100.100.100.200),
 * multicast, broadcast, reserved, unique-local IPv6 (incl. fd00:ec2::254), 6to4, Teredo and NAT64 are all rejected.
 * IPv4-mapped IPv6 (::ffff:a.b.c.d) is unwrapped and judged as IPv4.
 */

export type IpVerdict = { allowed: true; address: string; family: 4 | 6 } | { allowed: false; reason: string }

export function checkIp(raw: string): IpVerdict {
  if (!ipaddr.isValid(raw)) return { allowed: false, reason: 'not an IP address' }
  // process() unwraps IPv4-mapped IPv6 addresses into IPv4.
  const addr = ipaddr.process(raw)
  const range = addr.range()
  if (range !== 'unicast') return { allowed: false, reason: `${range} address` }
  return { allowed: true, address: addr.toString(), family: addr.kind() === 'ipv4' ? 4 : 6 }
}
