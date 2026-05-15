const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// ==========================================
// التعديل السحري لحل مشكلة Cannot GET / 
// ==========================================
app.use(express.static(__dirname + '/public'));

app.get('/', (req, res) => {
    res.sendFile(__dirname + '/public/index.html');
});
// ==========================================

const MAX_PLAYERS_PER_ROOM = 10;
const KILLS_TO_WIN = 20;

let rooms = {};
let nextRoomId = 1;

function findAvailableRoom() {
    for (let id in rooms) {
        if (Object.keys(rooms[id].players).length < MAX_PLAYERS_PER_ROOM && rooms[id].matchState === 'active') {
            return rooms[id];
        }
    }
    // No available room, create a new one
    const newRoom = {
        id: `Room_${nextRoomId++}`,
        players: {},
        matchState: 'active', // 'active' or 'ended'
        winner: null
    };
    rooms[newRoom.id] = newRoom;
    return newRoom;
}

function getLeaderboard(roomId) {
    const players = Object.values(rooms[roomId].players);
    players.sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
    return players.map(p => ({ name: p.name, kills: p.kills, deaths: p.deaths }));
}

function resetRoom(roomId) {
    const room = rooms[roomId];
    if (!room) return;
    
    room.matchState = 'active';
    room.winner = null;
    
    for (let id in room.players) {
        room.players[id].kills = 0;
        room.players[id].deaths = 0;
        room.players[id].health = 100;
        room.players[id].isAlive = true;
    }

    io.to(roomId).emit('matchRestart');
    io.to(roomId).emit('leaderboardUpdate', getLeaderboard(roomId));
}

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    // Wait for client to send auth data after Firebase login
    socket.on('authenticate', (data) => {
        const room = findAvailableRoom();
        socket.join(room.id);
        
        const spawnPos = { x: Math.random() * 10 - 5, y: 1.7, z: Math.random() * 10 - 5 };

        socket.userData = {
            id: socket.id,
            uid: data.uid, // <--- تمت الإضافة: حفظ هوية اللاعب من Firebase
            roomId: room.id,
            name: data.name || 'Anonymous',
            x: spawnPos.x, y: spawnPos.y, z: spawnPos.z,
            rotY: 0, weapon: 'Pistol', skin: 'Default',
            health: 100, kills: 0, deaths: 0, isAlive: true
        };

        room.players[socket.id] = socket.userData;

        // Send initial state to the new player
        socket.emit('joinedRoom', { roomId: room.id, players: room.players, yourId: socket.id, matchState: room.matchState });
        socket.emit('leaderboardUpdate', getLeaderboard(room.id));

        // Notify others in the room
        socket.to(room.id).emit('playerJoined', socket.userData);
    });

    socket.on('updateState', (data) => {
        if (!socket.userData) return;
        const p = rooms[socket.userData.roomId]?.players[socket.id];
        if (p) {
            p.x = data.x; p.y = data.y; p.z = data.z; p.rotY = data.rotY; p.weapon = data.weapon; p.skin = data.skin;
            socket.to(socket.userData.roomId).emit('remoteStateUpdate', { id: socket.id, ...data });
        }
    });

    socket.on('hitPlayer', (data) => {
        if (!socket.userData) return;
        const room = rooms[socket.userData.roomId];
        if (!room || room.matchState === 'ended') return;

        const shooter = room.players[socket.id];
        const victim = room.players[data.targetId];

        if (!shooter || !victim || !victim.isAlive || shooter.id === victim.id) return;

        const damage = data.weapon === 2 ? 50 : (data.weapon === 1 ? 30 : 20); // Knife/Rifle/Pistol
        victim.health -= damage;

        if (victim.health <= 0) {
            victim.health = 0;
            victim.isAlive = false;
            shooter.kills++;
            victim.deaths++;

            // تمت الإضافة: إرسال أمر للاعب القاتل لتحديث بياناته في Firebase
            socket.emit('persistKillToFirebase');

            io.to(socket.userData.roomId).emit('playerDied', { victimId: victim.id, killerId: shooter.id, killerName: shooter.name });
            io.to(socket.userData.roomId).emit('leaderboardUpdate', getLeaderboard(room.id));

            // Respawn victim after 3 seconds
            setTimeout(() => {
                if (room.players[victim.id]) {
                    victim.isAlive = true;
                    victim.health = 100;
                    victim.x = Math.random() * 10 - 5;
                    victim.z = Math.random() * 10 - 5;
                    io.to(victim.id).emit('respawn', { x: victim.x, y: 1.7, z: victim.z });
                    io.to(socket.userData.roomId).emit('remoteStateUpdate', { id: victim.id, ...victim });
                }
            }, 3000);

            // Check Win Condition
            if (shooter.kills >= KILLS_TO_WIN) {
                room.matchState = 'ended';
                room.winner = shooter.name;
                io.to(socket.userData.roomId).emit('matchEnd', { winnerName: shooter.name });
                
                // Restart room after 10 seconds
                setTimeout(() => resetRoom(room.id), 10000);
            }
        } else {
            io.to(data.targetId).emit('tookDamage', { newHealth: victim.health });
        }
    });

    socket.on('playerShot', (data) => {
        if (socket.userData) socket.to(socket.userData.roomId).emit('remoteShot', { id: socket.id, ...data });
    });

    socket.on('disconnect', () => {
        if (!socket.userData) return;
        const room = rooms[socket.userData.roomId];
        if (room) {
            delete room.players[socket.id];
            io.to(room.id).emit('playerLeft', socket.id);
            io.to(room.id).emit('leaderboardUpdate', getLeaderboard(room.id));
            
            // Clean up empty rooms
            if (Object.keys(room.players).length === 0) {
                delete rooms[room.id];
            }
        }
        console.log('User disconnected:', socket.id);
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));