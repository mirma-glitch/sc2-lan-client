'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { LobbyHost } = require('../src/net/lobbyHost');
const { listObserverInterfaces } = require('../src/sc2/detector');
const { portBlock } = require('./helper/ports');

const PORT = portBlock(__filename);

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', (e) => reject(e), { once: true });
  });
}

function waitForMsg(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
    const onMsg = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve(msg);
      }
    };
    ws.addEventListener('message', onMsg);
  });
}

test('Milestone 1: Lobby password auth, /interface sync, spectators, Referee role assignment, live ping & multi-client PortSet', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc2lan-m1-'));
  const fakeMap = path.join(tmpDir, 'TestArena.SC2Map');
  const interfacesDir = path.join(tmpDir, 'interfaces');
  fs.mkdirSync(interfacesDir, { recursive: true });
  const fakeMod = path.join(interfacesDir, 'ObserverPlus.SC2Interface');
  fs.writeFileSync(fakeMap, Buffer.from('SC2MAP_DATA'));
  fs.writeFileSync(fakeMod, Buffer.from('SC2INTERFACE_MOD_BYTES'));

  const foundMods = listObserverInterfaces(tmpDir);
  assert.ok(foundMods.some((m) => m.name === 'ObserverPlus'));

  const host = new LobbyHost({
    name: 'Pro Series Bo3',
    hostName: 'HostP1',
    hostIp: '127.0.0.1',
    lobbyPort: PORT,
    baseGamePort: PORT + 100,
    password: 'secret-pass',
    lanOnly: true,
    map: {
      name: 'TestArena',
      fileName: 'TestArena.SC2Map',
      relativePath: 'TestArena.SC2Map',
      fullPath: fakeMap,
      size: 11,
    },
    observerInterface: {
      name: 'ObserverPlus',
      fileName: 'ObserverPlus.SC2Interface',
      fullPath: fakeMod,
      size: 22,
    },
    maxPlayers: 2,
  });

  const port = await host.start();
  let wsBad = null;
  let wsP2 = null;
  let wsSpec = null;

  try {
    // 1. Summary & state expose hasPassword=true and never leak plaintext password
    const summary = host.getSummary();
    assert.equal(summary.hasPassword, true);
    assert.equal(summary.observerInterfaceName, 'ObserverPlus');
    assert.equal(JSON.stringify(summary).includes('secret-pass'), false);
    assert.equal(JSON.stringify(host.getState()).includes('secret-pass'), false);

    // 2. HTTP /interface serves the .SC2Interface file
    const modResp = await fetch(`http://127.0.0.1:${port}/interface`);
    assert.equal(modResp.status, 200);
    assert.equal(await modResp.text(), 'SC2INTERFACE_MOD_BYTES');

    // 3. Wrong password is rejected with auth_error
    wsBad = await connectWs(port);
    const authErrP = waitForMsg(wsBad, (m) => m.type === 'auth_error');
    wsBad.send(JSON.stringify({ type: 'hello', name: 'Intruder', password: 'wrong' }));
    const authErr = await authErrP;
    assert.match(authErr.message, /Incorrect lobby password/i);

    // 4. Player 2 joins with correct password -> gets Player slot 1
    wsP2 = await connectWs(port);
    const p2WelcomeP = waitForMsg(wsP2, (m) => m.type === 'welcome');
    wsP2.send(JSON.stringify({ type: 'hello', name: 'GuestP2', password: 'secret-pass', race: 'Terran', hasMap: true }));
    const p2Welcome = await p2WelcomeP;
    assert.equal(p2Welcome.slotIndex, 1);
    assert.equal(p2Welcome.spectatorRole, null);

    // 5. Caster joins with preferRole='caster' -> placed in spectators without stealing player slots
    wsSpec = await connectWs(port);
    const specWelcomeP = waitForMsg(wsSpec, (m) => m.type === 'welcome');
    wsSpec.send(JSON.stringify({ type: 'hello', name: 'CasterOne', password: 'secret-pass', preferRole: 'caster', hasMap: true }));
    const specWelcome = await specWelcomeP;
    assert.equal(specWelcome.slotIndex, null);
    assert.equal(specWelcome.spectatorRole, 'caster');
    assert.equal(host.getState().spectators.length, 1);
    assert.equal(host.getState().spectators[0].role, 'caster');

    // 6. Live lobby_ping -> lobby_pong + ping_report updates roster pingMs
    const pongP = waitForMsg(wsP2, (m) => m.type === 'lobby_pong');
    wsP2.send(JSON.stringify({ type: 'lobby_ping', ts: 12345 }));
    const pong = await pongP;
    assert.equal(pong.ts, 12345);
    wsP2.send(JSON.stringify({ type: 'ping_report', pingMs: 28 }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(host.getState().slots[1].pingMs, 28);

    // 7. Host promotes CasterOne to Referee, then Referee moves GuestP2 to Observer and back to Player 2
    host.assignPeerRole('host', specWelcome.peerId, 'referee');
    assert.equal(host.getState().spectators[0].role, 'referee');

    wsSpec.send(JSON.stringify({ type: 'assign_role', targetPeerId: p2Welcome.peerId, targetRole: 'observer' }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(host.getState().slots[1].type, 'open');
    assert.equal(host.getState().spectators.length, 2);

    wsSpec.send(JSON.stringify({ type: 'assign_role', targetPeerId: p2Welcome.peerId, targetRole: 'player:1' }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(host.getState().slots[1].peerId, p2Welcome.peerId);
    assert.equal(host.getState().spectators.length, 1);

    // 8. Both human players ready up + spectator syncs observer mod -> launch allocates 1v1 PortSet
    //    (prevents SC2 Base98745 "InvalidPlayerSetup: Only 1v1 is supported when using multiple agents")
    host.updateHostSlot({ ready: true });
    wsP2.send(JSON.stringify({ type: 'set_ready', ready: true }));
    wsSpec.send(JSON.stringify({ type: 'interface_synced' }));
    await new Promise((r) => setTimeout(r, 50));

    const launchPayload = host.prepareLaunch();
    assert.equal(launchPayload.portConfig.clientPorts.length, 1);
    assert.equal(launchPayload.slots.filter((s) => s.type === 'human').length, 2);
    assert.equal(launchPayload.observerInterface.name, 'ObserverPlus');
    assert.equal(launchPayload.swapSc2Host, false);
    assert.equal(host.getState().spectators.length, 1);
  } finally {
    try { wsBad?.close(); } catch {}
    try { wsP2?.close(); } catch {}
    try { wsSpec?.close(); } catch {}
    host.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
