'use strict';

/**
 * Pure-JS Protocol Buffers wire encoder/decoder for Blizzard's official
 * s2clientprotocol (sc2api.proto & common.proto).
 * Zero external dependencies — works offline on air-gapped LANs.
 */

const Race = {
  NoRace: 0,
  Terran: 1,
  Zerg: 2,
  Protoss: 3,
  Random: 4,
};

const RaceName = {
  0: 'NoRace',
  1: 'Terran',
  2: 'Zerg',
  3: 'Protoss',
  4: 'Random',
};

const PlayerType = {
  Participant: 1,
  Computer: 2,
  Observer: 3,
};

const Difficulty = {
  VeryEasy: 1,
  Easy: 2,
  Medium: 3,
  MediumHard: 4,
  Hard: 5,
  Harder: 6,
  VeryHard: 7,
  CheatVision: 8,
  CheatMoney: 9,
  CheatInsane: 10,
};

const Status = {
  launched: 1,
  init_game: 2,
  in_game: 3,
  in_replay: 4,
  ended: 5,
  quit: 6,
  unknown: 99,
};

const StatusName = {
  1: 'launched',
  2: 'init_game',
  3: 'in_game',
  4: 'in_replay',
  5: 'ended',
  6: 'quit',
  99: 'unknown',
};

const Result = {
  Victory: 1,
  Defeat: 2,
  Tie: 3,
  Undecided: 4,
};

const ResultName = {
  1: 'Victory',
  2: 'Defeat',
  3: 'Tie',
  4: 'Undecided',
};

const CreateGameError = {
  1: 'MissingMap',
  2: 'InvalidMapPath',
  3: 'InvalidMapData',
  4: 'InvalidMapName',
  5: 'InvalidMapHandle',
  6: 'MissingPlayerSetup',
  7: 'InvalidPlayerSetup',
  8: 'MultiplayerUnsupported',
};

const JoinGameError = {
  1: 'MissingParticipation',
  2: 'InvalidObservedPlayerId',
  3: 'MissingOptions',
  4: 'MissingPorts',
  5: 'GameFull',
  6: 'LaunchError',
  7: 'FeatureUnsupported',
  8: 'NoSpaceForUser',
  9: 'MapDoesNotExist',
  10: 'CannotOpenMap',
  11: 'ChecksumError',
  12: 'NetworkError',
  13: 'OtherError',
};

const StartReplayError = {
  1: 'MissingReplay',
  2: 'InvalidReplayPath',
  3: 'InvalidReplayData',
  4: 'InvalidMapData',
  5: 'InvalidObservedPlayerId',
  6: 'MissingOptions',
  7: 'LaunchError',
};

const ReplayInfoError = {
  1: 'MissingReplay',
  2: 'InvalidReplayPath',
  3: 'InvalidReplayData',
  4: 'ParsingError',
  5: 'DownloadError',
};

// --- Low-level Protobuf Wire Primitives ---

function encodeVarint(value) {
  let v = BigInt(value);
  if (v < 0n) {
    // 64-bit two's complement for negative int32/int64
    v = BigInt.asUintN(64, v);
  }
  const bytes = [];
  while (v > 0x7fn) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeTag(fieldNumber, wireType) {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function fieldVarint(fieldNumber, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.concat([encodeTag(fieldNumber, 0), encodeVarint(value)]);
}

function fieldBool(fieldNumber, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  return fieldVarint(fieldNumber, value ? 1 : 0);
}

function fieldBytes(fieldNumber, buf) {
  if (buf === undefined || buf === null) return Buffer.alloc(0);
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(data.length), data]);
}

function fieldString(fieldNumber, str) {
  if (str === undefined || str === null) return Buffer.alloc(0);
  return fieldBytes(fieldNumber, Buffer.from(String(str), 'utf8'));
}

function fieldFloat(fieldNumber, value) {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const b = Buffer.alloc(4);
  b.writeFloatLE(Number(value), 0);
  return Buffer.concat([encodeTag(fieldNumber, 5), b]);
}

