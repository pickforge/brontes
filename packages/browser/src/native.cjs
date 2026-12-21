#!/usr/bin/node
// Chrome passes the calling extension origin as argv[2] on Linux.
const net = require("node:net");
if (process.argv[2] !== "chrome-extension://pacaciphgbleednnalfohhpndoemdndn/") process.exit(1);
const connection = net.connect(require("node:path").join(require("node:path").dirname(process.argv[1]), "native.sock"));
connection.on("error", () => process.exit(1));
connection.on("close", () => process.exit(0));
process.stdout.on("error", () => process.exit(1));
process.stdin.pipe(connection).pipe(process.stdout);
