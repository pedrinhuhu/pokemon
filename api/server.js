const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT || 4173);
const ROOT = __dirname;
const rooms = new Map();

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }

    serveStatic(url.pathname, res);
  } catch (error) {
    sendJson(res, 500, { error: "Erro interno do servidor." });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Kanto 38-0 online em http://127.0.0.1:${PORT}`);
});

async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean);

  if (req.method === "POST" && url.pathname === "/api/rooms") {
    const body = await readJson(req);
    const room = createRoom(body.name);
    broadcast(room);
    sendJson(res, 201, {
      clientId: room.players[0].id,
      role: "player1",
      room: snapshot(room),
    });
    return;
  }

  if (parts[0] === "api" && parts[1] === "rooms" && parts[2]) {
    const room = rooms.get(parts[2].toUpperCase());
    if (!room) {
      sendJson(res, 404, { error: "Sala nao encontrada." });
      return;
    }

    if (req.method === "GET" && parts.length === 3) {
      sendJson(res, 200, { room: snapshot(room) });
      return;
    }

    if (req.method === "GET" && parts[3] === "events") {
      openEvents(req, res, room);
      return;
    }

    if (req.method === "POST" && parts[3] === "join") {
      const body = await readJson(req);
      const joined = joinRoom(room, body.name, Boolean(body.spectator));
      broadcast(room);
      sendJson(res, 200, {
        clientId: joined.id,
        role: joined.role,
        room: snapshot(room),
      });
      return;
    }

    if (req.method === "POST" && parts[3] === "team") {
      const body = await readJson(req);
      const player = room.players.find((entry) => entry.id === body.clientId);
      if (!player) {
        sendJson(res, 403, { error: "Apenas jogadores podem enviar time." });
        return;
      }

      player.team = sanitizeTeam(body.team);
      room.status =
        room.players.length === 2 &&
        room.players.every((entry) => entry.team?.length === 6)
          ? "ready"
          : "draft";
      room.battle = null;
      touch(room);
      broadcast(room);
      sendJson(res, 200, { room: snapshot(room) });
      return;
    }

    if (req.method === "POST" && parts[3] === "battle") {
      const body = await readJson(req);
      const player = room.players.find((entry) => entry.id === body.clientId);
      if (!player) {
        sendJson(res, 403, {
          error: "Apenas jogadores podem iniciar batalha.",
        });
        return;
      }

      if (
        room.players.length < 2 ||
        !room.players.every((entry) => entry.team?.length === 6)
      ) {
        sendJson(res, 409, {
          error: "A batalha precisa de dois times completos.",
        });
        return;
      }

      if (room.battle) {
        sendJson(res, 409, {
          error: "Esta sala ja tem uma batalha finalizada.",
        });
        return;
      }

      room.status = "finished";
      room.battle = sanitizeBattle(body.battle);
      touch(room);
      broadcast(room);
      sendJson(res, 200, { room: snapshot(room) });
      return;
    }
  }

  sendJson(res, 404, { error: "Rota nao encontrada." });
}

function createRoom(name) {
  let code = "";
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));

  const room = {
    code,
    status: "draft",
    players: [
      {
        id: token(),
        name: cleanName(name) || "Treinador 1",
        role: "player1",
        team: null,
      },
    ],
    spectators: [],
    battle: null,
    clients: new Set(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

function joinRoom(room, name, spectator) {
  const shouldSpectate = spectator || room.players.length >= 2;
  const entry = {
    id: token(),
    name:
      cleanName(name) ||
      (shouldSpectate ? "Espectador" : `Treinador ${room.players.length + 1}`),
    role: shouldSpectate ? "spectator" : `player${room.players.length + 1}`,
  };

  if (shouldSpectate) {
    room.spectators.push(entry);
  } else {
    entry.team = null;
    room.players.push(entry);
    room.status = "draft";
  }

  touch(room);
  return entry;
}

function openEvents(req, res, room) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  const client = { res };
  room.clients.add(client);
  writeEvent(res, snapshot(room));

  req.on("close", () => {
    room.clients.delete(client);
  });
}

function broadcast(room) {
  const data = snapshot(room);
  for (const client of room.clients) {
    writeEvent(client.res, data);
  }
}

function writeEvent(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function snapshot(room) {
  return {
    code: room.code,
    status: room.status,
    players: room.players.map((player) => ({
      id: player.id,
      name: player.name,
      role: player.role,
      ready: player.team?.length === 6,
      team: player.team || [],
    })),
    spectators: room.spectators.map((spectator) => ({
      id: spectator.id,
      name: spectator.name,
      role: spectator.role,
    })),
    spectatorCount: room.spectators.length,
    battle: room.battle,
    updatedAt: room.updatedAt,
  };
}

function sanitizeTeam(team) {
  if (!Array.isArray(team)) return [];
  return team.slice(0, 6).map((pokemon) => ({
    id: Number(pokemon.id),
    name: String(pokemon.name || "").slice(0, 40),
    types: Array.isArray(pokemon.types)
      ? pokemon.types.slice(0, 2).map(String)
      : [],
    stats: {
      hp: Number(pokemon.stats?.hp || 1),
      attack: Number(pokemon.stats?.attack || 1),
      defense: Number(pokemon.stats?.defense || 1),
      specialAttack: Number(pokemon.stats?.specialAttack || 1),
      specialDefense: Number(pokemon.stats?.specialDefense || 1),
      speed: Number(pokemon.stats?.speed || 1),
    },
    total: Number(pokemon.total || 1),
    sprite: String(pokemon.sprite || ""),
    art: String(pokemon.art || ""),
    moves: Array.isArray(pokemon.moves) ? pokemon.moves.slice(0, 4) : [],
  }));
}

function sanitizeBattle(battle) {
  return {
    winnerRole: String(battle?.winnerRole || ""),
    winnerName: String(battle?.winnerName || "").slice(0, 40),
    summary: String(battle?.summary || "").slice(0, 160),
    events: Array.isArray(battle?.events) ? battle.events.slice(0, 260) : [],
    createdAt: Date.now(),
  };
}

function cleanName(name) {
  return String(name || "")
    .trim()
    .slice(0, 24);
}

function token() {
  return crypto.randomBytes(12).toString("hex");
}

function touch(room) {
  room.updatedAt = Date.now();
}

function serveStatic(pathname, res) {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(ROOT, safePath));

  if (!filePath.startsWith(ROOT)) {
    sendText(res, 403, "Acesso negado.");
    return;
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      sendText(res, 404, "Arquivo nao encontrado.");
      return;
    }

    res.writeHead(200, {
      "Content-Type":
        mimeTypes[path.extname(filePath)] || "application/octet-stream",
    });
    res.end(content);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function sendText(res, status, text) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 3_000_000) {
        req.destroy();
        reject(new Error("Payload muito grande."));
      }
    });
    req.on("end", () => {
      if (!body) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}
