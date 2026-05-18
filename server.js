// =========================================================
// DURAK ONLINE SERVER
// Node.js + Express + Socket.IO
// Autoritativer Server: Spieler können den Spielzustand nicht frei ändern.
// =========================================================

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingTimeout: 20000,
  pingInterval: 8000
});

app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const rooms = new Map();

const SUITS = ["♠", "♥", "♦", "♣"];
const RANKS = ["6", "7", "8", "9", "10", "J", "Q", "K", "A"];
const VALUE = Object.fromEntries(RANKS.map((r, i) => [r, i]));

function roomCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));
  return code;
}

function makeDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ id: `${rank}${suit}-${crypto.randomBytes(2).toString("hex")}`, rank, suit });
    }
  }
  return shuffle(deck);
}

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function canBeat(attack, defend, trump) {
  if (!attack || !defend) return false;
  if (attack.suit === defend.suit) return VALUE[defend.rank] > VALUE[attack.rank];
  return defend.suit === trump && attack.suit !== trump;
}

function visibleRanks(table) {
  const set = new Set();
  for (const p of table) {
    if (p.attack) set.add(p.attack.rank);
    if (p.defense) set.add(p.defense.rank);
  }
  return set;
}

function sanitizeCard(c) {
  return c ? { id: c.id, rank: c.rank, suit: c.suit } : null;
}

function sanitizeRoom(room, socketId) {
  const idx = room.players.findIndex(p => p.socketId === socketId);
  const players = room.players.map((p, i) => ({
    id: p.id,
    name: p.name,
    connected: p.connected,
    handCount: p.hand.length,
    you: i === idx,
    role: i === room.attacker ? "Angreifer" : i === room.defender ? "Verteidiger" : ""
  }));

  return {
    code: room.code,
    phase: room.phase,
    message: room.message,
    log: room.log.slice(-50),
    players,
    you: idx,
    attacker: room.attacker,
    defender: room.defender,
    turn: room.turn,
    trumpSuit: room.trumpSuit,
    trumpCard: sanitizeCard(room.trumpCard),
    deckCount: room.deck.length,
    discardCount: room.discard.length,
    table: room.table.map(p => ({ attack: sanitizeCard(p.attack), defense: sanitizeCard(p.defense) })),
    hand: idx >= 0 ? room.players[idx].hand.map(sanitizeCard) : [],
    winner: room.winner,
    loser: room.loser,
    defenderLimit: room.defenderLimit
  };
}

function emitRoom(room) {
  for (const p of room.players) {
    if (p.socketId) io.to(p.socketId).emit("state", sanitizeRoom(room, p.socketId));
  }
}

function log(room, msg) {
  room.log.push({ t: Date.now(), msg });
  if (room.log.length > 80) room.log.shift();
}

function drawToSix(room, order) {
  for (const i of order) {
    const player = room.players[i];
    while (player.hand.length < 6 && room.deck.length > 0) {
      player.hand.push(room.deck.shift());
    }
  }
}

function lowestTrumpIndex(hand, trumpSuit) {
  let best = Infinity;
  for (const c of hand) {
    if (c.suit === trumpSuit) best = Math.min(best, VALUE[c.rank]);
  }
  return best;
}

function chooseFirstAttacker(room) {
  const a = lowestTrumpIndex(room.players[0].hand, room.trumpSuit);
  const b = lowestTrumpIndex(room.players[1].hand, room.trumpSuit);
  if (a === Infinity && b === Infinity) return crypto.randomInt(2);
  if (a === b) return crypto.randomInt(2);
  return a < b ? 0 : 1;
}

