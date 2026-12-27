'use strict';

const dgram = require('dgram');

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;

/**
 * Zero-dependency UPnP IGD (Internet Gateway Device) port mapper.
 * Discovers the local router via SSDP and sends SOAP AddPortMapping / DeletePortMapping
 * requests so hosting works over the internet without manual router setup.
 */

function discoverGatewayLocation(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const targets = [
      'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
      'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
      'urn:schemas-upnp-org:service:WANIPConnection:1',
      'urn:schemas-upnp-org:service:WANPPPConnection:1',
    ];

    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let resolved = false;

    const finish = (loc) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      try { sock.close(); } catch { /* ignore */ }
      resolve(loc);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    sock.on('message', (msg) => {
      const text = msg.toString('utf8');
      const m = /^LOCATION:\s*(.+)$/im.exec(text);
      if (m && m[1]) {
        finish(m[1].trim());
      }
    });

    sock.on('error', () => finish(null));

    sock.bind(0, () => {
      for (const st of targets) {
        const packet = Buffer.from(
          'M-SEARCH * HTTP/1.1\r\n' +
          `HOST: ${SSDP_ADDR}:${SSDP_PORT}\r\n` +
          'MAN: "ssdp:discover"\r\n' +
          'MX: 2\r\n' +
          `ST: ${st}\r\n\r\n`
        );
        try {
          sock.send(packet, 0, packet.length, SSDP_PORT, SSDP_ADDR);
        } catch {
          // ignore
        }
      }
    });
  });
}

async function resolveControlService(locationUrl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const resp = await fetch(locationUrl, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const xml = await resp.text();

    // Find WANIPConnection or WANPPPConnection service block
    const serviceRegex = /<service>([\s\S]*?)<\/service>/gi;
    let match;
    while ((match = serviceRegex.exec(xml)) !== null) {
      const block = match[1];
      const typeMatch = /<serviceType>\s*([^<]+)\s*<\/serviceType>/i.exec(block);
      const ctrlMatch = /<controlURL>\s*([^<]+)\s*<\/controlURL>/i.exec(block);
      if (!typeMatch || !ctrlMatch) continue;
      const serviceType = typeMatch[1].trim();
      if (/WAN(IP|PPP)Connection/i.test(serviceType)) {
        const controlUrl = new URL(ctrlMatch[1].trim(), locationUrl).toString();
        return { serviceType, controlUrl };
      }
    }
    return null;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function soapCall(service, action, bodyXml) {
  const envelope =
    '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    '<s:Body>' +
    `<u:${action} xmlns:u="${service.serviceType}">` +
    bodyXml +
    `</u:${action}>` +
    '</s:Body>' +
    '</s:Envelope>';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const resp = await fetch(service.controlUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPAction: `"${service.serviceType}#${action}"`,
      },
      body: envelope,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, text };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, status: 0, text: err.message || 'Network error' };
  }
}

async function addPortMapping(service, { port, externalPort = port, protocol, internalClient, description = 'DirectLock', leaseSeconds = 3600 }) {
  const body =
    '<NewRemoteHost></NewRemoteHost>' +
    `<NewExternalPort>${externalPort}</NewExternalPort>` +
    `<NewProtocol>${protocol}</NewProtocol>` +
    `<NewInternalPort>${port}</NewInternalPort>` +
    `<NewInternalClient>${internalClient}</NewInternalClient>` +
    '<NewEnabled>1</NewEnabled>' +
    `<NewPortMappingDescription>${description}</NewPortMappingDescription>` +
    `<NewLeaseDuration>${leaseSeconds}</NewLeaseDuration>`;

  const res = await soapCall(service, 'AddPortMapping', body);
  // Some routers reject non-zero lease durations — retry with leaseSeconds = 0 (permanent)
  if (!res.ok && leaseSeconds !== 0) {
    const permanentBody = body.replace(`<NewLeaseDuration>${leaseSeconds}</NewLeaseDuration>`, '<NewLeaseDuration>0</NewLeaseDuration>');
    return soapCall(service, 'AddPortMapping', permanentBody);
  }
  return res;
}

async function deletePortMapping(service, { port, protocol }) {
  const body =
    '<NewRemoteHost></NewRemoteHost>' +
    `<NewExternalPort>${port}</NewExternalPort>` +
    `<NewProtocol>${protocol}</NewProtocol>`;
  return soapCall(service, 'DeletePortMapping', body);
}

/** The router's own address on its outer side, or null. */
async function getExternalIp(service) {
  const res = await soapCall(service, 'GetExternalIPAddress', '');
  return (res.ok && /<NewExternalIPAddress>\s*([\d.]+)\s*</i.exec(res.text)?.[1]) || null;
}

/**
 * Attempts to automatically forward DirectLock ports via UPnP on the local router:
 * - TCP lobbyPort (7780)
 * - TCP & UDP game ports (baseGamePort .. baseGamePort + 9, i.e., 5677-5686)
 */
async function autoForwardPorts({ localIp, lobbyPort = 7780, baseGamePort = 5677, gamePortCount = 10 }) {
  if (!localIp || localIp === '127.0.0.1') {
    return { ok: false, reason: 'Loopback IP cannot be port-forwarded', mapped: [] };
  }

  const location = await discoverGatewayLocation(2500);
  if (!location) {
    return { ok: false, reason: 'No UPnP-enabled router found on this network', mapped: [] };
  }

  const service = await resolveControlService(location);
  if (!service) {
    return { ok: false, reason: 'Router found, but WANIPConnection UPnP service was not exposed', location, mapped: [] };
  }

  const wanted = [{ port: lobbyPort, protocol: 'TCP', desc: 'DirectLock Lobby' }];
  for (let i = 0; i < gamePortCount; i++) {
    const p = baseGamePort + i;
    wanted.push({ port: p, protocol: 'TCP', desc: `DirectLock Match ${p}` });
    wanted.push({ port: p, protocol: 'UDP', desc: `DirectLock Match ${p}` });
  }

  const mapped = [];
  const failed = [];
  for (const item of wanted) {
    const res = await addPortMapping(service, {
      port: item.port,
      protocol: item.protocol,
      internalClient: localIp,
      description: item.desc,
    });
    if (res.ok) {
      mapped.push({ port: item.port, protocol: item.protocol });
    } else {
      failed.push({ port: item.port, protocol: item.protocol, status: res.status });
    }
  }

  return {
    ok: mapped.length > 0 && failed.length === 0,
    partial: mapped.length > 0 && failed.length > 0,
    service,
    location,
    mapped,
    failed,
  };
}

async function removeForwardedPorts(service, mapped = []) {
  if (!service || !mapped.length) return;
  for (const item of mapped) {
    await deletePortMapping(service, item).catch(() => {});
  }
}

module.exports = {
  discoverGatewayLocation,
  resolveControlService,
  addPortMapping,
  deletePortMapping,
  getExternalIp,
  autoForwardPorts,
  removeForwardedPorts,
};
