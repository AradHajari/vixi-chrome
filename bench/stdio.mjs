// The stdio end of an MCP server that runs inside the benchmark:  node bench/stdio.mjs <port>
import { connect } from "node:net";

const socket = connect(Number(process.argv[2]), "127.0.0.1");
process.stdin.pipe(socket).pipe(process.stdout);
socket.on("close", () => process.exit());
