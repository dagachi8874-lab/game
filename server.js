/**
 * 중학교 교실 5라운드 종합 스포츠 그랑프리 - 클라우드 멀티룸 서버
 * - 단일 포트(HTTP + WebSocket 통합)로 Render / Cloudtype / Railway 등의 443 HTTPS/WSS 완벽 지원
 * - 학교 와이파이 AP 격리(기기 간 차단) 및 교실 PC 무설치 문제 100% 해결
 * - 4자리 방 코드(Room Code)로 여러 반 동시 진행 가능
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;

const TEAM_COLORS = [
  "#38bdf8", "#facc15", "#22c55e", "#f97316",
  "#a855f7", "#ec4899", "#14b8a6", "#e11d48",
  "#6366f1", "#84cc16", "#06b6d4", "#f43f5e"
];

const EVENTS = [
  { id: "athletics", round: 1, name: "100m 육상 스프린트", dist: 100, mult: 1, story: "ROUND 1 · 개막전! 스타팅 블록을 박차고 첫 1위를 차지하라!" },
  { id: "swimming", round: 2, name: "50m 자유형 수영", dist: 50, mult: 1, story: "ROUND 2 · 아쿠아틱 센터! 물살을 가르는 폭풍 터치 대결!" },
  { id: "canoe", round: 3, name: "200m 카누 스프린트", dist: 200, mult: 1, story: "ROUND 3 · 호수 경기장! 팀원들의 호흡을 맞춰 노를 저어라!" },
  { id: "hurdles", round: 4, name: "110m 허들 돌파", dist: 110, mult: 1, story: "ROUND 4 · 리듬과 스피드! 3개의 허들을 넘어 선두를 탈환하라!" },
  { id: "relay", round: 5, name: "파이널 4×100m 계주", dist: 100, mult: 2, story: "FINAL ROUND (점수 2배!) · 마지막 바통에 역전이 걸려있다!" }
];

const RANK_POINTS = [10, 7, 5, 3, 2, 1];
const rooms = new Map();

function createRoom(code) {
  const room = {
    code,
    teamCount: 6,
    roundIdx: 0,
    feverEnabled: true,
    status: "lobby",
    countdownVal: 3,
    countdownStart: 0,
    elapsed: 0,
    players: new Map(), // sessionId -> { name, team, taps, connected, lastSeen }
    pendingTaps: new Map(),
    teams: [],
    clients: new Set(),
    rxTapsWindow: 0,
    tps: 0,
    txBytesWindow: 0,
    txKbps: 0,
    lastActivity: Date.now()
  };
  resetTeams(room, 6);
  rooms.set(code, room);
  return room;
}

function resetTeams(room, count) {
  room.teamCount = Math.max(2, Math.min(12, Number(count) || 6));
  room.roundIdx = 0;
  room.teams = Array.from({ length: room.teamCount }, (_, i) => ({
    id: i,
    name: `${i + 1}조`,
    color: TEAM_COLORS[i % TEAM_COLORS.length],
    distance: 0,
    speed: 0,
    finish_time: null,
    rank: null,
    taps: 0,
    members: 0,
    points: 0
  }));
  room.pendingTaps.clear();
  room.status = "lobby";
  room.elapsed = 0;
  for (const p of room.players.values()) {
    p.taps = 0;
    if (p.team >= room.teamCount) p.team = p.team % room.teamCount;
  }
}

function resetRound(room, fullReset = false) {
  if (fullReset) {
    room.roundIdx = 0;
    room.teams.forEach(t => { t.points = 0; });
  }
  room.teams.forEach(t => {
    t.distance = 0;
    t.speed = 0;
    t.finish_time = null;
    t.rank = null;
    t.taps = 0;
  });
  room.pendingTaps.clear();
  room.status = "lobby";
  room.elapsed = 0;
  for (const p of room.players.values()) p.taps = 0;
}

function getOrdered(room) {
  return [...room.teams].sort((a, b) => {
    if (a.finish_time !== null && b.finish_time !== null) return a.finish_time - b.finish_time;
    if (a.finish_time !== null) return -1;
    if (b.finish_time !== null) return 1;
    return b.distance - a.distance;
  });
}

function hostSnapshot(room, activePlayers) {
  const ev = EVENTS[room.roundIdx];
  const ordered = getOrdered(room);
  return JSON.stringify({
    type: "state",
    roomCode: room.code,
    status: room.status,
    countdown: room.countdownVal,
    elapsed: Number(room.elapsed.toFixed(2)),
    event: ev,
    targetDistance: ev.dist,
    feverEnabled: room.feverEnabled,
    teamCount: room.teamCount,
    playerCount: activePlayers,
    metrics: { tps: room.tps, kbps: Number(room.txKbps.toFixed(1)) },
    teams: room.teams.map(t => ({
      ...t,
      distance: Number(t.distance.toFixed(2)),
      speed: Number(t.speed.toFixed(2))
    })),
    leaderboard: ordered.map(t => ({
      id: t.id, name: t.name, color: t.color,
      distance: Number(t.distance.toFixed(1)),
      finish_time: t.finish_time, members: t.members, points: t.points
    }))
  });
}

function playerSnapshot(room) {
  const ev = EVENTS[room.roundIdx];
  const ordered = getOrdered(room);
  const ranks = new Map(ordered.map((t, idx) => [t.id, idx + 1]));
  return JSON.stringify({
    type: "pstate",
    s: room.status,
    c: room.countdownVal,
    ev: ev.id,
    rn: ev.round,
    en: ev.name,
    td: ev.dist,
    fv: room.feverEnabled,
    t: room.teams.map(t => ({
      i: t.id, n: t.name, cl: t.color,
      d: Number(t.distance.toFixed(1)),
      r: ranks.get(t.id),
      m: t.members, ft: t.finish_time, pt: t.points
    }))
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  const file = (url.pathname === "/join" || url.pathname === "/controller")
    ? path.join(__dirname, "public", "controller.html")
    : path.join(__dirname, "public", "host.html");

  fs.readFile(file, (err, content) => {
    if (err) { res.writeHead(404); res.end("Not found"); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(content);
  });
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let roomCode = (url.searchParams.get("room") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!roomCode) {
    roomCode = String(Math.floor(1000 + Math.random() * 9000));
  }
  const room = rooms.get(roomCode) || createRoom(roomCode);
  room.lastActivity = Date.now();

  const clientMeta = { ws, role: url.searchParams.get("role") || "host", sessionId: null };
  room.clients.add(clientMeta);

  ws.send(clientMeta.role === "player" ? playerSnapshot(room) : hostSnapshot(room, room.players.size));

  ws.on("message", (raw) => {
    room.lastActivity = Date.now();
    let data;
    try { data = JSON.parse(raw.toString()); } catch { return; }

    if (data.type === "role") {
      clientMeta.role = data.role === "player" ? "player" : "host";
      ws.send(clientMeta.role === "player" ? playerSnapshot(room) : hostSnapshot(room, room.players.size));
    } else if (data.type === "join") {
      const sid = String(data.sessionId || `s-${Date.now()}-${Math.random()}`).slice(0, 40);
      const name = String(data.name || "학생").trim().slice(0, 12) || "학생";
      const team = Math.max(0, Math.min(room.teamCount - 1, Number(data.team) || 0));
      clientMeta.role = "player";
      clientMeta.sessionId = sid;
      const prev = room.players.get(sid);
      room.players.set(sid, {
        name, team, taps: prev ? prev.taps : 0, connected: true, lastSeen: Date.now()
      });
    } else if (data.type === "tap" && room.status === "racing") {
      const sid = clientMeta.sessionId || data.sessionId;
      const p = room.players.get(sid);
      if (!p) return;
      p.lastSeen = Date.now();
      const capped = Math.max(0, Math.min(6, Number(data.count) || 0));
      room.pendingTaps.set(p.team, (room.pendingTaps.get(p.team) || 0) + capped);
      p.taps += capped;
      room.teams[p.team].taps += capped;
      room.rxTapsWindow += capped;
    } else if (data.type === "host_config" && room.status === "lobby") {
      if (data.teamCount !== undefined) resetTeams(room, data.teamCount);
      if (data.roundIdx !== undefined) {
        room.roundIdx = Math.max(0, Math.min(EVENTS.length - 1, Number(data.roundIdx)));
        resetRound(room, false);
      }
      if (data.feverEnabled !== undefined) room.feverEnabled = Boolean(data.feverEnabled);
    } else if (data.type === "host_start") {
      resetRound(room, false);
      room.status = "countdown";
      room.countdownStart = Date.now();
      room.countdownVal = 3;
    } else if (data.type === "host_pause") {
      if (room.status === "racing") room.status = "paused";
      else if (room.status === "paused") room.status = "racing";
    } else if (data.type === "host_next_round") {
      room.roundIdx = (room.roundIdx + 1) % EVENTS.length;
      resetRound(room, room.roundIdx === 0);
    } else if (data.type === "host_reset") {
      resetRound(room, Boolean(data.full));
    }
  });

  ws.on("close", () => {
    room.clients.delete(clientMeta);
    if (clientMeta.sessionId && room.players.has(clientMeta.sessionId)) {
      const p = room.players.get(clientMeta.sessionId);
      p.connected = false;
      p.lastSeen = Date.now();
    }
  });
});

let lastTick = Date.now();
let metricTimer = Date.now();
let tickCount = 0;

setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  tickCount++;

  const updateMetrics = now - metricTimer >= 1000;
  const metricSec = (now - metricTimer) / 1000;
  if (updateMetrics) metricTimer = now;

  for (const [code, room] of rooms.entries()) {
    if (room.clients.size === 0 && now - room.lastActivity > 30 * 60 * 1000) {
      rooms.delete(code);
      continue;
    }

    const counts = new Array(room.teamCount).fill(0);
    let activePlayers = 0;
    for (const [sid, p] of room.players.entries()) {
      if (!p.connected && now - p.lastSeen > 20000) {
        room.players.delete(sid);
        continue;
      }
      if (p.connected || now - p.lastSeen <= 10000) {
        activePlayers++;
        if (p.team >= 0 && p.team < room.teamCount) counts[p.team]++;
      }
    }
    room.teams.forEach((t, i) => { t.members = counts[i]; });

    if (room.status === "countdown") {
      const rem = 3.0 - (now - room.countdownStart) / 1000;
      if (rem <= 0) { room.status = "racing"; room.countdownVal = 0; }
      else room.countdownVal = Math.floor(rem) + 1;
    } else if (room.status === "racing") {
      const ev = EVENTS[room.roundIdx];
      const distScale = ev.dist / 100.0;
      room.elapsed += dt;
      let finishedCount = room.teams.filter(t => t.finish_time !== null).length;

      for (const t of room.teams) {
        if (t.finish_time !== null) { t.speed = 0; continue; }
        const taps = room.pendingTaps.get(t.id) || 0;
        room.pendingTaps.set(t.id, 0);
        const members = Math.max(1, t.members);
        const feverMult = (room.feverEnabled && t.distance >= ev.dist * 0.7) ? 1.4 : 1.0;
        const targetSpeed = dt > 0 ? Math.min(15.0 * distScale, ((taps / members) / dt) * 1.15 * distScale * feverMult) : 0;
        t.speed = t.speed * 0.74 + targetSpeed * 0.26;
        t.distance = Math.min(ev.dist, t.distance + t.speed * dt);
        if (t.distance >= ev.dist && t.finish_time === null) {
          t.finish_time = Number(room.elapsed.toFixed(2));
          finishedCount++;
          t.rank = finishedCount;
          const pts = RANK_POINTS[finishedCount - 1] || 1;
          t.points += pts * ev.mult;
        }
      }
      if (finishedCount >= room.teamCount) room.status = "finished";
    }

    if (updateMetrics && metricSec > 0) {
      room.tps = room.rxTapsWindow;
      room.txKbps = (room.txBytesWindow / 1024) / metricSec;
      room.rxTapsWindow = 0;
      room.txBytesWindow = 0;
    }

    const hFrame = hostSnapshot(room, activePlayers);
    const pFrame = tickCount % 4 === 0 ? playerSnapshot(room) : null;

    for (const c of room.clients) {
      if (c.ws.readyState !== 1) continue;
      if (c.role === "host") {
        c.ws.send(hFrame);
        room.txBytesWindow += hFrame.length;
      } else if (pFrame) {
        c.ws.send(pFrame);
        room.txBytesWindow += pFrame.length;
      }
    }
  }
}, 50);

server.listen(PORT, () => {
  console.log(`Classroom Grand Prix Cloud Server listening on port ${PORT}`);
});