function fieldMessage(fieldNumber, encodedBuf) {
  if (encodedBuf === undefined || encodedBuf === null) return Buffer.alloc(0);
  return fieldBytes(fieldNumber, encodedBuf);
}

function decodeVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: Number(result), next: pos };
    }
    shift += 7n;
  }
  throw new Error('Truncated varint in protobuf payload');
}

function parseFields(buf) {
  const fields = [];
  let offset = 0;
  while (offset < buf.length) {
    const tag = decodeVarint(buf, offset);
    offset = tag.next;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x7;

    if (wireType === 0) {
      const val = decodeVarint(buf, offset);
      offset = val.next;
      fields.push({ fieldNumber, wireType, value: val.value });
    } else if (wireType === 1) {
      const slice = buf.subarray(offset, offset + 8);
      offset += 8;
      fields.push({ fieldNumber, wireType, value: slice });
    } else if (wireType === 2) {
      const len = decodeVarint(buf, offset);
      offset = len.next;
      const slice = buf.subarray(offset, offset + len.value);
      offset += len.value;
      fields.push({ fieldNumber, wireType, value: slice });
    } else if (wireType === 5) {
      const slice = buf.subarray(offset, offset + 4);
      offset += 4;
      fields.push({ fieldNumber, wireType, value: slice });
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType} at offset ${offset}`);
    }
  }
  return fields;
}

// --- SC2 Request Encoders ---

function encodeLocalMap({ mapPath, mapData }) {
  return Buffer.concat([
    mapPath !== undefined ? fieldString(1, mapPath) : Buffer.alloc(0),
    mapData !== undefined ? fieldBytes(2, mapData) : Buffer.alloc(0),
  ]);
}

function encodePlayerSetup({ type, race, difficulty, playerName }) {
  return Buffer.concat([
    fieldVarint(1, type),
    race !== undefined ? fieldVarint(2, race) : Buffer.alloc(0),
    difficulty !== undefined ? fieldVarint(3, difficulty) : Buffer.alloc(0),
    playerName ? fieldString(4, playerName) : Buffer.alloc(0),
  ]);
}

function encodePortSet({ gamePort, basePort }) {
  return Buffer.concat([
    fieldVarint(1, gamePort),
    fieldVarint(2, basePort),
  ]);
}

function encodeInterfaceOptions({ raw = true, score = true } = {}) {
  return Buffer.concat([
    fieldBool(1, raw),
    fieldBool(2, score),
  ]);
}

function encodeRequestCreateGame({
  localMap,
  battlenetMapName,
  playerSetup = [],
  disableFog = false,
  randomSeed,
  realtime = true,
}) {
  const parts = [];
  if (localMap) {
    parts.push(fieldMessage(1, encodeLocalMap(localMap)));
  } else if (battlenetMapName) {
    parts.push(fieldString(2, battlenetMapName));
  }
  for (const ps of playerSetup) {
    parts.push(fieldMessage(3, encodePlayerSetup(ps)));
  }
  parts.push(fieldBool(4, disableFog));
  if (randomSeed !== undefined && randomSeed !== null) {
    parts.push(fieldVarint(5, randomSeed));
  }
  parts.push(fieldBool(6, realtime));
  return Buffer.concat(parts);
}

function encodeRequestJoinGame({
  race,
  observedPlayerId,
  options = { raw: true, score: true },
  serverPorts,
  clientPorts = [],
  sharedPort,
  playerName,
  hostIp,
}) {
  const parts = [];
  if (observedPlayerId !== undefined && observedPlayerId !== null) {
    parts.push(fieldVarint(2, observedPlayerId));
  } else if (race !== undefined && race !== null) {
    parts.push(fieldVarint(1, race));
  }
  parts.push(fieldMessage(3, encodeInterfaceOptions(options)));
  if (serverPorts) {
    parts.push(fieldMessage(4, encodePortSet(serverPorts)));
  }
  for (const cp of clientPorts) {
    parts.push(fieldMessage(5, encodePortSet(cp)));
  }
  if (sharedPort !== undefined && sharedPort !== null) {
    parts.push(fieldVarint(6, sharedPort));
  }
  if (playerName) {
    parts.push(fieldString(7, playerName));
  }
  if (hostIp) {
    parts.push(fieldString(8, hostIp));
  }
  return Buffer.concat(parts);
}

function encodeRequestStartReplay({
  replayPath,
  replayData,
  mapData,
  observedPlayerId = 0,
  options = { raw: false, score: true },
  disableFog = false,
  realtime = false,
  recordReplay,
}) {
  const parts = [];
  if (replayPath) parts.push(fieldString(1, replayPath));
  if (replayData) parts.push(fieldBytes(5, replayData));
  if (mapData) parts.push(fieldBytes(6, mapData));
  parts.push(fieldVarint(2, observedPlayerId));
  parts.push(fieldMessage(3, encodeInterfaceOptions(options)));
  parts.push(fieldBool(4, disableFog));
  parts.push(fieldBool(7, realtime));
  if (recordReplay !== undefined) parts.push(fieldBool(8, recordReplay));
  return Buffer.concat(parts);
}

function encodeRequestStep({ count = 1 } = {}) {
  return fieldVarint(1, Math.max(1, count | 0));
}

function encodeRequestReplayInfo({ replayPath, replayData, downloadData } = {}) {
  const parts = [];
  if (replayPath) parts.push(fieldString(1, replayPath));
  if (replayData) parts.push(fieldBytes(2, replayData));
  if (downloadData !== undefined) parts.push(fieldBool(3, downloadData));
  return Buffer.concat(parts);
}

function encodeObserverAction({ cameraMove } = {}) {
  const parts = [];
  if (cameraMove && typeof cameraMove.x === 'number' && typeof cameraMove.y === 'number') {
    const pt2d = Buffer.concat([fieldFloat(1, cameraMove.x), fieldFloat(2, cameraMove.y)]);
    const cmParts = [fieldMessage(1, pt2d)];
    if (typeof cameraMove.distance === 'number') {
      cmParts.push(fieldFloat(2, cameraMove.distance));
    }
    parts.push(fieldMessage(2, Buffer.concat(cmParts)));
  }
  return Buffer.concat(parts);
}

function encodeRequestObserverAction({ actions = [] } = {}) {
  const parts = [];
  for (const act of actions) {
    parts.push(fieldMessage(1, encodeObserverAction(act)));
  }
  return Buffer.concat(parts);
}

function encodeRequest(payload, id) {
  const parts = [];
  if (payload.createGame) {
    parts.push(fieldMessage(1, encodeRequestCreateGame(payload.createGame)));
  } else if (payload.joinGame) {
    parts.push(fieldMessage(2, encodeRequestJoinGame(payload.joinGame)));
  } else if (payload.startReplay) {
    parts.push(fieldMessage(4, encodeRequestStartReplay(payload.startReplay)));
  } else if (payload.leaveGame) {
    parts.push(fieldMessage(5, Buffer.alloc(0)));
  } else if (payload.quit) {
    parts.push(fieldMessage(8, Buffer.alloc(0)));
  } else if (payload.gameInfo) {
    parts.push(fieldMessage(9, Buffer.alloc(0)));
  } else if (payload.observation) {
    const obsParts = [];
    if (payload.observation.disableFog) obsParts.push(fieldBool(1, true));
    if (payload.observation.gameLoop !== undefined) {
      obsParts.push(fieldVarint(2, payload.observation.gameLoop));
    }
    parts.push(fieldMessage(10, Buffer.concat(obsParts)));
  } else if (payload.step) {
    parts.push(fieldMessage(12, encodeRequestStep(payload.step)));
  } else if (payload.saveReplay) {
    parts.push(fieldMessage(15, Buffer.alloc(0)));
  } else if (payload.replayInfo) {
    parts.push(fieldMessage(16, encodeRequestReplayInfo(payload.replayInfo)));
  } else if (payload.ping) {
    parts.push(fieldMessage(19, Buffer.alloc(0)));
  } else if (payload.obsAction) {
    parts.push(fieldMessage(21, encodeRequestObserverAction(payload.obsAction)));
  }
  if (id !== undefined && id !== null) {
    parts.push(fieldVarint(97, id));
  }
  return Buffer.concat(parts);
}

// --- SC2 Response Decoders ---

function decodeResponseCreateGame(buf) {
  const out = {};
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) {
      out.error = f.value;
      out.errorName = CreateGameError[f.value] || `Error(${f.value})`;
    } else if (f.fieldNumber === 2) {
      out.errorDetails = f.value.toString('utf8');
    }
  }
  return out;
}

function decodeResponseJoinGame(buf) {
  const out = {};
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) out.playerId = f.value;
    else if (f.fieldNumber === 2) {
      out.error = f.value;
      out.errorName = JoinGameError[f.value] || `Error(${f.value})`;
    } else if (f.fieldNumber === 3) {
      out.errorDetails = f.value.toString('utf8');
    }
  }
  return out;
}

function decodeResponsePing(buf) {
  const out = {};
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) out.gameVersion = f.value.toString('utf8');
    else if (f.fieldNumber === 2) out.dataVersion = f.value.toString('utf8');
    else if (f.fieldNumber === 3) out.dataBuild = f.value;
    else if (f.fieldNumber === 4) out.baseBuild = f.value;
  }
  return out;
}

function decodePlayerResult(buf) {
  const out = {};
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) out.playerId = f.value;
    else if (f.fieldNumber === 2) {
      out.result = f.value;
      out.resultName = ResultName[f.value] || 'Undecided';
    }
  }
  return out;
}

function decodePoint(buf) {
  const out = { x: 0, y: 0 };
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1 && Buffer.isBuffer(f.value) && f.value.length === 4) out.x = f.value.readFloatLE(0);
    else if (f.fieldNumber === 2 && Buffer.isBuffer(f.value) && f.value.length === 4) out.y = f.value.readFloatLE(0);
  }
  return out;
}

function decodeRawUnit(buf) {
  const u = { owner: 0, unitType: 0, buildProgress: 1, orders: [] };
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 4) u.unitType = f.value;
    else if (f.fieldNumber === 5) u.owner = f.value;
    else if (f.fieldNumber === 9 && Buffer.isBuffer(f.value) && f.value.length === 4) {
      u.buildProgress = f.value.readFloatLE(0);
    } else if (f.fieldNumber === 22) {
      let abilityId = 0;
      let progress = 0;
      for (const ofield of parseFields(f.value)) {
        if (ofield.fieldNumber === 1) abilityId = ofield.value;
        else if (ofield.fieldNumber === 4 && Buffer.isBuffer(ofield.value) && ofield.value.length === 4) {
          progress = ofield.value.readFloatLE(0);
        }
      }
      if (abilityId) u.orders.push({ abilityId, progress });
    }
  }
  return u;
}

function decodeObservationRaw(buf) {
  const out = { camera: null, units: [], upgradeIds: [] };
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) {
      for (const pf of parseFields(f.value)) {
        if (pf.fieldNumber === 2) out.camera = decodePoint(pf.value);
        else if (pf.fieldNumber === 3) out.upgradeIds.push(pf.value);
      }
    } else if (f.fieldNumber === 2) {
      out.units.push(decodeRawUnit(f.value));
    }
  }
  return out;
}

function decodeObservationSummary(buf) {
  const out = { gameLoop: 0, rawData: null };
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 5) out.rawData = decodeObservationRaw(f.value);
    else if (f.fieldNumber === 9) out.gameLoop = f.value;
  }
  return out;
}

function decodeResponseGameInfo(buf) {
  const out = { mapName: '', playerInfo: [] };
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) out.mapName = f.value.toString('utf8');
    else if (f.fieldNumber === 3) {
      const p = {};
      for (const pf of parseFields(f.value)) {
        if (pf.fieldNumber === 1) p.playerId = pf.value;
        else if (pf.fieldNumber === 2) p.type = pf.value;
        else if (pf.fieldNumber === 3) p.raceRequested = RaceName[pf.value] || 'Random';
        else if (pf.fieldNumber === 4) p.raceActual = RaceName[pf.value] || 'Random';
        else if (pf.fieldNumber === 6) p.playerName = pf.value.toString('utf8');
      }
      out.playerInfo.push(p);
    }
  }
  return out;
}

function decodeResponseObservation(buf) {
  const out = { playerResult: [], gameLoop: 0, rawData: null };
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 3) {
      const obs = decodeObservationSummary(f.value);
      out.gameLoop = obs.gameLoop;
      out.rawData = obs.rawData;
    } else if (f.fieldNumber === 4) {
      out.playerResult.push(decodePlayerResult(f.value));
    }
  }
  return out;
}

function decodeResponseSaveReplay(buf) {
  const out = { data: null };
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) out.data = Buffer.from(f.value);
  }
  return out;
}

function decodeResponseStartReplay(buf) {
  const out = {};
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) {
      out.error = f.value;
      out.errorName = StartReplayError[f.value] || `Error(${f.value})`;
    } else if (f.fieldNumber === 2) {
      out.errorDetails = f.value.toString('utf8');
    }
  }
  return out;
}

function decodeResponseStep(buf) {
  const out = {};
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) out.simulationLoop = f.value;
  }
  return out;
}

function decodeResponseReplayInfo(buf) {
  const out = {};
  for (const f of parseFields(buf)) {
    if (f.fieldNumber === 1) out.mapName = f.value.toString('utf8');
    else if (f.fieldNumber === 2) out.localMapPath = f.value.toString('utf8');
    else if (f.fieldNumber === 4) out.gameDurationLoops = f.value;
    else if (f.fieldNumber === 5 && Buffer.isBuffer(f.value) && f.value.length === 4) {
      out.gameDurationSeconds = f.value.readFloatLE(0);
    } else if (f.fieldNumber === 6) out.gameVersion = f.value.toString('utf8');
    else if (f.fieldNumber === 7) out.dataBuild = f.value;
    else if (f.fieldNumber === 8) out.baseBuild = f.value;
    else if (f.fieldNumber === 9) {
      out.error = f.value;
      out.errorName = ReplayInfoError[f.value] || `Error(${f.value})`;
    } else if (f.fieldNumber === 10) out.errorDetails = f.value.toString('utf8');
    else if (f.fieldNumber === 11) out.dataVersion = f.value.toString('utf8');
  }
  return out;
}

function decodeResponse(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const out = { errors: [] };
  for (const f of parseFields(data)) {
    switch (f.fieldNumber) {
      case 1:
        out.createGame = decodeResponseCreateGame(f.value);
        break;
      case 2:
        out.joinGame = decodeResponseJoinGame(f.value);
        break;
      case 4:
        out.startReplay = decodeResponseStartReplay(f.value);
        break;
      case 5:
        out.leaveGame = {};
        break;
      case 8:
        out.quit = {};
        break;
      case 9:
        out.gameInfo = decodeResponseGameInfo(f.value);
        break;
      case 10:
        out.observation = decodeResponseObservation(f.value);
        break;
      case 12:
        out.step = decodeResponseStep(f.value);
        break;
      case 15:
        out.saveReplay = decodeResponseSaveReplay(f.value);
        break;
      case 16:
        out.replayInfo = decodeResponseReplayInfo(f.value);
        break;
      case 19:
        out.ping = decodeResponsePing(f.value);
        break;
      case 21:
        out.obsAction = {};
        break;
      case 97:
        out.id = f.value;
        break;
      case 98:
        out.errors.push(f.value.toString('utf8'));
        break;
      case 99:
        out.status = f.value;
        out.statusName = StatusName[f.value] || `unknown(${f.value})`;
        break;
      default:
        break;
    }
  }
  return out;
}

module.exports = {
  Race,
  RaceName,
  PlayerType,
  Difficulty,
  Status,
  StatusName,
  Result,
  ResultName,
  StartReplayError,
  ReplayInfoError,
  encodeRequest,
  decodeResponse,
  // Exported for unit testing
  encodeVarint,
  decodeVarint,
  parseFields,
  encodeRequestCreateGame,
  encodeRequestJoinGame,
  encodeRequestStartReplay,
  encodeRequestStep,
  encodeRequestReplayInfo,
  encodeRequestObserverAction,
};
