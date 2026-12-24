import { originKey } from './origin-key';

describe('originKey', () => {
  it('deja la IPv4 como está, también si llega escrita como IPv6', () => {
    expect(originKey('203.0.113.7')).toBe('203.0.113.7');
    expect(originKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });

  it('agrupa las direcciones de un mismo bloque IPv6 /64', () => {
    const key = originKey('2001:db8:1:2::1');
    expect(key).toBe('2001:db8:1:2::/64');
    expect(originKey('2001:0DB8:0001:0002:ffff:1:2:3')).toBe(key);
    expect(originKey('2001:db8:1:2:a:b:192.0.2.1')).toBe(key);
    expect(originKey('2001:db8:1:3::1')).not.toBe(key);
  });

  it('expande bien los ceros abreviados y quita la interfaz', () => {
    expect(originKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(originKey('::1')).toBe('0:0:0:0::/64');
    expect(originKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('sin IP no hay llave', () => {
    expect(originKey(undefined)).toBeUndefined();
    expect(originKey('')).toBeUndefined();
  });
});
