/**
 * Guards outgoing requests a workspace can trigger (webhooks, media URLs).
 * With several users on one server, a URL like http://169.254.169.254/ or
 * http://localhost:6379/ would let a tenant probe the host's private network.
 *
 * - Link-local / cloud metadata addresses are always refused.
 * - Loopback and private ranges are refused unless private URLs are allowed
 *   (instance setting; on by default so local integrations keep working).
 */
const dns = require('dns').promises;
const net = require('net');

const alwaysBlocked = new net.BlockList();
alwaysBlocked.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local incl. cloud metadata
alwaysBlocked.addSubnet('0.0.0.0', 8, 'ipv4');
alwaysBlocked.addSubnet('fe80::', 10, 'ipv6');
alwaysBlocked.addAddress('::', 'ipv6');

const privateRanges = new net.BlockList();
privateRanges.addSubnet('127.0.0.0', 8, 'ipv4');
privateRanges.addSubnet('10.0.0.0', 8, 'ipv4');
privateRanges.addSubnet('172.16.0.0', 12, 'ipv4');
privateRanges.addSubnet('192.168.0.0', 16, 'ipv4');
privateRanges.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
privateRanges.addAddress('::1', 'ipv6');
privateRanges.addSubnet('fc00::', 7, 'ipv6');

function classify(address) {
    let ip = address;
    let family = net.isIP(ip) === 6 ? 'ipv6' : 'ipv4';
    // IPv4-mapped IPv6 (::ffff:127.0.0.1)
    const mapped = family === 'ipv6' && /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) { ip = mapped[1]; family = 'ipv4'; }
    if (alwaysBlocked.check(ip, family)) return 'blocked';
    if (privateRanges.check(ip, family)) return 'private';
    return 'public';
}

/**
 * Throws if the URL is not http(s) or resolves to an address that is not allowed.
 * @returns {Promise<URL>}
 */
async function assertSafeUrl(rawUrl, { allowPrivate = false } = {}) {
    let url;
    try {
        url = new URL(String(rawUrl || '').trim());
    } catch (_) {
        throw new Error('Invalid URL');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('URL must use http or https');
    if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed');

    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses;
    if (net.isIP(host)) {
        addresses = [host];
    } else {
        try {
            addresses = (await dns.lookup(host, { all: true })).map(a => a.address);
        } catch (_) {
            throw new Error(`Could not resolve host ${host}`);
        }
    }
    for (const addr of addresses) {
        const kind = classify(addr);
        if (kind === 'blocked') throw new Error('URL points to a link-local or metadata address, which is not allowed');
        if (kind === 'private' && !allowPrivate) {
            throw new Error('URL points to a private network address. An instance admin can allow private URLs in Admin settings.');
        }
    }
    return url;
}

module.exports = { assertSafeUrl, classify };
