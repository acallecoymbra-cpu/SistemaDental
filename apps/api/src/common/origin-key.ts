import { isIPv4, isIPv6 } from 'node:net';

/**
 * Llave de una conexión para los límites por origen (auditoría 2026-12-22, AUD-03). Una sola
 * conexión IPv6 dispone de todo un bloque /64, así que se cuenta por bloque y no por dirección.
 * Una IPv4 escrita como IPv6 (`::ffff:1.2.3.4`) cuenta como la IPv4.
 */
export function originKey(ip: string | undefined): string | undefined {
  const address = ip?.split('%')[0];
  if (!address || !isIPv6(address)) {
    return address || undefined;
  }
  const mapped = /^::ffff:([\d.]+)$/i.exec(address)?.[1];
  if (mapped && isIPv4(mapped)) {
    return mapped;
  }
  const [head = '', tail] = address.split('::');
  const groups = (part: string) =>
    part.split(':').flatMap((g) => (g === '' ? [] : g.includes('.') ? ['0', '0'] : [g]));
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const zeros = Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => '0');
  const network = [...left, ...zeros, ...right].slice(0, 4);
  return `${network.map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