function checkEnd(room) {
  if (room.deck.length > 0) return false;

  const empty = room.players.map(p => p.hand.length === 0);
  if (empty[0] && empty[1]) {
    // Kein Unentschieden-Modus: bei gleichzeitig leerer Hand gewinnt der erfolgreiche Verteidiger.
    room.winner = room.lastSuccessfulDefender ?? room.defender ?? 0;
    room.loser = 1 - room.winner;
    room.phase = "ended";
    room.turn = null;
    room.message = `${room.players[room.winner].name} gewinnt. ${room.players[room.loser].name} ist Durak.`;
    log(room, room.message);
    return true;
  }

  if (empty[0] || empty[1]) {
    room.winner = empty[0] ? 0 : 1;
    room.loser = 1 - room.winner;
    room.phase = "ended";
    room.turn = null;
    room.message = `${room.players[room.winner].name} gewinnt. ${room.players[room.loser].name} ist Durak.`;
    log(room, room.message);
    return true;
  }
  return false;
}

function startGame(room) {
  const deck = makeDeck();
  room.players[0].hand = deck.splice(0, 6);
  room.players[1].hand = deck.splice(0, 6);
  room.trumpCard = deck[deck.length - 1];
  room.trumpSuit = room.trumpCard.suit;
  room.deck = deck;
  room.discard = [];
  room.table = [];
  room.phase = "attack";
  room.attacker = chooseFirstAttacker(room);
  room.defender = 1 - room.attacker;
  room.turn = room.attacker;
  room.defenderLimit = room.players[room.defender].hand.length;
  room.winner = null;
  room.loser = null;
  room.lastSuccessfulDefender = null;
  room.message = `${room.players[room.attacker].name} greift an. Trumpf ist ${room.trumpSuit}.`;
  log(room, "Neues Spiel gestartet.");
  log(room, room.message);
}

function findCard(hand, id) {
  const idx = hand.findIndex(c => c.id === id);
  return idx === -1 ? null : { card: hand[idx], idx };
}

function activeRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return null;
  return rooms.get(code) || null;
}

function playerIndex(room, socket) {
  return room.players.findIndex(p => p.socketId === socket.id);
}

function createRoom(name, socket) {
  const code = roomCode();
  const room = {
    code,
    phase: "waiting",
    message: "Warte auf zweiten Spieler.",
    players: [
      { id: crypto.randomUUID(), socketId: socket.id, name: name || "Spieler 1", connected: true, hand: [] }
    ],
    table: [],
    deck: [],
    discard: [],
    trumpCard: null,
    trumpSuit: null,
    attacker: null,
    defender: null,
    turn: null,
    defenderLimit: 6,
    log: [],
    winner: null,
    loser: null,
    lastSuccessfulDefender: null
  };
  rooms.set(code, room);
  socket.data.roomCode = code;
  log(room, `${room.players[0].name} hat den Raum erstellt.`);
  return room;
}

function joinRoom(code, name, socket) {
  const room = rooms.get((code || "").toUpperCase());
  if (!room) throw new Error("Raum nicht gefunden.");
  if (room.players.length >= 2) throw new Error("Raum ist voll.");
  room.players.push({ id: crypto.randomUUID(), socketId: socket.id, name: name || "Spieler 2", connected: true, hand: [] });
  socket.data.roomCode = room.code;
  log(room, `${room.players[1].name} ist beigetreten.`);
  startGame(room);
  return room;
}

