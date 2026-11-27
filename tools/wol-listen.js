'use strict';

/**
 * Wake-on-LAN packet listener.
 *
 * Run this on another always-on machine on the same LAN (a Raspberry Pi, a NAS,
 * a laptop) to prove whether the dashboard's magic packets actually reach the
 * network. It is a diagnostic, not part of the app.
 *
 *   node tools/wol-listen.js              # listen on UDP 9 and 7
 *   PORT=9999 node tools/wol-listen.js    # non-privileged port for testing
 *   VERBOSE=1 node tools/wol-listen.js    # also show non-WOL UDP traffic
 *
 * On Linux/macOS ports below 1024 need sudo (or setcap), on Windows they do not.
 * If you change the port here, start the dashboard with the same one:
 *   WOL_PORTS=9999 node server.js
 */

const dgram = require('node:dgram');

const PORTS = (process.env.PORT || '9,7')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
const VERBOSE = process.env.VERBOSE === '1';

let received = 0;
let magicPackets = 0;

/** Returns the target MAC if this is a valid magic packet, otherwise null. */
function readMagicPacket(packet) {
  if (packet.length < 102) return null;
  for (let i = 0; i < 6; i += 1) {
    if (packet[i] !== 0xff) return null;
  }

  const mac = packet.subarray(6, 12);
  for (let repeat = 1; repeat < 16; repeat += 1) {
    const offset = 6 + repeat * 6;
    for (let i = 0; i < 6; i += 1) {
      if (packet[offset + i] !== mac[i]) return null;
    }
  }

  return mac.toString('hex').toUpperCase().match(/.{2}/g).join(':');
}

function attach(port) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  socket.on('error', (error) => {
    if (error.code === 'EACCES') {
      console.error(`  ! cannot bind UDP ${port} (permission denied). Try sudo, or PORT=9999.`);
    } else {
      console.error(`  ! socket error on UDP ${port}: ${error.message}`);
    }
    socket.close();
  });

  socket.on('message', (packet, info) => {
    received += 1;
    const mac = readMagicPacket(packet);

    if (!mac) {
      if (VERBOSE) {
        console.log(`  · ${packet.length} bytes from ${info.address}:${info.port} (not a magic packet)`);
      }
      return;
    }

    magicPackets += 1;
    const time = new Date().toLocaleTimeString();
    console.log(
      `[${time}] MAGIC PACKET  ${mac}  from ${info.address}:${info.port}  ` +
        `(${packet.length} bytes, UDP ${port})`,
    );
  });

  socket.bind(port, '0.0.0.0', () => {
    console.log(`  listening on UDP ${port}`);
  });

  return socket;
}

console.log('');
console.log('  Wake-on-LAN listener');
console.log(`  Watching UDP ${PORTS.join(', ')}. Press Ctrl+C to stop.`);
console.log('  Send a wake from the dashboard now...');
console.log('');

const sockets = PORTS.map(attach);

process.on('SIGINT', () => {
  console.log('');
  console.log(`  Total datagrams: ${received}, magic packets: ${magicPackets}`);
  if (magicPackets > 0) {
    console.log('  ✅ Packets reach this network. If the target still does not wake,');
    console.log('     the problem is on the target: WOL disabled in BIOS/NIC or Fast Startup.');
  } else {
    console.log('  ❌ No magic packet seen. Check the broadcast address, VLANs and that');
    console.log('     the dashboard host is on the same subnet.');
  }
  for (const socket of sockets) {
    try { socket.close(); } catch { /* already closed */ }
  }
  process.exit(0);
});
