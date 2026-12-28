// The local MCP server: stdio, started by the client (ADR-012).
import './stdout';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { log, warmUp } from './cortex';
import { createServer } from './server';
import { countVoyageRequests } from './voyage-log';

// For the agent benchmark: see apps/cli/src/bench/agent.ts.
const counter = process.argv.indexOf('--voyage-log');
if (counter !== -1) countVoyageRequests(process.argv[counter + 1]);

const handle = serveStdio(createServer, { onerror: (err) => log.warn({ errType: err.name }, 'Protocol error') });

// The client closed the pipe: nothing can be answered any more, and the database pool would
// keep the process alive. A sync that is running is safe to drop: each file is one transaction.
const stop = () => { void handle.close().finally(() => process.exit(0)); };
process.stdin.once('end', stop);
process.stdin.once('close', stop);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

log.info('Cortex MCP server started');
void warmUp();