io.on("connection", socket => {
  socket.emit("hello", { ok: true });

  socket.on("createRoom", ({ name } = {}) => {
    try {
      const room = createRoom(String(name || "").slice(0, 24), socket);
      socket.join(room.code);
      emitRoom(room);
    } catch (err) {
      socket.emit("errorMessage", err.message);
    }
  });

  socket.on("joinRoom", ({ code, name } = {}) => {
    try {
      const room = joinRoom(code, String(name || "").slice(0, 24), socket);
      socket.join(room.code);
      emitRoom(room);
    } catch (err) {
      socket.emit("errorMessage", err.message);
    }
  });

  socket.on("reconnectRoom", ({ code, name } = {}) => {
    try {
      const room = rooms.get((code || "").toUpperCase());
      if (!room) throw new Error("Raum nicht mehr aktiv.");
      const free = room.players.findIndex(p => !p.connected || !p.socketId);
      if (free === -1) throw new Error("Kein freier Spielerplatz in diesem Raum.");
      room.players[free].socketId = socket.id;
      room.players[free].connected = true;
      if (name) room.players[free].name = String(name).slice(0, 24);
      socket.data.roomCode = room.code;
      socket.join(room.code);
      log(room, `${room.players[free].name} ist wieder verbunden.`);
      emitRoom(room);
    } catch (err) {
      socket.emit("errorMessage", err.message);
    }
  });

  socket.on("attack", ({ cardId } = {}) => {
    const room = activeRoom(socket);
    if (!room || room.phase === "ended") return;
    const idx = playerIndex(room, socket);
    if (idx !== room.attacker || room.turn !== idx) return socket.emit("errorMessage", "Du bist gerade nicht am Angriff.");
    if (room.table.length >= Math.min(6, room.defenderLimit)) return socket.emit("errorMessage", "Mehr Karten dürfen in diesem Angriff nicht gelegt werden.");

    const found = findCard(room.players[idx].hand, cardId);
    if (!found) return socket.emit("errorMessage", "Karte nicht gefunden.");

    const ranks = visibleRanks(room.table);
    if (room.table.length > 0 && !ranks.has(found.card.rank)) {
      return socket.emit("errorMessage", "Nachlegen geht nur mit einem Rang, der bereits auf dem Tisch liegt.");
    }

    room.players[idx].hand.splice(found.idx, 1);
    room.table.push({ attack: found.card, defense: null });
    room.phase = "defend";
    room.turn = room.defender;
    room.message = `${room.players[idx].name} legt ${found.card.rank}${found.card.suit}.`;
    log(room, room.message);
    emitRoom(room);
  });

  socket.on("defend", ({ attackCardId, defenseCardId } = {}) => {
    const room = activeRoom(socket);
    if (!room || room.phase !== "defend") return;
    const idx = playerIndex(room, socket);
    if (idx !== room.defender || room.turn !== idx) return socket.emit("errorMessage", "Du bist gerade nicht am Verteidigen.");

    const pair = room.table.find(p => p.attack.id === attackCardId && !p.defense);
    if (!pair) return socket.emit("errorMessage", "Diese Angriffskarte kann nicht verteidigt werden.");

    const found = findCard(room.players[idx].hand, defenseCardId);
    if (!found) return socket.emit("errorMessage", "Verteidigungskarte nicht gefunden.");
    if (!canBeat(pair.attack, found.card, room.trumpSuit)) {
      return socket.emit("errorMessage", "Diese Karte schlägt den Angriff nicht.");
    }

    room.players[idx].hand.splice(found.idx, 1);
    pair.defense = found.card;
    room.message = `${room.players[idx].name} schlägt mit ${found.card.rank}${found.card.suit}.`;
    log(room, room.message);

    const allBeaten = room.table.length > 0 && room.table.every(p => p.defense);
    room.turn = allBeaten ? room.attacker : room.defender;
    room.phase = allBeaten ? "attack" : "defend";
    emitRoom(room);
  });

  socket.on("transfer", ({ cardId } = {}) => {
    const room = activeRoom(socket);
    if (!room || room.phase !== "defend") return;
    const idx = playerIndex(room, socket);
    if (idx !== room.defender || room.turn !== idx) return socket.emit("errorMessage", "Du kannst gerade nicht schieben.");

    const unbeaten = room.table.filter(p => !p.defense);
    if (unbeaten.length !== 1 || room.table.length !== 1) {
      return socket.emit("errorMessage", "Schieben ist nur direkt auf den ersten einzelnen Angriff möglich.");
    }

    const found = findCard(room.players[idx].hand, cardId);
    if (!found) return socket.emit("errorMessage", "Karte nicht gefunden.");
    if (found.card.rank !== unbeaten[0].attack.rank) {
      return socket.emit("errorMessage", "Zum Schieben brauchst du denselben Rang.");
    }

    const newDefender = room.attacker;
    if (room.table.length + 1 > Math.min(6, room.players[newDefender].hand.length)) {
      return socket.emit("errorMessage", "Der neue Verteidiger hat nicht genug Karten für die Übergabe.");
    }

    room.players[idx].hand.splice(found.idx, 1);
    room.table.push({ attack: found.card, defense: null });
    room.attacker = idx;
    room.defender = newDefender;
    room.defenderLimit = room.players[newDefender].hand.length;
    room.turn = newDefender;
    room.phase = "defend";
    room.message = `${room.players[idx].name} schiebt mit ${found.card.rank}${found.card.suit}.`;
    log(room, room.message);
    emitRoom(room);
  });

  socket.on("take", () => {
    const room = activeRoom(socket);
    if (!room || room.phase !== "defend") return;
    const idx = playerIndex(room, socket);
    if (idx !== room.defender) return socket.emit("errorMessage", "Nur der Verteidiger kann nehmen.");

    const collected = [];
    for (const p of room.table) {
      if (p.attack) collected.push(p.attack);
      if (p.defense) collected.push(p.defense);
    }
    room.players[idx].hand.push(...collected);
    room.table = [];
    drawToSix(room, [room.attacker, room.defender]);
    if (checkEnd(room)) return emitRoom(room);

    room.phase = "attack";
    room.turn = room.attacker;
    room.defender = 1 - room.attacker;
    room.defenderLimit = room.players[room.defender].hand.length;
    room.message = `${room.players[idx].name} nimmt. ${room.players[room.attacker].name} greift weiter an.`;
    log(room, room.message);
    emitRoom(room);
  });

  socket.on("finishDefense", () => {
    const room = activeRoom(socket);
    if (!room || room.phase !== "attack") return;
    const idx = playerIndex(room, socket);
    if (idx !== room.defender) return socket.emit("errorMessage", "Nur der Verteidiger kann die erfolgreiche Verteidigung abschließen.");
    if (room.table.length === 0 || !room.table.every(p => p.defense)) {
      return socket.emit("errorMessage", "Es sind noch nicht alle Karten geschlagen.");
    }

    for (const p of room.table) {
      room.discard.push(p.attack, p.defense);
    }
    room.table = [];
    room.lastSuccessfulDefender = idx;

    const oldAttacker = room.attacker;
    const oldDefender = room.defender;
    drawToSix(room, [oldAttacker, oldDefender]);
    if (checkEnd(room)) return emitRoom(room);

    room.attacker = oldDefender;
    room.defender = oldAttacker;
    room.turn = room.attacker;
    room.defenderLimit = room.players[room.defender].hand.length;
    room.phase = "attack";
    room.message = `${room.players[oldDefender].name} hat verteidigt und greift jetzt an.`;
    log(room, room.message);
    emitRoom(room);
  });

  socket.on("newGame", () => {
    const room = activeRoom(socket);
    if (!room || room.players.length !== 2) return;
    startGame(room);
    emitRoom(room);
  });

  socket.on("disconnect", () => {
    const room = activeRoom(socket);
    if (!room) return;
    const idx = playerIndex(room, socket);
    if (idx >= 0) {
      room.players[idx].connected = false;
      room.players[idx].socketId = null;
      log(room, `${room.players[idx].name} ist getrennt.`);
      room.message = "Ein Spieler hat die Verbindung verloren. Er kann dem Raum erneut beitreten.";
      emitRoom(room);
    }

    setTimeout(() => {
      const current = rooms.get(room.code);
      if (!current) return;
      const allGone = current.players.every(p => !p.connected);
      if (allGone) rooms.delete(room.code);
    }, 10 * 60 * 1000);
  });
});

server.listen(PORT, () => {
  console.log(`Durak Online läuft auf Port ${PORT}`);
});
