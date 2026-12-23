#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Desk } from "./db.js";
import { createServer } from "./server.js";

const desk = new Desk(process.env.DESK_DB ?? fileURLToPath(new URL("../data/desk.db", import.meta.url)));
serveStdio(() => createServer(desk));
console.error("ticket-triage-mcp is ready"); // stdout carries the protocol, so logs go to stderr
